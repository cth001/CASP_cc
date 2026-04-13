import { IsIn, IsString, IsOptional, Length, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SetupMfaDto {
  @ApiProperty({ enum: ['TOTP', 'SMS'] })
  @IsIn(['TOTP', 'SMS'])
  method: 'TOTP' | 'SMS';

  @ApiPropertyOptional({ description: 'Phone number (E.164) — required for SMS method' })
  @IsOptional()
  @Matches(/^\+[1-9]\d{6,14}$/)
  phone?: string;
}

export class VerifyMfaSetupDto {
  @ApiProperty({ description: '6-digit TOTP code from authenticator app' })
  @IsString()
  @Length(6, 6)
  code: string;
}

export class DisableMfaDto {
  @ApiProperty({ description: 'Current password to confirm identity' })
  @IsString()
  password: string;

  @ApiProperty({ description: 'Current MFA code' })
  @IsString()
  @Length(6, 8)
  mfaCode: string;
}
