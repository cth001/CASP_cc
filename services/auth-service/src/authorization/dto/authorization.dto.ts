import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsUUID, IsString, IsIn, IsOptional, IsInt, Min, Max,
} from 'class-validator';
import { Type } from 'class-transformer';

// ── Create ────────────────────────────────────────────────────

export class CreateAuthorizationDto {
  @ApiProperty({ description: 'ID of the resource being authorized (e.g. quote UUID)' })
  @IsUUID()
  referenceId!: string;

  @ApiPropertyOptional({ enum: ['QUOTE', 'WITHDRAWAL'], default: 'QUOTE' })
  @IsOptional()
  @IsIn(['QUOTE', 'WITHDRAWAL'])
  referenceType?: 'QUOTE' | 'WITHDRAWAL' = 'QUOTE';

  @ApiPropertyOptional({ enum: ['TOTP', 'PIN', 'SMS_OTP'], default: 'TOTP' })
  @IsOptional()
  @IsIn(['TOTP', 'PIN', 'SMS_OTP'])
  authMethod?: 'TOTP' | 'PIN' | 'SMS_OTP' = 'TOTP';

  @ApiPropertyOptional({ default: 300, description: 'TTL in seconds (10–900). Defaults to 300.' })
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(900)
  @Type(() => Number)
  ttlSeconds?: number;
}

// ── Verify ────────────────────────────────────────────────────

export class VerifyAuthorizationDto {
  @ApiProperty({ description: '6-digit TOTP code or PIN' })
  @IsString()
  code!: string;
}

// ── Deny ─────────────────────────────────────────────────────

export class DenyAuthorizationDto {
  @ApiPropertyOptional({ description: 'Optional reason for denial' })
  @IsOptional()
  @IsString()
  reason?: string;
}

// ── List ─────────────────────────────────────────────────────

export class ListAuthorizationsDto {
  @ApiPropertyOptional({ enum: ['PENDING', 'CONFIRMED', 'DENIED', 'EXPIRED'] })
  @IsOptional()
  @IsIn(['PENDING', 'CONFIRMED', 'DENIED', 'EXPIRED'])
  status?: 'PENDING' | 'CONFIRMED' | 'DENIED' | 'EXPIRED';

  @ApiPropertyOptional({ enum: ['QUOTE', 'WITHDRAWAL'] })
  @IsOptional()
  @IsIn(['QUOTE', 'WITHDRAWAL'])
  referenceType?: 'QUOTE' | 'WITHDRAWAL';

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

// ── DB Row ─────────────────────────────────────────────────────

export interface AuthorizationRow {
  id: string;
  reference_id: string;
  reference_type: 'QUOTE' | 'WITHDRAWAL';
  user_id: string;
  institution_id: string | null;
  status: 'PENDING' | 'CONFIRMED' | 'DENIED' | 'EXPIRED';
  auth_method: 'TOTP' | 'PIN' | 'SMS_OTP';
  attempt_count: number;
  max_attempts: number;
  expires_at: string;
  confirmed_at: string | null;
  denied_at: string | null;
  expired_at: string | null;
  denial_reason: string | null;
  created_at: string;
  updated_at: string;
}
