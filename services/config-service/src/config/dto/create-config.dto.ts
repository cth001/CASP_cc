import { IsString, IsNotEmpty, IsBoolean, IsOptional, IsIn } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class CreateConfigDto {
  @ApiProperty({ example: 'quote.ttl_seconds' })
  @IsString() @IsNotEmpty()
  configKey: string;

  @ApiProperty({ example: 'QUOTE' })
  @IsString() @IsNotEmpty()
  configGroup: string;

  @ApiProperty({ example: 60 })
  value: unknown;

  @ApiProperty({ enum: ['STRING', 'INTEGER', 'DECIMAL', 'BOOLEAN', 'JSON'] })
  @IsIn(['STRING', 'INTEGER', 'DECIMAL', 'BOOLEAN', 'JSON'])
  valueType: string;

  @ApiProperty({ required: false })
  @IsString() @IsOptional()
  description?: string;

  @ApiProperty({ required: false, default: false })
  @IsBoolean() @IsOptional()
  isHighRisk?: boolean;
}

export class UpdateConfigDto {
  value: unknown;

  @IsString() @IsNotEmpty()
  changeReason: string;

  @IsString() @IsOptional()
  approvalRef?: string;
}
