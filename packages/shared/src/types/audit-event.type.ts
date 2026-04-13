export type AuditCategory =
  | 'SECURITY_ACCESS'
  | 'CLIENT_VERIFICATION'
  | 'CONTROL_COMPLIANCE'
  | 'TRANSACTION_EXECUTION'
  | 'FINANCIAL_RECONCILIATION';

export interface AuditEventPayload {
  category: AuditCategory;
  eventCode: string;
  actorType: 'USER' | 'SYSTEM' | 'SERVICE' | 'EXTERNAL';
  actorId?: string;
  actorService?: string;
  subjectType?: string;
  subjectId?: string;
  description: string;
  beforeState?: Record<string, unknown>;
  afterState?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  sourceService: string;
  sourceRefType?: string;
  sourceRefId?: string;
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
  occurredAt?: Date;
}
