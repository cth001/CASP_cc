// OMS Order state machine - 12 states
export enum OrderStatus {
  CREATED = 'CREATED',
  RISK_CHECKED = 'RISK_CHECKED',
  AUTHORIZED = 'AUTHORIZED',
  FROZEN = 'FROZEN',
  READY_FOR_EXECUTION = 'READY_FOR_EXECUTION',
  EXECUTING = 'EXECUTING',
  PARTIAL_FILL = 'PARTIAL_FILL',
  FILLED = 'FILLED',
  SETTLED = 'SETTLED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

export const ORDER_TERMINAL_STATES = [
  OrderStatus.COMPLETED,
  OrderStatus.FAILED,
  OrderStatus.CANCELLED,
];

export const ORDER_ACTIVE_STATES = Object.values(OrderStatus).filter(
  (s) => !ORDER_TERMINAL_STATES.includes(s),
);
