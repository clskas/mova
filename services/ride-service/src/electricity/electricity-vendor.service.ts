import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ElectricityVendorEntryKind, Prisma } from '@prisma/client';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';

/** Qui a fait l'opération (affiché dans l'historique). */
export type VendorActor = { userId?: string | null; name?: string | null };

const MAX_AMOUNT_CDF = 1_000_000_000;

/** Code généré par un agent sur le portail revendeur. */
export function vendorSaleReference(orderId: string) {
  return `ENKA_SALE:${orderId}`;
}

/** Montant réservé pour une recharge automatique (annulable si la connexion échoue). */
export function vendorAutoSaleReference(orderId: string) {
  return `ENKA_AUTO_SALE:${orderId}`;
}

function vendorReversalReference(orderId: string) {
  return `ENKA_REVERSAL:${orderId}`;
}

function bad(message: string): never {
  throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, message);
}

/**
 * Solde virtuel de SENGA chez Enka (compte revendeur).
 * SENGA achète du crédit à Enka (TOPUP) ; chaque code généré pour un client le diminue (SALE).
 */
@Injectable()
export class ElectricityVendorService {
  private readonly logger = new Logger(ElectricityVendorService.name);

  constructor(private prisma: PrismaService) {}

  private key(provider: string) {
    return String(provider || 'ENKA').toUpperCase().slice(0, 40);
  }

  async balance(provider: string): Promise<number> {
    const row = await this.prisma.electricityVendorAccount.findUnique({ where: { provider: this.key(provider) } });
    return row?.balanceCdf ?? 0;
  }

  /** Solde + historique (filtré par mois « AAAA-MM », heure de Kinshasa). */
  async statement(provider: string, lowThresholdCdf: number, query?: { month?: string; take?: number }) {
    const key = this.key(provider);
    const account = await this.prisma.electricityVendorAccount.findUnique({ where: { provider: key } });
    const balanceCdf = account?.balanceCdf ?? 0;
    const where: Prisma.ElectricityVendorEntryWhereInput = { provider: key };
    let month: { key: string; inCdf: number; outCdf: number; salesCount: number; openingCdf: number; closingCdf: number } | null =
      null;
    if (query?.month && /^\d{4}-\d{2}$/.test(query.month)) {
      const [y, m] = query.month.split('-').map(Number);
      const start = new Date(Date.UTC(y, m - 1, 1) - 3_600_000);
      const end = new Date(Date.UTC(y, m, 1) - 3_600_000);
      where.createdAt = { gte: start, lt: end };
      const before = await this.prisma.electricityVendorEntry.findFirst({
        where: { provider: key, createdAt: { lt: start } },
        orderBy: { createdAt: 'desc' },
      });
      month = { key: query.month, inCdf: 0, outCdf: 0, salesCount: 0, openingCdf: before?.balanceAfterCdf ?? 0, closingCdf: 0 };
    }
    const take = Math.min(Math.max(Number(query?.take) || 200, 1), 1000);
    const entries = await this.prisma.electricityVendorEntry.findMany({ where, orderBy: { createdAt: 'desc' }, take });
    if (month) {
      for (const e of entries) {
        if (e.amountCdf > 0) month.inCdf += e.amountCdf;
        else month.outCdf += -e.amountCdf;
        if (e.kind === ElectricityVendorEntryKind.SALE) month.salesCount += 1;
      }
      month.closingCdf = entries[0]?.balanceAfterCdf ?? month.openingCdf;
    }
    return {
      provider: key,
      balanceCdf,
      lowThresholdCdf,
      low: balanceCdf < lowThresholdCdf,
      month,
      entries: entries.map((e) => ({
        id: e.id,
        kind: e.kind,
        amountCdf: e.amountCdf,
        balanceAfterCdf: e.balanceAfterCdf,
        orderId: e.orderId,
        note: e.note,
        receiptUrl: e.receiptUrl,
        createdByName: e.createdByName,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }

  private receipt(url?: string | null) {
    if (!url) return null;
    const u = String(url).trim();
    if (/^\/api\/uploads\/electricity\/[A-Za-z0-9._-]+$/.test(u) || /^https:\/\/\S+$/.test(u)) return u.slice(0, 500);
    bad('Photo du reçu invalide : téléversez-la depuis cette page.');
  }

  private requestKey(requestId?: string) {
    const k = String(requestId ?? '').trim();
    if (/^[A-Za-z0-9-]{8,64}$/.test(k)) return k;
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /** Écrit un mouvement et met à jour le solde dans une seule transaction (idempotent par référence). */
  private async move(
    provider: string,
    input: {
      kind: ElectricityVendorEntryKind;
      amountCdf: number;
      reference: string;
      orderId?: string | null;
      note?: string | null;
      receiptUrl?: string | null;
      actor?: VendorActor;
      /** Refuser si le solde deviendrait négatif (vente automatique). */
      requireFunds?: boolean;
    },
  ): Promise<{ balanceCdf: number; entryId: string | null; duplicate: boolean; insufficient?: boolean }> {
    const key = this.key(provider);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.electricityVendorAccount.upsert({
          where: { provider: key },
          create: { provider: key },
          update: {},
        });
        if (input.requireFunds) {
          const res = await tx.electricityVendorAccount.updateMany({
            where: { provider: key, balanceCdf: { gte: -input.amountCdf } },
            data: { balanceCdf: { increment: input.amountCdf } },
          });
          if (res.count === 0) {
            const cur = await tx.electricityVendorAccount.findUniqueOrThrow({ where: { provider: key } });
            return { balanceCdf: cur.balanceCdf, entryId: null, duplicate: false, insufficient: true };
          }
        } else {
          await tx.electricityVendorAccount.update({
            where: { provider: key },
            data: { balanceCdf: { increment: input.amountCdf } },
          });
        }
        const account = await tx.electricityVendorAccount.findUniqueOrThrow({ where: { provider: key } });
        const entry = await tx.electricityVendorEntry.create({
          data: {
            provider: key,
            kind: input.kind,
            amountCdf: input.amountCdf,
            balanceAfterCdf: account.balanceCdf,
            reference: input.reference,
            orderId: input.orderId ?? null,
            note: input.note?.slice(0, 500) ?? null,
            receiptUrl: input.receiptUrl ?? null,
            createdByUserId: input.actor?.userId ?? null,
            createdByName: input.actor?.name?.slice(0, 120) ?? null,
          },
        });
        return { balanceCdf: account.balanceCdf, entryId: entry.id as string | null, duplicate: false };
      });
    } catch (e) {
      // Même opération envoyée deux fois (double clic, réessai) : la première suffit.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return { balanceCdf: await this.balance(key), entryId: null, duplicate: true };
      }
      throw e;
    }
  }

  /** Achat de crédit revendeur auprès d'Enka. */
  async topup(
    provider: string,
    input: { amountCdf: number; note?: string; receiptUrl?: string; requestId?: string },
    actor?: VendorActor,
  ) {
    const amount = Math.round(Number(input.amountCdf));
    if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT_CDF) bad('Montant d’achat de crédit invalide.');
    return this.move(provider, {
      kind: ElectricityVendorEntryKind.TOPUP,
      amountCdf: amount,
      reference: `ENKA_TOPUP:${this.requestKey(input.requestId)}`,
      note: input.note,
      receiptUrl: this.receipt(input.receiptUrl),
      actor,
    });
  }

  /** Correction (+ ou −) pour coller au relevé Enka ; motif obligatoire. */
  async adjust(provider: string, input: { amountCdf: number; note: string; requestId?: string }, actor?: VendorActor) {
    const n = Math.round(Number(input.amountCdf));
    if (!Number.isFinite(n) || n === 0 || Math.abs(n) > MAX_AMOUNT_CDF) bad('Montant de correction invalide.');
    const note = String(input.note ?? '').trim();
    if (note.length < 3) bad('Indiquez le motif de la correction.');
    return this.move(provider, {
      kind: ElectricityVendorEntryKind.ADJUSTMENT,
      amountCdf: n,
      reference: `ENKA_ADJUST:${this.requestKey(input.requestId)}`,
      note,
      actor,
    });
  }

  /**
   * Code généré par l'agent sur le portail revendeur : le crédit Enka est déjà dépensé,
   * donc la vente est toujours enregistrée (le solde peut passer sous zéro : à corriger).
   */
  async recordSale(provider: string, orderId: string, amountCdf: number, actor?: VendorActor, lowThresholdCdf = 0) {
    const res = await this.move(provider, {
      kind: ElectricityVendorEntryKind.SALE,
      amountCdf: -Math.round(amountCdf),
      reference: vendorSaleReference(orderId),
      orderId,
      note: `Commande ${orderId.slice(0, 8)}`,
      actor,
    });
    this.warnIfLow(provider, res.balanceCdf, amountCdf, lowThresholdCdf);
    return res;
  }

  /** Vente automatique : réserve le montant seulement si le solde suffit. */
  async reserveSale(provider: string, orderId: string, amountCdf: number, lowThresholdCdf = 0) {
    const res = await this.move(provider, {
      kind: ElectricityVendorEntryKind.SALE,
      amountCdf: -Math.round(amountCdf),
      reference: vendorAutoSaleReference(orderId),
      orderId,
      note: `Commande ${orderId.slice(0, 8)} (automatique)`,
      actor: { name: 'Recharge automatique' },
      requireFunds: true,
    });
    if (!res.insufficient) this.warnIfLow(provider, res.balanceCdf, amountCdf, lowThresholdCdf);
    return { reserved: !res.insufficient && !res.duplicate, duplicate: res.duplicate, balanceCdf: res.balanceCdf };
  }

  /** Échec de la recharge automatique : le montant réservé revient (une seule fois). */
  async reverseSale(provider: string, orderId: string, reason: string) {
    const sale = await this.prisma.electricityVendorEntry.findUnique({ where: { reference: vendorAutoSaleReference(orderId) } });
    if (!sale) return { reversed: false };
    const res = await this.move(provider, {
      kind: ElectricityVendorEntryKind.REVERSAL,
      amountCdf: -sale.amountCdf,
      reference: vendorReversalReference(orderId),
      orderId,
      note: reason.slice(0, 200),
      actor: { name: 'Recharge automatique' },
    });
    return { reversed: !res.duplicate };
  }

  private warnIfLow(provider: string, balanceCdf: number, amountCdf: number, lowThresholdCdf: number) {
    if (balanceCdf < lowThresholdCdf && balanceCdf + amountCdf >= lowThresholdCdf) {
      this.logger.warn(`Solde revendeur ${this.key(provider)} sous le seuil : ${balanceCdf} FC`);
    }
    if (balanceCdf < 0) this.logger.warn(`Solde revendeur ${this.key(provider)} négatif : ${balanceCdf} FC`);
  }
}
