import { Prisma } from '@prisma/client';
import { ElectricityVendorService } from './electricity-vendor.service';

type Account = { provider: string; balanceCdf: number; updatedAt: Date };
type Entry = {
  id: string;
  provider: string;
  kind: string;
  amountCdf: number;
  balanceAfterCdf: number;
  reference: string;
  orderId: string | null;
  note: string | null;
  receiptUrl: string | null;
  createdByName: string | null;
  createdAt: Date;
};

/** Base en mémoire avec transaction annulée en cas d'erreur (comme Postgres). */
function memoryPrisma() {
  const accounts = new Map<string, Account>();
  let entries: Entry[] = [];
  let seq = 0;
  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
  const client = {
    electricityVendorAccount: {
      upsert: async ({ where, create }: { where: { provider: string }; create: { provider: string } }) => {
        if (!accounts.has(where.provider)) {
          accounts.set(where.provider, { provider: create.provider, balanceCdf: 0, updatedAt: new Date() });
        }
        return accounts.get(where.provider);
      },
      findUnique: async ({ where }: { where: { provider: string } }) => accounts.get(where.provider) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { provider: string } }) => accounts.get(where.provider)!,
      update: async ({ where, data }: { where: { provider: string }; data: { balanceCdf: { increment: number } } }) => {
        const a = accounts.get(where.provider)!;
        a.balanceCdf += data.balanceCdf.increment;
        return a;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { provider: string; balanceCdf: { gte: number } };
        data: { balanceCdf: { increment: number } };
      }) => {
        const a = accounts.get(where.provider);
        if (!a || a.balanceCdf < where.balanceCdf.gte) return { count: 0 };
        a.balanceCdf += data.balanceCdf.increment;
        return { count: 1 };
      },
    },
    electricityVendorEntry: {
      create: async ({ data }: { data: Omit<Entry, 'id' | 'createdAt'> }) => {
        if (entries.some((e) => e.reference === data.reference)) throw duplicate();
        const e = { ...data, id: `e${++seq}`, createdAt: new Date(Date.now() + seq) } as Entry;
        entries.push(e);
        return e;
      },
      findUnique: async ({ where }: { where: { reference: string } }) =>
        entries.find((e) => e.reference === where.reference) ?? null,
      findFirst: async () => null,
      findMany: async () => [...entries].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
      const snapshot = new Map([...accounts].map(([k, v]) => [k, { ...v }]));
      const before = [...entries];
      try {
        return await fn(client);
      } catch (e) {
        accounts.clear();
        snapshot.forEach((v, k) => accounts.set(k, v));
        entries = before;
        throw e;
      }
    },
  };
  return { client, accounts, entries: () => entries };
}

describe('ElectricityVendorService (solde SENGA chez Enka)', () => {
  let db: ReturnType<typeof memoryPrisma>;
  let service: ElectricityVendorService;

  beforeEach(() => {
    db = memoryPrisma();
    service = new ElectricityVendorService(db.client as never);
  });

  it('achat de crédit : le solde monte, un double clic ne compte qu’une fois', async () => {
    const first = await service.topup('Enka', { amountCdf: 500_000, requestId: 'req-12345678' }, { name: 'Caisse' });
    const again = await service.topup('Enka', { amountCdf: 500_000, requestId: 'req-12345678' }, { name: 'Caisse' });
    expect(first).toMatchObject({ balanceCdf: 500_000, duplicate: false });
    expect(again.duplicate).toBe(true);
    expect(await service.balance('Enka')).toBe(500_000);
  });

  it('refuse un montant invalide et une correction sans motif', async () => {
    await expect(service.topup('Enka', { amountCdf: 0 })).rejects.toThrow(/invalide/);
    await expect(service.adjust('Enka', { amountCdf: -100, note: '' })).rejects.toThrow(/motif/);
  });

  it('vente au portail : toujours enregistrée, une seule fois par commande', async () => {
    await service.topup('Enka', { amountCdf: 10_000 });
    await service.recordSale('Enka', 'order-1', 20_000);
    await service.recordSale('Enka', 'order-1', 20_000);
    // Le crédit Enka est déjà dépensé : le solde peut passer sous zéro (à corriger).
    expect(await service.balance('Enka')).toBe(-10_000);
  });

  it('vente automatique : refusée si le solde ne suffit pas, rendue une seule fois en cas d’échec', async () => {
    await service.topup('Enka', { amountCdf: 30_000 });
    expect((await service.reserveSale('Enka', 'order-1', 50_000)).reserved).toBe(false);
    expect(await service.balance('Enka')).toBe(30_000);
    expect((await service.reserveSale('Enka', 'order-2', 20_000)).reserved).toBe(true);
    expect(await service.balance('Enka')).toBe(10_000);
    await service.reverseSale('Enka', 'order-2', 'panne');
    await service.reverseSale('Enka', 'order-2', 'panne');
    expect(await service.balance('Enka')).toBe(30_000);
  });

  it('relevé mensuel : entrées, sorties et nombre de ventes', async () => {
    await service.topup('Enka', { amountCdf: 100_000 });
    await service.recordSale('Enka', 'order-1', 20_000);
    await service.adjust('Enka', { amountCdf: -1_000, note: 'Écart relevé Enka' });
    const month = new Date(Date.now() + 3_600_000).toISOString().slice(0, 7);
    const res = await service.statement('Enka', 50_000, { month });
    expect(res).toMatchObject({ balanceCdf: 79_000, low: false });
    expect(res.month).toMatchObject({ inCdf: 100_000, outCdf: 21_000, salesCount: 1, closingCdf: 79_000 });
  });
});
