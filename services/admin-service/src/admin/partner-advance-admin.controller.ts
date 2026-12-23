import { Body, Controller, Get, Param, Patch, Post, Query, Request, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AdminPermission } from '@mova/shared';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { ConfirmAction } from '../auth/confirm-action.guard';
import { AdminAuditInterceptor } from '../common/admin-audit.interceptor';
import { AdminService } from './admin.service';

type StaffUser = { id?: string };

const ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Avances SENGA chez les partenaires : argent déposé chez un partenaire pour acheter
 * les produits des commandes ; chaque commande livrée est déduite du solde virtuel.
 */
@ApiTags('admin')
@Controller('admin/partner-advances')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(AdminAuditInterceptor)
@ApiBearerAuth()
export class PartnerAdvanceAdminController {
  constructor(private admin: AdminService) {}

  private id(restaurantId: string) {
    return ID.test(restaurantId) ? restaurantId : 'invalid';
  }

  private async withActor(user: StaffUser, body: Record<string, unknown>) {
    const actorName = await this.admin.actorDisplayName(user.id);
    return JSON.stringify({ ...body, actorUserId: user.id, actorName });
  }

  @Get()
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_READ)
  @ApiOperation({ summary: 'Soldes des avances chez les partenaires' })
  list() {
    return this.admin.partnerAdvanceRequest('');
  }

  @Get('partners')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_WRITE)
  @ApiOperation({ summary: 'Partenaires chez qui ouvrir une avance (nom seulement)' })
  async partners() {
    const rows = await this.admin.listRestaurants(null);
    return rows
      .map((r) => ({ id: String(r.id ?? ''), name: String(r.name ?? ''), commerceType: r.commerceType ?? null }))
      .filter((r) => r.id && r.name)
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  @Get(':restaurantId')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_READ)
  @ApiOperation({ summary: 'Solde et historique d’une avance (relevé mensuel avec ?month=AAAA-MM)' })
  detail(@Param('restaurantId') restaurantId: string, @Query('month') month?: string) {
    const q = month && /^\d{4}-\d{2}$/.test(month) ? `?month=${month}` : '';
    return this.admin.partnerAdvanceRequest(`/${this.id(restaurantId)}${q}`);
  }

  @Patch(':restaurantId')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_WRITE)
  @ApiOperation({ summary: 'Ouvrir une avance ou changer ses réglages (seuil, limite négative)' })
  settings(@Param('restaurantId') restaurantId: string, @Body() body: Record<string, unknown>) {
    const { restaurantName, enabled, lowThresholdCdf, negativeLimitCdf } = body ?? {};
    return this.admin.partnerAdvanceRequest(`/${this.id(restaurantId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ restaurantName, enabled, lowThresholdCdf, negativeLimitCdf }),
    });
  }

  @Post(':restaurantId/deposit')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_WRITE)
  @ConfirmAction({ label: 'depot avance partenaire', amount: 'amountCdf' })
  @ApiOperation({ summary: 'Enregistrer un dépôt d’argent chez le partenaire' })
  async deposit(@Request() req: { user: StaffUser }, @Param('restaurantId') restaurantId: string, @Body() body: Record<string, unknown>) {
    const { amountCdf, method, note, receiptUrl, requestId } = body ?? {};
    return this.admin.partnerAdvanceRequest(`/${this.id(restaurantId)}/deposit`, {
      method: 'POST',
      body: await this.withActor(req.user, { amountCdf, method, note, receiptUrl, requestId }),
    });
  }

  @Post(':restaurantId/withdraw')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_WRITE)
  @ConfirmAction({ label: 'reprise avance partenaire', amount: 'amountCdf' })
  @ApiOperation({ summary: 'Enregistrer l’argent repris chez le partenaire' })
  async withdraw(@Request() req: { user: StaffUser }, @Param('restaurantId') restaurantId: string, @Body() body: Record<string, unknown>) {
    const { amountCdf, note, receiptUrl, requestId } = body ?? {};
    return this.admin.partnerAdvanceRequest(`/${this.id(restaurantId)}/withdraw`, {
      method: 'POST',
      body: await this.withActor(req.user, { amountCdf, note, receiptUrl, requestId }),
    });
  }

  @Post(':restaurantId/adjust')
  @RequirePermissions(AdminPermission.PARTNER_ADVANCE_WRITE)
  @ConfirmAction({ label: 'correction avance partenaire', amount: 'amountCdf' })
  @ApiOperation({ summary: 'Corriger le solde (motif obligatoire)' })
  async adjust(@Request() req: { user: StaffUser }, @Param('restaurantId') restaurantId: string, @Body() body: Record<string, unknown>) {
    const { amountCdf, note, deliveryId, requestId } = body ?? {};
    return this.admin.partnerAdvanceRequest(`/${this.id(restaurantId)}/adjust`, {
      method: 'POST',
      body: await this.withActor(req.user, { amountCdf, note, deliveryId, requestId }),
    });
  }
}
