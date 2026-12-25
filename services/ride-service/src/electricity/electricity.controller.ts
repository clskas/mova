import { Body, Controller, Get, Param, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CreateElectricityOrderDto, ElectricityChatMessageDto, EstimateElectricityDto } from './electricity.dto';
import { ElectricityChatService } from './electricity-chat.service';
import { ElectricityService } from './electricity.service';

/** App passager : achat de courant prépayé (Enka). */
@ApiTags('electricity')
@Controller('electricity')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class ElectricityController {
  constructor(
    private electricity: ElectricityService,
    private chat: ElectricityChatService,
  ) {}

  @Get('config')
  @ApiOperation({ summary: 'Frais, limites et horaires du guichet' })
  config() {
    return this.electricity.publicConfig();
  }

  @Post('estimate')
  @ApiOperation({ summary: 'Total à payer (courant + frais SENGA)' })
  estimate(@Body() dto: EstimateElectricityDto) {
    return this.electricity.estimate(dto);
  }

  @Post('orders')
  @ApiOperation({ summary: 'Créer une commande de courant (à payer ensuite)' })
  create(@Request() req: { user: { id: string } }, @Body() dto: CreateElectricityOrderDto) {
    return this.electricity.create(req.user.id, dto);
  }

  @Get('orders')
  @ApiOperation({ summary: 'Mes commandes de courant' })
  async list(@Request() req: { user: { id: string } }) {
    const orders = await this.electricity.listMine(req.user.id);
    const unread = await this.chat.unreadForClient(orders.map((o) => o.id));
    return orders.map((o) => ({ ...o, unreadMessages: unread.get(o.id) ?? 0 }));
  }

  @Get('orders/:id')
  @ApiOperation({ summary: 'Détail (code de recharge, photo du reçu)' })
  get(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.electricity.getMine(req.user.id, id);
  }

  @Get('orders/:id/messages')
  @ApiOperation({ summary: 'Chat avec l’agent SENGA (lecture)' })
  messages(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.chat.listForClient(req.user.id, id);
  }

  @Post('orders/:id/messages')
  @ApiOperation({ summary: 'Écrire à l’agent SENGA (texte et/ou photo)' })
  sendMessage(@Request() req: { user: { id: string } }, @Param('id') id: string, @Body() dto: ElectricityChatMessageDto) {
    return this.chat.sendFromClient(req.user.id, id, dto).then((res) => {
      void this.electricity.alertAgents(id, 'CHAT');
      return res;
    });
  }

  @Post('orders/:id/cancel')
  @ApiOperation({ summary: 'Annuler avant paiement' })
  cancel(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.electricity.cancelMine(req.user.id, id);
  }
}
