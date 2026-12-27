import { applySeatLimits } from '@mova/shared';
import { HttpStatus, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  ClientAppsConfig,
  ClientAppId,
  DEFAULT_CLIENT_APPS_CONFIG,
  DEFAULT_MAINTENANCE_MESSAGE_FR,
  MM_OPERATOR_IDS,
  MmOperatorId,
  MovaErrorCode,
  MovaHttpException,
  enabledSosEmergencyContacts,
  isMmOperatorEnabled,
  mergeClientAppsConfig,
} from '@mova/shared';
import { PrismaService } from '../prisma/prisma.service';
import { startSettingsRefresh } from './settings-refresh';

const CONFIG_ID = 'client-apps';

@Injectable()
export class ClientAppsConfigService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ClientAppsConfigService.name);
  private config: ClientAppsConfig = structuredClone(DEFAULT_CLIENT_APPS_CONFIG);
  private refreshTimer?: ReturnType<typeof setInterval>;

  constructor(private prisma: PrismaService) {}

  async onModuleInit() {
    void this.refresh().catch((err: unknown) => {
      this.logger.warn(
        `Client apps config load skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    // Several instances: pick up changes saved through another one.
    this.refreshTimer = startSettingsRefresh(() => this.reloadFromDb(), this.logger, 'Client apps config');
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
    const row = await this.prisma.platformConfig.findUnique({ where: { id: CONFIG_ID } });
    if (!row) return;
    this.config = mergeClientAppsConfig(row.config);
    applySeatLimits(this.config.seatLimits);
  }

  private async ensureRow() {
    await this.prisma.platformConfig.upsert({
      where: { id: CONFIG_ID },
      create: { id: CONFIG_ID, config: DEFAULT_CLIENT_APPS_CONFIG as object },
      update: {},
    });
  }

  get(): ClientAppsConfig {
    return this.config;
  }

  getPublic() {
    return {
      mobileMoney: this.config.mobileMoney,
      maintenance: this.config.maintenance,
      passengerServices: this.config.passengerServices,
      // Order of the home tiles (admin › Services SENGA).
      homeTileOrder: this.config.homeTileOrder,
      features: this.config.features,
      sosEmergencyContacts: enabledSosEmergencyContacts(this.config),
      // Offline SOS: the app offers to text this number (empty = call buttons only).
      sosSmsNumber: this.config.sosSms.sosSmsNumber,
      // Language buttons the apps show (super admin).
      languages: this.config.languages,
      // Seat limits per range (admin): the apps size the passenger selector with them.
      seatLimits: this.config.seatLimits,
      // SENGA Driver: micro opened by itself on offers, and for how long (super admin).
      driverVoice: this.config.driverVoice,
      // Dual currency FC + $ per app (super admin); off by default.
      currency: this.config.currency,
    };
  }

  /** Francs for 1 dollar (0 = not set). Shop prices in $ are converted with it. */
  usdToCdfRate(): number {
    return this.config.currency.usdToCdfRate;
  }

  /** Full config for admin (includes SOS recipient IDs / audiences / contacts). */
  getAdmin() {
    return {
      ...this.getPublic(),
      sosAlertUserIds: this.config.sosAlertUserIds,
      sosAlertAudiences: this.config.sosAlertAudiences,
      // Admin needs disabled rows too (CRUD).
      sosEmergencyContacts: this.config.sosEmergencyContacts,
      sosSms: this.config.sosSms,
      ai: this.config.ai,
      // Ceiling for withdrawals to another number (payment-service reads it here).
      walletWithdraw: this.config.walletWithdraw,
      // Never in getPublic(): nobody outside needs to know whether the admin asks for a code.
      adminSecurity: this.config.adminSecurity,
    };
  }

  async update(patch: Partial<ClientAppsConfig>) {
    await this.ensureRow();
    const next = mergeClientAppsConfig({
      mobileMoney: patch.mobileMoney
        ? { ...this.config.mobileMoney, ...patch.mobileMoney }
        : this.config.mobileMoney,
      maintenance: patch.maintenance
        ? {
            messageFr: patch.maintenance.messageFr ?? this.config.maintenance.messageFr,
            apps: { ...this.config.maintenance.apps, ...patch.maintenance.apps },
          }
        : this.config.maintenance,
      passengerServices: patch.passengerServices
        ? { ...this.config.passengerServices, ...patch.passengerServices }
        : this.config.passengerServices,
      homeTileOrder: patch.homeTileOrder !== undefined ? patch.homeTileOrder : this.config.homeTileOrder,
      features: patch.features
        ? { ...this.config.features, ...patch.features }
        : this.config.features,
      sosAlertUserIds:
        patch.sosAlertUserIds !== undefined ? patch.sosAlertUserIds : this.config.sosAlertUserIds,
      sosAlertAudiences:
        patch.sosAlertAudiences !== undefined
          ? patch.sosAlertAudiences
          : this.config.sosAlertAudiences,
      sosEmergencyContacts:
        patch.sosEmergencyContacts !== undefined
          ? patch.sosEmergencyContacts
          : this.config.sosEmergencyContacts,
      sosSms: patch.sosSms ? { ...this.config.sosSms, ...patch.sosSms } : this.config.sosSms,
      languages: patch.languages ? { ...this.config.languages, ...patch.languages } : this.config.languages,
      seatLimits: patch.seatLimits ? { ...this.config.seatLimits, ...patch.seatLimits } : this.config.seatLimits,
      ai: patch.ai ? { ...this.config.ai, ...patch.ai } : this.config.ai,
      driverVoice: patch.driverVoice ? { ...this.config.driverVoice, ...patch.driverVoice } : this.config.driverVoice,
      walletWithdraw: patch.walletWithdraw
        ? { ...this.config.walletWithdraw, ...patch.walletWithdraw }
        : this.config.walletWithdraw,
      currency: patch.currency
        ? {
            usdToCdfRate: patch.currency.usdToCdfRate ?? this.config.currency.usdToCdfRate,
            dualCurrency: { ...this.config.currency.dualCurrency, ...patch.currency.dualCurrency },
            payInUsd: { ...this.config.currency.payInUsd, ...patch.currency.payInUsd },
          }
        : this.config.currency,
      adminSecurity: patch.adminSecurity
        ? { ...this.config.adminSecurity, ...patch.adminSecurity }
        : this.config.adminSecurity,
    });

    this.validate(next);

    const previousRate = this.config.currency.usdToCdfRate;
    const row = await this.prisma.platformConfig.update({
      where: { id: CONFIG_ID },
      data: { config: next as object },
    });
    this.config = mergeClientAppsConfig(row.config);
    await this.syncDollarRentalRates(previousRate);
    applySeatLimits(this.config.seatLimits);
    return this.getAdmin();
  }

  /**
   * Rental vehicles priced in dollars follow a new dollar rate (FC rate recomputed, rounded up),
   * except those of partners who set their own rate.
   */
  private async syncDollarRentalRates(previousRate: number) {
    const rate = this.config.currency.usdToCdfRate;
    if (!(rate > 0) || rate === previousRate) return;
    try {
      const n = await this.prisma.$executeRaw`
        UPDATE "rental_vehicles" SET "dailyRateCdf" = CEIL("dailyRateUsd" * ${rate})::int
        WHERE "dailyRateUsd" IS NOT NULL AND "dailyRateUsd" > 0
          AND NOT EXISTS (
            SELECT 1 FROM "rental_partner_profiles" p
            WHERE p."userId" = "rental_vehicles"."ownerUserId" AND p."usdToCdfRate" > 0
          )`;
      if (n) this.logger.log(`Dollar rate ${rate}: ${n} rental vehicle rate(s) updated`);
    } catch (e) {
      this.logger.warn(`Dollar rental rates not updated: ${e instanceof Error ? e.message : e}`);
    }
  }

  private validate(cfg: ClientAppsConfig) {
    const msg = cfg.maintenance.messageFr?.trim() ?? '';
    if (!msg) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Le message de maintenance est requis.',
      );
    }
    if (msg.length > 2000) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Message de maintenance trop long (max 2000).',
      );
    }
    const usdOn = [...Object.values(cfg.currency.dualCurrency), ...Object.values(cfg.currency.payInUsd)].some(Boolean);
    if (cfg.currency.usdToCdfRate <= 0 && usdOn) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Saisissez le taux du dollar (FC pour 1 $) avant d’activer la double monnaie.',
      );
    }
    for (const app of Object.keys(cfg.mobileMoney) as ClientAppId[]) {
      const enabled = MM_OPERATOR_IDS.filter((op) => isMmOperatorEnabled(cfg, app, op, 'any'));
      if (enabled.length === 0) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          HttpStatus.BAD_REQUEST,
          `Au moins un opérateur Mobile Money doit rester visible pour ${app}.`,
        );
      }
    }
    if ((cfg.sosEmergencyContacts?.length ?? 0) > 20) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        'Maximum 20 numéros d’urgence SOS.',
      );
    }
  }

  isOperatorEnabled(
    app: ClientAppId,
    operator: string,
    channel: 'topup' | 'withdraw' | 'any' = 'any',
  ): boolean {
    return isMmOperatorEnabled(this.config, app, operator, channel);
  }
}

export { DEFAULT_MAINTENANCE_MESSAGE_FR };
