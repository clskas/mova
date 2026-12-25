import { Body, Controller, Get, Param, Patch, Post, Query, Request, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminPermission, hasAdminPermission } from '@mova/shared';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ConfirmAction } from '../auth/confirm-action.guard';
import { AdminAuditInterceptor } from '../common/admin-audit.interceptor';
import { AdminService } from './admin.service';

type StaffUser = { id?: string; role?: string; permissions?: string[] };

const ALLOWED_FILTERS = new Set(['open', 'mine', 'done', 'unpaid', 'all', 'messages', 'history']);

/**
 * « Sombela nga Courant » (courant prépayé Enka) :
 * l'agent traite les commandes payées ; le propriétaire règle frais, limites, horaires, rémunération.
 */
@ApiTags('admin')
@Controller('admin/electricity')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(AdminAuditInterceptor)
@ApiBearerAuth()
export class ElectricityAdminController {
  constructor(private admin: AdminService) {}

  /** Le droit « réglages » permet aussi de traiter une commande prise par un autre agent. */
  private agentBody(user: StaffUser, extra: Record<string, unknown> = {}) {
    const override = hasAdminPermission(user.role ?? '', AdminPermission.ELECTRICITY_SETTINGS, user.permissions);
    return JSON.stringify({ ...extra, agentId: user.id, override });
  }

  @Get('orders')
  @RequirePermissions(AdminPermission.ELECTRICITY_READ)
  @ApiOperation({ summary: 'Commandes de courant (file d’attente, les miennes, terminées)' })
  orders(
    @Request() req: { user: StaffUser },
    @Query('filter') filter?: string,
    @Query('day') day?: string,
    @Query('to') to?: string,
  ) {
    const isDay = (v?: string): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const q = new URLSearchParams({
      filter: filter && ALLOWED_FILTERS.has(filter) ? filter : 'open',
      agentId: req.user.id ?? '',
      ...(isDay(day) ? { day } : {}),
      ...(isDay(to) ? { to } : {}),
    });
    return this.admin.electricityRequest(`/orders?${q}`);
  }

  // Notifications sur l'appareil de l'agent, page fermée (toujours pour son propre compte).

  @Post('push/register')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Recevoir les alertes de commandes sur cet appareil' })
  pushRegister(@Request() req: { user: StaffUser }, @Body() body: { token?: string }) {
    return this.admin.electricityPush('register', req.user.id ?? '', String(body?.token ?? '').slice(0, 4000));
  }

  @Post('push/unregister')
  @RequirePermissions(AdminPermission.ELECTRICITY_READ)
  @ApiOperation({ summary: 'Ne plus recevoir les alertes sur cet appareil' })
  pushUnregister(@Request() req: { user: StaffUser }, @Body() body: { token?: string }) {
    return this.admin.electricityPush('unregister', req.user.id ?? '', String(body?.token ?? '').slice(0, 4000));
  }

  @Post('push/test')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Envoyer une alerte de test sur mes appareils' })
  pushTest(@Request() req: { user: StaffUser }) {
    return this.admin.electricityPush('test', req.user.id ?? '');
  }

  @Get('summary')
  @RequirePermissions(AdminPermission.ELECTRICITY_READ)
  @ApiOperation({ summary: 'Point de caisse du jour' })
  summary(@Query('day') day?: string) {
    const q = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? `?day=${day}` : '';
    return this.admin.electricityRequest(`/summary${q}`);
  }

  @Post('orders/:id/take')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Prendre une commande' })
  take(@Request() req: { user: StaffUser }, @Param('id') id: string) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/take`, {
      method: 'POST',
      body: this.agentBody(req.user),
    });
  }

  @Post('orders/:id/release')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Rendre une commande à la file' })
  release(@Request() req: { user: StaffUser }, @Param('id') id: string) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/release`, {
      method: 'POST',
      body: this.agentBody(req.user),
    });
  }

  @Post('orders/:id/transfer')
  @RequirePermissions(AdminPermission.ELECTRICITY_SETTINGS)
  @ApiOperation({ summary: 'Transférer une commande à un agent précis (toutes villes)' })
  transfer(
    @Request() req: { user: StaffUser },
    @Param('id') id: string,
    @Body() body: { toAgentId?: string; toAgentName?: string },
  ) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/transfer`, {
      method: 'POST',
      body: this.agentBody(req.user, {
        toAgentId: String(body?.toAgentId ?? '').slice(0, 64),
        ...(body?.toAgentName ? { toAgentName: String(body.toAgentName).slice(0, 120) } : {}),
      }),
    });
  }

  @Post('orders/:id/complete')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: '« Acheté » : code de recharge (+ photo du reçu) envoyé au client' })
  complete(
    @Request() req: { user: StaffUser },
    @Param('id') id: string,
    @Body() body: { rechargeCode?: string; receiptPhotoUrl?: string; source?: string },
  ) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/complete`, {
      method: 'POST',
      body: this.agentBody(req.user, {
        rechargeCode: String(body?.rechargeCode ?? ''),
        receiptPhotoUrl: body?.receiptPhotoUrl ? String(body.receiptPhotoUrl) : undefined,
        source: body?.source === 'RESELLER' ? 'RESELLER' : 'COUNTER',
      }),
    });
  }

  @Post('orders/:id/receipt-photo')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Ajouter la photo du reçu après coup' })
  receiptPhoto(
    @Request() req: { user: StaffUser },
    @Param('id') id: string,
    @Body() body: { receiptPhotoUrl?: string },
  ) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/receipt-photo`, {
      method: 'POST',
      body: this.agentBody(req.user, { receiptPhotoUrl: String(body?.receiptPhotoUrl ?? '') }),
    });
  }

  @Get('orders/:id/messages')
  @RequirePermissions(AdminPermission.ELECTRICITY_READ)
  @ApiOperation({ summary: 'Chat avec le client (lecture)' })
  messages(@Param('id') id: string) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/messages`);
  }

  @Post('orders/:id/messages')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Répondre au client dans le chat' })
  sendMessage(
    @Request() req: { user: StaffUser },
    @Param('id') id: string,
    @Body() body: { text?: string; photoUrl?: string },
  ) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: this.agentBody(req.user, {
        text: String(body?.text ?? '').slice(0, 1000),
        ...(body?.photoUrl ? { photoUrl: String(body.photoUrl).slice(0, 500) } : {}),
      }),
    });
  }

  @Post('orders/:id/read-receipt')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Lire le code de recharge sur la photo du reçu (IA, pré-remplissage)' })
  readReceipt(@Request() req: { user: StaffUser }, @Param('id') id: string, @Body() body: { receiptPhotoUrl?: string }) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/read-receipt`, {
      method: 'POST',
      body: this.agentBody(req.user, { receiptPhotoUrl: String(body?.receiptPhotoUrl ?? '') }),
    });
  }

  @Post('orders/:id/resend-sms')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: 'Renvoyer le SMS du code de recharge' })
  resendSms(@Request() req: { user: StaffUser }, @Param('id') id: string) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/resend-sms`, {
      method: 'POST',
      body: this.agentBody(req.user),
    });
  }

  @Post('orders/:id/impossible')
  @RequirePermissions(AdminPermission.ELECTRICITY_WRITE)
  @ApiOperation({ summary: '« Impossible » : remboursement automatique sur le wallet du client' })
  impossible(@Request() req: { user: StaffUser }, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.admin.electricityRequest(`/orders/${encodeURIComponent(id)}/impossible`, {
      method: 'POST',
      body: this.agentBody(req.user, { reason: String(body?.reason ?? '') }),
    });
  }

  @Get('city-stats')
  @RequirePermissions(AdminPermission.ELECTRICITY_SETTINGS)
  @ApiOperation({ summary: 'Ce que chaque ville rapporte (commandes, courant vendu, frais SENGA)' })
  cityStats(@Query('from') from?: string, @Query('to') to?: string) {
    const isDay = (v?: string): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const q = new URLSearchParams({ ...(isDay(from) ? { from } : {}), ...(isDay(to) ? { to } : {}) });
    return this.admin.electricityRequest(`/city-stats${q.toString() ? `?${q}` : ''}`);
  }

  @Get('settings')
  @RequirePermissions(AdminPermission.ELECTRICITY_SETTINGS)
  @ApiOperation({ summary: 'Réglages (frais, limites, horaires, agents, rémunération, caisse)' })
  settings() {
    return this.admin.electricityRequest('/settings');
  }

  @Patch('settings')
  @RequirePermissions(AdminPermission.ELECTRICITY_SETTINGS)
  @ApiOperation({ summary: 'Modifier les réglages' })
  updateSettings(@Body() body: Record<string, unknown>) {
    return this.admin.electricityRequest('/settings', { method: 'PATCH', body: JSON.stringify(body ?? {}) });
  }

  // ─── Solde SENGA chez Enka (compte revendeur) ──────────────────────────────

  @Get('vendor')
  @RequirePermissions(AdminPermission.ELECTRICITY_VENDOR, AdminPermission.ELECTRICITY_SETTINGS)
  @ApiOperation({ summary: 'Solde SENGA chez Enka + relevé du mois' })
  vendor(@Query('month') month?: string) {
    const q = month && /^\d{4}-\d{2}$/.test(month) ? `?month=${month}` : '';
    return this.admin.electricityRequest(`/vendor${q}`);
  }

  @Post('vendor/topup')
  @RequirePermissions(AdminPermission.ELECTRICITY_VENDOR)
  @ConfirmAction({ label: 'achat credit Enka', amount: 'amountCdf' })
  @ApiOperation({ summary: 'Enregistrer un achat de crédit revendeur auprès d’Enka' })
  async vendorTopup(
    @Request() req: { user: StaffUser },
    @Body() body: { amountCdf?: number; note?: string; receiptUrl?: string; requestId?: string },
  ) {
    return this.admin.electricityRequest('/vendor/topup', {
      method: 'POST',
      body: JSON.stringify(await this.vendorBody(req.user, body)),
    });
  }

  @Post('vendor/adjust')
  @RequirePermissions(AdminPermission.ELECTRICITY_VENDOR)
  @ConfirmAction({ label: 'correction solde Enka', amount: 'amountCdf' })
  @ApiOperation({ summary: 'Corriger le solde SENGA chez Enka (motif obligatoire)' })
  async vendorAdjust(
    @Request() req: { user: StaffUser },
    @Body() body: { amountCdf?: number; note?: string; requestId?: string },
  ) {
    return this.admin.electricityRequest('/vendor/adjust', {
      method: 'POST',
      body: JSON.stringify(await this.vendorBody(req.user, body)),
    });
  }

  private async vendorBody(
    user: StaffUser,
    body: { amountCdf?: number; note?: string; receiptUrl?: string; requestId?: string },
  ) {
    return {
      amountCdf: Math.round(Number(body?.amountCdf)),
      note: body?.note ? String(body.note).slice(0, 500) : undefined,
      receiptUrl: body?.receiptUrl ? String(body.receiptUrl).slice(0, 500) : undefined,
      requestId: body?.requestId ? String(body.requestId).slice(0, 64) : undefined,
      actorUserId: user.id,
      actorName: (await this.admin.actorDisplayName(user.id ?? '').catch(() => null)) ?? undefined,
    };
  }
}
