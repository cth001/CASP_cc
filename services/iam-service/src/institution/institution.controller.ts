import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { InstitutionService } from './institution.service';
import {
  CreateInstitutionDto,
  UpdateInstitutionStatusDto,
  AddMemberDto,
  UpdateMemberRoleDto,
} from './dto/institution.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('institutions')
@Controller('institutions')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class InstitutionController {
  constructor(private institutionService: InstitutionService) {}

  @Post()
  @Roles('SYSTEM_ADMIN', 'OPS')
  @ApiOperation({ summary: 'Create a new institution' })
  create(@Body() dto: CreateInstitutionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.institutionService.create(dto, actor.sub);
  }

  @Get()
  @Roles('SYSTEM_ADMIN', 'OPS', 'MANAGEMENT', 'AUDITOR')
  @ApiOperation({ summary: 'List institutions' })
  @ApiQuery({ name: 'status', required: false })
  list(@Query('status') status?: string) {
    return this.institutionService.list(status);
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'OPS', 'MANAGEMENT', 'AUDITOR', 'INSTITUTION_ADMIN')
  @ApiOperation({ summary: 'Get institution by ID' })
  findById(@Param('id') id: string) {
    return this.institutionService.findById(id);
  }

  @Put(':id/status')
  @Roles('SYSTEM_ADMIN', 'OPS')
  @ApiOperation({ summary: 'Update institution status (ACTIVE/SUSPENDED/CLOSED)' })
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateInstitutionStatusDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.institutionService.updateStatus(id, dto, actor.sub);
  }

  // ─── Members (Triangle Model) ─────────────────────────────────────────────

  @Get(':id/members')
  @Roles('SYSTEM_ADMIN', 'OPS', 'INSTITUTION_ADMIN')
  @ApiOperation({ summary: 'List institution members (admin/operator/approver)' })
  listMembers(@Param('id') id: string) {
    return this.institutionService.listMembers(id);
  }

  @Post(':id/members')
  @Roles('SYSTEM_ADMIN', 'OPS', 'INSTITUTION_ADMIN')
  @ApiOperation({ summary: 'Add a user to the institution with a triangle role' })
  addMember(
    @Param('id') id: string,
    @Body() dto: AddMemberDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.institutionService.addMember(id, dto, actor.sub);
  }

  @Put(':id/members/:userId/role')
  @Roles('SYSTEM_ADMIN', 'OPS', 'INSTITUTION_ADMIN')
  @ApiOperation({ summary: 'Change a member role within the institution' })
  updateMemberRole(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @Body() dto: UpdateMemberRoleDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.institutionService.updateMemberRole(id, userId, dto, actor.sub);
  }

  @Delete(':id/members/:userId')
  @Roles('SYSTEM_ADMIN', 'OPS', 'INSTITUTION_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Remove a member from the institution' })
  removeMember(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.institutionService.removeMember(id, userId, actor.sub);
  }
}
