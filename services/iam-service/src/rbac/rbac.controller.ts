import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { RbacService } from './rbac.service';
import {
  AssignRoleDto,
  RevokeRoleDto,
  UpdateUserPermissionsDto,
  CreatePermissionDto,
  AssignPermissionToRoleDto,
} from './dto/rbac.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/types/jwt-payload.type';

@ApiTags('rbac')
@Controller('rbac')
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class RbacController {
  constructor(private rbacService: RbacService) {}

  // ─── Roles ─────────────────────────────────────────────────────────────────

  @Get('roles')
  @Roles('SYSTEM_ADMIN', 'OPS', 'MANAGEMENT', 'AUDITOR')
  @ApiOperation({ summary: 'List all available roles' })
  listRoles() {
    return this.rbacService.listRoles();
  }

  @Get('users/:userId/roles')
  @Roles('SYSTEM_ADMIN', 'OPS', 'MANAGEMENT', 'AUDITOR')
  @ApiOperation({ summary: "List a user's assigned roles" })
  getUserRoles(@Param('userId') userId: string) {
    return this.rbacService.getUserRoles(userId);
  }

  @Post('assign-role')
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({ summary: 'Assign a role to a user' })
  async assignRole(@Body() dto: AssignRoleDto, @CurrentUser() actor: AuthenticatedUser) {
    await this.rbacService.assignRole(dto, actor.sub);
    return { message: `Role ${dto.roleName} assigned to user ${dto.userId}` };
  }

  @Post('revoke-role')
  @Roles('SYSTEM_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke a role from a user' })
  async revokeRole(@Body() dto: RevokeRoleDto, @CurrentUser() actor: AuthenticatedUser) {
    await this.rbacService.revokeRole(dto, actor.sub);
    return { message: `Role ${dto.roleName} revoked from user ${dto.userId}` };
  }

  // ─── Permission Flags ──────────────────────────────────────────────────────

  @Post('users/permission-flags')
  @Roles('SYSTEM_ADMIN', 'OPS')
  @ApiOperation({ summary: 'Update fine-grained permission flags (canTrade / canWithdraw / canOnramp)' })
  updatePermissionFlags(
    @Body() dto: UpdateUserPermissionsDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.rbacService.updateUserPermissionFlags(dto, actor.sub);
  }

  // ─── Permissions ────────────────────────────────────────────────────────────

  @Get('permissions')
  @Roles('SYSTEM_ADMIN', 'MANAGEMENT', 'AUDITOR')
  @ApiOperation({ summary: 'List all permission definitions' })
  listPermissions() {
    return this.rbacService.listPermissions();
  }

  @Post('permissions')
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({ summary: 'Create a new permission definition' })
  createPermission(@Body() dto: CreatePermissionDto) {
    return this.rbacService.createPermission(dto);
  }

  @Post('roles/assign-permissions')
  @Roles('SYSTEM_ADMIN')
  @ApiOperation({ summary: 'Assign permissions to a role' })
  assignPermissionsToRole(@Body() dto: AssignPermissionToRoleDto) {
    return this.rbacService.assignPermissionsToRole(dto);
  }

  @Get('roles/:roleName/permissions')
  @Roles('SYSTEM_ADMIN', 'MANAGEMENT', 'AUDITOR')
  @ApiOperation({ summary: 'Get all permissions for a role' })
  getRolePermissions(@Param('roleName') roleName: string) {
    return this.rbacService.getRolePermissions(roleName);
  }
}
