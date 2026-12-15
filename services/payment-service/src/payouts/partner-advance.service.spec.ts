import { Prisma } from '@prisma/client';
import { PartnerAdvanceService, advancePurchaseReference } from './partner-advance.service';

type Account = {
  restaurantId: string;
  restaurantName: string;
  enabled: boolean;
  balanceCdf: number;
  lowThresholdCdf: number;
  negativeLimitCdf: number;
  createdAt: Date;
  updatedAt: Date;
};
type Entry = Record<string, unknown> & { reference: string; restaurantId: string; amountCdf: number; createdAt: Date };

/** Prisma en mémoire, juste ce dont le service a besoin. */
function memoryPrisma() {
  const accounts = new Map<string, Account>();
  const entries: Entry[] = [];
  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
  const prisma = {
    accounts,
    entries,
    partnerAdvance: {
      findUnique: async ({ where }: { where: { restaurantId: string } }) => accounts.get(where.restaurantId) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { restaurantId: string } }) => accounts.get(where.restaurantId)!,
      findMany: async () => [...accounts.values()],
      create: async ({ data }: { data: Partial<Account> & { restaurantId: string; restaurantName: string } }) => {
        const row: Account = {
          enabled: true,
          balanceCdf: 0,
          lowThresholdCdf: 50000,
          negativeLimitCdf: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        } as Account;
        accounts.set(row.restaurantId, row);
        return row;
      },
      update: async ({ where, data }: { where: { restaurantId: string }; data: Record<string, unknown> }) => {
        const row = accounts.get(where.restaurantId);
        if (!row) throw new Error('not found');
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === 'object' && 'increment' in (v as object)) {
            (row as Record<string, unknown>)[k] = (row as unknown as Record<string, number>)[k] + (v as { increment: number }).increment;
          } else {
            (row as Record<string, unknown>)[k] = v;
          }
        }
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { restaurantId: string; enabled: boolean; balanceCdf: { gte: number } };
        data: { balanceCdf: { decrement: number } };
      }) => {
        const row = accounts.get(where.restaurantId);
        if (!row || row.enabled !== where.enabled || row.balanceCdf < where.balanceCdf.gte) return { count: 0 };
        row.balanceCdf -= data.balanceCdf.decrement;
        return { count: 1 };
      },
    },
    partnerAdvanceEntry: {
      findUnique: async ({ where }: { where: { reference?: string; id?: string } }) =>
        entries.find((e) => (where.id ? e.id === where.id : e.reference === where.reference)) ?? null,
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => entries.find((e) => e.id === where.id)!,
      findFirst: async () => null,
      findMany: async ({
        where,
      }: {
        where: { restaurantId?: string; deliveryId?: string; kind?: string; partnerStatus?: { in: string[] } };
      }) =>
        entries
          .filter(
            (e) =>
              (!where.restaurantId || e.restaurantId === where.restaurantId) &&
              (!where.deliveryId || e.deliveryId === where.deliveryId) &&
              (!where.kind || e.kind === where.kind) &&
              (!where.partnerStatus || where.partnerStatus.in.includes(e.partnerStatus as string)),
          )
          .reverse(),
      groupBy: async ({ where }: { where: { partnerStatus: { in: string[] } } }) => {
        const out = new Map<string, { restaurantId: string; partnerStatus: string; _count: { _all: number } }>();
        for (const e of entries) {
          if (!where.partnerStatus.in.includes(e.partnerStatus as string)) continue;
          const key = `${e.restaurantId}|${e.partnerStatus}`;
          const row = out.get(key) ?? { restaurantId: e.restaurantId, partnerStatus: e.partnerStatus as string, _count: { _all: 0 } };
          row._count._all += 1;
          out.set(key, row);
        }
        return [...out.values()];
      },
      updateMany: async ({ where, data }: { where: { id: string; partnerStatus: { in: string[] } }; data: Record<string, unknown> }) => {
        const e = entries.find((x) => x.id === where.id && where.partnerStatus.in.includes(x.partnerStatus as string));
        if (!e) return { count: 0 };
        Object.assign(e, data);
        return { count: 1 };
      },
      create: async ({ data }: { data: Entry }) => {
        if (entries.some((e) => e.reference === data.reference)) throw duplicate();
        const row = { id: `e${entries.length + 1}`, createdAt: new Date(), ...data };
        entries.push(row);
        return row;
      },
    },
    // Transaction simplifiée : en cas d'erreur on remet les soldes comme avant.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const snapshot = new Map([...accounts].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn(prisma);
      } catch (e) {
        for (const [k, v] of snapshot) accounts.set(k, v);
        throw e;
      }
    },
  };
  return prisma;
}

describe('PartnerAdvanceService (avance SENGA chez un partenaire)', () => {
  let prisma: ReturnType<typeof memoryPrisma>;
  let service: PartnerAdvanceService;
  const boss = { userId: 'admin-1', name: 'Patron' };

  beforeEach(async () => {
    prisma = memoryPrisma();
    service = new PartnerAdvanceService(prisma as never);
    await service.upsertSettings('resto-1', { restaurantName: 'Boutique Kin', lowThresholdCdf: 20000 });
  });

  it('dépôt : le solde virtuel augmente et le mouvement est tracé', async () => {
    const res = await service.deposit('resto-1', { amountCdf: 100000, method: 'CASH', note: 'Remis au gérant' }, boss);
    expect(res.account.balanceCdf).toBe(100000);
    const detail = await service.detail('resto-1');
    expect(detail.entries[0]).toMatchObject({ kind: 'DEPOSIT', amountCdf: 100000, createdByName: 'Patron' });
  });

  it('le même formulaire envoyé deux fois ne dépose qu’une fois', async () => {
    await service.deposit('resto-1', { amountCdf: 50000, requestId: 'form-12345678' }, boss);
    const again = await service.deposit('resto-1', { amountCdf: 50000, requestId: 'form-12345678' }, boss);
    expect(again.duplicate).toBe(true);
    expect(prisma.accounts.get('resto-1')!.balanceCdf).toBe(50000);
  });

  it('achat : déduit une seule fois par commande', async () => {
    await service.deposit('resto-1', { amountCdf: 30000 }, boss);
    const first = await service.tryConsume('resto-1', 'del-1', 12000);
    const second = await service.tryConsume('resto-1', 'del-1', 12000);
    expect(first).toMatchObject({ used: true, balanceCdf: 18000 });
    expect(second).toMatchObject({ used: true, amountCdf: 12000 });
    expect(prisma.accounts.get('resto-1')!.balanceCdf).toBe(18000);
    expect(prisma.entries.filter((e) => e.reference === advancePurchaseReference('del-1', 'resto-1'))).toHaveLength(1);
    expect((await service.list()).accounts[0].low).toBe(true);
  });

  it('solde insuffisant : négatif accepté jusqu’à la limite, sinon paiement normal', async () => {
    await service.deposit('resto-1', { amountCdf: 10000 }, boss);
    expect(await service.tryConsume('resto-1', 'del-1', 15000)).toMatchObject({ used: false, reason: 'insufficient' });
    await service.upsertSettings('resto-1', { negativeLimitCdf: 10000 });
    expect(await service.tryConsume('resto-1', 'del-1', 15000)).toMatchObject({ used: true, balanceCdf: -5000 });
    expect(await service.tryConsume('resto-1', 'del-2', 6000)).toMatchObject({ used: false });
    const list = await service.list();
    expect(list.accounts[0].owedToPartnerCdf).toBe(5000);
  });

  it('avance coupée ou inexistante : rien n’est déduit', async () => {
    await service.deposit('resto-1', { amountCdf: 50000 }, boss);
    await service.upsertSettings('resto-1', { enabled: false });
    expect(await service.tryConsume('resto-1', 'del-1', 1000)).toMatchObject({ used: false });
    expect(await service.tryConsume('autre', 'del-1', 1000)).toMatchObject({ used: false, reason: 'no_advance' });
  });

  it('correction avec motif obligatoire, récupération limitée au solde', async () => {
    await service.deposit('resto-1', { amountCdf: 40000 }, boss);
    await expect(service.adjust('resto-1', { amountCdf: 5000, note: '' }, boss)).rejects.toThrow(/motif/);
    await service.adjust('resto-1', { amountCdf: 5000, note: 'Commande annulée, produit rendu', deliveryId: 'del-9' }, boss);
    await expect(service.withdraw('resto-1', { amountCdf: 60000 }, boss)).rejects.toThrow(/solde/);
    const res = await service.withdraw('resto-1', { amountCdf: 45000, note: 'Fin du partenariat' }, boss);
    expect(res.account.balanceCdf).toBe(0);
  });

  it('refuse les montants invalides et une photo de reçu étrangère', async () => {
    await expect(service.deposit('resto-1', { amountCdf: -5 }, boss)).rejects.toThrow(/Montant/);
    await expect(
      service.deposit('resto-1', { amountCdf: 1000, receiptUrl: 'javascript:alert(1)' }, boss),
    ).rejects.toThrow(/reçu/);
    await expect(service.deposit('inconnu', { amountCdf: 1000 }, boss)).rejects.toThrow(/Aucune avance/);
  });

  it('total déduit pour une commande (contrôle de l’argent)', async () => {
    await service.deposit('resto-1', { amountCdf: 50000 }, boss);
    await service.tryConsume('resto-1', 'del-7', 8000);
    expect(await service.purchasedForDelivery('del-7')).toBe(8000);
    expect(await service.purchasedForDelivery('del-8')).toBe(0);
  });

  describe('confirmation des dépôts par le partenaire', () => {
    async function deposited() {
      await service.upsertSettings('resto-1', { restaurantName: 'Chez Mama' });
      await service.deposit('resto-1', { amountCdf: 500_000, requestId: 'req-00000001' });
      const d = await service.detail('resto-1');
      return d.entries.find((e) => e.kind === 'DEPOSIT')!;
    }

    it('un dépôt est « à confirmer » et apparaît dans la liste du partenaire et de SENGA', async () => {
      const dep = await deposited();
      expect(dep.partnerStatus).toBe('PENDING');
      const d = await service.detail('resto-1');
      expect(d.pendingDeposits).toHaveLength(1);
      const list = await service.list();
      expect(list.accounts[0]).toMatchObject({ unconfirmedDeposits: 1, disputedDeposits: 0 });
    });

    it('« J’ai reçu » confirme le dépôt (définitif), le solde ne change pas', async () => {
      const dep = await deposited();
      const res = await service.respondToDeposit('resto-1', dep.id, { action: 'CONFIRM' });
      expect(res.partnerStatus).toBe('CONFIRMED');
      expect((await service.detail('resto-1')).pendingDeposits).toHaveLength(0);
      expect((await service.detail('resto-1')).account?.balanceCdf).toBe(500_000);
      await expect(service.respondToDeposit('resto-1', dep.id, { action: 'DISPUTE', note: 'erreur' })).rejects.toThrow(
        /déjà confirmé/,
      );
    });

    it('contestation : motif obligatoire, visible par SENGA, puis confirmable', async () => {
      const dep = await deposited();
      await expect(service.respondToDeposit('resto-1', dep.id, { action: 'DISPUTE', note: '' })).rejects.toThrow(/Expliquez/);
      const res = await service.respondToDeposit('resto-1', dep.id, { action: 'DISPUTE', note: 'reçu 400 000 seulement' });
      expect(res).toMatchObject({ partnerStatus: 'DISPUTED', partnerResponseNote: 'reçu 400 000 seulement' });
      const list = await service.list();
      expect(list.totals.disputedCount).toBe(1);
      expect((await service.respondToDeposit('resto-1', dep.id, { action: 'CONFIRM' })).partnerStatus).toBe('CONFIRMED');
    });

    it('un partenaire ne peut pas répondre au dépôt d’un autre', async () => {
      const dep = await deposited();
      await expect(service.respondToDeposit('resto-2', dep.id, { action: 'CONFIRM' })).rejects.toThrow(/introuvable/);
    });
  });
});
