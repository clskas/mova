import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ElectricityOrder, ElectricityOrderStatus } from '@prisma/client';
import { MOVA_EVENTS, MovaErrorCode, MovaHttpException, RedisService } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';

/** Le chat reste ouvert 48 h après la fin de la commande (réclamations : code refusé…). */
export const ELECTRICITY_CHAT_AFTER_END_MS = 48 * 60 * 60 * 1000;
const CHAT_PHOTO_PREFIXES = ['/api/uploads/parcels/', '/api/uploads/electricity/'];

function fail(message: string, status = HttpStatus.BAD_REQUEST): never {
  throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, status, message);
}

/** Chat ouvert : commande payée, et pas plus de 48 h après la fin. */
export function electricityChatOpen(
  o: Pick<ElectricityOrder, 'status' | 'paidAt' | 'completedAt' | 'refundedAt' | 'updatedAt'>,
  now = Date.now(),
): boolean {
  if (o.status === ElectricityOrderStatus.AWAITING_PAYMENT || o.status === ElectricityOrderStatus.CANCELLED) return false;
  if (!o.paidAt) return false;
  const ended =
    o.status === ElectricityOrderStatus.COMPLETED
      ? (o.completedAt ?? o.updatedAt)
      : o.status === ElectricityOrderStatus.REFUNDED
        ? (o.refundedAt ?? o.updatedAt)
        : null;
  return !ended || now - ended.getTime() <= ELECTRICITY_CHAT_AFTER_END_MS;
}

type ChatRow = {
  id: string;
  senderRole: string;
  senderName: string | null;
  text: string;
  photoUrl: string | null;
  readByClientAt: Date | null;
  readByAgentAt: Date | null;
  createdAt: Date;
};

@Injectable()
export class ElectricityChatService {
  private readonly logger = new Logger(ElectricityChatService.name);

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  private async load(id: string) {
    const order = await this.prisma.electricityOrder.findUnique({ where: { id } });
    if (!order) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    return order;
  }

  private format(r: ChatRow, viewer: 'CLIENT' | 'AGENT') {
    return {
      id: r.id,
      fromAgent: r.senderRole === 'AGENT',
      mine: r.senderRole === viewer,
      // Le client voit « Agent SENGA », jamais le nom de l'employé.
      senderName: r.senderRole === 'AGENT' ? (viewer === 'AGENT' ? r.senderName : 'Agent SENGA') : 'Client',
      text: r.text,
      photoUrl: r.photoUrl,
      read: r.senderRole === 'AGENT' ? !!r.readByClientAt : !!r.readByAgentAt,
      createdAt: r.createdAt,
    };
  }

  private cleanInput(text: unknown, photoUrl: unknown) {
    const t = typeof text === 'string' ? text.trim().slice(0, 1000) : '';
    let photo: string | null = null;
    if (typeof photoUrl === 'string' && photoUrl.trim()) {
      const p = photoUrl.trim();
      if (!CHAT_PHOTO_PREFIXES.some((x) => p.startsWith(x)) || p.includes('..')) fail('Photo invalide.');
      photo = p.slice(0, 500);
    }
    if (!t && !photo) fail('Message vide.');
    return { text: t, photoUrl: photo };
  }

  private async thread(orderId: string, viewer: 'CLIENT' | 'AGENT') {
    const rows = await this.prisma.electricityChatMessage.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
    return rows.map((r) => this.format(r, viewer));
  }

  /** Client : lit le fil (marque les messages de l'agent comme lus). */
  async listForClient(userId: string, orderId: string) {
    const order = await this.load(orderId);
    if (order.userId !== userId) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    await this.prisma.electricityChatMessage.updateMany({
      where: { orderId, senderRole: 'AGENT', readByClientAt: null },
      data: { readByClientAt: new Date() },
    });
    return { open: electricityChatOpen(order), messages: await this.thread(orderId, 'CLIENT') };
  }

  async sendFromClient(userId: string, orderId: string, body: { text?: unknown; photoUrl?: unknown }) {
    const order = await this.load(orderId);
    if (order.userId !== userId) fail('Commande introuvable.', HttpStatus.NOT_FOUND);
    if (!electricityChatOpen(order)) fail('Le chat est fermé pour cette commande. Contactez le service client SENGA.');
    const input = this.cleanInput(body.text, body.photoUrl);
    await this.prisma.electricityChatMessage.create({
      data: { orderId, senderRole: 'CLIENT', senderId: userId, ...input },
    });
    return this.listForClient(userId, orderId);
  }

  /** Agent : lit le fil (marque les messages du client comme lus). */
  async listForAgent(orderId: string) {
    const order = await this.load(orderId);
    await this.prisma.electricityChatMessage.updateMany({
      where: { orderId, senderRole: 'CLIENT', readByAgentAt: null },
      data: { readByAgentAt: new Date() },
    });
    return { open: electricityChatOpen(order), messages: await this.thread(orderId, 'AGENT') };
  }

  async sendFromAgent(orderId: string, agent: { id: string; name: string }, body: { text?: unknown; photoUrl?: unknown }) {
    const order = await this.load(orderId);
    if (!electricityChatOpen(order)) fail('Le chat est fermé pour cette commande (plus de 48 h après la fin).');
    const input = this.cleanInput(body.text, body.photoUrl);
    await this.prisma.electricityChatMessage.create({
      data: { orderId, senderRole: 'AGENT', senderId: agent.id, senderName: agent.name, ...input },
    });
    // Notification (push) au client, sans SMS.
    const preview = input.text ? (input.text.length > 140 ? `${input.text.slice(0, 137)}…` : input.text) : 'Photo envoyée.';
    await this.redis
      .publish(MOVA_EVENTS.SERVICE_STATUS_UPDATED, {
        serviceType: 'ELECTRICITY',
        referenceId: order.id,
        userId: order.userId,
        status: order.status,
        message: `Message de l’agent SENGA : ${preview}`,
        chat: true,
      })
      .catch((e: unknown) => this.logger.warn(`chat notify ${order.id}: ${(e as Error).message}`));
    return this.listForAgent(orderId);
  }

  /** Messages du client pas encore lus par un agent, par commande. */
  async unreadForAgents(orderIds: string[]): Promise<Map<string, number>> {
    if (orderIds.length === 0) return new Map();
    const groups = await this.prisma.electricityChatMessage.groupBy({
      by: ['orderId'],
      where: { orderId: { in: orderIds }, senderRole: 'CLIENT', readByAgentAt: null },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.orderId, g._count._all]));
  }

  /** Messages de l'agent pas encore lus par le client, par commande (liste « Mes commandes » de l'app). */
  async unreadForClient(orderIds: string[]): Promise<Map<string, number>> {
    if (orderIds.length === 0) return new Map();
    const groups = await this.prisma.electricityChatMessage.groupBy({
      by: ['orderId'],
      where: { orderId: { in: orderIds }, senderRole: 'AGENT', readByClientAt: null },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.orderId, g._count._all]));
  }

  /** Commandes avec des messages client non lus (pour la file des agents). */
  async ordersWithUnread(): Promise<string[]> {
    const groups = await this.prisma.electricityChatMessage.groupBy({
      by: ['orderId'],
      where: { senderRole: 'CLIENT', readByAgentAt: null },
    });
    return groups.map((g) => g.orderId);
  }
}
