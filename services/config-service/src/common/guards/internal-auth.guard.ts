import {
  CanActivate, ExecutionContext, Injectable, UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';

/**
 * Validates inter-service API key OR JWT token from IAM Service.
 * Config Service is internal-only; no public client access.
 *
 * Header formats accepted:
 *   Authorization: Bearer <jwt>
 *   X-Service-Key: <api-key>
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();

    // 1. Service-to-service API key
    const serviceKey = request.headers['x-service-key'];
    if (serviceKey) {
      const expectedHash = process.env.CONFIG_SERVICE_API_KEY_HASH;
      if (!expectedHash) throw new UnauthorizedException('Service key not configured');
      const keyHash = crypto.createHash('sha256').update(serviceKey).digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(keyHash), Buffer.from(expectedHash))) {
        throw new UnauthorizedException('Invalid service key');
      }
      // Attach system actor identity
      request.user = { sub: 'system', roles: ['SYSTEM_ADMIN'] };
      return true;
    }

    // 2. JWT (validated upstream by API gateway; trust the decoded claim)
    const authHeader = request.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      // In production, the API gateway has already validated the JWT.
      // Here we decode the payload (no verification needed - already done upstream).
      const token = authHeader.slice(7);
      try {
        const payload = JSON.parse(
          Buffer.from(token.split('.')[1], 'base64url').toString('utf8'),
        );
        request.user = payload;
        return true;
      } catch {
        throw new UnauthorizedException('Invalid token format');
      }
    }

    throw new UnauthorizedException('Authentication required');
  }
}
