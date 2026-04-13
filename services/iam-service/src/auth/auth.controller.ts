import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  UseGuards,
  Delete,
  Query,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiResponse,
} from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto, RefreshTokenDto, LogoutDto } from './dto/login.dto';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('auth')
@Controller('auth')
@UseGuards(JwtAuthGuard)
export class AuthController {
  constructor(private authService: AuthService) {}

  // ─── POST /auth/register ───────────────────────────────────────────────────

  @Post('register')
  @Public()
  @ApiOperation({ summary: 'Register a new user account' })
  @ApiResponse({ status: 201, description: 'User created successfully' })
  @ApiResponse({ status: 409, description: 'Email already registered' })
  async register(
    @Body() dto: RegisterDto,
    @Req() req: { ip?: string; headers?: Record<string, string> },
  ) {
    const ip = this.resolveIp(req);
    return this.authService.register(dto, ip);
  }

  // ─── POST /auth/login ──────────────────────────────────────────────────────

  @Post('login')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate with email/password (+ optional MFA code)' })
  @ApiResponse({ status: 200, description: 'Returns access + refresh tokens, or MFA challenge' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or MFA code' })
  @ApiResponse({ status: 403, description: 'Account locked or MFA not configured' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: { ip?: string; headers?: Record<string, string> },
  ) {
    const ip = this.resolveIp(req);
    return this.authService.login(dto, ip, { userAgent: req.headers?.['user-agent'] });
  }

  // ─── POST /auth/refresh ────────────────────────────────────────────────────

  @Post('refresh')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Exchange a refresh token for a new access + refresh token pair' })
  @ApiResponse({ status: 200, description: 'New token pair issued' })
  @ApiResponse({ status: 401, description: 'Refresh token expired or revoked' })
  async refresh(
    @Body() dto: RefreshTokenDto,
    @Req() req: { ip?: string; headers?: Record<string, string> },
  ) {
    const ip = this.resolveIp(req);
    return this.authService.refresh(dto.refreshToken, ip);
  }

  // ─── DELETE /auth/logout ───────────────────────────────────────────────────

  @Delete('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke current session (or all sessions)' })
  async logout(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: LogoutDto,
  ) {
    await this.authService.logout(user.sub, user.jti, dto.allDevices ?? false);
  }

  // ─── GET /auth/me ──────────────────────────────────────────────────────────

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Return the authenticated user profile from the token' })
  me(@CurrentUser() user: AuthenticatedUser) {
    const { sub, email, userType, roles, permissions, isInternal, canTrade, canWithdraw, canOnramp, mfaVerified } = user;
    return { userId: sub, email, userType, roles, permissions, isInternal, canTrade, canWithdraw, canOnramp, mfaVerified };
  }

  // ─── GET /auth/introspect ──────────────────────────────────────────────────

  @Get('introspect')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check if the current session is still active (for other services)' })
  introspect(
    @CurrentUser() user: AuthenticatedUser,
    @Query('jti') jtiQuery?: string,
  ) {
    const jti = jtiQuery ?? user.jti;
    return this.authService.introspect(jti);
  }

  private resolveIp(req: { ip?: string; headers?: Record<string, string> }): string {
    const forwarded = req.headers?.['x-forwarded-for'];
    if (forwarded) return forwarded.split(',')[0].trim();
    return req.ip ?? '0.0.0.0';
  }
}
