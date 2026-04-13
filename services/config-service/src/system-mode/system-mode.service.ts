import { Injectable, Logger, ForbiddenException } from '@nestjs/common';
import { Pool } from 'pg';
import { InjectPool } from '../common/database.module';
import { KafkaProducerService } from '../common/kafka.module';
import { SystemMode, KafkaTopics } from '@casp/shared';

@Injectable()
export class SystemModeService {
  private readonly logger = new Logger(SystemModeService.name);
  private currentMode: SystemMode = SystemMode.NORMAL;

  constructor(
    @InjectPool() private readonly db: Pool,
    private readonly kafka: KafkaProducerService,
  ) {}

  async onModuleInit() {
    // Load current mode from DB
    const { rows } = await this.db.query(
      `SELECT value FROM config_entries WHERE config_key='system.current_mode' AND is_active=TRUE`,
    );
    if (rows[0]) {
      this.currentMode = rows[0].value as SystemMode;
    }
    this.logger.log(`System mode initialized: ${this.currentMode}`);
  }

  getCurrentMode(): SystemMode {
    return this.currentMode;
  }

  isOperationAllowed(operation: 'RFQ' | 'WITHDRAWAL' | 'DEPOSIT' | 'READ'): boolean {
    switch (this.currentMode) {
      case SystemMode.NORMAL:
        return true;
      case SystemMode.DEGRADED:
        return true; // Partial ops allowed, individual services check LP/chain availability
      case SystemMode.READ_ONLY:
        return operation === 'READ';
      case SystemMode.EMERGENCY:
        return operation === 'READ';
    }
  }

  async switchMode(
    toMode: SystemMode,
    reason: string,
    triggeredBy: 'MANUAL' | 'ALERT_AUTO' | 'SCHEDULED',
    actorId?: string,
    incidentId?: string,
  ): Promise<void> {
    const fromMode = this.currentMode;
    if (fromMode === toMode) return;

    this.logger.warn(`System mode switching: ${fromMode} → ${toMode} | reason: ${reason}`);

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      // Log the mode transition
      await client.query(
        `INSERT INTO system_mode_log
           (from_mode, to_mode, reason, triggered_by, actor_id, incident_id)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [fromMode, toMode, reason, triggeredBy, actorId ?? null, incidentId ?? null],
      );

      // Update config entry
      await client.query(
        `UPDATE config_entries SET value=$1, updated_at=NOW()
         WHERE config_key='system.current_mode'`,
        [toMode],
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Update in-memory state
    this.currentMode = toMode;

    // Broadcast to all services via Kafka
    await this.kafka.publish(KafkaTopics.SYSTEM_MODE_CHANGED, {
      fromMode,
      toMode,
      reason,
      triggeredBy,
      actorId,
      incidentId,
      effectiveAt: new Date().toISOString(),
    });

    this.logger.warn(`System mode changed to: ${toMode}`);
  }
}
