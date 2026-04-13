import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSIONS_KEY } from '../decorators/permissions.decorator';
import { AuthenticatedUser } from '../types/jwt-payload.type';

/**
 * Checks that the authenticated user has at least one of the required permission codes.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPerms = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredPerms || requiredPerms.length === 0) return true;

    const user = context.switchToHttp().getRequest().user as AuthenticatedUser;
    if (!user) throw new ForbiddenException('Not authenticated');

    const hasPermission = requiredPerms.some((p) => user.permissions.includes(p));
    if (!hasPermission) {
      throw new ForbiddenException(
        `Requires one of permissions: [${requiredPerms.join(', ')}]`,
      );
    }
    return true;
  }
}
