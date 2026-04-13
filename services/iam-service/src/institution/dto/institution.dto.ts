import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsUUID,
  IsIn,
  Length,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateInstitutionDto {
  @ApiProperty({ example: 'Acme Corp' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'Acme Corporation Pte. Ltd.' })
  @IsString()
  @IsNotEmpty()
  legalName: string;

  @ApiProperty({ example: '202312345A' })
  @IsString()
  @IsNotEmpty()
  registrationNo: string;

  @ApiProperty({ example: 'PH', description: 'ISO 3166-1 alpha-2 country code' })
  @IsString()
  @Length(2, 2)
  countryCode: string;
}

export class UpdateInstitutionStatusDto {
  @ApiProperty({ enum: ['ACTIVE', 'SUSPENDED', 'CLOSED'] })
  @IsIn(['ACTIVE', 'SUSPENDED', 'CLOSED'])
  status: string;
}

export class AddMemberDto {
  @ApiProperty({ description: 'User UUID to add as institution member' })
  @IsUUID()
  userId: string;

  @ApiProperty({ enum: ['INSTITUTION_ADMIN', 'INSTITUTION_OPERATOR', 'INSTITUTION_APPROVER'] })
  @IsIn(['INSTITUTION_ADMIN', 'INSTITUTION_OPERATOR', 'INSTITUTION_APPROVER'])
  role: 'INSTITUTION_ADMIN' | 'INSTITUTION_OPERATOR' | 'INSTITUTION_APPROVER';
}

export class UpdateMemberRoleDto {
  @ApiProperty({ enum: ['INSTITUTION_ADMIN', 'INSTITUTION_OPERATOR', 'INSTITUTION_APPROVER'] })
  @IsIn(['INSTITUTION_ADMIN', 'INSTITUTION_OPERATOR', 'INSTITUTION_APPROVER'])
  role: 'INSTITUTION_ADMIN' | 'INSTITUTION_OPERATOR' | 'INSTITUTION_APPROVER';
}
