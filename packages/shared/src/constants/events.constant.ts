// Internal NestJS EventEmitter event names (within a single service)
export const InternalEvents = {
  CONFIG_CACHE_INVALIDATE: 'config.cache.invalidate',
  SYSTEM_MODE_SWITCH: 'system.mode.switch',
  RATE_LIMIT_EXCEEDED: 'rate_limit.exceeded',
} as const;
