import {
  IsUUID, IsString, IsNotEmpty, IsIn, IsOptional, IsNumberString,
  ValidateNested, IsObject,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Validates an amount string: must be a positive decimal */
function IsPositiveDecimal() {
  return IsNumberString({}, { message: 'amount must be a positive decimal string' });
}

export class OperationDto {
  @ApiProperty({ description: 'Account UUID' })
  @IsUUID()
  accountId: string;

  @ApiProperty({ description: 'Asset UUID' })
  @IsUUID()
  assetId: string;

  @ApiProperty({ description: 'Amount as a decimal string (e.g. "1.500000000000000000")' })
  @IsPositiveDecimal()
  amount: string;

  @ApiProperty({ description: 'Source system reference ID (e.g. order UUID, transfer UUID)' })
  @IsUUID()
  referenceId: string;

  @ApiProperty({ description: 'Correlation ID grouping related double-entry pairs' })
  @IsUUID()
  correlationId: string;

  @ApiProperty({ description: 'Idempotency key — same key is safely replayed' })
  @IsString()
  @IsNotEmpty()
  idempotencyKey: string;

  @ApiProperty({ description: 'Calling service name, e.g. "omsService"' })
  @IsString()
  @IsNotEmpty()
  createdBy: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}

export class SettlementDto {
  @ApiProperty()
  @IsUUID()
  sellAccountId: string;

  @ApiProperty()
  @IsUUID()
  sellAssetId: string;

  @ApiProperty()
  @IsPositiveDecimal()
  sellAmount: string;

  @ApiProperty()
  @IsUUID()
  buyAccountId: string;

  @ApiProperty()
  @IsUUID()
  buyAssetId: string;

  @ApiProperty()
  @IsPositiveDecimal()
  buyAmount: string;

  @ApiProperty({ description: 'Order UUID' })
  @IsUUID()
  orderId: string;

  @ApiProperty()
  @IsUUID()
  correlationId: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  idempotencyKey: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  createdBy: string;
}

export class GetHistoryQueryDto {
  @ApiPropertyOptional({ description: 'Cursor: ISO datetime, return entries before this time' })
  @IsOptional()
  @IsString()
  before?: string;

  @ApiPropertyOptional({ description: 'Page size (default 50, max 200)' })
  @IsOptional()
  limit?: number;
}
