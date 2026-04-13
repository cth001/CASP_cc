// ============================================================
// Kafka Topic Definitions
// All inter-service events flow through these topics.
// ============================================================

export const KafkaTopics = {
  // IAM events
  USER_REGISTERED: 'iam.user.registered',
  USER_STATUS_CHANGED: 'iam.user.status_changed',

  // KYC events
  KYC_STATUS_CHANGED: 'kyc.status_changed',
  KYB_STATUS_CHANGED: 'kyb.status_changed',

  // Transfer / Fund events
  DEPOSIT_DETECTED: 'transfer.deposit.detected',
  DEPOSIT_CONFIRMED: 'transfer.deposit.confirmed',
  DEPOSIT_CREDITED: 'transfer.deposit.credited',
  DEPOSIT_ON_HOLD: 'transfer.deposit.on_hold',
  WITHDRAWAL_REQUESTED: 'transfer.withdrawal.requested',
  WITHDRAWAL_APPROVED: 'transfer.withdrawal.approved',
  WITHDRAWAL_REJECTED: 'transfer.withdrawal.rejected',
  WITHDRAWAL_BROADCASTING: 'transfer.withdrawal.broadcasting',
  WITHDRAWAL_COMPLETED: 'transfer.withdrawal.completed',
  WITHDRAWAL_FAILED: 'transfer.withdrawal.failed',

  // Ledger events
  BALANCE_FROZEN: 'ledger.balance.frozen',
  BALANCE_RELEASED: 'ledger.balance.released',
  BALANCE_CREDITED: 'ledger.balance.credited',
  BALANCE_SETTLED: 'ledger.balance.settled',

  // Risk events
  RISK_DECISION_MADE: 'risk.decision.made',
  RULE_UPDATED: 'risk.rule.updated',
  // Granular risk outcomes — consumers choose the topic that matches their interest
  RISK_APPROVED: 'risk.outcome.approved',
  RISK_REJECTED: 'risk.outcome.rejected',
  RISK_MANUAL_REVIEW: 'risk.outcome.manual_review',
  RFQ_RISK_REJECTED: 'risk.rfq.rejected',  // M12 consumes this to mark RFQ REJECTED_BY_RISK

  // RFQ / Quote events
  RFQ_CREATED: 'rfq.created',
  RFQ_ASSIGNED: 'rfq.assigned',
  QUOTE_ISSUED: 'rfq.quote.issued',
  QUOTE_EXPIRED: 'rfq.quote.expired',
  QUOTE_CONSUMED: 'rfq.quote.consumed',

  // Authorization events
  AUTHORIZATION_CONFIRMED: 'auth.authorization.confirmed',
  AUTHORIZATION_DENIED: 'auth.authorization.denied',
  AUTHORIZATION_EXPIRED: 'auth.authorization.expired',

  // OMS events
  ORDER_CREATED: 'oms.order.created',
  ORDER_STATUS_CHANGED: 'oms.order.status_changed',
  ORDER_FILLED: 'oms.order.filled',
  ORDER_SETTLED: 'oms.order.settled',
  ORDER_FAILED: 'oms.order.failed',

  // Execution events
  EXECUTION_SUBMITTED: 'execution.submitted',
  EXECUTION_FILLED: 'execution.filled',
  EXECUTION_FAILED: 'execution.failed',

  // Onchain events
  ONCHAIN_TX_DETECTED: 'onchain.tx.detected',
  ONCHAIN_TX_CONFIRMED: 'onchain.tx.confirmed',
  ONCHAIN_TX_FINALIZED: 'onchain.tx.finalized',

  // Audit events (all services publish here)
  AUDIT_EVENT: 'audit.event',

  // Config events
  CONFIG_UPDATED: 'config.entry.updated',
  FEATURE_FLAG_UPDATED: 'config.feature_flag.updated',
  SYSTEM_MODE_CHANGED: 'config.system_mode.changed',

  // Alert / Monitoring
  ALERT_TRIGGERED: 'monitoring.alert.triggered',
  INCIDENT_CREATED: 'monitoring.incident.created',
} as const;

export type KafkaTopic = (typeof KafkaTopics)[keyof typeof KafkaTopics];
