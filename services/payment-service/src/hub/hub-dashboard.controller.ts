import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { HubAdminService, type HubAdminQuery } from './hub-admin.service';
import { HubAppsRegistry } from './hub-apps.registry';
import { type DashAccount, HubDashboardAccountsService } from './hub-dashboard-accounts.service';
import { DASH_COOKIE, DashLoginThrottle, cookieValue, makeDashSession, parseDashSession } from './hub-dashboard.auth';
import { DASHBOARD_HTML } from './hub-dashboard.page';

/** Caddy runs on the same host: trust X-Forwarded-For only from loopback. */
export function clientIp(req: Pick<Request, 'ip' | 'headers'>): string {
  const ip = req.ip ?? '';
  const fwd = req.headers['x-forwarded-for'];
  const local = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (local && typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return ip;
}

/**
 * AfriSoft Pay management dashboard (pay.afri-soft.com/tableau-de-bord): payments of every
 * app connected to the hub, read-only. Hub process only. Owner accounts in AFRISOFT_DASH_USERS,
 * the others managed on the page (hub_dashboard_users).
 */
@ApiExcludeController()
@Controller('tableau-de-bord')
export class HubDashboardController {
  private readonly throttle = new DashLoginThrottle();

  constructor(
    private readonly admin: HubAdminService,
    private readonly apps: HubAppsRegistry,
    private readonly config: ConfigService,
    private readonly accounts: HubDashboardAccountsService,
  ) {}

  private secret() {
    return this.config.get<string>('JWT_SECRET') ?? '';
  }

  private assertHub() {
    if (!this.apps.isEnabled()) throw new HttpException('Not found', HttpStatus.NOT_FOUND);
  }

  /** The signed-in account; a reset password or removed account ends the session at once. */
  private async session(req: Request): Promise<DashAccount> {
    this.assertHub();
    const s = parseDashSession(this.secret(), cookieValue(req.headers.cookie, DASH_COOKIE));
    const account = s ? await this.accounts.find(s.email) : null;
    if (!s || !account || account.sessionVersion !== s.version) {
      throw new HttpException({ message: 'Session expirée. Reconnectez-vous.' }, HttpStatus.UNAUTHORIZED);
    }
    return account;
  }

  /** Data pages: refused until a temporary password has been replaced. */
  private async requireSession(req: Request): Promise<DashAccount> {
    const account = await this.session(req);
    if (account.mustChangePassword) {
      throw new HttpException({ message: 'Changez d’abord votre mot de passe provisoire.', mustChangePassword: true }, HttpStatus.FORBIDDEN);
    }
    return account;
  }

  private setCookie(res: Response, account: { email: string; sessionVersion: number }) {
    res.cookie(DASH_COOKIE, makeDashSession(this.secret(), account.email, Date.now(), account.sessionVersion), {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/tableau-de-bord',
      maxAge: 12 * 3600_000,
    });
  }

  private me(account: DashAccount) {
    return {
      email: account.email,
      role: account.role,
      mustChangePassword: account.mustChangePassword,
      canManage: account.role === 'OWNER' || account.role === 'ADMIN',
    };
  }

  @Get()
  page(@Res() res: Response) {
    this.assertHub();
    res
      .status(200)
      .setHeader('Content-Type', 'text/html; charset=utf-8')
      .setHeader('Cache-Control', 'no-store')
      .setHeader('X-Frame-Options', 'DENY')
      .setHeader('Referrer-Policy', 'no-referrer')
      .setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      )
      .send(DASHBOARD_HTML);
  }

  @Post('api/login')
  @HttpCode(200)
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: { email?: string; password?: string }) {
    this.assertHub();
    const email = String(body?.email ?? '').trim().toLowerCase();
    const keys = [`e:${email}`, `ip:${clientIp(req)}`];
    if (this.throttle.blocked(keys)) {
      throw new HttpException({ message: 'Trop d’essais. Réessayez dans 15 minutes.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const account = this.secret() ? await this.accounts.login(email, String(body?.password ?? '')) : null;
    if (!account) {
      this.throttle.fail(keys);
      throw new HttpException({ message: 'E-mail ou mot de passe incorrect.' }, HttpStatus.UNAUTHORIZED);
    }
    this.throttle.clear(keys);
    this.setCookie(res, account);
    return this.me(account);
  }

  @Post('api/logout')
  @HttpCode(200)
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(DASH_COOKIE, { path: '/tableau-de-bord' });
    return { ok: true };
  }

  @Get('api/me')
  async meRoute(@Req() req: Request) {
    return this.me(await this.session(req));
  }

  @Post('api/password')
  @HttpCode(200)
  async changePassword(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: { current?: string; next?: string },
  ) {
    const account = await this.session(req);
    const keys = [`pw:${account.email}`];
    if (this.throttle.blocked(keys)) {
      throw new HttpException({ message: 'Trop d’essais. Réessayez dans 15 minutes.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    try {
      await this.accounts.changeOwnPassword(account, String(body?.current ?? ''), String(body?.next ?? ''));
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === HttpStatus.FORBIDDEN) this.throttle.fail(keys);
      throw e;
    }
    this.throttle.clear(keys);
    // Fresh read: the cookie carries only the e-mail and the new session version.
    const updated = await this.accounts.find(account.email);
    if (!updated) throw new HttpException({ message: 'Session expirée. Reconnectez-vous.' }, HttpStatus.UNAUTHORIZED);
    this.setCookie(res, updated);
    return this.me(updated);
  }

  @Get('api/accounts')
  async listAccounts(@Req() req: Request) {
    return this.accounts.list(await this.requireSession(req));
  }

  @Post('api/accounts')
  @HttpCode(200)
  async createAccount(@Req() req: Request, @Body() body: { email?: string; role?: string }) {
    return this.accounts.create(await this.requireSession(req), body?.email, body?.role);
  }

  @Post('api/accounts/reset')
  @HttpCode(200)
  async resetAccount(@Req() req: Request, @Body() body: { email?: string }) {
    return this.accounts.resetPassword(await this.requireSession(req), body?.email);
  }

  @Post('api/accounts/role')
  @HttpCode(200)
  async setAccountRole(@Req() req: Request, @Body() body: { email?: string; role?: string }) {
    return this.accounts.setRole(await this.requireSession(req), body?.email, body?.role);
  }

  @Post('api/accounts/remove')
  @HttpCode(200)
  async removeAccount(@Req() req: Request, @Body() body: { email?: string }) {
    return this.accounts.remove(await this.requireSession(req), body?.email);
  }

  @Get('api/summary')
  async summary(@Req() req: Request, @Query() q: HubAdminQuery) {
    await this.requireSession(req);
    return this.admin.summary(q);
  }

  @Get('api/balance')
  async balance(@Req() req: Request) {
    await this.requireSession(req);
    return this.admin.balance();
  }

  @Get('api/daily')
  async daily(@Req() req: Request, @Query() q: HubAdminQuery) {
    await this.requireSession(req);
    return this.admin.daily(q);
  }

  @Get('api/payments')
  async payments(@Req() req: Request, @Query() q: HubAdminQuery) {
    await this.requireSession(req);
    return this.admin.list(q);
  }

  @Get('api/export.csv')
  async exportCsv(@Req() req: Request, @Res() res: Response, @Query() q: HubAdminQuery) {
    await this.requireSession(req);
    const csv = await this.admin.exportCsv(q);
    const day = new Date().toISOString().slice(0, 10);
    res
      .status(200)
      .setHeader('Content-Type', 'text/csv; charset=utf-8')
      .setHeader('Content-Disposition', `attachment; filename="afrisoft-pay-transactions-${day}.csv"`)
      .setHeader('Cache-Control', 'no-store')
      .send(csv);
  }
}
