import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { QuoteService } from '../quote/quote.service';

/**
 * QuoteExpiryScheduler
 *
 * Runs every 5 seconds to expire quotes whose TTL has elapsed.
 * The actual expiry logic lives in QuoteService.expireQuotes() which:
 *   1. Reads from Redis sorted set `quotes:expiry` (score = expiresAt epoch ms)
 *   2. Batch-updates DB status ISSUED/VIEWED → EXPIRED
 *   3. Publishes QUOTE_EXPIRED Kafka events
 *   4. Removes processed keys from sorted set
 *
 * Why every 5s?
 * - Default quote TTL is 60s; max is 300s
 * - 5s granularity means maximum drift is 5s past actual expiry
 * - This is acceptable for OTC pricing workflows
 * - A tighter interval (1s) would add unnecessary DB load
 */
@Injectable()
export class QuoteExpiryScheduler {
  private readonly logger = new Logger(QuoteExpiryScheduler.name);
  private isRunning = false;

  constructor(private readonly quoteService: QuoteService) {}

  @Cron('*/5 * * * * *') // every 5 seconds
  async handleExpiry(): Promise<void> {
    // Guard against overlapping runs if expiry logic takes > 5s (e.g. large batch)
    if (this.isRunning) {
      this.logger.warn('Quote expiry job still running — skipping this tick');
      return;
    }

    this.isRunning = true;
    try {
      await this.quoteService.expireQuotes();
    } catch (err) {
      // Log but don't crash the scheduler — next tick will retry
      this.logger.error('Quote expiry job failed:', err);
    } finally {
      this.isRunning = false;
    }
  }
}
