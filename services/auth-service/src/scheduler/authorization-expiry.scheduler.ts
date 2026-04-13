import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AuthorizationService } from '../authorization/authorization.service';

/**
 * AuthorizationExpiryScheduler
 *
 * Runs every 10 seconds to batch-expire PENDING authorizations that have
 * passed their TTL. Uses an isRunning guard to prevent overlapping execution
 * — important if a large batch takes longer than the cron interval.
 *
 * Authorization TTLs are tracked in Redis sorted set `auth:expiry` (score =
 * expiresAt epoch ms). The scheduler reads that set for O(log N) lookup and
 * then issues a single batched UPDATE to PostgreSQL.
 */
@Injectable()
export class AuthorizationExpiryScheduler {
  private readonly logger = new Logger(AuthorizationExpiryScheduler.name);
  private isRunning = false;

  constructor(private readonly authorizationService: AuthorizationService) {}

  @Cron('*/10 * * * * *') // every 10 seconds
  async handleExpiry(): Promise<void> {
    if (this.isRunning) {
      this.logger.warn('Previous expiry run still in progress — skipping this tick');
      return;
    }

    this.isRunning = true;
    try {
      await this.authorizationService.expireAuthorizations();
    } catch (err) {
      this.logger.error(`Authorization expiry run failed: ${(err as Error).message}`);
    } finally {
      this.isRunning = false;
    }
  }
}
