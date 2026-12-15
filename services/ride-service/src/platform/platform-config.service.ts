import { HttpStatus, Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { MovaErrorCode, MovaHttpException, normalizeAutomations } from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { startSettingsRefresh } from './settings-refresh';
import { mergeElectricity, validateElectricity } from '../electricity/electricity-settings';
import {
  MergedPlatformConfig,
  PLATFORM_CONFIG_DEFAULTS,
  PlatformConfigOverrides,
  mergeCashPayment,
  mergeDriverOps,
  mergeIdentityVerification,
  mergeUnpaidFollowup,
} from './platform-config.types';

function mergeConfig(overrides: PlatformConfigOverrides): MergedPlatformConfig {
  const d = PLATFORM_CONFIG_DEFAULTS;
  const o = overrides ?? {};
  return {
    interCity: { ...d.interCity, ...o.interCity },
    delivery: { ...d.delivery, ...o.delivery },
    matching: {
      ...d.matching,
      ...o.matching,
      scoreWeights: { ...d.matching.scoreWeights, ...o.matching?.scoreWeights },
    },
    scheduled: { ...d.scheduled, ...o.scheduled },
    trip: {
      roadDistanceFactor: o.trip?.roadDistanceFactor ?? d.trip.roadDistanceFactor,
      averageSpeedKmh: { ...d.trip.averageSpeedKmh, ...o.trip?.averageSpeedKmh },
    },
    pricing: { ...d.pricing, ...o.pricing },
    carpool: { ...d.carpool, ...o.carpool },
    driverOps: mergeDriverOps(d.driverOps, o.driverOps),
    cashPayment: mergeCashPayment(d.cashPayment, o.cashPayment),
    unpaidFollowup: mergeUnpaidFollowup(d.unpaidFollowup, o.unpaidFollowup),
    automations: normalizeAutomations(o.automations, d.automations),
    identityVerification: mergeIdentityVerification(d.identityVerification, o.identityVerification),
    electricity: mergeElectricity(d.electricity, o.electricity),
  };
}

/**
 * Platform rules are counts, amounts, distances, delays, percentages and weights: a negative
 * value is always a typo (it would e.g. make a cancellation fee pay the customer).
 */
export function assertNoNegativeSettings(value: unknown, path = ''): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        `Valeur invalide${path ? ` (${path})` : ''} : un nombre positif est attendu.`,
      );
    }
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoNegativeSettings(v, path ? `${path}.${k}` : k);
    }
  }
}

@Injectable()
export class PlatformConfigService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PlatformConfigService.name);
  private merged: MergedPlatformConfig = PLATFORM_CONFIG_DEFAULTS;
  private overrides: PlatformConfigOverrides = {};
  private refreshTimer?: ReturnType<typeof setInterval>;

  constructor(private prisma: PrismaService) {}

  async onModuleInit() {
    // Non-blocking: do not delay HTTP bind for Render health checks.
    void this.refresh().catch((err: unknown) => {
      this.logger.warn(`Platform config load skipped: ${err instanceof Error ? err.message : String(err)}`);
    });
    // Several instances: pick up prices / rules saved through another one.
    this.refreshTimer = startSettingsRefresh(() => this.reloadFromDb(), this.logger, 'Platform config');
  }

  onModuleDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  async refresh() {
    await this.ensureRow();
    await this.reloadFromDb();
  }

  /** Read-only reload (no upsert): used every few seconds. */
  async reloadFromDb() {
    const row = await this.prisma.platformConfig.findUnique({ where: { id: 'default' } });
    if (!row) return;
    this.overrides = (row.config as PlatformConfigOverrides) ?? {};
    this.merged = mergeConfig(this.overrides);
  }

  private async ensureRow() {
    await this.prisma.platformConfig.upsert({
      where: { id: 'default' },
      create: { id: 'default', config: {} },
      update: {},
    });
  }

  get(): MergedPlatformConfig {
    return this.merged;
  }

  getOverrides(): PlatformConfigOverrides {
    return this.overrides;
  }

  getDefaults(): MergedPlatformConfig {
    return PLATFORM_CONFIG_DEFAULTS;
  }

  interCitySurchargeCdf(distanceKm: number): number {
    const { baseSurchargeCdf, perKmSurchargeCdf } = this.merged.interCity;
    return Math.round(baseSurchargeCdf + distanceKm * perKmSurchargeCdf);
  }

  async update(patch: PlatformConfigOverrides) {
    assertNoNegativeSettings(patch);
    await this.ensureRow();
    const next: PlatformConfigOverrides = {
      ...this.overrides,
      interCity: patch.interCity ? { ...this.overrides.interCity, ...patch.interCity } : this.overrides.interCity,
      delivery: patch.delivery ? { ...this.overrides.delivery, ...patch.delivery } : this.overrides.delivery,
      matching: patch.matching
        ? {
            ...this.overrides.matching,
            ...patch.matching,
            scoreWeights: patch.matching.scoreWeights
              ? { ...this.overrides.matching?.scoreWeights, ...patch.matching.scoreWeights }
              : this.overrides.matching?.scoreWeights,
          }
        : this.overrides.matching,
      scheduled: patch.scheduled ? { ...this.overrides.scheduled, ...patch.scheduled } : this.overrides.scheduled,
      trip: patch.trip
        ? {
            ...this.overrides.trip,
            ...patch.trip,
            averageSpeedKmh: patch.trip.averageSpeedKmh
              ? { ...this.overrides.trip?.averageSpeedKmh, ...patch.trip.averageSpeedKmh }
              : this.overrides.trip?.averageSpeedKmh,
          }
        : this.overrides.trip,
      pricing: patch.pricing ? { ...this.overrides.pricing, ...patch.pricing } : this.overrides.pricing,
      carpool: patch.carpool ? { ...this.overrides.carpool, ...patch.carpool } : this.overrides.carpool,
      driverOps: patch.driverOps
        ? mergeDriverOps(
            {
              requireDocumentsForJobs: this.overrides.driverOps?.requireDocumentsForJobs === true,
              documentsGracePeriodDays: this.overrides.driverOps?.documentsGracePeriodDays ?? 7,
              documentsGraceAnchorAt: this.overrides.driverOps?.documentsGraceAnchorAt ?? null,
              requiredDriverDocuments: this.overrides.driverOps?.requiredDriverDocuments ?? [],
              requiredRestaurantDocuments: this.overrides.driverOps?.requiredRestaurantDocuments ?? [],
              requiredRentalCompanyDocuments: this.overrides.driverOps?.requiredRentalCompanyDocuments ?? [],
              requiredRentalIndividualDocuments:
                this.overrides.driverOps?.requiredRentalIndividualDocuments ?? [],
            },
            patch.driverOps,
          )
        : this.overrides.driverOps,
      cashPayment: patch.cashPayment
        ? mergeCashPayment(
            {
              autoConfirmEnabled: this.overrides.cashPayment?.autoConfirmEnabled !== false,
              autoConfirmHours: this.overrides.cashPayment?.autoConfirmHours ?? 24,
              autoConfirmMaxCdf: this.overrides.cashPayment?.autoConfirmMaxCdf ?? 150_000,
            },
            patch.cashPayment,
          )
        : this.overrides.cashPayment,
      unpaidFollowup: patch.unpaidFollowup
        ? mergeUnpaidFollowup(
            mergeUnpaidFollowup(PLATFORM_CONFIG_DEFAULTS.unpaidFollowup, this.overrides.unpaidFollowup),
            patch.unpaidFollowup,
          )
        : this.overrides.unpaidFollowup,
      automations: patch.automations
        ? (() => {
            // Deep merge per automation (each card saves its own section).
            const cur = (this.overrides.automations ?? {}) as Record<string, Record<string, unknown>>;
            const next: Record<string, unknown> = { ...cur };
            for (const [k, v] of Object.entries(patch.automations)) {
              next[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(cur[k] ?? {}), ...(v as object) } : v;
            }
            return next;
          })()
        : this.overrides.automations,
      identityVerification: patch.identityVerification
        ? mergeIdentityVerification(
            { smileIdInApp: this.overrides.identityVerification?.smileIdInApp === true },
            patch.identityVerification,
          )
        : this.overrides.identityVerification,
      electricity: patch.electricity
        ? mergeElectricity(mergeElectricity(PLATFORM_CONFIG_DEFAULTS.electricity, this.overrides.electricity), patch.electricity)
        : this.overrides.electricity,
    };
    this.validate(next);
    const row = await this.prisma.platformConfig.update({
      where: { id: 'default' },
      data: { config: next as object },
    });
    this.overrides = (row.config as PlatformConfigOverrides) ?? {};
    this.merged = mergeConfig(this.overrides);
    return { config: this.merged, overrides: this.overrides, defaults: PLATFORM_CONFIG_DEFAULTS };
  }

  private validate(o: PlatformConfigOverrides) {
    const m = mergeConfig(o);
    validateElectricity(m.electricity);
    if (m.interCity.baseSurchargeCdf < 0 || m.interCity.perKmSurchargeCdf < 0) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Majoration inter-ville invalide.');
    }
    const p = m.pricing;
    if (p.waitFreeMinutes < 0 || p.waitFreeMinutes > 30 || p.waitMaxChargedMinutes < 0 || p.waitMaxChargedMinutes > 60) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Attente : minutes gratuites entre 0 et 30, minutes facturées au plus 60.',
      );
    }
    if (
      p.demandSurgeMediumMultiplier < 1 ||
      p.demandSurgeHighMultiplier < p.demandSurgeMediumMultiplier ||
      p.demandSurgeHighMultiplier > 3 ||
      p.maxTotalMultiplier < 1 ||
      p.maxTotalMultiplier > 3 ||
      p.demandSurgeMinRequests < 1
    ) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Majoration demande : forte ≥ moyenne ≥ 1, au plus ×3 ; plafond total entre 1 et 3 ; au moins 1 demande.',
      );
    }
    if (m.matching.initialRadiusKm <= 0 || m.matching.maxRadiusKm < m.matching.initialRadiusKm) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Rayons de dispatch invalides.');
    }
    if (m.scheduled.lateCancelFeePct < 0 || m.scheduled.lateCancelFeePct > 100) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Pourcentage annulation tardive entre 0 et 100.');
    }
    const w = m.matching.scoreWeights;
    const weightSum = w.proximity + w.rating + w.acceptanceRate + w.seniority;
    if (Math.abs(weightSum - 1) > 0.01) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'La somme des poids de scoring doit être égale à 1.',
      );
    }
    if (m.trip.roadDistanceFactor < 1 || m.trip.roadDistanceFactor > 3) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Facteur de détour entre 1 et 3.');
    }
    if (m.carpool.fareMultiplier < 0.2 || m.carpool.fareMultiplier > 1) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Multiplicateur Pool (fareMultiplier) entre 0,20 et 1,00 (ex. 0,65 = −35 %).',
      );
    }
    if (m.carpool.maxPassengers < 2 || m.carpool.maxPassengers > 6) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Places Pool : entre 2 et 6.',
      );
    }
    if (m.carpool.maxDetourKm < 0.5 || m.carpool.maxDetourKm > 15) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Détour max Pool : entre 0,5 et 15 km.',
      );
    }
    if (m.cashPayment.autoConfirmHours < 1 || m.cashPayment.autoConfirmHours > 168) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Délai auto-clôture espèces : entre 1 et 168 heures.',
      );
    }
    const u = m.unpaidFollowup;
    if (!(u.reminder1Min < u.driverCheckMin && u.driverCheckMin < u.reminder2Min)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Relances impayés : le 1er rappel doit venir avant la question au chauffeur, elle-même avant le 2e rappel.',
      );
    }
    if (u.autoDisputeHours * 60 <= u.reminder2Min) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Relances impayés : le litige automatique doit venir après le 2e rappel.',
      );
    }
    if (m.cashPayment.autoConfirmMaxCdf < 0) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Plafond auto-clôture espèces invalide.',
      );
    }
  }
}
