import { IsUUID, IsString, IsNotEmpty, IsArray, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AssignRoleDto {
  @ApiProperty({ description: 'Target user UUID' })
  @IsUUID()
  userId: string;

  @ApiProperty({ description: 'Role name, e.g. "TRADER"' })
  @IsString()
  @IsNotEmpty()
  roleName: string;
}

export class RevokeRoleDto {
  @ApiProperty()
  @IsUUID()
  userId: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  roleName: string;
}

export class UpdateUserPermissionsDto {
  @ApiProperty({ description: 'User UUID' })
  @IsUUID()
  userId: string;

  @ApiProperty({ description: 'Set canTrade', required: false })
  @IsOptional()
  canTrade?: boolean;

  @ApiProperty({ description: 'Set canWithdraw', required: false })
  @IsOptional()
  canWithdraw?: boolean;

  @ApiProperty({ description: 'Set canOnramp', required: false })
  @IsOptional()
  canOnramp?: boolean;
}

export class CreatePermissionDto {
  @ApiProperty({ example: 'orders:read' })
  @IsString()
  @IsNotEmpty()
  code: string;

  @ApiProperty({ example: 'OMS' })
  @IsString()
  @IsNotEmpty()
  module: string;

  @ApiProperty({ example: 'read' })
  @IsString()
  @IsNotEmpty()
  action: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;
}

export class AssignPermissionToRoleDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  roleName: string;

  @ApiProperty({ type: [String], description: 'Permission codes to assign' })
  @IsArray()
  @IsString({ each: true })
  permissionCodes: string[];
}
