import { IsString, IsOptional, IsUUID, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const CIDR_REGEX = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$|^([0-9a-fA-F:]+)(\/\d{1,3})?$/;

export class CreateIpAllowlistDto {
  @ApiPropertyOptional({ description: 'Specific user UUID — omit to apply to all users with the role' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ description: 'Role name — if provided, applies to all users with this role' })
  @IsOptional()
  @IsString()
  roleName?: string;

  @ApiProperty({ example: '192.168.1.0/24', description: 'CIDR notation' })
  @IsString()
  @Matches(CIDR_REGEX, { message: 'Must be a valid CIDR (e.g. 192.168.1.0/24)' })
  cidr: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}
