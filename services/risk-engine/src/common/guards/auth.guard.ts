import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FastifyRequest } from 'fastify';
import * as crypto from 'crypto';
import { verifyAccessToken } from '@casp/auth-sdk';

const IS_PUBLIC_KEY = 'isPublic';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest<
      FastifyRequest & { user?: unknown }
    >();

    // ── X-Service-Key (service-to-service) ────────────────────
    const serviceKey = (request.headers as Record<string, string>)['x-service-key'];
    if (serviceKey) {
      const expectedHash = process.env.RISK_ENGINE_API_KEY_HASH ?? '';
      if (!expectedHash) {
        throw new UnauthorizedException('Service key auth not configured');
      }
      const incomingHash = crypto
        .createHash('sha256')
        .update(serviceKey)
        .digest('hex');
      const expectedBuf = Buffer.from(expectedHash, 'hex');
      const incomingBuf = Buffer.from(incomingHash, 'hex');
      if (
        expectedBuf.length !== incomingBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, incomingBuf)
      ) {
        throw new UnauthorizedException('Invalid service key');
      }
      (request as FastifyRequest & { user?: unknown }).user = {
        sub: 'service',
        isServiceCall: true,
      };
      return true;
    }

    // ── Bearer JWT ─────────────────────────────────────────────
    const authHeader = (request.headers as Record<string, string>)['authorization'];
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing authentication');
    }
    const token = authHeader.slice(7);
    try {
      const secret = process.env.JWT_SECRET;
      if (!secret) throw new Error('JWT_SECRET not configured');
      const payload = verifyAccessToken(token, secret);
      (request as FastifyRequest & { user?: unknown }).user = payload;
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }
  }
}
