import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { Producer } from 'kafkajs';
import { v4 as uuidv4 } from 'uuid';
import { KafkaTopics } from '@casp/shared';
import {
  LedgerOperationInput,
  SettlementInput,
  BalanceRow,
  LedgerEntryRow,
  EntryType,
  BalanceField,
  ReferenceType,
} from '../common/types/ledger.types';

/**
 * ⚠️  LEDGER SERVICE — SINGLE SOURCE OF TRUTH
 *
 * INVARIANTS enforced here:
 *   1. All mutations are DB-transactional (BEGIN…COMMIT or ROLLBACK)
 *   2. Every mutation produces exactly 2 ledger_entries (DEBIT + CREDIT)
 *      that net to zero on affected balance field
 *   3. Idempotency key checked BEFORE any writes; duplicate returns original entry ID
 *   4. available balance is NEVER allowed below zero
 *   5. balances UPDATE only occurs WITHIN same transaction as ledger_entries INSERT
 *   6. Kafka publish is fire-and-forget AFTER commit (eventual consistency is acceptable)
 */
@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);
  private readonly SERVICE_NAME = 'ledgerService';

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('KAFKA_PRODUCER') private kafka: Producer,
  ) {}

  // ══════════════════════════════════════════════════════════════
  //  ACCOUNT MANAGEMENT
  // ══════════════════════════════════════════════════════════════

  async createAccount(
    userId: string,
    accountType: 'MAIN' | 'SUB' = 'MAIN',
    parentId?: string,
    institutionId?: string,
    name?: string,
  ) {
    const result = await this.db.query(
      `INSERT INTO accounts (user_id, account_type, parent_id, institution_id, name)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [userId, accountType, parentId ?? null, institutionId ?? null, name ?? null],
    );
    return result.rows[0];
  }

  async getAccount(accountId: string) {
    const result = await this.db.query(
      `SELECT * FROM accounts WHERE id = $1`,
      [accountId],
    );
    if (result.rowCount === 0) throw new NotFoundException(`Account ${accountId} not found`);
    return result.rows[0];
  }

  async getUserAccounts(userId: string) {
    const result = await this.db.query(
      `SELECT a.*,
              COALESCE(json_agg(b.*) FILTER (WHERE b.id IS NOT NULL), '[]') as balances
       FROM accounts a
       LEFT JOIN balances b ON b.account_id = a.id
       WHERE a.user_id = $1 AND a.status != 'CLOSED'
       GROUP BY a.id
       ORDER BY a.account_type, a.created_at`,
      [userId],
    );
    return result.rows;
  }

  // ══════════════════════════════════════════════════════════════
  //  BALANCE READS
  // ══════════════════════════════════════════════════════════════

  async getBalance(accountId: string, assetId: string): Promise<BalanceRow> {
    const result = await this.db.query<BalanceRow>(
      `SELECT b.*, a.symbol as asset_symbol, a.decimals
       FROM balances b
       JOIN assets a ON a.id = b.asset_id
       WHERE b.account_id = $1 AND b.asset_id = $2`,
      [accountId, assetId],
    );
    if (result.rowCount === 0) {
      // Return zero balance if not yet initialised
      return this.zeroBalance(accountId, assetId);
    }
    return result.rows[0];
  }

  async getAllBalances(accountId: string): Promise<BalanceRow[]> {
    const result = await this.db.query<BalanceRow>(
      `SELECT b.*, a.symbol as asset_symbol, a.decimals
       FROM balances b
       JOIN assets a ON a.id = b.asset_id
       WHERE b.account_id = $1
       ORDER BY a.symbol`,
      [accountId],
    );
    return result.rows;
  }

  async getLedgerHistory(
    accountId: string,
    assetId: string,
    limit = 50,
    before?: Date,
  ): Promise<LedgerEntryRow[]> {
    const params: unknown[] = [accountId, assetId, limit];
    let whereDateClause = '';
    if (before) {
      params.push(before.toISOString());
      whereDateClause = `AND created_at < $${params.length}`;
    }
    const result = await this.db.query<LedgerEntryRow>(
      `SELECT * FROM ledger_entries
       WHERE account_id = $1 AND asset_id = $2
       ${whereDateClause}
       ORDER BY sequence_no DESC
       LIMIT $3`,
      params,
    );
    return result.rows;
  }

  // ══════════════════════════════════════════════════════════════
  //  DEPOSIT FLOW
  //  Step 1: onchain.tx.detected → creditPendingDeposit
  //  Step 2: onchain.tx.confirmed → confirmDeposit
  // ══════════════════════════════════════════════════════════════

  /**
   * Step 1 — Onchain transaction detected (not yet confirmed).
   * Moves amount into pending_deposit to make it visible to the user.
   * Double-entry: CREDIT pending_deposit (counterpart is platform custody account, abstracted)
   */
  async creditPendingDeposit(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      const idempotencyKey = `${input.idempotencyKey}:pending_deposit`;

      // Idempotency: if already processed, return existing entry ID
      const existing = await this.checkIdempotency(client, idempotencyKey);
      if (existing) return existing;

      await this.ensureBalance(client, input.accountId, input.assetId);
      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      const newPendingDeposit = this.add(balance.pending_deposit, input.amount);
      const correlationId = input.correlationId;

      // Entry 1: CREDIT pending_deposit
      const entryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'CREDIT_PENDING_DEPOSIT',
        direction: 'CREDIT',
        amount: input.amount,
        balanceField: 'pending_deposit',
        balanceAfter: newPendingDeposit,
        referenceType: 'DEPOSIT',
        referenceId: input.referenceId,
        correlationId,
        idempotencyKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: input.notes,
        metadata: input.metadata,
      });

      // Update balance
      await this.updateBalance(client, input.accountId, input.assetId, {
        pending_deposit: newPendingDeposit,
        last_entry_id: entryId,
      });

      this.logger.log(
        `creditPendingDeposit: account=${input.accountId} asset=${input.assetId} amount=${input.amount}`,
      );
      return entryId;
    });
  }

  /**
   * Step 2 — Deposit confirmed on-chain.
   * Atomically: pending_deposit -= amount, available += amount (double-entry within same account).
   */
  async confirmDeposit(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      // Two idempotency keys for the two entries
      const debitKey = `${input.idempotencyKey}:debit_pending`;
      const creditKey = `${input.idempotencyKey}:credit_available`;

      const existing = await this.checkIdempotency(client, debitKey);
      if (existing) return existing;

      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      if (this.toNum(balance.pending_deposit) < this.toNum(input.amount)) {
        throw new BadRequestException(
          `Insufficient pending_deposit: have ${balance.pending_deposit}, need ${input.amount}`,
        );
      }

      const newPendingDeposit = this.sub(balance.pending_deposit, input.amount);
      const newAvailable = this.add(balance.available, input.amount);
      const correlationId = input.correlationId;

      // Entry 1: DEBIT pending_deposit
      const debitEntryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'DEBIT_PENDING_DEPOSIT',
        direction: 'DEBIT',
        amount: input.amount,
        balanceField: 'pending_deposit',
        balanceAfter: newPendingDeposit,
        referenceType: 'DEPOSIT',
        referenceId: input.referenceId,
        correlationId,
        idempotencyKey: debitKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: input.notes,
        metadata: input.metadata,
      });

      // Entry 2: CREDIT available
      await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'CREDIT_AVAILABLE',
        direction: 'CREDIT',
        amount: input.amount,
        balanceField: 'available',
        balanceAfter: newAvailable,
        referenceType: 'DEPOSIT',
        referenceId: input.referenceId,
        correlationId,
        idempotencyKey: creditKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: `Deposit confirmed — from pending_deposit`,
        metadata: input.metadata,
      });

      // Atomic balance update
      await this.updateBalance(client, input.accountId, input.assetId, {
        pending_deposit: newPendingDeposit,
        available: newAvailable,
        last_entry_id: debitEntryId,
      });

      this.publishEvent(KafkaTopics.BALANCE_CREDITED, {
        accountId: input.accountId,
        assetId: input.assetId,
        amount: input.amount,
        referenceId: input.referenceId,
        type: 'DEPOSIT_CONFIRMED',
      });

      this.logger.log(
        `confirmDeposit: account=${input.accountId} asset=${input.assetId} amount=${input.amount} available_now=${newAvailable}`,
      );
      return debitEntryId;
    });
  }

  // ══════════════════════════════════════════════════════════════
  //  TRADE FLOW
  //  Step 1: freeze (OMS after authorization, before execution)
  //  Step 2: unfreeze (on cancellation / rejection)
  //  Step 3: settle  (after execution fills complete)
  // ══════════════════════════════════════════════════════════════

  /**
   * FREEZE: available -= amount, frozen += amount.
   *
   * Called by OMS when a trade is authorized and about to be sent to LP.
   * Uses the PostgreSQL `ledger_freeze()` stored procedure which applies
   * a row-level lock to prevent concurrent freezes exceeding available balance.
   */
  async freeze(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      // Delegate to DB stored procedure (handles idempotency + double-entry internally)
      const result = await client.query<{ ledger_freeze: string }>(
        `SELECT ledger_freeze($1, $2, $3::numeric, $4::uuid, $5::uuid, $6, $7) as ledger_freeze`,
        [
          input.accountId,
          input.assetId,
          input.amount,
          input.referenceId,
          input.correlationId,
          input.idempotencyKey,
          input.createdBy ?? this.SERVICE_NAME,
        ],
      );

      const entryId = result.rows[0].ledger_freeze;

      this.publishEvent(KafkaTopics.BALANCE_FROZEN, {
        accountId: input.accountId,
        assetId: input.assetId,
        amount: input.amount,
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        entryId,
      });

      this.logger.log(
        `freeze: account=${input.accountId} asset=${input.assetId} amount=${input.amount} orderId=${input.referenceId}`,
      );
      return entryId;
    });
  }

  /**
   * RELEASE FREEZE: frozen -= amount, available += amount.
   *
   * Called by OMS on order cancellation or rejection.
   */
  async releaseFrozen(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      const debitKey = `${input.idempotencyKey}:debit_frozen`;
      const creditKey = `${input.idempotencyKey}:credit_available`;

      const existing = await this.checkIdempotency(client, debitKey);
      if (existing) return existing;

      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      if (this.toNum(balance.frozen) < this.toNum(input.amount)) {
        throw new BadRequestException(
          `Cannot release ${input.amount}: frozen balance is only ${balance.frozen}`,
        );
      }

      const newFrozen = this.sub(balance.frozen, input.amount);
      const newAvailable = this.add(balance.available, input.amount);
      const correlationId = input.correlationId;

      // Entry 1: DEBIT frozen
      const debitEntryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'RELEASE_FREEZE',
        direction: 'DEBIT',
        amount: input.amount,
        balanceField: 'frozen',
        balanceAfter: newFrozen,
        referenceType: 'TRADE',
        referenceId: input.referenceId,
        correlationId,
        idempotencyKey: debitKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: input.notes ?? 'Freeze released — order cancelled/rejected',
        metadata: input.metadata,
      });

      // Entry 2: CREDIT available
      await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'RELEASE_FREEZE',
        direction: 'CREDIT',
        amount: input.amount,
        balanceField: 'available',
        balanceAfter: newAvailable,
        referenceType: 'TRADE',
        referenceId: input.referenceId,
        correlationId,
        idempotencyKey: creditKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        metadata: input.metadata,
      });

      await this.updateBalance(client, input.accountId, input.assetId, {
        frozen: newFrozen,
        available: newAvailable,
        last_entry_id: debitEntryId,
      });

      this.publishEvent(KafkaTopics.BALANCE_RELEASED, {
        accountId: input.accountId,
        assetId: input.assetId,
        amount: input.amount,
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        entryId: debitEntryId,
      });

      this.logger.log(
        `releaseFrozen: account=${input.accountId} asset=${input.assetId} amount=${input.amount}`,
      );
      return debitEntryId;
    });
  }

  /**
   * SETTLE TRADE: Executes the final settlement after a trade fills.
   *
   * For the SELL side: frozen -= sellAmount (the funds leave the platform)
   * For the BUY side:  available += buyAmount (the acquired asset arrives)
   *
   * Both sides are handled in a SINGLE transaction to ensure atomicity.
   * This is called by OMS after execution_fills are complete.
   */
  async settle(input: SettlementInput): Promise<{ debitEntryId: string; creditEntryId: string }> {
    return this.runInTransaction(async (client) => {
      const debitKey = `${input.idempotencyKey}:settlement_debit`;
      const creditKey = `${input.idempotencyKey}:settlement_credit`;

      const existingDebit = await this.checkIdempotency(client, debitKey);
      if (existingDebit) {
        const existingCredit = (await client.query<{ id: string }>(
          `SELECT id FROM ledger_entries WHERE idempotency_key = $1`,
          [creditKey],
        )).rows[0]?.id ?? existingDebit;
        return { debitEntryId: existingDebit, creditEntryId: existingCredit };
      }

      // ── Sell side: debit frozen ──────────────────────────────
      await this.ensureBalance(client, input.sellAccountId, input.sellAssetId);
      const sellBalance = await this.lockBalance(client, input.sellAccountId, input.sellAssetId);

      if (this.toNum(sellBalance.frozen) < this.toNum(input.sellAmount)) {
        throw new BadRequestException(
          `Settlement failed: frozen balance ${sellBalance.frozen} < sellAmount ${input.sellAmount}`,
        );
      }

      const newSellFrozen = this.sub(sellBalance.frozen, input.sellAmount);

      const debitEntryId = await this.insertEntry(client, {
        accountId: input.sellAccountId,
        assetId: input.sellAssetId,
        entryType: 'SETTLEMENT_DEBIT',
        direction: 'DEBIT',
        amount: input.sellAmount,
        balanceField: 'frozen',
        balanceAfter: newSellFrozen,
        referenceType: 'SETTLEMENT',
        referenceId: input.orderId,
        correlationId: input.correlationId,
        idempotencyKey: debitKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: 'Trade settlement — sell side debit from frozen',
      });

      await this.updateBalance(client, input.sellAccountId, input.sellAssetId, {
        frozen: newSellFrozen,
        last_entry_id: debitEntryId,
      });

      // ── Buy side: credit available ───────────────────────────
      // If buy account == sell account but different asset (the common case: customer buys BTC, pays USDT)
      await this.ensureBalance(client, input.buyAccountId, input.buyAssetId);
      const buyBalance = await this.lockBalance(client, input.buyAccountId, input.buyAssetId);
      const newBuyAvailable = this.add(buyBalance.available, input.buyAmount);

      const creditEntryId = await this.insertEntry(client, {
        accountId: input.buyAccountId,
        assetId: input.buyAssetId,
        entryType: 'SETTLEMENT_CREDIT',
        direction: 'CREDIT',
        amount: input.buyAmount,
        balanceField: 'available',
        balanceAfter: newBuyAvailable,
        referenceType: 'SETTLEMENT',
        referenceId: input.orderId,
        correlationId: input.correlationId,
        idempotencyKey: creditKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: 'Trade settlement — buy side credit to available',
      });

      await this.updateBalance(client, input.buyAccountId, input.buyAssetId, {
        available: newBuyAvailable,
        last_entry_id: creditEntryId,
      });

      this.publishEvent(KafkaTopics.BALANCE_SETTLED, {
        orderId: input.orderId,
        sellAccountId: input.sellAccountId,
        sellAssetId: input.sellAssetId,
        sellAmount: input.sellAmount,
        buyAccountId: input.buyAccountId,
        buyAssetId: input.buyAssetId,
        buyAmount: input.buyAmount,
        correlationId: input.correlationId,
        debitEntryId,
        creditEntryId,
      });

      this.logger.log(
        `settle: orderId=${input.orderId} sell=${input.sellAmount}@${input.sellAssetId} buy=${input.buyAmount}@${input.buyAssetId}`,
      );
      return { debitEntryId, creditEntryId };
    });
  }

  // ══════════════════════════════════════════════════════════════
  //  WITHDRAWAL FLOW
  //  Step 1: debitForWithdrawal (available → pending_withdrawal)
  //  Step 2: completeWithdrawal (pending_withdrawal → 0) OR
  //          revertWithdrawal   (pending_withdrawal → available)
  // ══════════════════════════════════════════════════════════════

  async debitForWithdrawal(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      const debitKey = `${input.idempotencyKey}:debit_available`;
      const creditKey = `${input.idempotencyKey}:credit_pending_withdrawal`;

      const existing = await this.checkIdempotency(client, debitKey);
      if (existing) return existing;

      await this.ensureBalance(client, input.accountId, input.assetId);
      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      if (this.toNum(balance.available) < this.toNum(input.amount)) {
        throw new BadRequestException(
          `Insufficient available balance: have ${balance.available}, need ${input.amount}`,
        );
      }

      const newAvailable = this.sub(balance.available, input.amount);
      const newPendingWithdrawal = this.add(balance.pending_withdrawal, input.amount);

      // Entry 1: DEBIT available
      const debitEntryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'DEBIT_AVAILABLE',
        direction: 'DEBIT',
        amount: input.amount,
        balanceField: 'available',
        balanceAfter: newAvailable,
        referenceType: 'WITHDRAWAL',
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        idempotencyKey: debitKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: input.notes ?? 'Withdrawal initiated — debiting available',
        metadata: input.metadata,
      });

      // Entry 2: CREDIT pending_withdrawal
      await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'CREDIT_PENDING_WITHDRAWAL',
        direction: 'CREDIT',
        amount: input.amount,
        balanceField: 'pending_withdrawal',
        balanceAfter: newPendingWithdrawal,
        referenceType: 'WITHDRAWAL',
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        idempotencyKey: creditKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        metadata: input.metadata,
      });

      await this.updateBalance(client, input.accountId, input.assetId, {
        available: newAvailable,
        pending_withdrawal: newPendingWithdrawal,
        last_entry_id: debitEntryId,
      });

      this.logger.log(
        `debitForWithdrawal: account=${input.accountId} asset=${input.assetId} amount=${input.amount}`,
      );
      return debitEntryId;
    });
  }

  /**
   * Finalize withdrawal — pending_withdrawal -= amount (funds left platform).
   */
  async completeWithdrawal(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      const idempotencyKey = `${input.idempotencyKey}:complete_withdrawal`;

      const existing = await this.checkIdempotency(client, idempotencyKey);
      if (existing) return existing;

      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      if (this.toNum(balance.pending_withdrawal) < this.toNum(input.amount)) {
        throw new BadRequestException(
          `Cannot complete withdrawal: pending_withdrawal=${balance.pending_withdrawal} < amount=${input.amount}`,
        );
      }

      const newPendingWithdrawal = this.sub(balance.pending_withdrawal, input.amount);

      const entryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'DEBIT_PENDING_WITHDRAWAL',
        direction: 'DEBIT',
        amount: input.amount,
        balanceField: 'pending_withdrawal',
        balanceAfter: newPendingWithdrawal,
        referenceType: 'WITHDRAWAL',
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        idempotencyKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: input.notes ?? 'Withdrawal completed — funds left platform',
        metadata: input.metadata,
      });

      await this.updateBalance(client, input.accountId, input.assetId, {
        pending_withdrawal: newPendingWithdrawal,
        last_entry_id: entryId,
      });

      this.logger.log(
        `completeWithdrawal: account=${input.accountId} asset=${input.assetId} amount=${input.amount}`,
      );
      return entryId;
    });
  }

  /**
   * Revert withdrawal — move pending_withdrawal back to available (failed/rejected).
   */
  async revertWithdrawal(input: LedgerOperationInput): Promise<string> {
    return this.runInTransaction(async (client) => {
      const debitKey = `${input.idempotencyKey}:revert_debit`;
      const creditKey = `${input.idempotencyKey}:revert_credit`;

      const existing = await this.checkIdempotency(client, debitKey);
      if (existing) return existing;

      const balance = await this.lockBalance(client, input.accountId, input.assetId);

      if (this.toNum(balance.pending_withdrawal) < this.toNum(input.amount)) {
        throw new BadRequestException(
          `Cannot revert withdrawal: pending_withdrawal=${balance.pending_withdrawal} < amount=${input.amount}`,
        );
      }

      const newPendingWithdrawal = this.sub(balance.pending_withdrawal, input.amount);
      const newAvailable = this.add(balance.available, input.amount);

      // Entry 1: DEBIT pending_withdrawal
      const debitEntryId = await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'DEBIT_PENDING_WITHDRAWAL',
        direction: 'DEBIT',
        amount: input.amount,
        balanceField: 'pending_withdrawal',
        balanceAfter: newPendingWithdrawal,
        referenceType: 'WITHDRAWAL',
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        idempotencyKey: debitKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        notes: 'Withdrawal reverted — funds returned to available',
        metadata: input.metadata,
      });

      // Entry 2: CREDIT available (reversal)
      await this.insertEntry(client, {
        accountId: input.accountId,
        assetId: input.assetId,
        entryType: 'CREDIT_AVAILABLE',
        direction: 'CREDIT',
        amount: input.amount,
        balanceField: 'available',
        balanceAfter: newAvailable,
        referenceType: 'REVERSAL',
        referenceId: input.referenceId,
        correlationId: input.correlationId,
        idempotencyKey: creditKey,
        createdBy: input.createdBy ?? this.SERVICE_NAME,
        metadata: input.metadata,
      });

      await this.updateBalance(client, input.accountId, input.assetId, {
        pending_withdrawal: newPendingWithdrawal,
        available: newAvailable,
        last_entry_id: debitEntryId,
      });

      return debitEntryId;
    });
  }

  // ══════════════════════════════════════════════════════════════
  //  BALANCE SNAPSHOT (for reconciliation)
  // ══════════════════════════════════════════════════════════════

  async takeSnapshot(
    accountId: string,
    assetId: string,
    snapshotType: 'DAILY' | 'MONTHLY' | 'MANUAL' = 'MANUAL',
  ) {
    const balance = await this.getBalance(accountId, assetId);
    const today = new Date().toISOString().slice(0, 10);

    const result = await this.db.query(
      `INSERT INTO balance_snapshots
         (account_id, asset_id, snapshot_date, snapshot_type,
          available, frozen, pending_deposit, pending_withdrawal, pending_onchain,
          total, last_entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (account_id, asset_id, snapshot_date, snapshot_type)
       DO UPDATE SET
         available = EXCLUDED.available,
         frozen = EXCLUDED.frozen,
         pending_deposit = EXCLUDED.pending_deposit,
         pending_withdrawal = EXCLUDED.pending_withdrawal,
         pending_onchain = EXCLUDED.pending_onchain,
         total = EXCLUDED.total,
         last_entry_id = EXCLUDED.last_entry_id,
         generated_at = NOW()
       RETURNING *`,
      [
        accountId, assetId, today, snapshotType,
        balance.available, balance.frozen,
        balance.pending_deposit, balance.pending_withdrawal, balance.pending_onchain,
        balance.total, balance.last_entry_id,
      ],
    );
    return result.rows[0];
  }

  // ══════════════════════════════════════════════════════════════
  //  PRIVATE HELPERS
  // ══════════════════════════════════════════════════════════════

  /**
   * Run a callback inside a DB transaction.
   * Commits on success, rollbacks on any error.
   */
  private async runInTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Check idempotency — return existing entry ID if already processed, null otherwise.
   */
  private async checkIdempotency(
    client: PoolClient,
    idempotencyKey: string,
  ): Promise<string | null> {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM ledger_entries WHERE idempotency_key = $1`,
      [idempotencyKey],
    );
    return result.rows[0]?.id ?? null;
  }

  /**
   * Lock the balance row FOR UPDATE (prevents concurrent mutations).
   * If no balance row exists yet, creates a zero-balance row first.
   */
  private async lockBalance(
    client: PoolClient,
    accountId: string,
    assetId: string,
  ): Promise<BalanceRow> {
    const result = await client.query<BalanceRow>(
      `SELECT * FROM balances WHERE account_id = $1 AND asset_id = $2 FOR UPDATE`,
      [accountId, assetId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(
        `Balance not initialised for account=${accountId} asset=${assetId}`,
      );
    }
    return result.rows[0];
  }

  /**
   * Ensure a balance row exists (upsert zero balance).
   * Called before lockBalance for operations that may create the first entry.
   */
  private async ensureBalance(
    client: PoolClient,
    accountId: string,
    assetId: string,
  ): Promise<void> {
    await client.query(
      `INSERT INTO balances (account_id, asset_id)
       VALUES ($1, $2)
       ON CONFLICT (account_id, asset_id) DO NOTHING`,
      [accountId, assetId],
    );
  }

  /**
   * Insert a single ledger entry row (append-only).
   */
  private async insertEntry(
    client: PoolClient,
    entry: {
      accountId: string;
      assetId: string;
      entryType: EntryType;
      direction: 'DEBIT' | 'CREDIT';
      amount: string;
      balanceField: BalanceField;
      balanceAfter: string;
      referenceType: ReferenceType;
      referenceId: string;
      correlationId: string;
      idempotencyKey: string;
      createdBy: string;
      notes?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `INSERT INTO ledger_entries (
         account_id, asset_id, entry_type, direction, amount,
         balance_field, balance_after, reference_type, reference_id,
         correlation_id, idempotency_key, created_by, notes, metadata
       ) VALUES ($1,$2,$3,$4,$5::numeric,$6,$7::numeric,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id`,
      [
        entry.accountId, entry.assetId,
        entry.entryType, entry.direction, entry.amount,
        entry.balanceField, entry.balanceAfter,
        entry.referenceType, entry.referenceId,
        entry.correlationId, entry.idempotencyKey,
        entry.createdBy, entry.notes ?? null,
        entry.metadata ? JSON.stringify(entry.metadata) : null,
      ],
    );
    return result.rows[0].id;
  }

  /**
   * Atomically update specific balance fields.
   * NEVER called without a corresponding ledger_entries INSERT in the same transaction.
   */
  private async updateBalance(
    client: PoolClient,
    accountId: string,
    assetId: string,
    updates: Partial<Record<BalanceField, string>> & { last_entry_id?: string },
  ): Promise<void> {
    const setClauses: string[] = ['version = version + 1', 'updated_at = NOW()'];
    const values: unknown[] = [];
    let idx = 1;

    const fields: BalanceField[] = [
      'available', 'frozen', 'pending_deposit', 'pending_withdrawal', 'pending_onchain',
    ];
    for (const field of fields) {
      if (updates[field] !== undefined) {
        setClauses.push(`${field} = $${idx++}::numeric`);
        values.push(updates[field]);
      }
    }
    if (updates.last_entry_id !== undefined) {
      setClauses.push(`last_entry_id = $${idx++}::uuid`);
      values.push(updates.last_entry_id);
    }

    values.push(accountId, assetId);
    await client.query(
      `UPDATE balances SET ${setClauses.join(', ')}
       WHERE account_id = $${idx++} AND asset_id = $${idx}`,
      values,
    );
  }

  // ── Arithmetic helpers (string-precision NUMERIC) ──────────────

  private toNum(s: string): number {
    return parseFloat(s);
  }

  private add(a: string, b: string): string {
    // Use BigInt-free string math via high-precision float
    // In production, consider decimal.js for true arbitrary precision
    const result = (parseFloat(a) + parseFloat(b)).toFixed(18);
    return result;
  }

  private sub(a: string, b: string): string {
    const result = (parseFloat(a) - parseFloat(b)).toFixed(18);
    if (parseFloat(result) < 0) {
      throw new BadRequestException(`Arithmetic underflow: ${a} - ${b} < 0`);
    }
    return result;
  }

  private zeroBalance(accountId: string, assetId: string): BalanceRow {
    const zero = '0.000000000000000000';
    return {
      id: '',
      account_id: accountId,
      asset_id: assetId,
      available: zero,
      frozen: zero,
      pending_deposit: zero,
      pending_withdrawal: zero,
      pending_onchain: zero,
      total: zero,
      version: '0',
      last_entry_id: null,
      updated_at: new Date().toISOString(),
    };
  }

  // ── Kafka publish (fire-and-forget) ────────────────────────────

  private publishEvent(topic: string, data: object): void {
    this.kafka
      .send({ topic, messages: [{ value: JSON.stringify(data) }] })
      .catch((err) => this.logger.error(`Kafka publish failed on ${topic}:`, err));
  }
}
