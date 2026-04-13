import { Controller, Post, Delete, Body, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { MfaService } from './mfa.service';
import { SetupMfaDto, VerifyMfaSetupDto, DisableMfaDto } from './dto/mfa.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('mfa')
@Controller('mfa')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class MfaController {
  constructor(private mfaService: MfaService) {}

  @Post('setup')
  @ApiOperation({ summary: 'Initiate MFA setup (TOTP or SMS)' })
  async setup(@CurrentUser() user: AuthenticatedUser, @Body() dto: SetupMfaDto) {
    if (dto.method === 'TOTP') {
      return this.mfaService.initiateTotpSetup(user.sub, user.email);
    }
    return this.mfaService.initiateSmsSetup(user.sub, dto);
  }

  @Post('verify-setup')
  @ApiOperation({ summary: 'Verify MFA setup with first OTP code and receive backup codes' })
  async verifySetup(@CurrentUser() user: AuthenticatedUser, @Body() dto: VerifyMfaSetupDto) {
    return this.mfaService.verifySetup(user.sub, dto);
  }

  @Post('regenerate-backup-codes')
  @ApiOperation({ summary: 'Regenerate backup codes (requires current MFA code)' })
  async regenerateBackupCodes(
    @CurrentUser() user: AuthenticatedUser,
    @Body('mfaCode') mfaCode: string,
  ) {
    return this.mfaService.regenerateBackupCodes(user.sub, mfaCode);
  }

  @Delete('disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable MFA (not allowed for enforced/internal accounts)' })
  async disable(@CurrentUser() user: AuthenticatedUser, @Body() dto: DisableMfaDto) {
    return this.mfaService.disable(user.sub, dto.password, dto.mfaCode);
  }
}
