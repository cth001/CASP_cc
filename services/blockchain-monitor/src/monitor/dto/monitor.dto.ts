// ── DB row ─────────────────────────────────────────────────────────────────────
export type TxDetectionStatus = 'DETECTED' | 'CONFIRMING' | 'CONFIRMED' | 'ORPHANED';

export interface DetectedTxRow {
  id: string;
  chain: string;
  tx_hash: string;
  block_number: number | null;
  block_hash: string | null;
  from_address: string | null;
  to_address: string;
  asset_symbol: string;
  asset_contract: string | null;
  amount: string;
  raw_amount: string | null;
  confirmation_count: number;
  required_confirmations: number;
  direction: 'INBOUND' | 'OUTBOUND';
  status: TxDetectionStatus;
  user_id: string | null;
  institution_id: string | null;
  deposit_address_id: string | null;
  detected_at: string;
  confirmed_at: string | null;
  orphaned_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChainConfigRow {
  chain: string;
  required_confirmations: number;
  polling_interval_ms: number;
  is_active: boolean;
  rpc_url: string | null;
  native_asset_symbol: string | null;
  decimals: number;
}

// ── Kafka event payloads published by M8 ──────────────────────────────────────

export interface BlockchainTxDetectedPayload {
  txId: string;           // detected_transactions.id
  chain: string;
  txHash: string;
  fromAddress: string | null;
  toAddress: string;
  assetSymbol: string;
  amount: string;
  direction: 'INBOUND' | 'OUTBOUND';
  userId: string | null;
  institutionId: string | null;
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

// ── Simulated blockchain transaction (for RPC client stub) ────────────────────
export interface SimulatedChainTx {
  chain: string;
  txHash: string;
  fromAddress: string;
  toAddress: string;
  assetSymbol: string;
  amount: string;
  blockNumber: number;
  confirmationCount: number;
  direction: 'INBOUND' | 'OUTBOUND';
}
