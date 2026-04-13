import {
  Injectable, CanActivate, ExecutionContext, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { verifyAccessToken } from '@casp/auth-sdk';
import * as crypto from 'crypto';

/**
 * Dual-mode auth guard for RFQ Service:
 * - @Public() routes: no auth required (none in this service, but pattern kept)
 * - X-Service-Key: inter-service calls (OMS, Auth Service consuming quotes)
 * - Authorization: Bearer <jwt>: customer & trader calls via API Gateway
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: unknown;
    }>();

    // Mode 1: X-Service-Key (inter-service)
    const serviceKey = req.headers['x-service-key'];
    if (serviceKey) {
      const expectedHash = process.env.RFQ_SERVICE_API_KEY_HASH;
      if (!expectedHash) throw new UnauthorizedException('RFQ_SERVICE_API_KEY_HASH not configured');
      const incoming = Buffer.from(
        crypto.createHash('sha256').update(serviceKey).digest('hex'), 'hex',
      );
      const expected = Buffer.from(expectedHash, 'hex');
      if (incoming.length !== expected.length || !crypto.timingSafeEqual(incoming, expected)) {
        throw new UnauthorizedException('Invalid service key');
      }
      req.user = { isServiceCall: true };
      return true;
    }

    // Mode 2: Bearer JWT (customer/trader via API Gateway)
    const authHeader = req.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      const result = verifyAccessToken(authHeader.slice(7));
      if (!result.valid || !result.payload) {
        throw new UnauthorizedException(result.error ?? 'Invalid token');
      }
      req.user = { ...result.payload, sessionId: result.payload.jti };
      return true;
    }

    throw new UnauthorizedException('Authentication required');
  }
}
