export type DepositStatus =
  | 'DETECTED'
  | 'PENDING_CONFIRMATION'
  | 'CONFIRMED'
  | 'CREDITING'
  | 'CREDITED'
  | 'FAILED'
  | 'DUPLICATE';

export const DEPOSIT_TERMINAL: DepositStatus[] = ['CREDITED', 'FAILED', 'DUPLICATE'];

export interface DepositRow {
  id: string;
  user_id: string;
  institution_id: string | null;
  chain: string;
  asset_symbol: string;
  amount: string;
  from_address: string | null;
  to_address: string;
  tx_hash: string;
  block_number: number | null;
  deposit_address_id: string | null;
  blockchain_tx_id: string | null;
  confirmation_count: number;
  required_confirmations: number;
  status: DepositStatus;
  failure_reason: string | null;
  ledger_idempotency_key: string | null;
  detected_at: string | null;
  confirmed_at: string | null;
  credited_at: string | null;
  failed_at: string | null;
  created_at: string;
  updated_at: string;
}

// ── Kafka payloads consumed by M9 ─────────────────────────────────────────────

export interface BlockchainTxDetectedPayload {
  txId: string;
  chain: string;
  txHash: string;
  fromAddress: string | null;
  toAddress: string;
  assetSymbol: string;
  amount: string;
  direction: 'INBOUND' | 'OUTBOUND';
  userId: string | null;
  institutionId: string | null;
  depositAddressId: string | null;
  blockNumber: number | null;
  confirmationCount: number;
  requiredConfirmations: number;
  timestamp: string;
}

export interface BlockchainTxConfirmedPayload {
  txId: string;
  chain: string;
  txHash: string;
  fromAddress: string | null;
  toAddress: string;
  assetSymbol: string;
  amount: string;
  direction: 'INBOUND' | 'OUTBOUND';
  userId: string | null;
  institutionId: string | null;
  depositAddressId: string | null;
  blockNumber: number | null;
  timestamp: string;
}

// ── Kafka payloads published by M9 ───────────────────────────────────────────

export interface DepositCreditedPayload {
  depositId: string;
  userId: string;
  institutionId: string | null;
  chain: string;
  assetSymbol: string;
  amount: string;
  txHash: string;
  creditedAt: string;
  timestamp: string;
}
