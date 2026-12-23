import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { isStaffAuthRole } from './partner-auth.util';
import { STAFF_FRESH_LOGIN_SEC } from './staff-second-factor.service';

export type StaffSession = { role?: string; mfa?: boolean; authAt?: number; hasPin?: boolean };

/**
 * Phone, e-mail, Google and PIN decide who can sign in as staff. They can only be changed from
 * the admin console, within 15 minutes of a full sign-in: a stolen session is not enough.
 */
export function assertStaffFreshLogin(user: StaffSession, now = Date.now()): void {
  if (!isStaffAuthRole(user.role)) return;
  if (user.mfa !== true) {
    throw new MovaHttpException(
      MovaErrorCode.AUTH_FORBIDDEN,
      HttpStatus.FORBIDDEN,
      'Compte d’administration : faites ce changement depuis SENGA Admin.',
    );
  }
  // First PIN of a new account: there is nothing to steal yet, let it finish.
  if (user.hasPin === false) return;
  if (!user.authAt || now / 1000 - user.authAt > STAFF_FRESH_LOGIN_SEC) {
    throw new MovaHttpException(
      MovaErrorCode.AUTH_FORBIDDEN,
      HttpStatus.FORBIDDEN,
      'Par sécurité, déconnectez-vous puis reconnectez-vous pour faire ce changement.',
    );
  }
}

@Injectable()
export class StaffFreshLoginGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    assertStaffFreshLogin(context.switchToHttp().getRequest<{ user?: StaffSession }>().user ?? {});
    return true;
  }
}
