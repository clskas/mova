import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, Post, Query, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { HubAdminService, type HubAdminQuery } from './hub-admin.service';
import { HubAppsRegistry } from './hub-apps.registry';
import {
  DASH_COOKIE,
  DashLoginThrottle,
  checkDashLogin,
  cookieValue,
  makeDashSession,
  parseDashUsers,
  readDashSession,
} from './hub-dashboard.auth';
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
 * app connected to the hub, read-only. Hub process only; accounts in AFRISOFT_DASH_USERS.
 */
@ApiExcludeController()
@Controller('tableau-de-bord')
export class HubDashboardController {
  private readonly throttle = new DashLoginThrottle();

  constructor(
    private readonly admin: HubAdminService,
    private readonly apps: HubAppsRegistry,
    private readonly config: ConfigService,
  ) {}

  private users() {
    return parseDashUsers(this.config.get<string>('AFRISOFT_DASH_USERS'));
  }

  private secret() {
    return this.config.get<string>('JWT_SECRET') ?? '';
  }

  private assertHub() {
    if (!this.apps.isEnabled()) throw new HttpException('Not found', HttpStatus.NOT_FOUND);
  }

  private requireSession(req: Request): string {
    this.assertHub();
    const email = readDashSession(this.secret(), cookieValue(req.headers.cookie, DASH_COOKIE), this.users());
    if (!email) throw new HttpException({ message: 'Session expirée. Reconnectez-vous.' }, HttpStatus.UNAUTHORIZED);
    return email;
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
  login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: { email?: string; password?: string }) {
    this.assertHub();
    const email = String(body?.email ?? '').trim().toLowerCase();
    const keys = [`e:${email}`, `ip:${clientIp(req)}`];
    if (this.throttle.blocked(keys)) {
      throw new HttpException({ message: 'Trop d’essais. Réessayez dans 15 minutes.' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = checkDashLogin(this.users(), email, String(body?.password ?? ''));
    if (!user || !this.secret()) {
      this.throttle.fail(keys);
      throw new HttpException({ message: 'E-mail ou mot de passe incorrect.' }, HttpStatus.UNAUTHORIZED);
    }
    this.throttle.clear(keys);
    res.cookie(DASH_COOKIE, makeDashSession(this.secret(), user.email), {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/tableau-de-bord',
      maxAge: 12 * 3600_000,
    });
    return { email: user.email };
  }

  @Post('api/logout')
  @HttpCode(200)
  logout(@Res({ passthrough: true }) res: Response) {
    res.clearCookie(DASH_COOKIE, { path: '/tableau-de-bord' });
    return { ok: true };
  }

  @Get('api/me')
  me(@Req() req: Request) {
    return { email: this.requireSession(req) };
  }

  @Get('api/summary')
  summary(@Req() req: Request, @Query() q: HubAdminQuery) {
    this.requireSession(req);
    return this.admin.summary(q);
  }

  @Get('api/daily')
  daily(@Req() req: Request, @Query() q: HubAdminQuery) {
    this.requireSession(req);
    return this.admin.daily(q);
  }

  @Get('api/payments')
  payments(@Req() req: Request, @Query() q: HubAdminQuery) {
    this.requireSession(req);
    return this.admin.list(q);
  }

  @Get('api/export.csv')
  async exportCsv(@Req() req: Request, @Res() res: Response, @Query() q: HubAdminQuery) {
    this.requireSession(req);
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
