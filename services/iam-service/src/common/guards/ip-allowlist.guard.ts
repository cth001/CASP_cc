import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
} from '@nestjs/common';
import { Pool } from 'pg';

/**
 * IP allowlist guard for internal staff.
 * External (non-internal) users are always allowed through.
 * Internal users must connect from a CIDR in ip_allowlists.
 *
 * Uses PostgreSQL's `>> inet` operator for CIDR containment.
 */
@Injectable()
export class IpAllowlistGuard implements CanActivate {
  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    // Non-internal users skip IP check
    if (!user || !user.isInternal) return true;

    const clientIp: string = this.extractIp(request);

    // Check: is clientIp within any allowlisted CIDR for this user or their roles?
    const result = await this.db.query(
      `SELECT 1
       FROM ip_allowlists
       WHERE revoked_at IS NULL
         AND (user_id = $1 OR role_id IN (
               SELECT r.id FROM roles r
               JOIN user_roles ur ON ur.role_id = r.id
               WHERE ur.user_id = $1 AND ur.revoked_at IS NULL
             )
             OR (user_id IS NULL AND role_id IS NULL)  -- global allow
         )
         AND cidr >> $2::inet
       LIMIT 1`,
      [user.sub, clientIp],
    );

    if (result.rowCount === 0) {
      throw new ForbiddenException(
        `Access denied: IP address ${clientIp} is not in the allowlist`,
      );
    }
    return true;
  }

  private extractIp(request: { ip?: string; headers?: Record<string, string> }): string {
    // Respect X-Forwarded-For from trusted reverse proxy
    const forwarded = request.headers?.['x-forwarded-for'];
    if (forwarded) {
      return forwarded.split(',')[0].trim();
    }
    return request.ip ?? '0.0.0.0';
  }
}
