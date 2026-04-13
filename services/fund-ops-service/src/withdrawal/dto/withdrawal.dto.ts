import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsIn, IsNumberString, IsOptional, MinLength, MaxLength } from 'class-validator';

export type WithdrawalStatus =
  | 'REQUESTED'
  | 'RISK_PENDING'
  | 'RISK_REJECTED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'BROADCASTING'
  | 'BROADCAST'
  | 'CONFIRMING'
  | 'CONFIRMED'
  | 'SETTLING'
  | 'SETTLED'
  | 'FAILED'
  | 'CANCELLED';

export const WITHDRAWAL_TERMINAL: WithdrawalStatus[] = [
  'SETTLED', 'FAILED', 'CANCELLED', 'RISK_REJECTED',
];

export const WITHDRAWAL_CANCELLABLE: WithdrawalStatus[] = [
  'REQUESTED', 'RISK_PENDING', 'PENDING_APPROVAL', 'APPROVED',
];

export interface WithdrawalRow {
  id: string;
  user_id: string;
  institution_id: string | null;
  chain: string;
  asset_symbol: string;
  amount: string;
  to_address: string;
  address_tag: string | null;
  fee_amount: string | null;
  net_amount: string | null;
  tx_hash: string | null;
  fireblocks_tx_id: string | null;
  status: WithdrawalStatus;
  failure_reason: string | null;
  freeze_idempotency_key: string | null;
  debit_idempotency_key: string | null;
  risk_decision_id: string | null;
  approved_by: string | null;
  requested_at: string;
  risk_submitted_at: string | null;
  approved_at: string | null;
  broadcast_at: string | null;
  confirmed_at: string | null;
  settled_at: string | null;
  failed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

// ── Request DTOs ──────────────────────────────────────────────────────────────
export class CreateWithdrawalDto {
  @ApiProperty({ example: 'ETHEREUM' })
  @IsIn(['ETHEREUM', 'BITCOIN', 'TRON', 'POLYGON'])
  chain!: string;

  @ApiProperty({ example: 'USDT' })
  @IsIn(['USDT', 'USDC', 'ETH', 'BTC', 'MATIC', 'TRX'])
  assetSymbol!: string;

  @ApiProperty({ example: '1000.00' })
  @IsNumberString()
  amount!: string;

  @ApiProperty({ example: '0xRecipientAddress' })
  @IsString()
  @MinLength(10)
  @MaxLength(200)
  toAddress!: string;

  @ApiPropertyOptional({ example: '12345678', description: 'Memo tag for XRP/XLM' })
  @IsOptional()
  @IsString()
  addressTag?: string;
}

// ── Kafka payloads consumed by M9 (from M11 Risk Engine) ─────────────────────
export interface RiskApprovedPayload {
  requestId: string;        // withdrawal ID
  requestType: 'WITHDRAWAL';
  userId: string;
  decision: 'APPROVED';
  decisionId: string;
  timestamp: string;
}

export interface RiskRejectedPayload {
  requestId: string;
  requestType: 'WITHDRAWAL';
  userId: string;
  decision: 'REJECTED' | 'MANUAL_REVIEW';
  decisionId: string;
  reason: string;
  timestamp: string;
}

// ── Kafka payloads consumed from M8 (blockchain confirmations) ─────────────
export interface BlockchainTxConfirmedPayload {
  txId: string;
  chain: string;
  txHash: string;
  direction: 'INBOUND' | 'OUTBOUND';
  userId: string | null;
  institutionId: string | null;
  assetSymbol: string;
  amount: string;
  blockNumber: number | null;
  timestamp: string;
}

// ── Kafka payloads published by M9 ───────────────────────────────────────────
export interface WithdrawalRequestedPayload {
  withdrawalId: string;
  userId: string;
  institutionId: string | null;
  chain: string;
  assetSymbol: string;
  amount: string;
  toAddress: string;
  timestamp: string;
}

export interface WithdrawalSettledPayload {
  withdrawalId: string;
  userId: string;
  institutionId: string | null;
  chain: string;
  assetSymbol: string;
  amount: string;
  txHash: string | null;
  settledAt: string;
  timestamp: string;
}
