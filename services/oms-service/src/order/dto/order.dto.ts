import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsIn, IsInt, Min, Max, IsUUID } from 'class-validator';
import { Type } from 'class-transformer';

// ── Order status type ──────────────────────────────────────────
export type OrderStatus =
  | 'AUTHORIZED'
  | 'FREEZING'
  | 'FROZEN'
  | 'SUBMITTING'
  | 'SUBMITTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'SETTLING'
  | 'SETTLED'
  | 'FAILED'
  | 'CANCELLED';

export const TERMINAL_STATUSES: OrderStatus[] = ['SETTLED', 'FAILED', 'CANCELLED'];
export const CANCELLABLE_STATUSES: OrderStatus[] = ['AUTHORIZED', 'FROZEN'];

// ── DB Row ─────────────────────────────────────────────────────
export interface OrderRow {
  id: string;
  quote_id: string;
  authorization_id: string;
  user_id: string;
  institution_id: string | null;
  base_asset_symbol: string;
  quote_asset_symbol: string;
  side: 'BUY' | 'SELL';
  base_amount: string;
  quote_amount: string;
  fee_amount: string;
  net_amount: string;
  filled_base_amount: string;
  filled_quote_amount: string;
  status: OrderStatus;
  freeze_idempotency_key: string | null;
  settle_idempotency_key: string | null;
  lp_order_id: string | null;
  lp_name: string | null;
  failure_reason: string | null;
  failed_at: string | null;
  authorized_at: string | null;
  frozen_at: string | null;
  submitted_at: string | null;
  filled_at: string | null;
  settled_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

// ── List query ────────────────────────────────────────────────
export class ListOrdersDto {
  @ApiPropertyOptional({ enum: ['AUTHORIZED','FREEZING','FROZEN','SUBMITTING','SUBMITTED','PARTIALLY_FILLED','FILLED','SETTLING','SETTLED','FAILED','CANCELLED'] })
  @IsOptional()
  @IsIn(['AUTHORIZED','FREEZING','FROZEN','SUBMITTING','SUBMITTED','PARTIALLY_FILLED','FILLED','SETTLING','SETTLED','FAILED','CANCELLED'])
  status?: OrderStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  quoteId?: string;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  limit?: number = 20;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Type(() => Number)
  offset?: number = 0;
}

// ── Kafka event payloads consumed by OMS ──────────────────────
export interface AuthorizationConfirmedPayload {
  authorizationId: string;
  referenceId: string;       // quoteId
  referenceType: string;
  userId: string;
  institutionId: string | null;
  confirmedAt: string;
  timestamp: string;
}

export interface ExecutionFilledPayload {
  orderId: string;           // OMS order ID (populated by M15 after ORDER_CREATED)
  lpOrderId: string;
  lpName: string;
  filledBaseAmount: string;
  filledQuoteAmount: string;
  isComplete: boolean;       // true = fully filled
  timestamp: string;
}

export interface ExecutionFailedPayload {
  orderId: string;
  lpOrderId?: string;
  reason: string;
  timestamp: string;
}
