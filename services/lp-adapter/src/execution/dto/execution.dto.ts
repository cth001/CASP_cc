// ── DB row ─────────────────────────────────────────────────────────────────────
export type LpExecutionStatus =
  | 'PENDING'
  | 'SUBMITTED_TO_LP'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'FAILED';

export interface LpExecutionRow {
  id: string;
  order_id: string;
  user_id: string;
  institution_id: string | null;
  lp_name: string;
  lp_order_id: string | null;
  side: 'BUY' | 'SELL';
  base_asset_symbol: string;
  quote_asset_symbol: string;
  target_base_amount: string;
  target_quote_amount: string;
  filled_base_amount: string;
  filled_quote_amount: string;
  fill_count: number;
  status: LpExecutionStatus;
  failure_reason: string | null;
  submitted_to_lp_at: string | null;
  first_fill_at: string | null;
  fully_filled_at: string | null;
  failed_at: string | null;
  created_at: string;
  updated_at: string;
}

// ── Kafka payload consumed from M14 OMS ────────────────────────────────────────
export interface ExecutionSubmittedPayload {
  orderId: string;
  userId: string;
  institutionId: string | null;
  side: 'BUY' | 'SELL';
  baseAssetSymbol: string;
  quoteAssetSymbol: string;
  baseAmount: string;
  quoteAmount: string;
  timestamp: string;
}

// ── Kafka payloads published back to M14 OMS ───────────────────────────────────
export interface ExecutionFilledPayload {
  orderId: string;
  lpOrderId: string;
  lpName: string;
  filledBaseAmount: string;
  filledQuoteAmount: string;
  isComplete: boolean;
  timestamp: string;
}

export interface ExecutionFailedPayload {
  orderId: string;
  lpOrderId?: string;
  reason: string;
  timestamp: string;
}
