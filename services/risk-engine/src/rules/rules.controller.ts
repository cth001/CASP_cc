import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  ParseBoolPipe,
  Optional,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiSecurity,
  ApiQuery,
} from '@nestjs/swagger';
import { RulesService } from './rules.service';
import { CreateRuleDto, UpdateRuleDto, SetRuleActiveDto, ApproveRuleDto } from './dto/rule.dto';
import { AuthGuard } from '../common/guards/auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';

interface AuthUser {
  sub?: string;
  isServiceCall?: boolean;
}

@ApiTags('rules')
@ApiBearerAuth()
@ApiSecurity('x-service-key')
@UseGuards(AuthGuard)
@Controller('rules')
export class RulesController {
  constructor(private readonly rulesService: RulesService) {}

  // ─── GET /rules ───────────────────────────────────────────────

  @Get()
  @ApiOperation({ summary: 'List all risk rules' })
  @ApiQuery({ name: 'active', required: false, type: Boolean })
  @ApiResponse({ status: 200, description: 'List of risk rules' })
  findAll(@Query('active') @Optional() active?: string) {
    const isActive = active !== undefined ? active === 'true' : undefined;
    return this.rulesService.findAll(isActive);
  }

  // ─── GET /rules/:id ───────────────────────────────────────────

  @Get(':id')
  @ApiOperation({ summary: 'Get a single risk rule by ID' })
  @ApiResponse({ status: 200, description: 'Risk rule' })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.rulesService.findById(id);
  }

  // ─── POST /rules ──────────────────────────────────────────────

  @Post()
  @ApiOperation({
    summary: 'Create a new risk rule (requires approval before activation)',
    description:
      'Creates the rule in pending-approval state. A different admin must call ' +
      'POST /rules/:id/approve to activate it (four-eyes principle).',
  })
  @ApiResponse({ status: 201, description: 'Rule created (pending approval)' })
  @ApiResponse({ status: 400, description: 'Invalid parameters for rule type' })
  create(@Body() dto: CreateRuleDto, @CurrentUser() user: AuthUser) {
    return this.rulesService.create(dto, user.sub ?? 'system');
  }

  // ─── POST /rules/:id/approve ──────────────────────────────────

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Approve a pending rule (four-eyes principle)',
    description:
      'Approver must be a different user from the creator. On approval the rule ' +
      'is set is_active=TRUE and immediately picked up by the engine on next evaluation.',
  })
  @ApiResponse({ status: 200, description: 'Rule approved and activated' })
  @ApiResponse({ status: 400, description: 'Self-approval attempted or invalid state' })
  @ApiResponse({ status: 409, description: 'Rule already approved' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApproveRuleDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.rulesService.approve(id, user.sub ?? 'system', dto.note);
  }

  // ─── PATCH /rules/:id ─────────────────────────────────────────

  @Patch(':id')
  @ApiOperation({
    summary: 'Update a rule',
    description:
      'Updating parameters bumps the version number and clears approval, ' +
      'requiring re-approval before the rule re-activates.',
  })
  @ApiResponse({ status: 200, description: 'Rule updated' })
  @ApiResponse({ status: 400, description: 'Invalid parameters' })
  @ApiResponse({ status: 404, description: 'Rule not found' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRuleDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.rulesService.update(id, dto, user.sub ?? 'system');
  }

  // ─── PATCH /rules/:id/active ──────────────────────────────────

  @Patch(':id/active')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Toggle rule active/inactive without re-approval',
    description:
      'Approved rules can be toggled on/off instantly. Unapproved rules cannot be activated.',
  })
  @ApiResponse({ status: 200, description: 'Rule active state updated' })
  @ApiResponse({ status: 400, description: 'Cannot activate unapproved rule' })
  setActive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetRuleActiveDto,
  ) {
    return this.rulesService.setActive(id, dto.isActive);
  }
}
