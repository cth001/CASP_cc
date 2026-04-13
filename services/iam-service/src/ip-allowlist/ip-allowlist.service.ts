import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import { CreateIpAllowlistDto } from './dto/ip-allowlist.dto';

@Injectable()
export class IpAllowlistService {
  private readonly logger = new Logger(IpAllowlistService.name);

  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  async create(dto: CreateIpAllowlistDto, createdBy: string) {
    if (!dto.userId && !dto.roleName) {
      throw new BadRequestException('Either userId or roleName must be provided');
    }

    let roleId: string | null = null;
    if (dto.roleName) {
      const role = await this.db.query(
        `SELECT id FROM roles WHERE name = $1`,
        [dto.roleName],
      );
      if (role.rowCount === 0) throw new NotFoundException(`Role ${dto.roleName} not found`);
      roleId = role.rows[0].id;
    }

    const result = await this.db.query(
      `INSERT INTO ip_allowlists (user_id, role_id, cidr, description, created_by)
       VALUES ($1, $2, $3::cidr, $4, $5)
       RETURNING id, user_id, role_id, cidr, description, created_at`,
      [dto.userId ?? null, roleId, dto.cidr, dto.description ?? null, createdBy],
    );

    this.logger.log(`IP allowlist entry created: ${dto.cidr} by ${createdBy}`);
    return result.rows[0];
  }

  async list(userId?: string, roleName?: string) {
    let query = `
      SELECT al.id, al.user_id, al.role_id, r.name as role_name,
             al.cidr, al.description, al.created_at
      FROM ip_allowlists al
      LEFT JOIN roles r ON r.id = al.role_id
      WHERE al.revoked_at IS NULL
    `;
    const params: unknown[] = [];

    if (userId) {
      query += ` AND al.user_id = $${params.length + 1}`;
      params.push(userId);
    }
    if (roleName) {
      query += ` AND r.name = $${params.length + 1}`;
      params.push(roleName);
    }

    query += ` ORDER BY al.created_at DESC`;
    const result = await this.db.query(query, params);
    return result.rows;
  }

  async revoke(id: string, revokedBy: string) {
    const result = await this.db.query(
      `UPDATE ip_allowlists SET revoked_at = NOW()
       WHERE id = $1 AND revoked_at IS NULL
       RETURNING id`,
      [id],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`IP allowlist entry ${id} not found or already revoked`);
    }
    this.logger.log(`IP allowlist entry ${id} revoked by ${revokedBy}`);
    return { message: 'IP allowlist entry revoked' };
  }

  /** Check whether an IP is allowed for a given user (used by IpAllowlistGuard) */
  async isAllowed(userId: string, ipAddress: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1
       FROM ip_allowlists
       WHERE revoked_at IS NULL
         AND (
           user_id = $1
           OR role_id IN (
             SELECT role_id FROM user_roles WHERE user_id = $1 AND revoked_at IS NULL
           )
           OR (user_id IS NULL AND role_id IS NULL)
         )
         AND cidr >> $2::inet
       LIMIT 1`,
      [userId, ipAddress],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
