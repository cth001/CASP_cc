import { IsEmail, IsString, MinLength, IsOptional, IsIn, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RegisterDto {
  @ApiProperty({ example: 'alice@example.com' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: '+639171234567', description: 'E.164 format' })
  @IsOptional()
  @Matches(/^\+[1-9]\d{6,14}$/, { message: 'Phone must be in E.164 format' })
  phone?: string;

  @ApiProperty({ minLength: 12, description: 'Min 12 chars, must contain upper/lower/digit/symbol' })
  @IsString()
  @MinLength(12)
  @Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[!@#$%^&*]).+$/, {
    message: 'Password must contain uppercase, lowercase, digit, and special character',
  })
  password: string;

  @ApiPropertyOptional({ enum: ['INDIVIDUAL', 'INSTITUTION'], default: 'INDIVIDUAL' })
  @IsOptional()
  @IsIn(['INDIVIDUAL', 'INSTITUTION'])
  userType?: 'INDIVIDUAL' | 'INSTITUTION';
}
