import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { InternalApiGuard } from '../common/internal-api.guard';
import { fetchAuthUserBrief } from '../common/internal-lookup.util';
import type { ElectricityConfig } from './electricity-settings';
import { ElectricityAgentActionDto, ElectricityVendorMoveDto } from './electricity.dto';
import { ElectricityChatService } from './electricity-chat.service';
import { ElectricityService } from './electricity.service';

/** Appelé par admin-service (page « Courant Enka ») et payment-service. */
@ApiExcludeController()
@Controller('internal/electricity')
@UseGuards(InternalApiGuard)
export class ElectricityInternalController {
  constructor(
    private electricity: ElectricityService,
    private chat: ElectricityChatService,
  ) {}

  /** Nom de l'agent (affiché au propriétaire et aux collègues). */
  private async agent(dto: ElectricityAgentActionDto) {
    if (dto.agentName?.trim()) return { id: dto.agentId, name: dto.agentName.trim() };
    const brief = await fetchAuthUserBrief(dto.agentId).catch(() => null);
    return { id: dto.agentId, name: brief?.name ?? brief?.phone ?? null };
  }

  @Get('orders')
  async list(
    @Query('filter') filter?: string,
    @Query('agentId') agentId?: string,
    @Query('day') day?: string,
    @Query('to') to?: string,
  ) {
    const unreadIds = await this.chat.ordersWithUnread();
    const res = await this.electricity.agentList(filter, { id: agentId ?? '' }, day, unreadIds, to);
    const unread = await this.chat.unreadForAgents(res.orders.map((o) => o.id));
    return {
      ...res,
      unreadChats: unreadIds.length,
      orders: res.orders.map((o) => ({ ...o, unreadMessages: unread.get(o.id) ?? 0 })),
    };
  }

  @Get('orders/:id/messages')
  messages(@Param('id') id: string) {
    return this.chat.listForAgent(id);
  }

  @Post('orders/:id/messages')
  async sendMessage(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    const agent = await this.agent(dto);
    return this.chat.sendFromAgent(id, { id: agent.id, name: agent.name ?? 'Agent SENGA' }, { text: dto.text, photoUrl: dto.photoUrl });
  }

  @Get('summary')
  summary(@Query('day') day?: string) {
    return this.electricity.daySummary(day);
  }

  @Get('city-stats')
  cityStats(@Query('from') from?: string, @Query('to') to?: string) {
    return this.electricity.cityStats(from, to);
  }

  @Get('settings')
  settings() {
    return this.electricity.getSettings();
  }

  @Patch('settings')
  updateSettings(@Body() body: Partial<ElectricityConfig>) {
    return this.electricity.updateSettings(body ?? {});
  }

  @Post('orders/:id/take')
  async take(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.take(id, await this.agent(dto));
  }

  @Post('orders/:id/release')
  async release(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.release(id, await this.agent(dto), dto.override === true);
  }

  @Post('orders/:id/transfer')
  async transfer(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    const target = await this.agent({ agentId: dto.toAgentId ?? '', agentName: dto.toAgentName });
    return this.electricity.transfer(id, target);
  }

  @Post('orders/:id/complete')
  async complete(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.complete(
      id,
      await this.agent(dto),
      { rechargeCode: dto.rechargeCode ?? '', receiptPhotoUrl: dto.receiptPhotoUrl, source: dto.source },
      dto.override === true,
    );
  }

  @Post('orders/:id/receipt-photo')
  async receiptPhoto(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.setReceiptPhoto(
      id,
      await this.agent(dto),
      dto.receiptPhotoUrl ?? '',
      dto.override === true,
    );
  }

  @Post('orders/:id/read-receipt')
  readReceipt(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.readReceipt(id, dto.receiptPhotoUrl ?? '');
  }

  @Post('orders/:id/resend-sms')
  async resendSms(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.resendCodeSms(id, await this.agent(dto), dto.override === true);
  }

  @Post('orders/:id/impossible')
  async impossible(@Param('id') id: string, @Body() dto: ElectricityAgentActionDto) {
    return this.electricity.markImpossible(
      id,
      await this.agent(dto),
      dto.reason ?? '',
      dto.override === true,
    );
  }

  // ─── Solde SENGA chez Enka (compte revendeur) ──────────────────────────────

  @Get('vendor')
  vendor(@Query('month') month?: string, @Query('take') take?: string) {
    return this.electricity.vendorStatement({ month, take: take ? Number(take) : undefined });
  }

  @Post('vendor/topup')
  async vendorTopup(@Body() dto: ElectricityVendorMoveDto) {
    const res = await this.electricity.vendorTopup(dto, { userId: dto.actorUserId, name: dto.actorName });
    // Du crédit vient d'arriver : les commandes en attente peuvent partir en automatique.
    void this.electricity.retryAutoVendPending().catch(() => undefined);
    return res;
  }

  @Post('vendor/adjust')
  vendorAdjust(@Body() dto: ElectricityVendorMoveDto) {
    return this.electricity.vendorAdjust(
      { amountCdf: dto.amountCdf, note: dto.note ?? '', requestId: dto.requestId },
      { userId: dto.actorUserId, name: dto.actorName },
    );
  }
}
