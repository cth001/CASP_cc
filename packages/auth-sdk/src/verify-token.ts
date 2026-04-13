import * as jwt from 'jsonwebtoken';
import { JwtPayload } from './types';

export interface VerifyResult {
  valid: boolean;
  payload?: JwtPayload;
  error?: string;
}

/**
 * Stateless JWT verification for use in downstream services.
 *
 * This does NOT check session revocation — for high-stakes operations
 * (trading, withdrawals), services should additionally call:
 *   GET /auth/introspect?jti=<jti>  on the IAM service.
 */
export function verifyAccessToken(
  token: string,
  secret: string = process.env.JWT_SECRET ?? 'casp-jwt-secret-change-in-production',
): VerifyResult {
  try {
    const payload = jwt.verify(token, secret, {
      issuer: 'casp-iam',
      audience: 'casp-platform',
    }) as JwtPayload;

    if (!payload.sub || !payload.jti) {
      return { valid: false, error: 'Malformed token payload' };
    }

    return { valid: true, payload };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Token verification failed';
    return { valid: false, error: message };
  }
}

/**
 * Extract token from Authorization header (Bearer scheme).
 * Returns null if the header is missing or not Bearer.
 */
export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1];
}
