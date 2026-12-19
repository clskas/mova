import { ElectricityOrderStatus } from '@prisma/client';
import { ElectricityChatService, electricityChatOpen } from './electricity-chat.service';

type Row = Record<string, any>;

function fakePrisma(order: Row) {
  const messages: Row[] = [];
  let n = 0;
  const match = (r: Row, where: Row) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(r[k]);
      return (r[k] ?? null) === v;
    });
  return {
    messages,
    electricityOrder: { findUnique: async ({ where }: Row) => (where.id === order.id ? order : null) },
    electricityChatMessage: {
      create: async ({ data }: Row) => {
        const row = { id: `m${++n}`, readByClientAt: null, readByAgentAt: null, photoUrl: null, senderName: null, createdAt: new Date(), ...data };
        messages.push(row);
        return row;
      },
      findMany: async ({ where }: Row) => messages.filter((m) => match(m, where)),
      updateMany: async ({ where, data }: Row) => {
        const rows = messages.filter((m) => match(m, where));
        rows.forEach((m) => Object.assign(m, data));
        return { count: rows.length };
      },
      groupBy: async ({ where }: Row) => {
        const counts = new Map<string, number>();
        messages.filter((m) => match(m, where)).forEach((m) => counts.set(m.orderId, (counts.get(m.orderId) ?? 0) + 1));
        return [...counts].map(([orderId, c]) => ({ orderId, _count: { _all: c } }));
      },
    },
  };
}

describe('ElectricityChatService', () => {
  const hour = 60 * 60 * 1000;
  const baseOrder = () => ({
    id: 'o1',
    userId: 'client1',
    status: ElectricityOrderStatus.PAID,
    paidAt: new Date(),
    completedAt: null,
    refundedAt: null,
    updatedAt: new Date(),
  });
  let order: Row;
  let prisma: ReturnType<typeof fakePrisma>;
  let published: Row[];
  let chat: ElectricityChatService;

  beforeEach(() => {
    order = baseOrder();
    prisma = fakePrisma(order);
    published = [];
    const redis = { publish: async (_c: string, p: Row) => void published.push(p) };
    chat = new ElectricityChatService(prisma as never, redis as never);
  });

  it('ouvert du paiement à 48 h après la fin', () => {
    expect(electricityChatOpen({ ...order, status: ElectricityOrderStatus.AWAITING_PAYMENT, paidAt: null } as never)).toBe(false);
    expect(electricityChatOpen(order as never)).toBe(true);
    const done = { ...order, status: ElectricityOrderStatus.COMPLETED, completedAt: new Date(Date.now() - 47 * hour) };
    expect(electricityChatOpen(done as never)).toBe(true);
    expect(electricityChatOpen({ ...done, completedAt: new Date(Date.now() - 49 * hour) } as never)).toBe(false);
    expect(electricityChatOpen({ ...order, status: ElectricityOrderStatus.CANCELLED } as never)).toBe(false);
  });

  it('client → agent : non lu côté agent, puis lu ; le client ne voit pas le nom de l’agent', async () => {
    await chat.sendFromClient('client1', 'o1', { text: 'Le code ne marche pas' });
    expect((await chat.unreadForAgents(['o1'])).get('o1')).toBe(1);
    expect(await chat.ordersWithUnread()).toEqual(['o1']);
    await chat.listForAgent('o1');
    expect((await chat.unreadForAgents(['o1'])).get('o1')).toBeUndefined();

    await chat.sendFromAgent('o1', { id: 'agent1', name: 'Jean Agent' }, { text: 'Je vérifie' });
    expect(published[0]).toMatchObject({ serviceType: 'ELECTRICITY', userId: 'client1' });
    expect(published[0].message).toContain('Je vérifie');
    expect((await chat.unreadForClient(['o1'])).get('o1')).toBe(1);
    const view = await chat.listForClient('client1', 'o1');
    expect((await chat.unreadForClient(['o1'])).get('o1')).toBeUndefined();
    expect(view.messages.map((m) => m.senderName)).toEqual(['Client', 'Agent SENGA']);
    expect((await chat.listForAgent('o1')).messages[1].senderName).toBe('Jean Agent');
  });

  it('refuse un autre client, un message vide, une photo étrangère et un chat fermé', async () => {
    await expect(chat.sendFromClient('intrus', 'o1', { text: 'x' })).rejects.toThrow(/introuvable/);
    await expect(chat.sendFromClient('client1', 'o1', { text: '  ' })).rejects.toThrow(/vide/);
    await expect(chat.sendFromClient('client1', 'o1', { photoUrl: 'https://ailleurs.com/a.jpg' })).rejects.toThrow(/Photo/);
    await chat.sendFromClient('client1', 'o1', { photoUrl: '/api/uploads/parcels/compteur.jpg' });
    Object.assign(order, { status: ElectricityOrderStatus.COMPLETED, completedAt: new Date(Date.now() - 72 * hour) });
    await expect(chat.sendFromClient('client1', 'o1', { text: 'encore' })).rejects.toThrow(/fermé/);
    await expect(chat.sendFromAgent('o1', { id: 'a', name: 'A' }, { text: 'x' })).rejects.toThrow(/fermé/);
  });
});
