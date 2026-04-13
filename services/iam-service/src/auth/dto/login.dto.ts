import { IsEmail, IsString, IsOptional, Length } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class LoginDto {
  @ApiProperty({ example: 'alice@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty()
  @IsString()
  password: string;

  @ApiPropertyOptional({ description: '6-digit TOTP or SMS code (required if MFA enabled)' })
  @IsOptional()
  @IsString()
  @Length(6, 8)
  mfaCode?: string;
}

export class RefreshTokenDto {
  @ApiProperty({ description: 'Refresh token (opaque, stored in Redis)' })
  @IsString()
  refreshToken: string;
}

export class LogoutDto {
  @ApiPropertyOptional({ description: 'If true, revoke all sessions for this user' })
  @IsOptional()
  allDevices?: boolean;
}
