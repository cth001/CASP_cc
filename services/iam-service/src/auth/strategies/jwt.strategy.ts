import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { JwtPayload, AuthenticatedUser } from '../../common/types/jwt-payload.type';

/**
 * Validates JWT access tokens.
 * The token jti is NOT verified against Redis here for performance —
 * session revocation is handled by a dedicated /auth/introspect endpoint
 * and relied upon by stateful operations (trade, withdrawal).
 */
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET ?? 'casp-jwt-secret-change-in-production',
      passReqToCallback: true,
    });
  }

  async validate(
    req: { ip?: string; headers?: Record<string, string> },
    payload: JwtPayload,
  ): Promise<AuthenticatedUser> {
    if (!payload.sub || !payload.jti) {
      throw new UnauthorizedException('Malformed token');
    }
    const clientIp =
      (req.headers?.['x-forwarded-for'] ?? '').split(',')[0].trim() ||
      req.ip ||
      '0.0.0.0';

    return {
      ...payload,
      sessionId: payload.jti,
      ipAddress: clientIp,
    };
  }
}
