import {
  IsUUID, IsIn, IsOptional, IsString, IsNumberString, ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateRfqDto {
  @ApiProperty({ description: 'Base asset UUID (asset being bought or sold)' })
  @IsUUID()
  baseAssetId: string;

  @ApiProperty({ description: 'Quote asset UUID (pricing currency, e.g. USDT)' })
  @IsUUID()
  quoteAssetId: string;

  @ApiProperty({ enum: ['BUY', 'SELL'] })
  @IsIn(['BUY', 'SELL'])
  side: 'BUY' | 'SELL';

  @ApiPropertyOptional({ description: 'Amount of base asset (exactly one of base/quote amount required)' })
  @IsOptional()
  @IsNumberString()
  baseAmount?: string;

  @ApiPropertyOptional({ description: 'Amount in quote currency' })
  @IsOptional()
  @IsNumberString()
  quoteAmount?: string;

  @ApiPropertyOptional({ description: 'Sub-account UUID (for institutional users)' })
  @IsOptional()
  @IsUUID()
  accountId?: string;

  @ApiPropertyOptional({ description: 'Optional notes visible to trader' })
  @IsOptional()
  @IsString()
  clientNotes?: string;

  @ApiPropertyOptional({ enum: ['WEB', 'MOBILE', 'TRADER_CONSOLE'] })
  @IsOptional()
  @IsIn(['WEB', 'MOBILE', 'TRADER_CONSOLE'])
  sourceChannel?: string;
}

export class AssignTraderDto {
  @ApiPropertyOptional({ description: 'Trader user UUID — omit to assign to AI agent' })
  @IsOptional()
  @IsUUID()
  traderId?: string;

  @ApiProperty({ enum: ['HUMAN', 'AI', 'HYBRID'], default: 'HUMAN' })
  @IsOptional()
  @IsIn(['HUMAN', 'AI', 'HYBRID'])
  agentType?: 'HUMAN' | 'AI' | 'HYBRID';
}

export class RfqQueryDto {
  @ApiPropertyOptional({ enum: ['PENDING', 'ASSIGNED', 'QUOTED', 'EXPIRED', 'CANCELLED', 'REJECTED_BY_RISK'] })
  @IsOptional()
  @IsIn(['PENDING', 'ASSIGNED', 'QUOTED', 'EXPIRED', 'CANCELLED', 'REJECTED_BY_RISK'])
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  before?: string;
}
