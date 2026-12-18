import { PopularInvestor, PeriodType, UserDetail, UserTradeInfo } from '../models/user';
import { UserPortfolio } from '../models/user-portfolio';
import { FeedCollection } from '../models/feed';
import { collectPopularInvestors, getUserPortfolio, getUsersDetailsByUsernames, getUserTradeInfo } from './user-service';
import { getInstrumentDetails, getInstrumentPriceData, InstrumentPriceData, InstrumentDisplayData } from './instrument-service';
import { collectPIFeeds, FeedCollectionConfig } from './feed-service';
import { batchFetch } from './batch-fetcher';
import { resetCircuitBreaker } from '../etoro-api-config';
import { logger } from '../logger';

export interface ProgressCallback {
  (progress: number, message: string): void;
}

export interface CollectedInvestorData extends PopularInvestor {
  portfolio: UserPortfolio | null;
  portfolioError?: string;
  tradeInfo: UserTradeInfo | null;
  tradeInfoError?: string;
}

export interface DataCollectionOptions {
  /** Include PI feed collection (default: false) */
  includeFeeds?: boolean;
  /** Feed collection configuration */
  feedConfig?: FeedCollectionConfig;
}

export interface ComprehensiveDataCollection {
  metadata: {
    collectedAt: string;
    collectedAtUTC: string;
    totalInvestors: number;
    period: string;
    dataSource: string;
    processingTimeMs: number;
    includesFeeds: boolean;
    /**
     * Duplicate investor rows the API kept returning after retries. Each one replaced a
     * real investor, so the ranking is missing that many people; readers decide whether
     * the file is fit to report from (analysis/lib/utils.ts::hasIntegrity).
     */
    integrity?: {
      uniqueInvestors: number;
      duplicateRowsDropped: number;
      top100DuplicateRows: number;
    };
  };
  investors: CollectedInvestorData[];
  instruments: {
    details: Map<number, InstrumentDisplayData>;
    priceData: Map<number, InstrumentPriceData>;
  };
  userDetails: Map<string, UserDetail>;
  /** PI feed posts (only populated if includeFeeds=true) */
  feeds?: FeedCollection;
}

/**
 * Comprehensive data collection service that fetches ALL required data once
 * and stores it for multiple report generations without repeated API calls
 */
export class DataCollectionService {
  private startTime: number = 0;

  async collectAllData(
    period: PeriodType = 'CurrYear',
    maxInvestors: number = 2000,
    onProgress?: ProgressCallback,
    options?: DataCollectionOptions
  ): Promise<ComprehensiveDataCollection> {
    this.startTime = Date.now();
    
    const updateProgress = (progress: number, message: string) => {
      const elapsed = ((Date.now() - this.startTime) / 1000).toFixed(1);
      logger.debug('Data collection progress', { elapsed, progress, message });
      if (onProgress) {
        onProgress(progress, message);
      }
    };

    updateProgress(0, `Starting comprehensive data collection for ${maxInvestors} investors...`);
    
    // Log dataset size for monitoring
    if (maxInvestors >= 2000) {
      logger.warn('Large dataset requested', { maxInvestors, estimatedTime: '15-30 minutes' });
    } else if (maxInvestors >= 1500) {
      logger.info('Medium dataset requested', { maxInvestors, estimatedTime: '10-20 minutes' });
    }

    // Step 1: Fetch all investors (always fetch maximum to ensure consistency)
    updateProgress(5, `Fetching top ${maxInvestors} popular investors...`);
    const { investors, duplicateRowsDropped, top100DuplicateRows } = await collectPopularInvestors(period, maxInvestors);
    
    if (investors.length === 0) {
      throw new Error('No investors found');
    }

    // Check if we hit API limit
    if (investors.length < maxInvestors) {
      logger.warn('API limit reached', { requested: maxInvestors, received: investors.length });
      updateProgress(8, `⚠️ eToro API limit: Only ${investors.length} investors available (requested ${maxInvestors})`);
    }

    // Sort by copiers to ensure consistent ordering
    investors.sort((a, b) => b.copiers - a.copiers);
    updateProgress(10, `Found ${investors.length} investors, sorted by copiers`);

    // Step 2: Fetch portfolios and trade info together. Both draw on the one 'user-info'
    // pool (Cloudflare counts them together, see etoro-api-config.ts), which interleaves
    // them: the total time is the same as one after the other, about 55 minutes for 1500.
    updateProgress(15, 'Fetching all investor portfolios and trade info...');
    const [investorsWithPortfolios, tradeInfoByUser] = await Promise.all([
      this.fetchAllPortfolios(investors, (progress, message) => {
        const scaledProgress = 15 + (progress * 35 / 100); // 15-50% range
        updateProgress(Math.round(scaledProgress), message);
      }),
      this.fetchAllTradeInfo(investors, period, (progress, message) => {
        const scaledProgress = 50 + (progress * 15 / 100); // 50-65% range
        updateProgress(Math.round(scaledProgress), message);
      }),
    ]);
    const investorsWithTradeInfo: CollectedInvestorData[] = investorsWithPortfolios.map((investor) => {
      const { tradeInfo, error } = tradeInfoByUser.get(investor.userName) ?? { tradeInfo: null };
      return { ...investor, tradeInfo, ...(error && { tradeInfoError: error }) };
    });

    // Step 3: Extract all unique instruments from portfolios
    updateProgress(65, 'Extracting unique instruments from portfolios...');
    const uniqueInstrumentIds = this.extractUniqueInstruments(investorsWithTradeInfo);
    updateProgress(68, `Found ${uniqueInstrumentIds.length} unique instruments`);

    resetCircuitBreaker();

    // Step 4: Fetch all instrument details
    updateProgress(70, 'Fetching instrument details...');
    const instrumentDetails = await getInstrumentDetails(uniqueInstrumentIds, (progress, message) => {
      const scaledProgress = 70 + (progress * 10 / 100); // 70-80% range
      updateProgress(Math.round(scaledProgress), message);
    });

    // Step 5: Fetch all instrument price data
    updateProgress(80, 'Fetching instrument closing prices...');
    const instrumentPriceData = await getInstrumentPriceData(uniqueInstrumentIds, (progress, message) => {
      const scaledProgress = 80 + (progress * 10 / 100); // 80-90% range
      updateProgress(Math.round(scaledProgress), message);
    });

    resetCircuitBreaker();

    // Step 6: Fetch user details for avatars
    updateProgress(85, 'Fetching user details and avatars...');
    const usernames = investors.map(inv => inv.userName);
    const userDetails = await getUsersDetailsByUsernames(usernames, (progress, message) => {
      const scaledProgress = 85 + (progress * 8 / 100); // 85-93% range
      updateProgress(Math.round(scaledProgress), message);
    });

    // Step 7: Optionally fetch PI feeds
    let feeds: FeedCollection | undefined;
    if (options?.includeFeeds) {
      updateProgress(93, 'Collecting PI feed posts...');
      try {
        feeds = await collectPIFeeds(
          investors,
          userDetails,
          options.feedConfig || {},
          (progress, message) => {
            const scaledProgress = 93 + (progress * 5 / 100); // 93-98% range
            updateProgress(Math.round(scaledProgress), message);
          }
        );
        logger.info('PI feeds collected', {
          posts: feeds.totalPosts,
          pis: feeds.totalPIs,
          tickers: feeds.topTickers.length,
        });
      } catch (feedError) {
        logger.error('Failed to collect PI feeds', { error: String(feedError) });
        // Continue without feeds - non-critical
      }
    }

    // Step 8: Compile final data structure
    updateProgress(98, 'Finalizing data collection...');
    const processingTime = Date.now() - this.startTime;
    const collectionDate = new Date();

    const result: ComprehensiveDataCollection = {
      metadata: {
        collectedAt: collectionDate.toISOString(),
        collectedAtUTC: this.formatDateTime(collectionDate),
        totalInvestors: investors.length,
        period,
        dataSource: 'eToro API',
        processingTimeMs: processingTime,
        includesFeeds: !!feeds,
        integrity: {
          uniqueInvestors: investors.length,
          duplicateRowsDropped,
          top100DuplicateRows,
        },
      },
      investors: investorsWithTradeInfo,
      instruments: {
        details: instrumentDetails,
        priceData: instrumentPriceData
      },
      userDetails,
      ...(feeds && { feeds }),
    };

    const feedsInfo = feeds ? `, ${feeds.totalPosts} PI posts` : '';
    updateProgress(100, `Data collection complete! Processed ${investors.length} investors and ${uniqueInstrumentIds.length} instruments${feedsInfo} in ${(processingTime / 1000).toFixed(1)}s`);

    return result;
  }

  private async fetchAllPortfolios(
    investors: PopularInvestor[],
    onProgress?: ProgressCallback
  ): Promise<CollectedInvestorData[]> {
    const results = await batchFetch<PopularInvestor, UserPortfolio>(
      investors,
      {
        name: 'portfolios',
        fetchFn: (investor) => getUserPortfolio(investor.userName),
      },
      onProgress
    );

    return results.map(({ item: investor, result: portfolio, error }) => ({
      ...investor,
      portfolio,
      tradeInfo: null,
      ...(error && { portfolioError: error }),
    }));
  }

  private async fetchAllTradeInfo(
    investors: PopularInvestor[],
    period: PeriodType,
    onProgress?: ProgressCallback
  ): Promise<Map<string, { tradeInfo: UserTradeInfo | null; error?: string }>> {
    const results = await batchFetch<PopularInvestor, UserTradeInfo>(
      investors,
      {
        name: 'trade info',
        fetchFn: (investor) => getUserTradeInfo(investor.userName, period),
      },
      onProgress
    );

    return new Map(
      results.map(({ item: investor, result: tradeInfo, error }) => [
        investor.userName,
        { tradeInfo, ...(error && { error }) },
      ])
    );
  }

  private extractUniqueInstruments(investors: CollectedInvestorData[]): number[] {
    const uniqueInstruments = new Set<number>();
    
    investors.forEach(investor => {
      if (investor.portfolio?.positions) {
        investor.portfolio.positions.forEach(position => {
          if (position.instrumentId) {
            uniqueInstruments.add(position.instrumentId);
          }
        });
      }
    });
    
    return Array.from(uniqueInstruments);
  }

  private formatDateTime(date: Date): string {
    // Always use UTC to avoid timezone confusion
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    const hours = String(date.getUTCHours()).padStart(2, '0');
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    
    return `${year}.${month}.${day} at ${hours}:${minutes} UTC`;
  }
}

// Export singleton instance
export const dataCollectionService = new DataCollectionService();