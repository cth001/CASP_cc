import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { JwtPayload } from './types';

/**
 * Re-usable NestJS JWT strategy for downstream services.
 *
 * Usage in any CASP service:
 *
 * ```ts
 * import { CaspJwtStrategy } from '@casp/auth-sdk';
 *
 * @Module({
 *   imports: [PassportModule],
 *   providers: [CaspJwtStrategy],
 * })
 * export class AppModule {}
 * ```
 *
 * Then use @UseGuards(AuthGuard('jwt')) on controllers.
 */
@Injectable()
export class CaspJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey:
        process.env.JWT_SECRET ?? 'casp-jwt-secret-change-in-production',
      passReqToCallback: true,
    });
  }

  async validate(
    req: { ip?: string; headers?: Record<string, string> },
    payload: JwtPayload,
  ) {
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
