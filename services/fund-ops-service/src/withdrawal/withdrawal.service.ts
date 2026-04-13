import {
  Injectable, Logger, Inject, BadRequestException,
  NotFoundException, ConflictException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { LedgerClientService } from '../common/ledger-client.service';
import { FireblocksClientService } from '../common/fireblocks-client.service';
import {
  WithdrawalRow, WithdrawalStatus,
  WITHDRAWAL_TERMINAL, WITHDRAWAL_CANCELLABLE,
  CreateWithdrawalDto,
  RiskApprovedPayload, RiskRejectedPayload,
  BlockchainTxConfirmedPayload,
  WithdrawalRequestedPayload, WithdrawalSettledPayload,
} from './dto/withdrawal.dto';

/**
 * WithdrawalService — M9 Withdrawal State Machine
 *
 * States:
 *   REQUESTED → RISK_PENDING → [RISK_REJECTED]
 *                            → PENDING_APPROVAL → APPROVED
 *                            → APPROVED
 *              → BROADCASTING → BROADCAST → CONFIRMING → CONFIRMED
 *              → SETTLING → SETTLED
 *   (FAILED / CANCELLED at any non-terminal step)
 *
 * Flow:
 *   1. User calls POST /withdrawals → createWithdrawal()
 *      → INSERT(REQUESTED) → Ledger.freeze() → publish WITHDRAWAL_REQUESTED → M11
 *      (freeze is written BEFORE Ledger call; freeze idempotency key prevents double-freeze)
 *
 *   2. M11 → RISK_APPROVED  → handleRiskApproved()
 *      → APPROVED → BROADCASTING → Fireblocks.broadcastWithdrawal() → BROADCAST
 *
 *   3. M8 → BLOCKCHAIN_TX_CONFIRMED (OUTBOUND) → handleTxConfirmed()
 *      → CONFIRMED → SETTLING → Ledger.debitFrozen() → SETTLED
 *
 *   4. Risk rejection / Fireblocks failure / confirmation timeout:
 *      → Ledger.releaseFrozen() → FAILED / RISK_REJECTED / CANCELLED
 */
@Injectable()
export class WithdrawalService {
  private readonly logger = new Logger(WithdrawalService.name);

  private publishRequestedFn: ((p: WithdrawalRequestedPayload) => Promise<void>) | null = null;
  private publishSettledFn: ((p: WithdrawalSettledPayload) => Promise<void>) | null = null;

  constructor(
    @Inject('DB_POOL') private readonly db: Pool,
    private readonly ledger: LedgerClientService,
    private readonly fireblocks: FireblocksClientService,
  ) {}

  setPublishCallbacks(
    onRequested: (p: WithdrawalRequestedPayload) => Promise<void>,
    onSettled: (p: WithdrawalSettledPayload) => Promise<void>,
  ): void {
    this.publishRequestedFn = onRequested;
    this.publishSettledFn = onSettled;
  }

  // ── Step 1: User initiates withdrawal ─────────────────────────────────────

  async createWithdrawal(
    dto: CreateWithdrawalDto,
    userId: string,
    institutionId: string | null,
  ): Promise<WithdrawalRow> {
    // Validate non-zero amount
    if (parseFloat(dto.amount) <= 0) {
      throw new BadRequestException('Withdrawal amount must be positive');
    }

    const freezeKey = `withdraw:${uuidv4()}:freeze`;
    const debitKey  = `withdraw:${uuidv4()}:debit`;

    // INSERT REQUESTED
    const res = await this.db.query<WithdrawalRow>(
      `INSERT INTO withdrawals
         (user_id, institution_id, chain, asset_symbol, amount,
          to_address, address_tag, status,
          freeze_idempotency_key, debit_idempotency_key, requested_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'REQUESTED',$8,$9,NOW())
       RETURNING *`,
      [
        userId, institutionId ?? null,
        dto.chain, dto.assetSymbol, dto.amount,
        dto.toAddress, dto.addressTag ?? null,
        freezeKey, debitKey,
      ],
    );
    const withdrawal = res.rows[0];

    // Freeze funds in Ledger (fail-closed — if Ledger unreachable, withdrawal fails immediately)
    try {
      await this.ledger.freeze({
        idempotencyKey: freezeKey,
        userId,
        assetSymbol: dto.assetSymbol,
        amount: dto.amount,
      });
    } catch (err) {
      await this.db.query(
        `UPDATE withdrawals SET status = 'FAILED', failure_reason = $1, failed_at = NOW() WHERE id = $2`,
        [(err as Error).message, withdrawal.id],
      );
      throw err; // re-raise so caller gets HTTP 503
    }

    // Transition → RISK_PENDING
    await this.db.query(
      `UPDATE withdrawals SET status = 'RISK_PENDING', risk_submitted_at = NOW() WHERE id = $1`,
      [withdrawal.id],
    );

    // Publish WITHDRAWAL_REQUESTED → M11 will evaluate and publish back RISK_APPROVED/REJECTED
    if (this.publishRequestedFn) {
      await this.publishRequestedFn({
        withdrawalId: withdrawal.id,
        userId,
        institutionId,
        chain: dto.chain,
        assetSymbol: dto.assetSymbol,
        amount: dto.amount,
        toAddress: dto.toAddress,
        timestamp: new Date().toISOString(),
      });
    }

    this.logger.log(`Withdrawal RISK_PENDING: id=${withdrawal.id} user=${userId} amount=${dto.amount} ${dto.assetSymbol}@${dto.chain}`);
    return { ...withdrawal, status: 'RISK_PENDING' };
  }

  // ── Step 2a: Risk approved → broadcast ────────────────────────────────────

  async handleRiskApproved(payload: RiskApprovedPayload): Promise<void> {
    const w = await this.findById(payload.requestId);
    if (!w) {
      this.logger.warn(`RISK_APPROVED: withdrawal ${payload.requestId} not found`);
      return;
    }
    if (WITHDRAWAL_TERMINAL.includes(w.status) || w.status === 'BROADCASTING' || w.status === 'BROADCAST') {
      this.logger.debug(`Withdrawal ${w.id} already ${w.status} — ignoring RISK_APPROVED`);
      return;
    }

    await this.db.query(
      `UPDATE withdrawals SET status = 'APPROVED', approved_at = NOW(), risk_decision_id = $1 WHERE id = $2`,
      [payload.decisionId, w.id],
    );

    // Transition → BROADCASTING (written before Fireblocks call)
    await this.db.query(
      `UPDATE withdrawals SET status = 'BROADCASTING' WHERE id = $1`,
      [w.id],
    );

    let fireblocksResult: { fireblocksTransactionId: string; txHash: string | null };
    try {
      fireblocksResult = await this.fireblocks.broadcastWithdrawal({
        withdrawalId: w.id,
        userId: w.user_id,
        chain: w.chain,
        assetSymbol: w.asset_symbol,
        toAddress: w.to_address,
        amount: w.amount,
        addressTag: w.address_tag ?? undefined,
      });
    } catch (err) {
      this.logger.error(`Fireblocks broadcast failed for ${w.id}: ${(err as Error).message}`);
      // Release frozen funds back to available
      await this.ledger.releaseFrozen({ idempotencyKey: w.freeze_idempotency_key!, userId: w.user_id, assetSymbol: w.asset_symbol, amount: w.amount }).catch(() => {});
      await this.db.query(
        `UPDATE withdrawals SET status = 'FAILED', failure_reason = $1, failed_at = NOW() WHERE id = $2`,
        [(err as Error).message, w.id],
      );
      return;
    }

    await this.db.query(
      `UPDATE withdrawals SET status = 'BROADCAST',
       fireblocks_tx_id = $1, tx_hash = $2, broadcast_at = NOW()
       WHERE id = $3`,
      [fireblocksResult.fireblocksTransactionId, fireblocksResult.txHash ?? null, w.id],
    );

    this.logger.log(`Withdrawal BROADCAST: id=${w.id} txHash=${fireblocksResult.txHash}`);
  }

  // ── Step 2b: Risk rejected ─────────────────────────────────────────────────

  async handleRiskRejected(payload: RiskRejectedPayload): Promise<void> {
    const w = await this.findById(payload.requestId);
    if (!w || WITHDRAWAL_TERMINAL.includes(w.status)) return;

    // Release frozen funds
    if (w.freeze_idempotency_key) {
      await this.ledger.releaseFrozen({
        idempotencyKey: w.freeze_idempotency_key,
        userId: w.user_id,
        assetSymbol: w.asset_symbol,
        amount: w.amount,
      }).catch((err) => this.logger.error(`releaseFrozen failed for ${w.id}: ${(err as Error).message}`));
    }

    await this.db.query(
      `UPDATE withdrawals SET status = 'RISK_REJECTED', failure_reason = $1, failed_at = NOW()
       WHERE id = $2`,
      [payload.reason, w.id],
    );

    this.logger.warn(`Withdrawal RISK_REJECTED: id=${w.id} reason=${payload.reason}`);
  }

  // ── Step 3: Blockchain confirmed (OUTBOUND) → settle ──────────────────────

  async handleTxConfirmed(payload: BlockchainTxConfirmedPayload): Promise<void> {
    if (payload.direction !== 'OUTBOUND') return;
    if (!payload.txHash) return;

    const w = await this.findByTxHash(payload.txHash);
    if (!w) {
      this.logger.debug(`No withdrawal found for outbound txHash=${payload.txHash}`);
      return;
    }
    if (WITHDRAWAL_TERMINAL.includes(w.status)) return;

    // CONFIRMED → SETTLING (written before Ledger call)
    await this.db.query(
      `UPDATE withdrawals SET status = 'CONFIRMED', confirmed_at = NOW() WHERE id = $1`,
      [w.id],
    );
    await this.db.query(
      `UPDATE withdrawals SET status = 'SETTLING' WHERE id = $1`,
      [w.id],
    );

    this.logger.log(`Withdrawal SETTLING: id=${w.id} txHash=${payload.txHash}`);

    try {
      await this.ledger.debitFrozen({
        idempotencyKey: w.debit_idempotency_key!,
        userId: w.user_id,
        assetSymbol: w.asset_symbol,
        amount: w.amount,
        txHash: w.tx_hash!,
      });

      await this.db.query(
        `UPDATE withdrawals SET status = 'SETTLED', settled_at = NOW() WHERE id = $1`,
        [w.id],
      );

      this.logger.log(`Withdrawal SETTLED: id=${w.id}`);

      if (this.publishSettledFn) {
        await this.publishSettledFn({
          withdrawalId: w.id,
          userId: w.user_id,
          institutionId: w.institution_id,
          chain: w.chain,
          assetSymbol: w.asset_symbol,
          amount: w.amount,
          txHash: w.tx_hash,
          settledAt: new Date().toISOString(),
          timestamp: new Date().toISOString(),
        });
      }
    } catch (err) {
      this.logger.error(`Ledger debitFrozen failed for withdrawal ${w.id}: ${(err as Error).message}`);
      // Stay in SETTLING — Kafka redelivery will retry
    }
  }

  // ── User cancel ───────────────────────────────────────────────────────────

  async cancelWithdrawal(withdrawalId: string, userId: string): Promise<WithdrawalRow> {
    const w = await this.findById(withdrawalId);
    if (!w) throw new NotFoundException('Withdrawal not found');
    if (w.user_id !== userId) throw new BadRequestException('Forbidden');
    if (!WITHDRAWAL_CANCELLABLE.includes(w.status)) {
      throw new ConflictException(`Cannot cancel withdrawal in status ${w.status}`);
    }

    // Release frozen funds
    if (w.freeze_idempotency_key) {
      await this.ledger.releaseFrozen({
        idempotencyKey: w.freeze_idempotency_key,
        userId: w.user_id,
        assetSymbol: w.asset_symbol,
        amount: w.amount,
      }).catch((err) => this.logger.error(`releaseFrozen on cancel failed: ${(err as Error).message}`));
    }

    const res = await this.db.query<WithdrawalRow>(
      `UPDATE withdrawals SET status = 'CANCELLED', cancelled_at = NOW()
       WHERE id = $1 RETURNING *`,
      [w.id],
    );
    this.logger.log(`Withdrawal CANCELLED: id=${w.id}`);
    return res.rows[0];
  }

  // ── Query helpers ─────────────────────────────────────────────────────────

  async findById(id: string): Promise<WithdrawalRow | null> {
    const res = await this.db.query<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE id = $1`,
      [id],
    );
    return res.rows[0] ?? null;
  }

  async findByTxHash(txHash: string): Promise<WithdrawalRow | null> {
    const res = await this.db.query<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE tx_hash = $1 LIMIT 1`,
      [txHash],
    );
    return res.rows[0] ?? null;
  }

  async listWithdrawals(userId: string, limit = 20, offset = 0): Promise<WithdrawalRow[]> {
    const res = await this.db.query<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    );
    return res.rows;
  }
}
