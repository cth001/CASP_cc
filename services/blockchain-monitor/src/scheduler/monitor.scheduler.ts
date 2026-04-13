import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MonitorService } from '../monitor/monitor.service';

/**
 * MonitorScheduler — M8 Blockchain Monitor
 *
 * Per-chain polling loops that call MonitorService.updateConfirmations()
 * on each chain's configured interval.
 *
 * Design: instead of a single global cron, we run per-chain intervals
 * (setTimeout loops) so each chain's polling respects its own block time:
 *   - Ethereum: 15s
 *   - Bitcoin:  10min
 *   - TRON:     3s
 *   - Polygon:  2s
 *
 * Overlap guard: if the previous poll hasn't finished, skip this cycle
 * (same pattern as M13 expiry scheduler).
 *
 * In production, Fireblocks webhooks would replace or supplement this polling.
 */
@Injectable()
export class MonitorScheduler implements OnModuleInit {
  private readonly logger = new Logger(MonitorScheduler.name);
  private readonly runningChains = new Set<string>();
  private timers: NodeJS.Timeout[] = [];

  constructor(private readonly monitorService: MonitorService) {}

  async onModuleInit(): Promise<void> {
    const configs = this.monitorService.getChainConfigs();

    if (configs.length === 0) {
      this.logger.warn('No active chain configs found — scheduler idle');
      return;
    }

    for (const cfg of configs) {
      this.startChainLoop(cfg.chain, cfg.polling_interval_ms);
    }

    this.logger.log(
      `Monitor scheduler started for chains: ${configs.map((c) => c.chain).join(', ')}`,
    );
  }

  private startChainLoop(chain: string, intervalMs: number): void {
    const tick = async () => {
      if (this.runningChains.has(chain)) {
        this.logger.debug(`${chain}: previous poll still running — skipping`);
        return;
      }
      this.runningChains.add(chain);
      try {
        await this.monitorService.updateConfirmations(chain);
      } catch (err) {
        this.logger.error(`${chain}: poll error: ${(err as Error).message}`);
      } finally {
        this.runningChains.delete(chain);
      }
    };

    // Start polling after a short delay to let the module fully initialise
    const timer = setInterval(tick, intervalMs);
    this.timers.push(timer);
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t);
  }
}
