import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  API_ENDPOINTS,
  fetchFromEtoroApi,
  getCircuitBreakerState,
  rateLimitPoolFor,
  resetCircuitBreaker,
  resetRateLimiters,
} from '../etoro-api-config';

// Two limits sit in front of public-api.etoro.com (measured 2026-12-18):
// - eToro's own, per endpoint: portfolio/live and tradeinfo 60/60s each, market-data 120/60s.
// - Cloudflare's, on /user-info/: about 70 calls a minute across portfolio/live AND
//   tradeinfo together, answered with error 1015 and Retry-After 60. That one binds first,
//   and it stalled the 2026-12-18 census for 60 s after every ~30 calls of each kind.

const portfolioUrl = (u: string) => API_ENDPOINTS.USER_PORTFOLIO_LIVE.replace('{username}', u);
const tradeInfoUrl = (u: string) => `${API_ENDPOINTS.USER_TRADE_INFO.replace('{username}', u)}?period=CurrYear`;

describe('a request is paced by the eToro quota it is charged to', () => {
  it('names the pool each endpoint draws on', () => {
    expect(rateLimitPoolFor(portfolioUrl('alice'))).toBe('user-info');
    expect(rateLimitPoolFor(tradeInfoUrl('alice'))).toBe('user-info');
    expect(rateLimitPoolFor(`${API_ENDPOINTS.USER_INFO}?usernames=a,b`)).toBe('user-info');
    expect(rateLimitPoolFor(API_ENDPOINTS.USER_INFO_SEARCH)).toBe('user-info');
    expect(rateLimitPoolFor(`${API_ENDPOINTS.INSTRUMENTS}?instrumentIds=1,2`)).toBe('market-data');
    expect(rateLimitPoolFor(API_ENDPOINTS.INSTRUMENT_CLOSING_PRICES)).toBe('market-data');
    expect(rateLimitPoolFor(`${API_ENDPOINTS.USER_FEED}/alice`)).toBe('default');
  });
});

describe('fetchFromEtoroApi pacing', () => {
  const originalFetch = global.fetch;
  let sentAt: { url: string; t: number }[];

  beforeEach(() => {
    resetCircuitBreaker();
    resetRateLimiters();
    sentAt = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const okFetch = () =>
    vi.fn().mockImplementation((url: string) => {
      sentAt.push({ url, t: Date.now() });
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });

  it('spaces CONCURRENT calls to one pool instead of letting them fire together', async () => {
    global.fetch = okFetch();

    await Promise.all(['a', 'b', 'c'].map((u) => fetchFromEtoroApi(portfolioUrl(u))));

    const times = sentAt.map((s) => s.t).sort((x, y) => x - y);
    // 55 a minute leaves headroom under eToro's 60: at least 60000/55 ms apart.
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1050);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1050);
  }, 10000);

  it('paces portfolio and trade info calls together, because Cloudflare counts them together', async () => {
    global.fetch = okFetch();

    await Promise.all([
      fetchFromEtoroApi(portfolioUrl('a')),
      fetchFromEtoroApi(tradeInfoUrl('a')),
      fetchFromEtoroApi(portfolioUrl('b')),
    ]);

    const times = sentAt.map((s) => s.t).sort((x, y) => x - y);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(1050);
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1050);
  }, 10000);

  it('does not make one pool wait for another', async () => {
    global.fetch = okFetch();

    await Promise.all([
      fetchFromEtoroApi(portfolioUrl('a')),
      fetchFromEtoroApi(API_ENDPOINTS.INSTRUMENTS),
      fetchFromEtoroApi(`${API_ENDPOINTS.USER_FEED}/a`),
    ]);

    const times = sentAt.map((s) => s.t);
    expect(Math.max(...times) - Math.min(...times)).toBeLessThan(200);
  }, 10000);

  it('treats 429 as backpressure, not as a failure that opens the circuit breaker', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? '0' : null) },
      text: () => Promise.resolve('Too Many Requests'),
    });

    for (const u of ['a', 'b', 'c', 'd', 'e', 'f']) {
      await expect(fetchFromEtoroApi(`${API_ENDPOINTS.INSTRUMENTS}?u=${u}`)).rejects.toThrow('429');
    }

    expect(getCircuitBreakerState().state).toBe('closed');
  }, 15000);

  it('holds the pool for the Retry-After eToro sends with a 429', async () => {
    let calls = 0;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      sentAt.push({ url, t: Date.now() });
      calls++;
      if (calls === 1) {
        return Promise.resolve({
          ok: false,
          status: 429,
          headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? '2' : null) },
          text: () => Promise.resolve('Too Many Requests'),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });

    await expect(fetchFromEtoroApi(API_ENDPOINTS.INSTRUMENTS)).rejects.toThrow('429');
    await fetchFromEtoroApi(API_ENDPOINTS.INSTRUMENTS);

    expect(sentAt[1].t - sentAt[0].t).toBeGreaterThanOrEqual(1950);
  }, 10000);
});
