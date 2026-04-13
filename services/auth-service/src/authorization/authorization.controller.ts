import {
  Controller, Post, Get, Delete, Body, Param, Query,
  HttpCode, HttpStatus, ParseUUIDPipe, Req,
} from '@nestjs/common';
import {
  ApiTags, ApiOperation, ApiBearerAuth, ApiResponse, ApiParam,
} from '@nestjs/swagger';
import { AuthorizationService } from './authorization.service';
import {
  CreateAuthorizationDto, VerifyAuthorizationDto, DenyAuthorizationDto,
  ListAuthorizationsDto, AuthorizationRow,
} from './dto/authorization.dto';

interface RequestWithUser {
  user: {
    sub?: string;
    userId?: string;
    institution_id?: string | null;
    institutionId?: string | null;
  };
}

function extractUserId(req: RequestWithUser): string {
  return (req.user.sub ?? req.user.userId)!;
}

function extractInstitutionId(req: RequestWithUser): string | null {
  return req.user.institution_id ?? req.user.institutionId ?? null;
}

@ApiTags('Authorizations')
@ApiBearerAuth()
@Controller('authorizations')
export class AuthorizationController {
  constructor(private readonly authorizationService: AuthorizationService) {}

  // ── POST /authorizations ─────────────────────────────────────────────────

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create authorization request',
    description:
      'Creates a PENDING authorization for a given reference (e.g. a quote). ' +
      'Idempotent: if a PENDING authorization already exists for the same referenceId, ' +
      'the existing one is returned (HTTP 201). CONFIRMED references return 409.',
  })
  @ApiResponse({ status: 201, description: 'Authorization created or existing PENDING returned' })
  @ApiResponse({ status: 409, description: 'Reference already has a CONFIRMED authorization' })
  async createAuthorization(
    @Body() dto: CreateAuthorizationDto,
    @Req() req: RequestWithUser,
  ): Promise<AuthorizationRow> {
    return this.authorizationService.createAuthorization(
      dto,
      extractUserId(req),
      extractInstitutionId(req),
    );
  }

  // ── POST /authorizations/:id/verify ──────────────────────────────────────

  @Post(':id/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Submit MFA code to confirm authorization',
    description:
      'Verifies the submitted TOTP/PIN code via IAM. On success the authorization ' +
      'transitions to CONFIRMED and AUTHORIZATION_CONFIRMED is published to Kafka. ' +
      'On failure the attempt_count is incremented; reaching max_attempts auto-DENIES.',
  })
  @ApiParam({ name: 'id', description: 'Authorization UUID' })
  @ApiResponse({ status: 200, description: 'Authorization confirmed' })
  @ApiResponse({ status: 401, description: 'Invalid code or max attempts reached' })
  @ApiResponse({ status: 403, description: 'Not your authorization' })
  @ApiResponse({ status: 409, description: 'Authorization is not PENDING' })
  @ApiResponse({ status: 503, description: 'IAM service unavailable' })
  async verifyAuthorization(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: VerifyAuthorizationDto,
    @Req() req: RequestWithUser,
  ): Promise<AuthorizationRow> {
    return this.authorizationService.verifyAuthorization(id, dto, extractUserId(req));
  }

  // ── DELETE /authorizations/:id ────────────────────────────────────────────

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Deny (cancel) a pending authorization',
    description:
      'Explicitly denies a PENDING authorization. Publishes AUTHORIZATION_DENIED to Kafka. ' +
      'Only the authorization owner can deny.',
  })
  @ApiParam({ name: 'id', description: 'Authorization UUID' })
  @ApiResponse({ status: 204, description: 'Authorization denied' })
  @ApiResponse({ status: 409, description: 'Authorization is not PENDING' })
  async denyAuthorization(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DenyAuthorizationDto,
    @Req() req: RequestWithUser,
  ): Promise<void> {
    return this.authorizationService.denyAuthorization(id, extractUserId(req), dto);
  }

  // ── GET /authorizations/:id ───────────────────────────────────────────────

  @Get(':id')
  @ApiOperation({ summary: 'Get authorization by ID' })
  @ApiParam({ name: 'id', description: 'Authorization UUID' })
  @ApiResponse({ status: 200, description: 'Authorization found' })
  @ApiResponse({ status: 403, description: 'Not your authorization' })
  @ApiResponse({ status: 404, description: 'Not found' })
  async getAuthorization(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: RequestWithUser,
  ): Promise<AuthorizationRow> {
    return this.authorizationService.getAuthorization(id, extractUserId(req));
  }

  // ── GET /authorizations ───────────────────────────────────────────────────

  @Get()
  @ApiOperation({ summary: 'List your authorization requests' })
  @ApiResponse({ status: 200, description: 'List of authorizations' })
  async listAuthorizations(
    @Query() filters: ListAuthorizationsDto,
    @Req() req: RequestWithUser,
  ): Promise<AuthorizationRow[]> {
    return this.authorizationService.listAuthorizations(extractUserId(req), filters);
  }
}
