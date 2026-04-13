import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { verifyAccessToken } from '@casp/auth-sdk';

/**
 * Dual-mode auth guard for Ledger Service internal endpoints.
 *
 * Mode 1 — X-Service-Key header: for service-to-service calls (OMS, Transfer, etc.)
 * Mode 2 — Authorization: Bearer <jwt>: for authenticated user requests routed via API Gateway
 *
 * The Ledger Service is NOT directly accessible from the public internet.
 * All calls must come through either:
 *   (a) Authenticated via X-Service-Key (inter-service), or
 *   (b) JWT from IAM (relayed by API Gateway for balance queries)
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: unknown;
    }>();

    // Mode 1: X-Service-Key
    const serviceKey = request.headers['x-service-key'];
    if (serviceKey) {
      const expectedHash = process.env.LEDGER_SERVICE_API_KEY_HASH;
      if (!expectedHash) {
        throw new UnauthorizedException('LEDGER_SERVICE_API_KEY_HASH not configured');
      }
      const incoming = crypto.createHash('sha256').update(serviceKey).digest('hex');
      const expected = Buffer.from(expectedHash, 'hex');
      const incomingBuf = Buffer.from(incoming, 'hex');
      if (expected.length !== incomingBuf.length) {
        throw new UnauthorizedException('Invalid service key');
      }
      if (!crypto.timingSafeEqual(expected, incomingBuf)) {
        throw new UnauthorizedException('Invalid service key');
      }
      return true;
    }

    // Mode 2: Bearer JWT (balance reads for authenticated users)
    const authHeader = request.headers['authorization'];
    if (authHeader?.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      const result = verifyAccessToken(token);
      if (!result.valid || !result.payload) {
        throw new UnauthorizedException(result.error ?? 'Invalid token');
      }
      request.user = { ...result.payload, sessionId: result.payload.jti };
      return true;
    }

    throw new UnauthorizedException('Authentication required (X-Service-Key or Bearer token)');
  }
}
