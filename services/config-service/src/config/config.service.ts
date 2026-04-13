import { Injectable, NotFoundException, ForbiddenException, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { InjectPool } from '../common/database.module';
import { KafkaProducerService } from '../common/kafka.module';
import { KafkaTopics } from '@casp/shared';
import { CreateConfigDto } from './dto/create-config.dto';
import { UpdateConfigDto } from './dto/update-config.dto';

export interface ConfigEntry {
  id: string;
  configKey: string;
  configGroup: string;
  value: unknown;
  valueType: string;
  description?: string;
  version: number;
  isHighRisk: boolean;
  isActive: boolean;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class ConfigService {
  private readonly logger = new Logger(ConfigService.name);
  // In-memory cache: key → value (populated on startup, invalidated on change)
  private cache = new Map<string, unknown>();

  constructor(
    @InjectPool() private readonly db: Pool,
    private readonly kafka: KafkaProducerService,
  ) {}

  // ── Startup: load all active configs into cache ───────────
  async onModuleInit() {
    await this.refreshCache();
    this.logger.log(`Config cache loaded (${this.cache.size} entries)`);
  }

  async refreshCache(): Promise<void> {
    const { rows } = await this.db.query<{ config_key: string; value: unknown }>(
      `SELECT config_key, value FROM config_entries WHERE is_active = TRUE`,
    );
    this.cache.clear();
    for (const row of rows) {
      this.cache.set(row.config_key, row.value);
    }
  }

  // ── Get single config value ───────────────────────────────
  get<T = unknown>(key: string): T | undefined {
    return this.cache.get(key) as T | undefined;
  }

  getOrThrow<T = unknown>(key: string): T {
    const val = this.cache.get(key);
    if (val === undefined) throw new NotFoundException(`Config key not found: ${key}`);
    return val as T;
  }

  // ── CRUD ─────────────────────────────────────────────────
  async create(dto: CreateConfigDto, actorId: string): Promise<ConfigEntry> {
    const { rows } = await this.db.query<ConfigEntry>(
      `INSERT INTO config_entries
         (config_key, config_group, value, value_type, description,
          is_high_risk, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
       RETURNING *`,
      [dto.configKey, dto.configGroup, dto.value, dto.valueType,
       dto.description, dto.isHighRisk ?? false, actorId],
    );
    const entry = rows[0];
    this.cache.set(entry.configKey, entry.value);
    await this.publishChangeEvent(entry, null, actorId);
    return entry;
  }

  async update(key: string, dto: UpdateConfigDto, actorId: string): Promise<ConfigEntry> {
    const current = await this.findByKey(key);

    // High-risk changes require approval reference
    if (current.isHighRisk && !dto.approvalRef) {
      throw new ForbiddenException(`High-risk config "${key}" requires approvalRef`);
    }

    const previousValue = current.value;

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      // Archive version history
      await client.query(
        `INSERT INTO config_versions
           (config_id, version, previous_value, new_value, change_reason, changed_by, effective_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
        [current.id, current.version, previousValue, dto.value, dto.changeReason, actorId],
      );

      // Update entry
      const { rows } = await client.query<ConfigEntry>(
        `UPDATE config_entries
         SET value=$1, version=version+1, updated_by=$2,
             approval_ref=$3, updated_at=NOW()
         WHERE config_key=$4 AND is_active=TRUE
         RETURNING *`,
        [dto.value, actorId, dto.approvalRef ?? null, key],
      );

      await client.query('COMMIT');

      const updated = rows[0];
      this.cache.set(key, updated.value);
      await this.publishChangeEvent(updated, previousValue, actorId);
      this.logger.log(`Config updated: ${key} (v${updated.version})`);
      return updated;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async findByKey(key: string): Promise<ConfigEntry> {
    const { rows } = await this.db.query<ConfigEntry>(
      `SELECT * FROM config_entries WHERE config_key=$1 AND is_active=TRUE`,
      [key],
    );
    if (!rows[0]) throw new NotFoundException(`Config key not found: ${key}`);
    return rows[0];
  }

  async findByGroup(group: string): Promise<ConfigEntry[]> {
    const { rows } = await this.db.query<ConfigEntry>(
      `SELECT * FROM config_entries WHERE config_group=$1 AND is_active=TRUE ORDER BY config_key`,
      [group],
    );
    return rows;
  }

  async listAll(): Promise<ConfigEntry[]> {
    const { rows } = await this.db.query<ConfigEntry>(
      `SELECT * FROM config_entries WHERE is_active=TRUE ORDER BY config_group, config_key`,
    );
    return rows;
  }

  async rollback(key: string, targetVersion: number, actorId: string): Promise<ConfigEntry> {
    const { rows: versionRows } = await this.db.query(
      `SELECT * FROM config_versions WHERE config_id =
         (SELECT id FROM config_entries WHERE config_key=$1)
       AND version=$2`,
      [key, targetVersion],
    );
    if (!versionRows[0]) throw new NotFoundException(`Version ${targetVersion} not found for ${key}`);

    return this.update(
      key,
      {
        value: versionRows[0].previous_value,
        changeReason: `Rollback to version ${targetVersion}`,
      },
      actorId,
    );
  }

  // ── Internal helpers ──────────────────────────────────────
  private async publishChangeEvent(
    entry: ConfigEntry,
    previousValue: unknown,
    actorId: string,
  ): Promise<void> {
    await this.kafka.publish(KafkaTopics.CONFIG_UPDATED, {
      configKey: entry.configKey,
      configGroup: entry.configGroup,
      newValue: entry.value,
      previousValue,
      version: entry.version,
      changedBy: actorId,
      changedAt: new Date().toISOString(),
    });
  }
}
