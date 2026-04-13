export enum AlertSeverity {
  INFO = 'INFO',
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  CRITICAL = 'CRITICAL',
}

// Severities that auto-create incident cases
export const INCIDENT_CREATING_SEVERITIES = [AlertSeverity.HIGH, AlertSeverity.CRITICAL];
