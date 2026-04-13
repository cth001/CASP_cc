import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Inject,
  Logger,
} from '@nestjs/common';
import { Pool } from 'pg';
import { Producer } from 'kafkajs';
import { KAFKA_TOPICS } from '@casp/shared';
import {
  CreateInstitutionDto,
  UpdateInstitutionStatusDto,
  AddMemberDto,
  UpdateMemberRoleDto,
} from './dto/institution.dto';

interface InstitutionRow {
  id: string;
  name: string;
  legal_name: string;
  registration_no: string;
  country_code: string;
  status: string;
  kyb_status: string;
  created_at: string;
  updated_at: string;
}

/**
 * Institution triangle model:
 * ┌─────────────────────────────────────────────────────────┐
 * │  INSTITUTION_ADMIN     — Account management, add members │
 * │  INSTITUTION_OPERATOR  — Execute trades, initiate funds  │
 * │  INSTITUTION_APPROVER  — Approve withdrawals >threshold  │
 * └─────────────────────────────────────────────────────────┘
 *
 * Business rules:
 * - An institution must have exactly one ADMIN before activation
 * - OPERATOR can initiate withdrawals but APPROVER must countersign for large amounts
 * - A user can only hold one role per institution (enforced by UNIQUE constraint)
 */
@Injectable()
export class InstitutionService {
  private readonly logger = new Logger(InstitutionService.name);

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    @Inject('KAFKA_PRODUCER') private kafka: Producer,
  ) {}

  // ─── CRUD ─────────────────────────────────────────────────────────────────────

  async create(dto: CreateInstitutionDto, createdBy: string): Promise<InstitutionRow> {
    const result = await this.db.query<InstitutionRow>(
      `INSERT INTO institutions (name, legal_name, registration_no, country_code)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [dto.name, dto.legalName, dto.registrationNo, dto.countryCode.toUpperCase()],
    );
    const institution = result.rows[0];

    await this.publishEvent(KAFKA_TOPICS.IAM_USER_CREATED, {
      event: 'INSTITUTION_CREATED',
      institutionId: institution.id,
      name: institution.name,
      createdBy,
      timestamp: new Date().toISOString(),
    });

    this.logger.log(`Institution created: ${institution.id} by ${createdBy}`);
    return institution;
  }

  async findById(id: string): Promise<InstitutionRow> {
    const result = await this.db.query<InstitutionRow>(
      `SELECT * FROM institutions WHERE id = $1`,
      [id],
    );
    if (result.rowCount === 0) throw new NotFoundException(`Institution ${id} not found`);
    return result.rows[0];
  }

  async list(status?: string): Promise<InstitutionRow[]> {
    const query = status
      ? `SELECT * FROM institutions WHERE status = $1 ORDER BY name`
      : `SELECT * FROM institutions ORDER BY name`;
    const params = status ? [status] : [];
    const result = await this.db.query<InstitutionRow>(query, params);
    return result.rows;
  }

  async updateStatus(
    id: string,
    dto: UpdateInstitutionStatusDto,
    updatedBy: string,
  ): Promise<InstitutionRow> {
    const result = await this.db.query<InstitutionRow>(
      `UPDATE institutions SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [dto.status, id],
    );
    if (result.rowCount === 0) throw new NotFoundException(`Institution ${id} not found`);
    this.logger.log(`Institution ${id} status → ${dto.status} by ${updatedBy}`);
    return result.rows[0];
  }

  // ─── Member Management (Triangle Model) ──────────────────────────────────────

  async addMember(institutionId: string, dto: AddMemberDto, addedBy: string) {
    await this.findById(institutionId); // ensure exists

    // Verify user exists and isn't already a member
    const userResult = await this.db.query(
      `SELECT id, status FROM users WHERE id = $1 AND deleted_at IS NULL`,
      [dto.userId],
    );
    if (userResult.rowCount === 0) throw new NotFoundException(`User ${dto.userId} not found`);
    if (userResult.rows[0].status === 'CLOSED') {
      throw new ForbiddenException('Cannot add a closed user to an institution');
    }

    // Enforce triangle: only one role per user per institution (DB unique constraint)
    try {
      const result = await this.db.query(
        `INSERT INTO institution_members (institution_id, user_id, role)
         VALUES ($1, $2, $3)
         RETURNING *`,
        [institutionId, dto.userId, dto.role],
      );

      // Link user to institution in users table
      await this.db.query(
        `UPDATE users SET institution_id = $1, user_type = 'INSTITUTION', updated_at = NOW()
         WHERE id = $2`,
        [institutionId, dto.userId],
      );

      // Assign corresponding institution role in RBAC
      await this.db.query(
        `INSERT INTO user_roles (user_id, role_id, granted_by)
         SELECT $1, r.id, $2 FROM roles r WHERE r.name = $3
         ON CONFLICT (user_id, role_id) DO UPDATE SET revoked_at = NULL, granted_at = NOW()`,
        [dto.userId, addedBy, dto.role],
      );

      this.logger.log(`User ${dto.userId} added to institution ${institutionId} as ${dto.role}`);
      return result.rows[0];
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw new ConflictException(`User ${dto.userId} is already a member of this institution`);
      }
      throw err;
    }
  }

  async updateMemberRole(
    institutionId: string,
    userId: string,
    dto: UpdateMemberRoleDto,
    updatedBy: string,
  ) {
    // Revoke old institution role from RBAC
    const oldMember = await this.db.query(
      `SELECT role FROM institution_members WHERE institution_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
      [institutionId, userId],
    );
    if (oldMember.rowCount === 0) throw new NotFoundException('Member not found');

    const oldRole = oldMember.rows[0].role;
    // Revoke old role in RBAC
    await this.db.query(
      `UPDATE user_roles SET revoked_at = NOW()
       WHERE user_id = $1
         AND role_id = (SELECT id FROM roles WHERE name = $2)
         AND revoked_at IS NULL`,
      [userId, oldRole],
    );

    // Update institution_members
    const result = await this.db.query(
      `UPDATE institution_members SET role = $1, updated_at = NOW()
       WHERE institution_id = $2 AND user_id = $3 AND status = 'ACTIVE'
       RETURNING *`,
      [dto.role, institutionId, userId],
    );

    // Assign new role in RBAC
    await this.db.query(
      `INSERT INTO user_roles (user_id, role_id, granted_by)
       SELECT $1, r.id, $2 FROM roles r WHERE r.name = $3
       ON CONFLICT (user_id, role_id) DO UPDATE SET revoked_at = NULL, granted_at = NOW()`,
      [userId, updatedBy, dto.role],
    );

    this.logger.log(`User ${userId} role in institution ${institutionId} changed from ${oldRole} to ${dto.role}`);
    return result.rows[0];
  }

  async removeMember(institutionId: string, userId: string, removedBy: string) {
    const result = await this.db.query(
      `UPDATE institution_members SET status = 'REMOVED', updated_at = NOW()
       WHERE institution_id = $1 AND user_id = $2 AND status = 'ACTIVE'
       RETURNING role`,
      [institutionId, userId],
    );
    if (result.rowCount === 0) throw new NotFoundException('Member not found');

    const role = result.rows[0].role;
    // Revoke RBAC role
    await this.db.query(
      `UPDATE user_roles SET revoked_at = NOW()
       WHERE user_id = $1
         AND role_id = (SELECT id FROM roles WHERE name = $2)
         AND revoked_at IS NULL`,
      [userId, role],
    );

    this.logger.log(`User ${userId} removed from institution ${institutionId} by ${removedBy}`);
    return { message: 'Member removed' };
  }

  async listMembers(institutionId: string) {
    await this.findById(institutionId);
    const result = await this.db.query(
      `SELECT im.id, im.user_id, im.role, im.status, im.created_at,
              u.email, u.mfa_enabled
       FROM institution_members im
       JOIN users u ON u.id = im.user_id
       WHERE im.institution_id = $1
       ORDER BY im.role, u.email`,
      [institutionId],
    );
    return result.rows;
  }

  private async publishEvent(topic: string, data: object) {
    try {
      await this.kafka.send({ topic, messages: [{ value: JSON.stringify(data) }] });
    } catch (err) {
      this.logger.error(`Kafka publish failed on ${topic}:`, err);
    }
  }
}
