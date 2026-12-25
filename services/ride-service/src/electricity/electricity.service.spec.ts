import { ElectricityOrder } from '@prisma/client';
import { MOVA_EVENTS } from '@mova/shared';
import { ELECTRICITY_DEFAULTS, ElectricityConfig } from './electricity-settings';
import { ElectricityService, kinshasaDayBounds } from './electricity.service';

type Row = ElectricityOrder;

/** Petite base en mémoire : assez pour les transitions de statut (updateMany conditionnel). */
function memoryPrisma() {
  const rows = new Map<string, Row>();
  let seq = 0;
  const matches = (row: Row, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'AND') return (v as Record<string, unknown>[]).every((w) => matches(row, w));
      if (k === 'OR') return (v as Record<string, unknown>[]).some((w) => matches(row, w));
      const val = (row as Record<string, unknown>)[k] ?? null;
      if (v && typeof v === 'object' && 'in' in (v as object)) return (v as { in: unknown[] }).in.includes(val);
      if (v && typeof v === 'object' && 'notIn' in (v as object)) return !(v as { notIn: unknown[] }).notIn.includes(val);
      if (v && typeof v === 'object' && 'gte' in (v as object)) return true;
      return val === v;
    });
  const electricityOrder = {
    create: jest.fn(async ({ data }: { data: Partial<Row> }) => {
      const now = new Date();
      const row = {
        id: `elec-${++seq}`,
        provider: 'ENKA',
        status: 'AWAITING_PAYMENT',
        outsideHours: false,
        agentUserId: null,
        agentName: null,
        takenAt: null,
        rechargeCode: null,
        receiptPhotoUrl: null,
        agentShareCdf: null,
        failureReason: null,
        paidAt: null,
        completedAt: null,
        refundedAt: null,
        cancelledAt: null,
        createdAt: now,
        updatedAt: now,
        ...data,
      } as Row;
      rows.set(row.id, row);
      return row;
    }),
    findUnique: jest.fn(async ({ where }: { where: { id: string } }) => rows.get(where.id) ?? null),
    findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: string } }) => rows.get(where.id)!),
    findMany: jest.fn(async ({ where }: { where?: Record<string, unknown> }) =>
      [...rows.values()].filter((r) => {
        if (!where) return true;
        const { id, ...rest } = where as { id?: { in: string[] } };
        if (id && !id.in.includes(r.id)) return false;
        return matches(r, rest);
      }),
    ),
    count: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
      [...rows.values()].filter((r) => matches(r, where)).length,
    ),
    updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
      let count = 0;
      for (const r of rows.values()) {
        if (matches(r, where)) {
          Object.assign(r, data, { updatedAt: new Date() });
          count++;
        }
      }
      return { count };
    }),
    update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
      const r = rows.get(where.id)!;
      for (const [k, v] of Object.entries(data)) {
        const inc = v && typeof v === 'object' && 'increment' in (v as object) ? (v as unknown as { increment: number }).increment : null;
        (r as Record<string, unknown>)[k] = inc === null ? v : (Number((r as Record<string, unknown>)[k]) || 0) + inc;
      }
      return r;
    }),
  };
  return { prisma: { electricityOrder }, rows };
}

describe('ElectricityService', () => {
  let cfg: ElectricityConfig;
  let db: ReturnType<typeof memoryPrisma>;
  let service: ElectricityService;
  const redis = { publish: jest.fn().mockResolvedValue(undefined) };
  const platformConfig = {
    get: () => ({ electricity: cfg }),
    update: jest.fn(async (patch: { electricity: Partial<ElectricityConfig> }) => {
      cfg = { ...cfg, ...patch.electricity };
    }),
  };
  let demoIds: string[] = [];
  let fetchMock: jest.Mock;
  /** Statut de paiement renvoyé par payment-service, par commande. */
  let payStatus: Record<string, { isPaid: boolean; paymentStatus: string | null }>;
  let refundOk = true;
  let smsOk = true;
  /** Réponse d'auth-service : 200 avec { success: false } quand le SMS n'est pas parti. */
  let smsSuccess = true;
  let visionResult: Record<string, unknown> | null = null;
  /** Solde SENGA chez Enka (faux service revendeur). */
  let vendorBalance = 0;
  const vendor = {
    balance: jest.fn(async () => vendorBalance),
    recordSale: jest.fn(async (_p: string, _id: string, amount: number) => {
      vendorBalance -= amount;
      return { balanceCdf: vendorBalance, entryId: 'e', duplicate: false };
    }),
    reserveSale: jest.fn(async (_p: string, _id: string, amount: number) => {
      if (vendorBalance < amount) return { reserved: false, duplicate: false, balanceCdf: vendorBalance };
      vendorBalance -= amount;
      return { reserved: true, duplicate: false, balanceCdf: vendorBalance };
    }),
    reverseSale: jest.fn(async () => ({ reversed: true })),
  };
  const enkaClient = { isConnected: jest.fn(() => false), vend: jest.fn() };

  const agentA = { id: 'agent-a', name: 'Agent A' };
  const agentB = { id: 'agent-b', name: 'Agent B' };
  // Taux 2 000 FC pour 1 $ : 10 $ = 20 000 FC, frais 0,50 $ = 1 000 FC.
  const order = {
    amountUsd: 10,
    meterNumber: '0123 4567 890',
    holderName: 'Jean Mukendi',
    phone: '0812345678',
  };

  const calls = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part));

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-14T09:00:00Z') }); // lundi 10 h à Kinshasa
    cfg = { ...ELECTRICITY_DEFAULTS, enabled: true, enkaRateCdfPerUsd: 2000, enkaRateUpdatedAt: '2026-12-14T08:00:00Z' };
    db = memoryPrisma();
    payStatus = {};
    refundOk = true;
    smsOk = true;
    smsSuccess = true;
    visionResult = null;
    vendorBalance = 0;
    Object.values(vendor).forEach((f) => f.mockClear());
    enkaClient.isConnected.mockReset().mockReturnValue(false);
    enkaClient.vend.mockReset();
    redis.publish.mockClear();
    fetchMock = jest.fn(async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes('/internal/services/payment-status')) {
        const ids = JSON.parse(init?.body ?? '{}').referenceIds as string[];
        const out: Record<string, unknown> = {};
        for (const id of ids) out[id] = payStatus[id] ?? { isPaid: false, paymentStatus: null };
        return { ok: true, json: async () => out };
      }
      if (u.includes('/payment-status')) {
        const id = u.split('/').slice(-2)[0];
        return { ok: true, json: async () => payStatus[id] ?? { isPaid: false, paymentStatus: null } };
      }
      if (u.includes('/internal/sms')) return { ok: smsOk, json: async () => ({ success: smsSuccess }) };
      if (u.includes('/internal/ai/vision')) {
        return { ok: true, json: async () => ({ available: !!visionResult, result: visionResult }) };
      }
      if (u.includes('/refund-to-wallet')) {
        return refundOk
          ? { ok: true, json: async () => ({ success: true, refunded: true }) }
          : { ok: false, json: async () => ({ message: 'Service de paiement indisponible' }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    global.fetch = fetchMock as never;
    service = new ElectricityService(
      db.prisma as never,
      redis as never,
      platformConfig as never,
      vendor as never,
      enkaClient as never,
    );
    demoIds = [];
    jest.spyOn(service, 'demoUserIds').mockImplementation(async () => demoIds);
  });

  afterEach(() => jest.useRealTimers());

  describe('comptes démo (revue Apple / Google)', () => {
    it('ne peuvent pas acheter de vrai courant', async () => {
      demoIds = ['demo-1'];
      await expect(service.create('demo-1', order)).rejects.toThrow(/démonstration/);
      await expect(service.create('user-1', order)).resolves.toMatchObject({ status: 'AWAITING_PAYMENT' });
    });

    it('leurs anciennes commandes sont cachées aux agents et au point du jour', async () => {
      const demo = await paidOrder();
      const real = await service.create('user-2', order);
      payStatus[real.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
      await service.onPaymentCompleted(real.id);
      await db.prisma.electricityOrder.updateMany({ where: { id: demo.id }, data: { userId: 'demo-1' } });
      demoIds = ['demo-1'];
      for (const filter of [undefined, 'all', 'unpaid']) {
        const ids = (await service.agentList(filter, agentA)).orders.map((o) => o.id);
        expect(ids).not.toContain(demo.id);
      }
      expect((await service.agentList(undefined, agentA)).orders.map((o) => o.id)).toContain(real.id);
    });
  });

  it('historique : seulement les commandes terminées ou remboursées', async () => {
    const open = await paidOrder();
    const done = await paidOrder();
    const refunded = await paidOrder();
    await db.prisma.electricityOrder.updateMany({ where: { id: done.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
    await db.prisma.electricityOrder.updateMany({ where: { id: refunded.id }, data: { status: 'REFUNDED', refundedAt: new Date() } });
    const ids = (await service.agentList('history', agentA, '2026-11-01', [], '2026-12-31')).orders.map((o) => o.id);
    expect(ids).toEqual(expect.arrayContaining([done.id, refunded.id]));
    expect(ids).not.toContain(open.id);
  });

  async function paidOrder() {
    const created = await service.create('user-1', order);
    payStatus[created.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
    await service.onPaymentCompleted(created.id);
    return created;
  }

  describe('client', () => {
    it('crée une commande : compteur nettoyé, frais et total', async () => {
      const res = await service.create('user-1', order);
      expect(res).toMatchObject({
        status: 'AWAITING_PAYMENT',
        meterNumber: '01234567890',
        phone: '+243812345678',
        amountCdf: 20000,
        feeCdf: 1000,
        totalCdf: 21000,
        paymentReady: true,
        outsideHours: false,
      });
    });

    it('refuse si le service est désactivé', async () => {
      cfg.enabled = false;
      await expect(service.create('user-1', order)).rejects.toThrow(/pas disponible/);
    });

    it('refuse un montant hors limites et un compteur invalide', async () => {
      await expect(service.create('user-1', { ...order, amountUsd: 2 })).rejects.toThrow(/minimum/);
      await expect(service.create('user-1', { ...order, meterNumber: 'ABC' })).rejects.toThrow(/compteur/);
      await expect(service.create('user-1', { ...order, phone: '12' })).rejects.toThrow(/téléphone/);
    });

    it('hors horaires : accepte avec avertissement, ou refuse selon le réglage', async () => {
      jest.setSystemTime(new Date('2026-12-13T10:00:00Z')); // dimanche
      const res = await service.create('user-1', order);
      expect(res.outsideHours).toBe(true);
      expect(res.notice).toMatch(/traitée à l’ouverture/);
      cfg.hoursMode = 'BLOCK_OUTSIDE';
      await expect(service.create('user-1', order)).rejects.toThrow(/fermé/);
    });

    it('limite les commandes non payées', async () => {
      for (let i = 0; i < 3; i++) await service.create('user-1', order);
      await expect(service.create('user-1', order)).rejects.toThrow(/non payées/);
    });

    it('annulation : possible avant paiement, refusée si un paiement est en cours', async () => {
      const a = await service.create('user-1', order);
      expect((await service.cancelMine('user-1', a.id)).status).toBe('CANCELLED');
      const b = await service.create('user-1', order);
      payStatus[b.id] = { isPaid: false, paymentStatus: 'PENDING' };
      await expect(service.cancelMine('user-1', b.id)).rejects.toThrow(/en cours/);
      await expect(service.cancelMine('user-2', b.id)).rejects.toThrow(/introuvable/);
    });

    it('le code de recharge n’apparaît qu’une fois la commande terminée', async () => {
      const created = await paidOrder();
      expect((await service.getMine('user-1', created.id)).rechargeCode).toBeNull();
      await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      expect((await service.getMine('user-1', created.id)).rechargeCode).toBe('1234 5678 9012');
    });

    it('preuve pour l’agent : heure du SMS, nombre d’envois, code vu dans l’app', async () => {
      const created = await paidOrder();
      await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      let row = db.rows.get(created.id)!;
      expect(row.codeSmsCount).toBe(1);
      expect(row.codeSmsAt).toBeInstanceOf(Date);
      expect(row.codeViewedAt ?? null).toBeNull();
      await service.resendCodeSms(created.id, agentA);
      expect(db.rows.get(created.id)!.codeSmsCount).toBe(2);
      await service.getMine('user-1', created.id);
      row = db.rows.get(created.id)!;
      const seen = row.codeViewedAt;
      expect(seen).toBeInstanceOf(Date);
      await service.getMine('user-1', created.id);
      expect(db.rows.get(created.id)!.codeViewedAt).toBe(seen);
      expect(service.formatForAgent(row, agentA)).toMatchObject({ codeSmsCount: 2, codeViewedAt: seen });
    });

    it('infos de paiement : total, prépayé (pas d’espèces), sans chauffeur', async () => {
      const created = await service.create('user-1', order);
      expect(await service.paymentInfo(created.id)).toMatchObject({
        amountCdf: 21000,
        paymentReady: true,
        cashAllowed: false,
        driverId: null,
        userId: 'user-1',
      });
    });
  });

  describe('dollars (Enka vend en $)', () => {
    it('prix en $ converti au taux Enka, taux figé sur la commande', async () => {
      const res = await service.create('user-1', { ...order, amountUsd: 20 });
      expect(res).toMatchObject({
        amountUsd: 20,
        feeUsd: 0.5,
        totalUsd: 20.5,
        amountCdf: 40000,
        feeCdf: 1000,
        totalCdf: 41000,
        rateCdfPerUsd: 2000,
        payCurrency: 'CDF',
        amountLabel: '20 $',
      });
      cfg.enkaRateCdfPerUsd = 3000;
      // Le taux change : la commande déjà créée garde le sien.
      expect((await service.getMine('user-1', res.id)).totalCdf).toBe(41000);
      expect(service.estimate({ amountUsd: 20 })).toMatchObject({ totalCdf: 61500, totalUsd: 20.5 });
    });

    it('paiement en $ : le service de paiement encaisse les dollars par Mobile Money', async () => {
      const res = await service.create('user-1', { ...order, payCurrency: 'USD' });
      expect(await service.paymentInfo(res.id)).toMatchObject({ amountCdf: 21000, currency: 'USD', amountUsd: 10.5 });
      const fc = await service.create('user-1', order);
      const info = await service.paymentInfo(fc.id);
      expect(info).toMatchObject({ amountCdf: 21000 });
      expect(info).not.toHaveProperty('currency');
    });

    it('payé en $ puis « Impossible » : remboursé en FC au taux de la commande', async () => {
      const created = await service.create('user-1', { ...order, payCurrency: 'USD' });
      payStatus[created.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
      await service.onPaymentCompleted(created.id);
      await service.markImpossible(created.id, agentA, 'Compteur inconnu chez Enka');
      const sms = calls('/internal/sms').map(([, init]) => String((init as { body?: string }).body));
      expect(sms.join(' ')).toMatch(/21[\s\u00a0\u202f.]?000 FC \(10,50 \$ au taux de votre commande\)/);
    });

    it('ancienne app (montant en FC) : converti en $ au taux Enka', async () => {
      const { amountUsd: _usd, ...legacy } = order;
      const res = await service.create('user-1', { ...legacy, amountCdf: 30000 });
      expect(res).toMatchObject({ amountUsd: 15, amountCdf: 30000 });
      // 25 000 FC au taux 2 000 = 12,5 $ → 12 $ (dollar inférieur), soit 24 000 FC.
      expect(await service.create('user-1', { ...legacy, amountCdf: 25000 })).toMatchObject({ amountUsd: 12, amountCdf: 24000 });
      expect(service.publicConfig()).toMatchObject({ minAmountCdf: 10000, maxAmountCdf: 1_000_000, feeFixedCdf: 1000 });
    });

    it('sans taux Enka : service fermé, commande refusée', async () => {
      cfg.enkaRateCdfPerUsd = 0;
      expect(service.publicConfig().enabled).toBe(false);
      await expect(service.create('user-1', order)).rejects.toThrow(/taux/);
    });

    it('le SMS du code indique le montant en $', async () => {
      const created = await paidOrder();
      await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      expect(service.codeMessage(await (db.prisma.electricityOrder.findUnique({ where: { id: created.id } }) as Promise<ElectricityOrder>))).toMatch(/10 \$/);
    });

    it('réglages : la date du taux est posée par le serveur quand le taux change', async () => {
      await service.updateSettings({ enkaRateCdfPerUsd: 2900, enkaRateUpdatedAt: '2020-01-01T00:00:00Z' });
      expect(cfg.enkaRateCdfPerUsd).toBe(2900);
      expect(cfg.enkaRateUpdatedAt).toBe(new Date('2026-12-14T09:00:00Z').toISOString());
      await service.updateSettings({ enkaRateCdfPerUsd: 2900, feeFixedUsd: 1 });
      expect(cfg.enkaRateUpdatedAt).toBe(new Date('2026-12-14T09:00:00Z').toISOString());
    });
  });

  describe('paiement', () => {
    it('payment.completed → commande payée, visible par les agents', async () => {
      const created = await paidOrder();
      expect(db.rows.get(created.id)?.status).toBe('PAID');
      const list = await service.agentList(undefined, agentA);
      expect(list.orders.map((o) => o.id)).toContain(created.id);
    });

    it('événement manqué : la liste agent rattrape les commandes payées', async () => {
      const created = await service.create('user-1', order);
      payStatus[created.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
      const list = await service.agentList(undefined, agentA);
      expect(list.orders.find((o) => o.id === created.id)?.status).toBe('PAID');
    });

    it('paiement arrivé après annulation → remboursé sur le wallet', async () => {
      const created = await service.create('user-1', order);
      await service.cancelMine('user-1', created.id);
      await service.onPaymentCompleted(created.id);
      expect(calls('/refund-to-wallet')).toHaveLength(1);
      expect(db.rows.get(created.id)?.status).toBe('CANCELLED');
    });
  });

  describe('villes (Beni, Butembo…)', () => {
    it('la config publique liste les villes servies', () => {
      expect(service.publicConfig().cities).toEqual([
        { id: 'beni', name: 'Beni' },
        { id: 'butembo', name: 'Butembo' },
      ]);
    });

    it('refuse une ville non servie, garde la ville choisie', async () => {
      await expect(service.create('user-1', { ...order, city: 'kinshasa' })).rejects.toThrow(/Beni, Butembo/);
      const res = await service.create('user-1', { ...order, city: 'Beni' });
      expect(res).toMatchObject({ city: 'beni', cityName: 'Beni' });
      const stamp = calls('/internal/users/user-1/home-city');
      expect(stamp).toHaveLength(1);
      expect(JSON.parse(stamp[0][1].body)).toEqual({ city: 'Beni' });
    });

    it('chaque agent ne voit que les commandes de sa ville (et celles sans ville)', async () => {
      cfg.agentCities = { 'agent-beni': 'beni', 'agent-butembo': 'butembo' };
      const beni = await service.create('user-1', { ...order, city: 'beni' });
      const butembo = await service.create('user-2', { ...order, city: 'butembo' });
      const old = await service.create('user-3', order);
      for (const o of [beni, butembo, old]) {
        payStatus[o.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
        await service.onPaymentCompleted(o.id);
      }
      const ids = async (agentId: string) =>
        (await service.agentList('open', { id: agentId })).orders.map((o) => o.id).sort();
      expect(await ids('agent-beni')).toEqual([beni.id, old.id].sort());
      expect(await ids('agent-butembo')).toEqual([butembo.id, old.id].sort());
      // Sans ville (propriétaire, responsable) : toutes les commandes.
      expect(await ids('owner')).toEqual([beni.id, butembo.id, old.id].sort());
      expect((await service.agentList('open', { id: 'agent-beni' })).agentCityName).toBe('Beni');

      // Transfert : la commande de Beni est donnée à l'agent de Butembo (agent de Beni absent).
      const moved = await service.transfer(beni.id, { id: 'agent-butembo', name: 'Agent Butembo' });
      expect(moved).toMatchObject({ status: 'IN_PROGRESS', agentUserId: 'agent-butembo', city: 'beni' });
      const mine = (await service.agentList('mine', { id: 'agent-butembo' })).orders.map((o) => o.id);
      expect(mine).toContain(beni.id);
      // Une commande déjà terminée ne se transfère plus.
      await service.complete(beni.id, { id: 'agent-butembo', name: 'Agent Butembo' }, { rechargeCode: '12345678' });
      await expect(service.transfer(beni.id, { id: 'agent-beni', name: 'B' })).rejects.toThrow(/non transférable/);
    });

    it('ce que chaque ville rapporte : classé du plus grand gain au plus petit', async () => {
      const beni1 = await service.create('user-1', { ...order, city: 'beni' });
      const beni2 = await service.create('user-2', { ...order, city: 'beni' });
      const butembo = await service.create('user-3', { ...order, city: 'butembo' });
      for (const o of [beni1, beni2, butembo]) {
        payStatus[o.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
        await service.onPaymentCompleted(o.id);
      }
      await service.complete(beni1.id, agentA, { rechargeCode: '11111111' });
      await service.complete(beni2.id, agentA, { rechargeCode: '22222222' });
      await service.complete(butembo.id, agentA, { rechargeCode: '33333333' });
      const stats = await service.cityStats();
      expect(stats.cities.map((c) => c.cityName)).toEqual(['Beni', 'Butembo']);
      expect(stats.cities[0]).toMatchObject({ completedCount: 2, soldUsd: 20 });
      expect(stats.cities[0].feesCdf).toBe(2 * stats.cities[1].feesCdf);
      expect(stats.totals.completedCount).toBe(3);
      expect(stats.totals.netCdf).toBe(stats.totals.feesCdf - stats.totals.agentSharesCdf);
    });
  });

  describe('agent', () => {
    it('plusieurs agents : une commande prise est réservée à son agent', async () => {
      const created = await paidOrder();
      await service.take(created.id, agentA);
      await expect(service.take(created.id, agentB)).rejects.toThrow(/Agent A/);
      await expect(service.complete(created.id, agentB, { rechargeCode: '12345678' })).rejects.toThrow(/Agent A/);
      // Avec le droit « réglages », on peut quand même la traiter.
      const done = await service.complete(created.id, agentB, { rechargeCode: '12345678' }, true);
      expect(done.status).toBe('COMPLETED');
      expect(done.agentUserId).toBe('agent-a');
    });

    it('un seul agent : pas de réservation', async () => {
      cfg.agentsMode = 'SINGLE';
      const created = await paidOrder();
      await service.take(created.id, agentA);
      const done = await service.complete(created.id, agentB, { rechargeCode: '12345678' });
      expect(done.status).toBe('COMPLETED');
    });

    it('rendre une commande la remet dans la file', async () => {
      const created = await paidOrder();
      await service.take(created.id, agentA);
      await expect(service.release(created.id, agentB)).rejects.toThrow(/Agent A/);
      expect((await service.release(created.id, agentA)).status).toBe('PAID');
    });

    it('« Acheté » : code + photo envoyés au client (notification + SMS)', async () => {
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, {
        rechargeCode: ' 1234 5678  9012 ',
        receiptPhotoUrl: '/api/uploads/electricity/abc.jpg',
      });
      expect(done).toMatchObject({
        status: 'COMPLETED',
        rechargeCode: '1234 5678 9012',
        receiptPhotoUrl: '/api/uploads/electricity/abc.jpg',
        agentUserId: 'agent-a',
        agentShareCdf: 0,
      });
      expect(redis.publish).toHaveBeenCalledWith(
        MOVA_EVENTS.SERVICE_STATUS_UPDATED,
        expect.objectContaining({ serviceType: 'ELECTRICITY', userId: 'user-1', message: expect.stringContaining('1234 5678 9012') }),
      );
      const sms = calls('/internal/sms');
      expect(sms).toHaveLength(1);
      expect(JSON.parse(sms[0][1].body)).toMatchObject({ phone: '+243812345678', text: expect.stringContaining('1234 5678 9012') });
      await expect(service.complete(created.id, agentA, { rechargeCode: '99999999' })).rejects.toThrow(/déjà traitée/);
    });

    it('refuse un code vide ou une photo venue d’ailleurs', async () => {
      const created = await paidOrder();
      await expect(service.complete(created.id, agentA, { rechargeCode: '' })).rejects.toThrow(/code de recharge/);
      await expect(
        service.complete(created.id, agentA, { rechargeCode: '12345678', receiptPhotoUrl: 'http://x/y.jpg' }),
      ).rejects.toThrow(/Photo/);
    });

    it('part des frais versée à l’agent (une fois)', async () => {
      cfg.agentPayMode = 'FEE_SHARE';
      cfg.agentSharePercent = 50;
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, { rechargeCode: '12345678' });
      expect(done.agentShareCdf).toBe(500);
      const bonus = calls('/internal/wallets/agent-a/platform-bonus');
      expect(bonus).toHaveLength(1);
      expect(JSON.parse(bonus[0][1].body)).toMatchObject({
        amountCdf: 500,
        reference: `ELECTRICITY_AGENT_SHARE:${created.id}`,
      });
    });

    it('frais SENGA versés à la trésorerie comme une commission (et rattrapage idempotent)', async () => {
      cfg.agentPayMode = 'FEE_SHARE';
      cfg.agentSharePercent = 50;
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, { rechargeCode: '12345678' });
      const fee = calls('/internal/platform/fee');
      expect(fee).toHaveLength(1);
      expect(JSON.parse(fee[0][1].body)).toMatchObject({
        amountCdf: done.feeCdf,
        reference: `PLATFORM_FEE:ELECTRICITY:${created.id}`,
      });
      expect(done.feeCdf).toBeGreaterThan(0);
      // Rattrapage : même référence (payment-service ne crédite qu'une fois).
      expect(await service.backfillPlatformFees()).toEqual({ orders: 1 });
      const again = calls('/internal/platform/fee');
      expect(again).toHaveLength(2);
      expect(JSON.parse(again[1][1].body).reference).toBe(`PLATFORM_FEE:ELECTRICITY:${created.id}`);
    });

    it('photo du reçu ajoutée après coup', async () => {
      const created = await paidOrder();
      await expect(service.setReceiptPhoto(created.id, agentA, '/api/uploads/electricity/r.jpg')).rejects.toThrow(/Acheté/);
      await service.complete(created.id, agentA, { rechargeCode: '12345678' });
      const res = await service.setReceiptPhoto(created.id, agentA, '/api/uploads/electricity/r.jpg');
      expect(res.receiptPhotoUrl).toBe('/api/uploads/electricity/r.jpg');
    });

    it('« Impossible » : remboursement wallet automatique + message au client', async () => {
      const created = await paidOrder();
      const res = await service.markImpossible(created.id, agentA, 'Compteur inconnu chez Enka');
      expect(res.status).toBe('REFUNDED');
      expect(res.failureReason).toBe('Compteur inconnu chez Enka');
      expect(calls('/refund-to-wallet')).toHaveLength(1);
      expect(redis.publish).toHaveBeenCalledWith(
        MOVA_EVENTS.SERVICE_STATUS_UPDATED,
        expect.objectContaining({ status: 'REFUNDED', message: expect.stringMatching(/remboursés/) }),
      );
      // Rejoué : rien de plus.
      await service.markImpossible(created.id, agentA, 'Compteur inconnu chez Enka');
      expect(calls('/refund-to-wallet')).toHaveLength(1);
    });

    it('remboursement en échec : reste « en cours » et peut être relancé', async () => {
      const created = await paidOrder();
      refundOk = false;
      await expect(service.markImpossible(created.id, agentA, 'Guichet fermé')).rejects.toThrow(/indisponible/);
      expect(db.rows.get(created.id)?.status).toBe('REFUND_PENDING');
      await expect(service.complete(created.id, agentA, { rechargeCode: '12345678' })).rejects.toThrow(/non disponible/);
      refundOk = true;
      expect((await service.markImpossible(created.id, agentA, 'Guichet fermé')).status).toBe('REFUNDED');
    });

    it('impossible de rembourser une commande non payée', async () => {
      const created = await service.create('user-1', order);
      await expect(service.markImpossible(created.id, agentA, 'Compteur inconnu')).rejects.toThrow(/non remboursable/);
      expect(calls('/refund-to-wallet')).toHaveLength(0);
    });
  });

  describe('notification aux agents (page fermée)', () => {
    const alerts = () => redis.publish.mock.calls.filter(([c]) => c === 'electricity.agent.alert').map(([, p]) => p);

    it('commande payée : une seule alerte, sans donnée du client', async () => {
      const o = await paidOrder();
      await jest.advanceTimersByTimeAsync(0);
      expect(alerts()).toEqual([
        { kind: 'PAID', orderId: o.id, amountLabel: '10 $', cityName: null, agentUserId: null, excludeUserIds: [] },
      ]);
      await service.onPaymentCompleted(o.id);
      await jest.advanceTimersByTimeAsync(0);
      expect(alerts()).toHaveLength(1);
      expect(JSON.stringify(alerts())).not.toMatch(/Mukendi|812345678|4567/);
    });

    it('transfert : seulement l’agent choisi ; message : l’agent qui a la commande', async () => {
      const o = await paidOrder();
      await service.transfer(o.id, agentB);
      await jest.advanceTimersByTimeAsync(0);
      expect(alerts().at(-1)).toMatchObject({ kind: 'TRANSFER', agentUserId: 'agent-b' });
      await service.alertAgents(o.id, 'CHAT');
      expect(alerts().at(-1)).toMatchObject({ kind: 'CHAT', agentUserId: 'agent-b' });
    });
  });

  describe('point de caisse', () => {
    it('avance de caisse : reste théorique ; remboursement : dû à l’agent', async () => {
      cfg.dailyAdvanceCdf = 100_000;
      const a = await paidOrder();
      await service.complete(a.id, agentA, { rechargeCode: '12345678' });
      db.prisma.electricityOrder.findMany.mockImplementationOnce(async () => [
        { amountCdf: 20000, feeCdf: 1000, agentShareCdf: 0, agentUserId: 'agent-a', agentName: 'Agent A' },
      ] as never);
      const sum = await service.daySummary();
      expect(sum).toMatchObject({ completedCount: 1, boughtCdf: 20000, feesCdf: 1000, advanceLeftCdf: 80_000, owedToAgentCdf: null });
      cfg.cashFloatMode = 'REIMBURSE';
      db.prisma.electricityOrder.findMany.mockImplementationOnce(async () => [
        { amountCdf: 20000, feeCdf: 1000, agentShareCdf: 0, agentUserId: 'agent-a', agentName: 'Agent A' },
      ] as never);
      expect(await service.daySummary()).toMatchObject({ owedToAgentCdf: 20000, advanceLeftCdf: null });
    });

    it('journée de Kinshasa (UTC+1)', () => {
      const { start, end, day } = kinshasaDayBounds('2026-12-14');
      expect(day).toBe('2026-12-14');
      expect(start.toISOString()).toBe('2026-12-13T23:00:00.000Z');
      expect(end.toISOString()).toBe('2026-12-14T23:00:00.000Z');
    });

    it('réglages : enregistrés via la config plateforme', async () => {
      const res = await service.updateSettings({ feeMode: 'PERCENT', feePercent: 3 });
      expect(platformConfig.update).toHaveBeenCalledWith({ electricity: { feeMode: 'PERCENT', feePercent: 3 } });
      expect(res.settings.feeMode).toBe('PERCENT');
    });
  });

  describe('recharge par SENGA (compte revendeur Enka)', () => {
    it('désactivée : le code vient toujours du guichet, le solde n’est pas touché', async () => {
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, { rechargeCode: '1111 2222 3333', source: 'RESELLER' });
      expect(done.vendSource).toBe('COUNTER');
      expect(vendor.recordSale).not.toHaveBeenCalled();
      expect((await service.agentList('open', agentA)).reseller).toEqual({ enabled: false });
    });

    it('mode portail : la vente est déduite du solde et sort du point de caisse de l’agent', async () => {
      cfg.resellerEnabled = true;
      vendorBalance = 100_000;
      const a = await paidOrder();
      const b = await paidOrder();
      await service.complete(a.id, agentA, { rechargeCode: '1111 2222 3333', source: 'RESELLER' });
      await service.complete(b.id, agentA, { rechargeCode: '4444 5555 6666' });
      expect(vendor.recordSale).toHaveBeenCalledTimes(1);
      expect(vendorBalance).toBe(80_000);
      const list = await service.agentList('open', agentA);
      expect(list.reseller).toMatchObject({ enabled: true, mode: 'PORTAL', balanceCdf: 80_000 });
      const sum = await service.daySummary();
      expect(sum).toMatchObject({ boughtCdf: 20_000, resellerSoldCdf: 20_000, resellerCount: 1 });
    });

    it('mode automatique sans connexion Enka : rien ne change, la commande reste aux agents', async () => {
      cfg.resellerEnabled = true;
      cfg.resellerMode = 'API';
      vendorBalance = 100_000;
      const created = await paidOrder();
      expect(db.rows.get(created.id)?.status).toBe('PAID');
      expect(vendor.reserveSale).not.toHaveBeenCalled();
    });

    it('mode automatique connecté : code obtenu, client prévenu, solde débité', async () => {
      cfg.resellerEnabled = true;
      cfg.resellerMode = 'API';
      vendorBalance = 100_000;
      enkaClient.isConnected.mockReturnValue(true);
      enkaClient.vend.mockResolvedValue({ rechargeCode: '9999 8888 7777' });
      const created = await service.create('user-1', order);
      payStatus[created.id] = { isPaid: true, paymentStatus: 'COMPLETED' };
      await service.onPaymentCompleted(created.id);
      await jest.runAllTimersAsync();
      const row = db.rows.get(created.id)!;
      expect(row).toMatchObject({ status: 'COMPLETED', vendSource: 'API', rechargeCode: '9999 8888 7777' });
      expect(vendorBalance).toBe(80_000);
      expect(redis.publish).toHaveBeenCalled();
    });

    it('mode automatique : solde insuffisant ou panne Enka → retour aux agents, montant rendu', async () => {
      cfg.resellerEnabled = true;
      cfg.resellerMode = 'API';
      enkaClient.isConnected.mockReturnValue(true);
      vendorBalance = 5_000;
      const poor = await paidOrder();
      expect(await service.tryAutoVend(poor.id)).toBe(false);
      expect(db.rows.get(poor.id)).toMatchObject({ status: 'PAID', agentUserId: null });

      vendorBalance = 100_000;
      enkaClient.vend.mockRejectedValue(new Error('délai dépassé'));
      expect(await service.tryAutoVend(poor.id)).toBe(false);
      expect(vendor.reverseSale).toHaveBeenCalledWith('Enka', poor.id, expect.stringMatching(/délai dépassé/));
      expect(db.rows.get(poor.id)).toMatchObject({ status: 'PAID', agentUserId: null });
      // L'agent peut toujours la traiter au guichet.
      const done = await service.complete(poor.id, agentA, { rechargeCode: '1234 5678 9012' });
      expect(done.status).toBe('COMPLETED');
    });
  });

  describe('SMS du code et lecture du reçu', () => {
    it('SMS refusé (crédit épuisé) : la commande le signale, le message WhatsApp est prêt, le renvoi réessaie', async () => {
      smsOk = false;
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      expect(done.codeSmsSent).toBe(false);
      expect(done.codeMessage).toContain('Code de recharge : 1234 5678 9012');
      await expect(service.resendCodeSms(created.id, agentA)).rejects.toThrow(/WhatsApp/);
      smsOk = true;
      expect((await service.resendCodeSms(created.id, agentA)).codeSmsSent).toBe(true);
    });

    it('le SMS du code part avec le motif « electricity_code » (autorisé comme un code d’accès)', async () => {
      const created = await paidOrder();
      await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      await service.resendCodeSms(created.id, agentA);
      const purposes = calls('/internal/sms').map(([, init]) => JSON.parse(String((init as { body?: string }).body)).purpose);
      expect(purposes).toEqual(['electricity_code', 'electricity_code']);
    });

    it('SMS refusé par auth-service (200 mais success: false) : compté comme non parti', async () => {
      smsSuccess = false;
      const created = await paidOrder();
      const done = await service.complete(created.id, agentA, { rechargeCode: '1234 5678 9012' });
      expect(done.codeSmsSent).toBe(false);
      await expect(service.resendCodeSms(created.id, agentA)).rejects.toThrow(/WhatsApp/);
    });

    it('le renvoi du SMS exige une commande terminée', async () => {
      const created = await paidOrder();
      await expect(service.resendCodeSms(created.id, agentA)).rejects.toThrow(/Acheté/);
    });

    it('lit le code sur la photo et signale un compteur ou un montant différent', async () => {
      const created = await paidOrder();
      const photo = '/api/uploads/electricity/recu-1.jpg';
      visionResult = {
        isReceipt: true,
        readable: true,
        rechargeCode: '1234 5678 9012 3456 7890',
        meterNumber: '01234567890',
        amountUsd: 10,
        amountCdf: null,
        kwh: 40,
        notes: '',
      };
      expect(await service.readReceipt(created.id, photo)).toMatchObject({
        available: true,
        rechargeCode: '1234 5678 9012 3456 7890',
        warnings: [],
      });
      visionResult = { ...visionResult, meterNumber: '99999999', amountUsd: 50 };
      const res = await service.readReceipt(created.id, photo);
      expect(res.warnings.join(' ')).toMatch(/compteur/);
      expect(res.warnings.join(' ')).toMatch(/Montant/);
    });

    it('code illisible ou IA indisponible : rien n’est pré-rempli', async () => {
      const created = await paidOrder();
      const photo = '/api/uploads/electricity/recu-2.jpg';
      visionResult = { isReceipt: true, readable: false, rechargeCode: null, meterNumber: null, amountCdf: null, kwh: null, notes: '' };
      expect((await service.readReceipt(created.id, photo)).rechargeCode).toBeNull();
      visionResult = null;
      expect(await service.readReceipt(created.id, photo)).toMatchObject({ available: false, rechargeCode: null });
      await expect(service.readReceipt(created.id, 'https://exemple.com/x.jpg')).rejects.toThrow(/Téléversez/);
    });
  });
});
