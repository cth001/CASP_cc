import { IsString, IsNotEmpty, IsArray, IsOptional, IsDateString } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateApiKeyDto {
  @ApiProperty({ example: 'oms-service', description: 'Identifies which service this key belongs to' })
  @IsString()
  @IsNotEmpty()
  serviceName: string;

  @ApiProperty({
    type: [String],
    example: ['config:read', 'iam:introspect'],
    description: 'Scopes this key is permitted to use',
  })
  @IsArray()
  @IsString({ each: true })
  scopes: string[];

  @ApiPropertyOptional({ description: 'Expiry datetime (ISO 8601). Omit for no expiry.' })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;
}
