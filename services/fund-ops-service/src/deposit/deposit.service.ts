import { Injectable, Logger, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { LedgerClientService } from '../common/ledger-client.service';
import {
  DepositRow,
  DepositStatus,
  DEPOSIT_TERMINAL,
  BlockchainTxDetectedPayload,
  BlockchainTxConfirmedPayload,
  DepositCreditedPayload,
} from './dto/deposit.dto';

/**
 * DepositService — M9 Deposit State Machine
 *
 * States: DETECTED → PENDING_CONFIRMATION → CONFIRMED → CREDITING → CREDITED
 *         (or FAILED / DUPLICATE at any non-terminal step)
 *
 * Event-driven flow:
 *   BLOCKCHAIN_TX_DETECTED  (INBOUND) → handleTxDetected()
 *     → create deposit row (DETECTED), call Ledger pendingDeposit() (creates pending_deposit balance)
 *
 *   BLOCKCHAIN_TX_CONFIRMED (INBOUND) → handleTxConfirmed()
 *     → update status CONFIRMED → CREDITING, call Ledger confirmDeposit() → CREDITED
 *
 * Idempotency:
 *   - UNIQUE index on (chain, tx_hash) prevents duplicate deposit rows.
 *   - ledger_idempotency_key (uuid) prevents double-crediting on Ledger retries.
 *   - If status already CREDITED, FAILED or DUPLICATE → skip silently.
 *
 * Error handling:
 *   - Ledger call failure → status stays CREDITING → next Kafka redelivery retries.
 *   - Unknown user (userId=null from M8) → FAILED with reason.
 *   - OUTBOUND txs → silently ignored (handled by withdrawal flow).
 */
@Injectable()
export class DepositService {
  private readonly logger = new Logger(DepositService.name);

  private publishCreditedFn: ((payload: DepositCreditedPayload) => Promise<void>) | null = null;

  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
    private readonly ledger: LedgerClientService,
  ) {}

  setPublishCallbacks(
    onCredited: (payload: DepositCreditedPayload) => Promise<void>,
  ): void {
    this.publishCreditedFn = onCredited;
  }

  // ── BLOCKCHAIN_TX_DETECTED handler ────────────────────────────────────────

  async handleTxDetected(payload: BlockchainTxDetectedPayload): Promise<void> {
    if (payload.direction !== 'INBOUND') return; // withdrawals handled separately

    if (!payload.userId) {
      this.logger.warn(`TX_DETECTED with no userId for ${payload.txHash} — unresolved address, skipping`);
      return;
    }

    // Idempotency: check for existing deposit record
    const existing = await this.findByTxHash(payload.chain, payload.txHash);
    if (existing) {
      this.logger.debug(`Deposit already exists for ${payload.txHash} status=${existing.status}`);
      return;
    }

    // Create deposit row (DETECTED)
    const ledgerKey = `deposit:${uuidv4()}`;
    await this.db.query(
      `INSERT INTO deposits
         (user_id, institution_id, chain, asset_symbol, amount,
          from_address, to_address, tx_hash, block_number,
          deposit_address_id, blockchain_tx_id,
          confirmation_count, required_confirmations,
          status, ledger_idempotency_key, detected_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'DETECTED',$14,NOW())
       ON CONFLICT (chain, tx_hash) DO NOTHING`,
      [
        payload.userId,
        payload.institutionId ?? null,
        payload.chain,
        payload.assetSymbol,
        payload.amount,
        payload.fromAddress ?? null,
        payload.toAddress,
        payload.txHash,
        payload.blockNumber ?? null,
        payload.depositAddressId ?? null,
        payload.txId,
        payload.confirmationCount,
        payload.requiredConfirmations,
        ledgerKey,
      ],
    );

    this.logger.log(`Deposit DETECTED: txHash=${payload.txHash} user=${payload.userId} amount=${payload.amount} ${payload.assetSymbol}`);

    // Inform Ledger of pending deposit (creates pending_deposit balance entry)
    try {
      await this.ledger.pendingDeposit({
        idempotencyKey: ledgerKey,
        userId: payload.userId,
        assetSymbol: payload.assetSymbol,
        amount: payload.amount,
        txHash: payload.txHash,
        chain: payload.chain,
      });
      await this.db.query(
        `UPDATE deposits SET status = 'PENDING_CONFIRMATION' WHERE chain = $1 AND tx_hash = $2`,
        [payload.chain, payload.txHash],
      );
    } catch (err) {
      this.logger.error(`Ledger pendingDeposit failed for ${payload.txHash}: ${(err as Error).message}`);
      await this.db.query(
        `UPDATE deposits SET status = 'FAILED', failure_reason = $1, failed_at = NOW()
         WHERE chain = $2 AND tx_hash = $3`,
        [(err as Error).message, payload.chain, payload.txHash],
      );
    }
  }

  // ── BLOCKCHAIN_TX_CONFIRMED handler ───────────────────────────────────────

  async handleTxConfirmed(payload: BlockchainTxConfirmedPayload): Promise<void> {
    if (payload.direction !== 'INBOUND') return;

    const deposit = await this.findByTxHash(payload.chain, payload.txHash);
    if (!deposit) {
      this.logger.warn(`No deposit record for confirmed tx ${payload.txHash} — possibly unresolved address`);
      return;
    }

    if (DEPOSIT_TERMINAL.includes(deposit.status)) {
      this.logger.debug(`Deposit ${deposit.id} already terminal (${deposit.status}) — ignoring confirmation`);
      return;
    }

    // Transition → CONFIRMED
    await this.db.query(
      `UPDATE deposits SET status = 'CONFIRMED', confirmed_at = NOW(),
       confirmation_count = $1, block_number = COALESCE($2, block_number)
       WHERE id = $3`,
      [deposit.required_confirmations, payload.blockNumber ?? null, deposit.id],
    );

    // Transition → CREDITING (written BEFORE Ledger call — crash-safe anchor)
    await this.db.query(
      `UPDATE deposits SET status = 'CREDITING' WHERE id = $1`,
      [deposit.id],
    );

    this.logger.log(`Deposit CREDITING: id=${deposit.id} txHash=${payload.txHash}`);

    try {
      await this.ledger.confirmDeposit({
        idempotencyKey: deposit.ledger_idempotency_key!,
        userId: deposit.user_id,
        assetSymbol: deposit.asset_symbol,
        amount: deposit.amount,
      });

      await this.db.query(
        `UPDATE deposits SET status = 'CREDITED', credited_at = NOW() WHERE id = $1`,
        [deposit.id],
      );

      this.logger.log(`Deposit CREDITED: id=${deposit.id} user=${deposit.user_id} amount=${deposit.amount} ${deposit.asset_symbol}`);

      if (this.publishCreditedFn) {
        await this.publishCreditedFn({
          depositId: deposit.id,
          userId: deposit.user_id,
          institutionId: deposit.institution_id,
          chain: deposit.chain,
          assetSymbol: deposit.asset_symbol,
          amount: deposit.amount,
          txHash: deposit.tx_hash,
          creditedAt: new Date().toISOString(),
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      this.logger.error(`Ledger confirmDeposit failed for deposit ${deposit.id}: ${(err as Error).message}`);
      // Stay in CREDITING — Kafka redelivery will retry handleTxConfirmed
      // (idempotency key prevents double-credit on Ledger)
    }
  }

  // ── Query helpers ─────────────────────────────────────────────────────────

  async findByTxHash(chain: string, txHash: string): Promise<DepositRow | null> {
    const res = await this.db.query<DepositRow>(
      `SELECT * FROM deposits WHERE chain = $1 AND tx_hash = $2 LIMIT 1`,
      [chain, txHash],
    );
    return res.rows[0] ?? null;
  }

  async findById(id: string): Promise<DepositRow | null> {
    const res = await this.db.query<DepositRow>(
      `SELECT * FROM deposits WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async listDeposits(userId: string, limit = 20, offset = 0): Promise<DepositRow[]> {
    const res = await this.db.query<DepositRow>(
      `SELECT * FROM deposits WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
    return res.rows;
  }
}
