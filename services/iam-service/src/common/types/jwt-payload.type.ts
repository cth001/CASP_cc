/**
 * Shape of the JWT access token payload issued by IAM Service.
 * This is also the interface consumed by @casp/auth-sdk in all other services.
 */
export interface JwtPayload {
  /** Subject — user UUID */
  sub: string;
  /** Unique token ID (stored in sessions table) */
  jti: string;
  email: string;
  userType: 'INDIVIDUAL' | 'INSTITUTION';
  /** Institution UUID — present only for INSTITUTION users */
  institutionId?: string;
  /** Institution role — present only for institution members */
  institutionRole?: 'INSTITUTION_ADMIN' | 'INSTITUTION_OPERATOR' | 'INSTITUTION_APPROVER';
  /** Role names, e.g. ['TRADER', 'SENIOR_TRADER'] */
  roles: string[];
  /** Permission codes, e.g. ['orders:read', 'withdrawals:approve'] */
  permissions: string[];
  /** True if the user holds any internal-staff role */
  isInternal: boolean;
  /** Fine-grained feature flags */
  canTrade: boolean;
  canWithdraw: boolean;
  canOnramp: boolean;
  /** Whether MFA step has been completed in this session */
  mfaVerified: boolean;
  iat?: number;
  exp?: number;
}

export interface AuthenticatedUser extends JwtPayload {
  /** Resolved from the active session record */
  sessionId: string;
  ipAddress: string;
}
