import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SystemModeService } from '../../system-mode/system-mode.service';

export const ALLOW_IN_MODES = 'allowInModes';

/**
 * Checks system mode before allowing write operations.
 * Config Service writes are always allowed (mode changes need the Config Service itself).
 * This guard is here as a template for other services.
 */
@Injectable()
export class SystemModeGuard implements CanActivate {
  constructor(
    private readonly systemModeService: SystemModeService,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const method = request.method;

    // READ operations always allowed
    if (method === 'GET') return true;

    const operation = method === 'POST' || method === 'PUT' || method === 'PATCH'
      ? 'RFQ'  // Treat as write; subclass should override as needed
      : 'READ';

    if (!this.systemModeService.isOperationAllowed(operation)) {
      throw new ServiceUnavailableException(
        `System is in ${this.systemModeService.getCurrentMode()} mode - write operations are disabled`,
      );
    }

    return true;
  }
}
