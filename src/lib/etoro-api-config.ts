import { logger } from './logger';
import { API } from './constants';
import { randomUUID } from 'crypto';

export const ETORO_API_BASE_URL = process.env.ETORO_API_BASE_URL || 'https://public-api.etoro.com/api';

// Use functions to get these values at runtime instead of build time
const getApiUserKey = () => process.env.ETORO_USER_KEY || '';
const getApiKey = () => process.env.ETORO_API_KEY || '';

export const API_ENDPOINTS = {
  PORTFOLIO: `${ETORO_API_BASE_URL}/v1/trading/info/portfolio`,
  INSTRUMENTS: `${ETORO_API_BASE_URL}/v1/market-data/instruments`,
  INSTRUMENT_SEARCH: `${ETORO_API_BASE_URL}/v1/market-data/search`,
  INSTRUMENT_CLOSING_PRICES: `${ETORO_API_BASE_URL}/v1/market-data/instruments/history/closing-price`,
  ASSET_FEED: `${ETORO_API_BASE_URL}/v1/feeds/instrument`,
  USER_FEED: `${ETORO_API_BASE_URL}/v1/feeds/user`,
  USER_INFO: `${ETORO_API_BASE_URL}/v1/user-info/people`,
  USER_INFO_SEARCH: `${ETORO_API_BASE_URL}/v1/user-info/people/search`,
  USER_PORTFOLIO_LIVE: `${ETORO_API_BASE_URL}/v1/user-info/people/{username}/portfolio/live`,
  USER_TRADE_INFO: `${ETORO_API_BASE_URL}/v1/user-info/people/{username}/tradeinfo`,
  USER_DISCOVERY_INFO: `${ETORO_API_BASE_URL}/sapi/portfolio/discover/user-discovery-info`,
};

// Generate a UUID v4 using cryptographically secure random
export function generateUUID(): string {
  return randomUUID();
}

export const getDefaultHeaders = () => {
  const headers: { [key: string]: string } = {
    'X-USER-KEY': getApiUserKey(),
    'X-API-KEY': getApiKey(),
    'X-REQUEST-ID': generateUUID(),
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'Mozilla/5.0',
  };
  
  // Log warning if keys are missing (only in development)
  if (process.env.NODE_ENV !== 'production') {
    if (!headers['X-USER-KEY'] || !headers['X-API-KEY']) {
      logger.warn('eToro API keys are not configured');
    }
  }
  
  return headers;
};

export const getApiRequestOptions = (method = 'GET') => {
  return {
    method,
    headers: getDefaultHeaders(),
    cache: 'no-store' as RequestCache
  };
};

/**
 * The rate-limit pools a request is paced by. Two limits sit in front of
 * public-api.etoro.com, and the census must stay under both:
 *
 *   eToro's own, per endpoint (RateLimit-* headers; openapi v1.471.0):
 *     portfolio/live 60/60s and tradeinfo 60/60s, each its own bucket; market-data 120/60s.
 *   Cloudflare's, on /user-info/ (error 1015, Retry-After 60, measured 2026-12-18):
 *     about 70 calls a minute across portfolio/live AND tradeinfo together. A burst of both
 *     at 55 a minute each was blocked at call 36 of each, while eToro's own headers still
 *     showed 25-29 calls left. Market-data calls at 110 a minute were never blocked.
 *
 * Cloudflare's is the one that binds, so every /user-info/ call shares one pool. The
 * 2026-12-18 run paced the two endpoints separately and lost 60 s after every ~30 calls of
 * each: 83 minutes of collection against a 90-minute curl timeout.
 *
 * We pace below the limit (55 and 110 a minute) so clock skew and window alignment on the
 * other side cannot tip us over.
 */
export type RateLimitPool = 'user-info' | 'market-data' | 'default';

const POOL_REQUESTS_PER_MINUTE: Record<RateLimitPool, number> = {
  'user-info': 55,
  'market-data': 110,
  default: 55,
};

export function rateLimitPoolFor(url: string): RateLimitPool {
  const path = url.split('?')[0];
  if (path.includes('/user-info/')) return 'user-info';
  if (path.includes('/market-data/')) return 'market-data';
  return 'default';
}

/**
 * Spaces requests evenly: one every `intervalMs`, which keeps any 60-second window, sliding
 * or fixed, under the pool's budget.
 *
 * The slot is RESERVED synchronously before the wait, so concurrent callers queue behind one
 * another. The limiter this replaces read the last request time, awaited, then wrote it, so
 * the batch fetcher's three concurrent calls all saw the same timestamp and fired together.
 */
class PacedPool {
  private nextSlot = 0;

  constructor(private readonly intervalMs: number) {}

  async acquire(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.intervalMs;
    if (slot > now) {
      logger.debug('Rate limiting', { waitTimeMs: slot - now });
      await new Promise((resolve) => setTimeout(resolve, slot - now));
    }
  }

  /** eToro said 429: send nothing more from this pool until it says we may. */
  holdFor(ms: number): void {
    this.nextSlot = Math.max(this.nextSlot, Date.now() + ms);
  }

  reset(): void {
    this.nextSlot = 0;
  }
}

const pools: Record<RateLimitPool, PacedPool> = {
  'user-info': new PacedPool(60000 / POOL_REQUESTS_PER_MINUTE['user-info']),
  'market-data': new PacedPool(60000 / POOL_REQUESTS_PER_MINUTE['market-data']),
  default: new PacedPool(60000 / POOL_REQUESTS_PER_MINUTE.default),
};

/** Retry-After in seconds, as eToro sends it; 5s when absent or unreadable. */
function retryAfterMs(response: Response): number {
  const raw = response.headers?.get?.('retry-after');
  const seconds = raw == null ? NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 5000;
}

/** A 429 is the API asking us to slow down, not the API failing. */
class RateLimitedError extends Error {}

export function resetRateLimiters(): void {
  for (const pool of Object.values(pools)) pool.reset();
}

/**
 * Circuit breaker state for the eToro API.
 * Prevents cascading failures by temporarily stopping requests when errors exceed threshold.
 */
type CircuitState = 'closed' | 'open' | 'half-open';

class CircuitBreaker {
  private failures = 0;
  private lastFailureTime = 0;
  private state: CircuitState = 'closed';
  private successesInHalfOpen = 0;

  private readonly failureThreshold: number;
  private readonly resetTimeout: number;
  private readonly successThreshold: number;

  constructor(
    failureThreshold = 5,
    resetTimeout = 60000, // 1 minute
    successThreshold = 2
  ) {
    this.failureThreshold = failureThreshold;
    this.resetTimeout = resetTimeout;
    this.successThreshold = successThreshold;
  }

  async call<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === 'open') {
      if (Date.now() - this.lastFailureTime > this.resetTimeout) {
        logger.debug('Circuit breaker transitioning', { from: 'OPEN', to: 'HALF-OPEN' });
        this.state = 'half-open';
        this.successesInHalfOpen = 0;
      } else {
        const remainingTime = Math.ceil(
          (this.resetTimeout - (Date.now() - this.lastFailureTime)) / 1000
        );
        throw new Error(
          `Circuit breaker is open. Retry in ${remainingTime} seconds.`
        );
      }
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (error) {
      // Backpressure is not a fault: counting 429s here opened the breaker, and every call in
      // the next minute then failed without reaching eToro.
      if (!(error instanceof RateLimitedError)) this.onFailure();
      throw error;
    }
  }

  private onSuccess(): void {
    if (this.state === 'half-open') {
      this.successesInHalfOpen++;
      if (this.successesInHalfOpen >= this.successThreshold) {
        logger.debug('Circuit breaker transitioning', { from: 'HALF-OPEN', to: 'CLOSED' });
        this.state = 'closed';
        this.failures = 0;
      }
    } else {
      this.failures = 0;
    }
  }

  private onFailure(): void {
    this.failures++;
    this.lastFailureTime = Date.now();

    if (this.state === 'half-open') {
      logger.debug('Circuit breaker transitioning', { from: 'HALF-OPEN', to: 'OPEN', reason: 'failure' });
      this.state = 'open';
    } else if (this.failures >= this.failureThreshold) {
      logger.warn('Circuit breaker threshold reached', {
        failures: this.failures,
        threshold: this.failureThreshold,
        newState: 'OPEN',
      });
      this.state = 'open';
    }
  }

  getState(): CircuitState {
    return this.state;
  }

  getFailureCount(): number {
    return this.failures;
  }

  reset(): void {
    this.state = 'closed';
    this.failures = 0;
    this.successesInHalfOpen = 0;
  }
}

// Global circuit breaker instance for eToro API
const circuitBreaker = new CircuitBreaker();

export async function fetchFromEtoroApi<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  // Use circuit breaker to prevent cascading failures
  return circuitBreaker.call(async () => {
    const pool = pools[rateLimitPoolFor(endpoint)];
    await pool.acquire();
    
    const requestOptions = {
      ...getApiRequestOptions(),
      ...options,
      headers: {
        ...getDefaultHeaders(),
        ...(options.headers || {})
      }
    };
    
    // Log request details for debugging
    logger.debug('API request', { endpoint });
    
    
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), API.TIMEOUT_MS);
    requestOptions.signal = controller.signal;
    
    const startTime = Date.now();
    const response = await fetch(endpoint, requestOptions);
    const responseTime = Date.now() - startTime;
    
    clearTimeout(timeoutId);
    
    logger.debug('API response', { status: response.status, responseTimeMs: responseTime });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      logger.error('API request failed', { status: response.status, errorText });

      if (response.status === 429) {
        const holdMs = retryAfterMs(response);
        logger.warn('Rate limited by API, holding the pool', { pool: rateLimitPoolFor(endpoint), holdMs });
        pool.holdFor(holdMs);
        throw new RateLimitedError(`eToro API request failed: ${response.status}`);
      }

      throw new Error(`eToro API request failed: ${response.status}`);
    }

    const data = await response.json() as T;

    return data;
  });
}

/**
 * Get the current circuit breaker state.
 * Useful for monitoring and health checks.
 */
export function getCircuitBreakerState(): {
  state: CircuitState;
  failures: number;
} {
  return {
    state: circuitBreaker.getState(),
    failures: circuitBreaker.getFailureCount(),
  };
}

/**
 * Reset the circuit breaker state.
 * Use with caution - typically only needed for testing or manual recovery.
 */
export function resetCircuitBreaker(): void {
  circuitBreaker.reset();
}