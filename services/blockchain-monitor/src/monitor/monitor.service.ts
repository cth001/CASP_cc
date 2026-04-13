import { Injectable, Logger, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import { AddressClientService } from '../common/address-client.service';
import {
  DetectedTxRow,
  ChainConfigRow,
  SimulatedChainTx,
  BlockchainTxDetectedPayload,
  BlockchainTxConfirmedPayload,
} from './dto/monitor.dto';

/**
 * MonitorService — M8 Blockchain Monitor core
 *
 * Responsibilities:
 * 1. ingestTransaction(): accept a new on-chain tx (from scheduler/webhook/RPC).
 *    - Dedup by (chain, tx_hash) — safe to call multiple times.
 *    - Resolve address ownership via M7 (fail-open).
 *    - INSERT DETECTED row, publish BLOCKCHAIN_TX_DETECTED.
 *
 * 2. updateConfirmations(): called by scheduler every polling interval.
 *    - Fetches all DETECTED/CONFIRMING rows for a chain.
 *    - Increments confirmation_count (simulated: +1 per poll cycle).
 *    - When count ≥ required → status=CONFIRMED, publish BLOCKCHAIN_TX_CONFIRMED.
 *
 * 3. loadChainConfigs(): reads chain_configs table into memory for fast access.
 *
 * Publish callbacks are wired in from KafkaProducerService after module init
 * to avoid circular dependency (same pattern as M15 ExecutionService).
 */
@Injectable()
export class MonitorService {
  private readonly logger = new Logger(MonitorService.name);

  private publishDetectedFn: ((payload: BlockchainTxDetectedPayload) => Promise<void>) | null = null;
  private publishConfirmedFn: ((payload: BlockchainTxConfirmedPayload) => Promise<void>) | null = null;

  private chainConfigs: Map<string, ChainConfigRow> = new Map();

  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
    private readonly addressClient: AddressClientService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.loadChainConfigs();
  }

  setPublishCallbacks(
    onDetected: (payload: BlockchainTxDetectedPayload) => Promise<void>,
    onConfirmed: (payload: BlockchainTxConfirmedPayload) => Promise<void>,
  ): void {
    this.publishDetectedFn = onDetected;
    this.publishConfirmedFn = onConfirmed;
  }

  // ── Ingest a new on-chain transaction ─────────────────────────────────────

  async ingestTransaction(tx: SimulatedChainTx): Promise<DetectedTxRow | null> {
    const chainCfg = this.chainConfigs.get(tx.chain);
    if (!chainCfg || !chainCfg.is_active) {
      this.logger.warn(`Chain ${tx.chain} not configured or inactive — skipping tx ${tx.txHash}`);
      return null;
    }

    // Dedup check
    const existing = await this.findByTxHash(tx.chain, tx.txHash);
    if (existing) {
      this.logger.debug(`Duplicate tx ${tx.txHash} on ${tx.chain} — skipping`);
      return existing;
    }

    // Resolve address ownership (fail-open)
    const ownership = await this.addressClient.resolveAddress(tx.toAddress, tx.chain);

    // Determine initial status
    const initialStatus = tx.confirmationCount >= chainCfg.required_confirmations
      ? 'CONFIRMED'
      : tx.confirmationCount > 0 ? 'CONFIRMING' : 'DETECTED';

    // INSERT
    const res = await this.db.query<DetectedTxRow>(
      `INSERT INTO detected_transactions
         (chain, tx_hash, block_number, from_address, to_address, asset_symbol, amount,
          confirmation_count, required_confirmations, direction, status,
          user_id, institution_id, deposit_address_id,
          confirmed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::tx_detection_status,$12,$13,$14,
         CASE WHEN $15 THEN NOW() ELSE NULL END)
       ON CONFLICT (chain, tx_hash) DO NOTHING
       RETURNING *`,
      [
        tx.chain,
        tx.txHash,
        tx.blockNumber ?? null,
        tx.fromAddress ?? null,
        tx.toAddress,
        tx.assetSymbol,
        tx.amount,
        tx.confirmationCount,
        chainCfg.required_confirmations,
        tx.direction,
        initialStatus,
        ownership?.userId ?? null,
        ownership?.institutionId ?? null,
        ownership?.depositAddressId ?? null,
        initialStatus === 'CONFIRMED',
      ],
    );

    const row = res.rows[0];
    if (!row) return null; // ON CONFLICT: was already inserted

    this.logger.log(`Ingested tx ${tx.txHash} on ${tx.chain} status=${initialStatus}`);

    // Publish DETECTED event
    if (this.publishDetectedFn) {
      await this.publishDetectedFn(this.buildDetectedPayload(row));
    }

    // If already confirmed (e.g., caught up from a past block) also fire CONFIRMED
    if (initialStatus === 'CONFIRMED' && this.publishConfirmedFn) {
      await this.publishConfirmedFn(this.buildConfirmedPayload(row));
    }

    return row;
  }

  // ── Advance confirmation counts for a chain ───────────────────────────────

  async updateConfirmations(chain: string): Promise<void> {
    const chainCfg = this.chainConfigs.get(chain);
    if (!chainCfg) return;

    // Fetch all active (DETECTED/CONFIRMING) rows for this chain
    const res = await this.db.query<DetectedTxRow>(
      `SELECT * FROM detected_transactions
       WHERE chain = $1 AND status IN ('DETECTED','CONFIRMING')
       ORDER BY detected_at`,
      [chain],
    );

    for (const row of res.rows) {
      const newCount = row.confirmation_count + 1;
      const isConfirmed = newCount >= chainCfg.required_confirmations;
      const newStatus = isConfirmed ? 'CONFIRMED' : 'CONFIRMING';

      await this.db.query(
        `UPDATE detected_transactions
         SET confirmation_count = $1,
             status = $2::tx_detection_status,
             confirmed_at = CASE WHEN $3 THEN NOW() ELSE confirmed_at END
         WHERE id = $4`,
        [newCount, newStatus, isConfirmed, row.id],
      );

      this.logger.debug(
        `${row.tx_hash}@${chain}: confirmations ${row.confirmation_count}→${newCount}/${chainCfg.required_confirmations}`,
      );

      if (isConfirmed) {
        const updatedRow = { ...row, confirmation_count: newCount, status: 'CONFIRMED' as const };
        this.logger.log(`TX CONFIRMED: ${row.tx_hash}@${chain} amount=${row.amount} ${row.asset_symbol}`);
        if (this.publishConfirmedFn) {
          await this.publishConfirmedFn(this.buildConfirmedPayload(updatedRow));
        }
      }
    }
  }

  // ── Chain config management ───────────────────────────────────────────────

  async loadChainConfigs(): Promise<void> {
    const res = await this.db.query<ChainConfigRow>(
      `SELECT * FROM chain_configs WHERE is_active = true`,
    );
    this.chainConfigs.clear();
    for (const row of res.rows) {
      this.chainConfigs.set(row.chain, row);
    }
    this.logger.log(`Loaded ${this.chainConfigs.size} active chain configs: ${[...this.chainConfigs.keys()].join(', ')}`);
  }

  getChainConfigs(): ChainConfigRow[] {
    return [...this.chainConfigs.values()];
  }

  // ── Query helpers ─────────────────────────────────────────────────────────

  async findByTxHash(chain: string, txHash: string): Promise<DetectedTxRow | null> {
    const res = await this.db.query<DetectedTxRow>(
      `SELECT * FROM detected_transactions WHERE chain = $1 AND tx_hash = $2 LIMIT 1`,
      [chain, txHash],
    );
    return res.rows[0] ?? null;
  }

  async getActiveTransactions(chain: string): Promise<DetectedTxRow[]> {
    const res = await this.db.query<DetectedTxRow>(
      `SELECT * FROM detected_transactions
       WHERE chain = $1 AND status IN ('DETECTED','CONFIRMING')
       ORDER BY detected_at`,
      [chain],
    );
    return res.rows;
  }

  // ── Payload builders ──────────────────────────────────────────────────────

  private buildDetectedPayload(row: DetectedTxRow): BlockchainTxDetectedPayload {
    return {
      txId: row.id, chain: row.chain, txHash: row.tx_hash,
      fromAddress: row.from_address, toAddress: row.to_address,
      assetSymbol: row.asset_symbol, amount: row.amount,
      direction: row.direction,
      userId: row.user_id, institutionId: row.institution_id,
      blockNumber: row.block_number,
      confirmationCount: row.confirmation_count,
      requiredConfirmations: row.required_confirmations,
      timestamp: new Date().toISOString(),
    };
  }

  private buildConfirmedPayload(row: DetectedTxRow): BlockchainTxConfirmedPayload {
    return {
      txId: row.id, chain: row.chain, txHash: row.tx_hash,
      fromAddress: row.from_address, toAddress: row.to_address,
      assetSymbol: row.asset_symbol, amount: row.amount,
      direction: row.direction,
      userId: row.user_id, institutionId: row.institution_id,
      depositAddressId: row.deposit_address_id,
      blockNumber: row.block_number,
      timestamp: new Date().toISOString(),
    };
  }
}
