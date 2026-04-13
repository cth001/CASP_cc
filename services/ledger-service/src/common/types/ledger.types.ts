/**
 * All types used internally by the Ledger Service.
 *
 * ⚠️  DESIGN INVARIANTS (must never be violated):
 *  1. Every operation produces ≥2 ledger_entries that net to zero (double-entry)
 *  2. balances.available is NEVER negative (enforced by CHECK constraint + app logic)
 *  3. ledger_entries is APPEND-ONLY — no UPDATE/DELETE (enforced by PostgreSQL Rules)
 *  4. Every mutation carries an idempotency_key — duplicate calls are silently ignored
 *  5. balances is ONLY updated inside the same DB transaction as ledger_entries
 */

export type BalanceField =
  | 'available'
  | 'frozen'
  | 'pending_deposit'
  | 'pending_withdrawal'
  | 'pending_onchain';

export type EntryType =
  | 'FREEZE'           // available → frozen          (trade authorized)
  | 'RELEASE_FREEZE'   // frozen → available          (trade cancelled)
  | 'SETTLEMENT_DEBIT' // frozen → 0                  (trade settled, sold asset)
  | 'SETTLEMENT_CREDIT'// 0 → available               (trade settled, bought asset)
  | 'CREDIT_AVAILABLE' // 0 → available               (deposit confirmed / fee reversal)
  | 'DEBIT_AVAILABLE'  // available → 0               (fee, manual debit with approval)
  | 'CREDIT_PENDING_DEPOSIT'   // 0 → pending_deposit  (onchain detected)
  | 'DEBIT_PENDING_DEPOSIT'    // pending_deposit → 0  (confirmed → available)
  | 'CREDIT_PENDING_WITHDRAWAL'// 0 → pending_withdrawal (withdrawal initiated)
  | 'DEBIT_PENDING_WITHDRAWAL' // pending_withdrawal → 0 (withdrawal completed/failed)
  | 'CREDIT_PENDING_ONCHAIN'   // 0 → pending_onchain  (custody broadcast)
  | 'DEBIT_PENDING_ONCHAIN';   // pending_onchain → 0  (onchain confirmed)

export type ReferenceType =
  | 'TRADE'
  | 'DEPOSIT'
  | 'WITHDRAWAL'
  | 'SETTLEMENT'
  | 'FEE'
  | 'REVERSAL'
  | 'ADJUSTMENT';

export interface BalanceRow {
  id: string;
  account_id: string;
  asset_id: string;
  available: string;       // NUMERIC comes as string from pg
  frozen: string;
  pending_deposit: string;
  pending_withdrawal: string;
  pending_onchain: string;
  total: string;
  version: string;
  last_entry_id: string | null;
  updated_at: string;
}

export interface LedgerEntryRow {
  id: string;
  account_id: string;
  asset_id: string;
  entry_type: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: string;
  balance_field: BalanceField;
  balance_after: string;
  reference_type: string;
  reference_id: string;
  correlation_id: string;
  idempotency_key: string;
  sequence_no: string;
  notes: string | null;
  metadata: Record<string, unknown> | null;
  created_by: string;
  created_at: string;
}

/**
 * Input for any ledger mutation operation.
 */
export interface LedgerOperationInput {
  accountId: string;
  assetId: string;
  amount: string;            // Always a string to preserve decimal precision
  referenceType: ReferenceType;
  referenceId: string;
  correlationId: string;
  idempotencyKey: string;
  createdBy: string;         // e.g. 'omsService', 'transferService'
  notes?: string;
  metadata?: Record<string, unknown>;
}

export interface SettlementInput {
  /** Account that sold / has frozen funds debited */
  sellAccountId: string;
  sellAssetId: string;
  sellAmount: string;
  /** Account that bought / receives credit */
  buyAccountId: string;
  buyAssetId: string;
  buyAmount: string;
  orderId: string;
  correlationId: string;
  idempotencyKey: string;
  createdBy: string;
}
