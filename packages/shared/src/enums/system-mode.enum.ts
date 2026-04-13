export enum SystemMode {
  NORMAL = 'NORMAL',       // Full capability
  DEGRADED = 'DEGRADED',   // Partial LP/chain/notification limited
  READ_ONLY = 'READ_ONLY', // No new RFQ/orders/withdrawals
  EMERGENCY = 'EMERGENCY', // Halt all high-risk actions
}
