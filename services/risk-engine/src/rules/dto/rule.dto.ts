import {
  IsString,
  IsEnum,
  IsObject,
  IsOptional,
  IsBoolean,
  MinLength,
  MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export type RuleType =
  | 'VELOCITY_TRADE'
  | 'VELOCITY_WITHDRAWAL'
  | 'AMOUNT_LIMIT_TRADE'
  | 'AMOUNT_LIMIT_WITHDRAWAL'
  | 'DAILY_LIMIT_TRADE'
  | 'DAILY_LIMIT_WITHDRAWAL'
  | 'ASSET_RESTRICTION'
  | 'KYB_LEVEL_REQUIRED';

export type RuleAction = 'REJECT' | 'MANUAL_REVIEW';
export type RuleScope = 'GLOBAL' | 'ASSET_PAIR' | 'INSTITUTION';

export class CreateRuleDto {
  @ApiProperty({ description: 'Human-readable rule name', example: 'Max 10 trades per hour' })
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional({ description: 'Optional description for audit trail' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiProperty({ enum: ['VELOCITY_TRADE','VELOCITY_WITHDRAWAL','AMOUNT_LIMIT_TRADE','AMOUNT_LIMIT_WITHDRAWAL','DAILY_LIMIT_TRADE','DAILY_LIMIT_WITHDRAWAL','ASSET_RESTRICTION','KYB_LEVEL_REQUIRED'] })
  @IsEnum(['VELOCITY_TRADE','VELOCITY_WITHDRAWAL','AMOUNT_LIMIT_TRADE','AMOUNT_LIMIT_WITHDRAWAL','DAILY_LIMIT_TRADE','DAILY_LIMIT_WITHDRAWAL','ASSET_RESTRICTION','KYB_LEVEL_REQUIRED'])
  ruleType: RuleType;

  @ApiProperty({
    description: 'Rule parameters — shape depends on ruleType',
    example: { maxCount: 10, windowSeconds: 3600 },
  })
  @IsObject()
  parameters: Record<string, unknown>;

  @ApiPropertyOptional({ enum: ['GLOBAL','ASSET_PAIR','INSTITUTION'], default: 'GLOBAL' })
  @IsOptional()
  @IsEnum(['GLOBAL', 'ASSET_PAIR', 'INSTITUTION'])
  scope?: RuleScope;

  @ApiPropertyOptional({
    description: 'Required when scope=ASSET_PAIR ("BTC/USDT") or scope=INSTITUTION (institution UUID)',
  })
  @IsOptional()
  @IsString()
  scopeTarget?: string;

  @ApiPropertyOptional({ enum: ['REJECT','MANUAL_REVIEW'], default: 'REJECT' })
  @IsOptional()
  @IsEnum(['REJECT', 'MANUAL_REVIEW'])
  action?: RuleAction;
}

export class UpdateRuleDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  parameters?: Record<string, unknown>;

  @ApiPropertyOptional({ enum: ['REJECT','MANUAL_REVIEW'] })
  @IsOptional()
  @IsEnum(['REJECT', 'MANUAL_REVIEW'])
  action?: RuleAction;
}

export class SetRuleActiveDto {
  @ApiProperty()
  @IsBoolean()
  isActive: boolean;
}

export class ApproveRuleDto {
  @ApiPropertyOptional({ description: 'Optional approval note' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
