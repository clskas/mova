import {
  ArgumentsHost,
  CanActivate,
  Catch,
  ExceptionFilter,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  SetMetadata,
  UseFilters,
  UseGuards,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { INTERNAL_API_KEY, MovaErrorCode, MovaHttpException, isAdminPanelRole, serviceUrl } from '@mova/shared';

type Body = Record<string, unknown>;

export type ConfirmActionOptions = {
  /** Few words, no punctuation (sent by SMS): « retrait », « credit portefeuille »… */
  label: string | ((body: Body) => string);
  /** Body field holding the amount. */
  amount?: 'amountCdf' | 'amountUsd';
  /** Only ask when true (default: always). */
  when?: (body: Body) => boolean;
  /** Only ask when the account created or modified is a staff account. */
  staffAccountOnly?: boolean;
  /** Ask even while the second factor is switched off (the switch itself). */
  force?: boolean;
};

export const CONFIRM_ACTION_KEY = 'confirm_action';
export const CONFIRM_HEADER = 'x-senga-confirm';

export class ConfirmationRequiredException extends HttpException {
  constructor(
    readonly confirmation: unknown,
    message = 'Un code de confirmation est nécessaire pour cette opération.',
  ) {
    super(message, HttpStatus.PRECONDITION_REQUIRED);
  }
}

@Catch(ConfirmationRequiredException)
export class ConfirmationRequiredFilter implements ExceptionFilter {
  catch(e: ConfirmationRequiredException, host: ArgumentsHost) {
    host
      .switchToHttp()
      .getResponse<{ status(n: number): { json(b: unknown): void } }>()
      .status(e.getStatus())
      .json({ success: false, error: { code: 'CONFIRMATION_REQUIRED', message: e.message }, confirmation: e.confirmation });
  }
}

/** Amount as a positive number; anything unclear is refused rather than skipped. */
export function readAmount(value: unknown): number {
  const ok = typeof value === 'number' || (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value));
  const n = ok ? Math.abs(Number(value)) : NaN;
  if (!Number.isFinite(n) || n === 0) {
    throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Montant invalide.');
  }
  return n;
}

/** The code is only valid for the same person, route and content (amount, number, target). */
export function requestFingerprint(userId: string, method: string, url: string, body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([userId, method, url.split('?')[0], body ?? {}]))
    .digest('hex');
}

/**
 * Sensitive admin actions: without a code the request stops here (HTTP 428) and a code goes to
 * the person's phone; the same request sent again with the code goes through, once.
 * Runs after JwtAuthGuard and RolesGuard. auth-service unreachable = refused.
 */
@Injectable()
export class ConfirmActionGuard implements CanActivate {
  private readonly logger = new Logger(ConfirmActionGuard.name);

  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const opts = this.reflector.get<ConfirmActionOptions>(CONFIRM_ACTION_KEY, context.getHandler());
    const req = context.switchToHttp().getRequest<{
      method: string;
      originalUrl: string;
      body?: Body;
      params?: Record<string, string>;
      headers: Record<string, string | string[] | undefined>;
      user: { id: string };
    }>();
    const body = req.body ?? {};
    if (opts.when && !opts.when(body)) return true;
    if (opts.staffAccountOnly && !(await this.concernsStaff(body, req.params?.id))) return true;

    const amount = opts.amount ? readAmount(body[opts.amount]) : undefined;
    const currency = opts.amount === 'amountUsd' ? 'USD' : 'CDF';
    const phone = typeof body.phone === 'string' ? body.phone.replace(/\D/g, '').slice(0, 15) : '';
    const label = [
      typeof opts.label === 'function' ? opts.label(body) : opts.label,
      amount !== undefined ? `${amount} ${currency === 'USD' ? 'USD' : 'FC'}` : '',
      phone ? `vers ${phone}` : '',
    ]
      .filter(Boolean)
      .join(' ');

    const header = req.headers[CONFIRM_HEADER];
    const [id, code] = typeof header === 'string' ? header.split('.') : [];
    const result = await this.auth<{ ok: boolean; challenge?: unknown; error?: string }>('/internal/staff-confirm', {
      userId: req.user.id,
      binding: requestFingerprint(req.user.id, req.method, req.originalUrl, body),
      label,
      ...(amount !== undefined ? { amount, currency } : {}),
      ...(id && code ? { confirm: { id, code } } : {}),
      ...(opts.force ? { force: true } : {}),
    });
    if (result.ok === true) return true;
    throw new ConfirmationRequiredException(result.challenge, result.error);
  }

  private async concernsStaff(body: Body, targetId?: string): Promise<boolean> {
    if (typeof body.role === 'string' && isAdminPanelRole(body.role.trim().toUpperCase())) return true;
    if (!targetId) return false;
    const target = await this.auth<{ role?: string }>(`/internal/users/${encodeURIComponent(targetId)}`);
    return isAdminPanelRole(String(target.role ?? ''));
  }

  private async auth<T>(path: string, body?: unknown): Promise<T> {
    let res: Response;
    let json: unknown;
    try {
      res = await fetch(serviceUrl('auth', path), {
        method: body ? 'POST' : 'GET',
        headers: { 'x-internal-api-key': INTERNAL_API_KEY, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      json = await res.json();
    } catch (e) {
      this.logger.error(`confirmation unavailable: ${(e as Error).message}`);
      throw new MovaHttpException(
        MovaErrorCode.INTERNAL_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Vérification momentanément indisponible. Rien n’a été fait. Réessayez dans quelques minutes.',
      );
    }
    if (!res.ok) {
      const error = (json as { error?: { code?: MovaErrorCode; message?: string } })?.error;
      // 401 would sign the person out of the admin.
      const status = res.status === 401 ? HttpStatus.FORBIDDEN : res.status;
      throw new MovaHttpException(error?.code ?? MovaErrorCode.AUTH_FORBIDDEN, status, error?.message);
    }
    return json as T;
  }
}

export const ConfirmAction = (options: ConfirmActionOptions) =>
  applyDecorators(
    SetMetadata(CONFIRM_ACTION_KEY, options),
    UseGuards(ConfirmActionGuard),
    UseFilters(ConfirmationRequiredFilter),
  );
