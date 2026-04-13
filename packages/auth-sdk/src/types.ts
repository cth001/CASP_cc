/**
 * JWT Payload shape — must match exactly what IAM Service issues.
 * Imported by all CASP microservices via @casp/auth-sdk.
 */
export interface JwtPayload {
  sub: string;
  jti: string;
  email: string;
  userType: 'INDIVIDUAL' | 'INSTITUTION';
  institutionId?: string;
  institutionRole?: 'INSTITUTION_ADMIN' | 'INSTITUTION_OPERATOR' | 'INSTITUTION_APPROVER';
  roles: string[];
  permissions: string[];
  isInternal: boolean;
  canTrade: boolean;
  canWithdraw: boolean;
  canOnramp: boolean;
  mfaVerified: boolean;
  iat?: number;
  exp?: number;
}

export interface AuthenticatedRequest {
  user: JwtPayload & { sessionId: string; ipAddress: string };
}
