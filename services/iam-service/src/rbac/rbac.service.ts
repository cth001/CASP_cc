import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import { AssignRoleDto, RevokeRoleDto, UpdateUserPermissionsDto, CreatePermissionDto, AssignPermissionToRoleDto } from './dto/rbac.dto';

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  is_internal: boolean;
  created_at: string;
}

interface PermissionRow {
  id: string;
  code: string;
  module: string;
  action: string;
  description: string | null;
}

@Injectable()
export class RbacService {
  private readonly logger = new Logger(RbacService.name);

  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  // ─── Roles ────────────────────────────────────────────────────────────────────

  async listRoles(): Promise<RoleRow[]> {
    const result = await this.db.query<RoleRow>(
      `SELECT id, name, description, is_internal, created_at FROM roles ORDER BY name`,
    );
    return result.rows;
  }

  async getUserRoles(userId: string) {
    const result = await this.db.query(
      `SELECT r.id, r.name, r.is_internal, ur.granted_at
       FROM roles r
       JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
       ORDER BY r.name`,
      [userId],
    );
    return result.rows;
  }

  async assignRole(dto: AssignRoleDto, grantedBy: string): Promise<void> {
    // Resolve role
    const role = await this.findRoleByName(dto.roleName);

    // Check user exists
    const user = await this.db.query(
      `SELECT id, status FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [dto.userId],
    );
    if (user.rowCount === 0) throw new NotFoundException(`User ${dto.userId} not found`);
    if (user.rows[0].status === 'CLOSED') {
      throw new ForbiddenException('Cannot assign roles to a closed account');
    }

    // Check if already assigned
    const existing = await this.db.query(
      `SELECT id FROM user_roles WHERE user_id = $1 AND role_id = $2 AND revoked_at IS NULL`,
      [dto.userId, role.id],
    );
    if (existing.rowCount! > 0) {
      throw new ConflictException(`User already has role ${dto.roleName}`);
    }

    await this.db.query(
      `INSERT INTO user_roles (user_id, role_id, granted_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, role_id) DO UPDATE
         SET revoked_at = NULL, granted_by = $3, granted_at = NOW()`,
      [dto.userId, role.id, grantedBy],
    );

    this.logger.log(`Role ${dto.roleName} assigned to user ${dto.userId} by ${grantedBy}`);
  }

  async revokeRole(dto: RevokeRoleDto, revokedBy: string): Promise<void> {
    const role = await this.findRoleByName(dto.roleName);

    const result = await this.db.query(
      `UPDATE user_roles SET revoked_at = NOW()
       WHERE user_id = $1 AND role_id = $2 AND revoked_at IS NULL`,
      [dto.userId, role.id],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`User ${dto.userId} does not have role ${dto.roleName}`);
    }

    this.logger.log(`Role ${dto.roleName} revoked from user ${dto.userId} by ${revokedBy}`);
  }

  // ─── Fine-grained Permission Flags ───────────────────────────────────────────

  async updateUserPermissionFlags(dto: UpdateUserPermissionsDto, updatedBy: string) {
    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (dto.canTrade !== undefined) {
      updates.push(`can_trade = $${idx++}`);
      values.push(dto.canTrade);
    }
    if (dto.canWithdraw !== undefined) {
      updates.push(`can_withdraw = $${idx++}`);
      values.push(dto.canWithdraw);
    }
    if (dto.canOnramp !== undefined) {
      updates.push(`can_onramp = $${idx++}`);
      values.push(dto.canOnramp);
    }

    if (updates.length === 0) return { message: 'No changes requested' };

    updates.push(`updated_at = NOW()`);
    values.push(dto.userId);

    await this.db.query(
      `UPDATE users SET ${updates.join(', ')} WHERE id = $${idx} AND deleted_at IS NULL`,
      values,
    );

    this.logger.log(
      `Permission flags updated for user ${dto.userId} by ${updatedBy}: ${updates.join(', ')}`,
    );
    return { message: 'Permission flags updated' };
  }

  // ─── Permissions (admin) ──────────────────────────────────────────────────────

  async listPermissions(): Promise<PermissionRow[]> {
    const result = await this.db.query<PermissionRow>(
      `SELECT id, code, module, action, description FROM permissions ORDER BY module, action`,
    );
    return result.rows;
  }

  async createPermission(dto: CreatePermissionDto): Promise<PermissionRow> {
    const result = await this.db.query<PermissionRow>(
      `INSERT INTO permissions (code, module, action, description)
       VALUES ($1, $2, $3, $4)
       RETURNING id, code, module, action, description`,
      [dto.code, dto.module, dto.action, dto.description ?? null],
    );
    return result.rows[0];
  }

  async assignPermissionsToRole(dto: AssignPermissionToRoleDto) {
    const role = await this.findRoleByName(dto.roleName);

    // Resolve permission IDs
    const perms = await this.db.query<{ id: string; code: string }>(
      `SELECT id, code FROM permissions WHERE code = ANY($1)`,
      [dto.permissionCodes],
    );
    if (perms.rowCount !== dto.permissionCodes.length) {
      const found = perms.rows.map((p) => p.code);
      const missing = dto.permissionCodes.filter((c) => !found.includes(c));
      throw new NotFoundException(`Unknown permission codes: ${missing.join(', ')}`);
    }

    // Batch insert — ignore duplicates
    for (const perm of perms.rows) {
      await this.db.query(
        `INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [role.id, perm.id],
      );
    }

    return { assigned: perms.rows.length };
  }

  async getRolePermissions(roleName: string) {
    const role = await this.findRoleByName(roleName);
    const result = await this.db.query(
      `SELECT p.code, p.module, p.action, p.description
       FROM permissions p
       JOIN role_permissions rp ON rp.permission_id = p.id
       WHERE rp.role_id = $1
       ORDER BY p.module, p.action`,
      [role.id],
    );
    return result.rows;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────────

  private async findRoleByName(name: string): Promise<RoleRow> {
    const result = await this.db.query<RoleRow>(
      `SELECT id, name, description, is_internal, created_at FROM roles WHERE name = $1`,
      [name],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`Role "${name}" not found`);
    }
    return result.rows[0];
  }
}
