import { RedisService } from '@mova/shared';
import { PlatformConfigService } from '../platform/platform-config.service';
import { Controller, Get, Headers, Param, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingReferenceType } from '@prisma/client';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { HttpStatus } from '@nestjs/common';
import { toMobileRideStatus } from '@mova/shared';
import { TrackingService } from '../tracking/tracking.service';
import { applyIosLiveVersions, buildMobileAppVersionResponse, resolveClientPlatform } from './app-version';
import { IosStoreVersionService } from './ios-store-version';
import { LegalDocumentsService } from '../legal-documents/legal-documents.service';
import { ClientAppsConfigService } from '../platform/client-apps-config.service';
import { ContentTranslationService } from '../content-translation/content-translation.service';
import { GENERATED_LANGUAGES, normalizeAppLanguage } from '@mova/shared';

@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(
    private prisma: PrismaService,
    private tracking: TrackingService,
    private legalDocuments: LegalDocumentsService,
    private clientAppsConfig: ClientAppsConfigService,
    private translations: ContentTranslationService,
    private iosStoreVersions: IosStoreVersionService,
    private platformConfig: PlatformConfigService,
    private redis: RedisService,
  ) {}

  @Get('app-version')
  @ApiOperation({ summary: 'Versions courantes / minimales (apps mobiles + web)' })
  async getAppVersion(
    @Headers('x-senga-platform') platformHeader?: string,
    @Query('platform') platformQuery?: string,
  ) {
    const response = buildMobileAppVersionResponse();
    if (resolveClientPlatform(platformHeader, platformQuery) !== 'ios') return response;
    return applyIosLiveVersions(response, await this.iosStoreVersions.get());
  }

  /** App texts in Swahili / Lingala, translated by the server ({ french: translation }). */
  @Get('i18n/:lang')
  appDictionary(@Param('lang') lang: string) {
    const code = normalizeAppLanguage(lang);
    if (!GENERATED_LANGUAGES.includes(code)) return { lang: code, strings: {}, total: 0, done: 0 };
    return this.translations.dictionary(code, 'ui');
  }

  @Get('client-config')
  @ApiOperation({
    summary: 'Config client (visibilité opérateurs MM + mode maintenance par app)',
  })
  async getClientConfig() {
    const a = this.platformConfig.get().automations;
    // Mobile Money operators failing right now (Automatisations → Panne d'opérateur).
    const ops = ['MPESA', 'AIRTEL_MONEY', 'ORANGE_MONEY', 'AFRIMONEY'];
    const flags = a.operatorWatch.enabled
      ? await Promise.all(ops.map((o) => this.redis.client.get(`mm:degraded:${o}`).catch(() => null)))
      : [];
    const mmDegraded = ops.filter((_, i) => Boolean(flags[i]));
    // Growth switches the apps need (Admin → Automatisations); amounts only, no secrets.
    return {
      ...this.clientAppsConfig.getPublic(),
      mmDegraded,
      // « Sombela nga Courant » : dans la tuile Livraisons (défaut) ou sur l'accueil.
      electricity: {
        enabled: this.platformConfig.get().electricity.enabled,
        placement: this.platformConfig.get().electricity.tilePlacement,
      },
      growth: {
        priceOffer: a.priceOffer,
        tips: a.tips,
        favoriteDrivers: { enabled: a.favoriteDrivers.enabled },
        womenPreference: a.womenPreference,
        loyalty: a.loyalty,
        familyMode: a.familyMode,
        tripInsurance: { enabled: a.tripInsurance.enabled, feeCdf: a.tripInsurance.feeCdf },
        driverDestination: { enabled: a.driverDestination.enabled },
        autoPayouts: { enabled: a.autoPayouts.enabled },
        referral: { enabled: a.referral.enabled, refereeRewardCdf: a.referral.refereeRewardCdf, codeEntryDays: a.referral.codeEntryDays },
      },
    };
  }

  @Get('cgu')
  @ApiOperation({ summary: 'CGU publiées (markdown / HTML / texte)' })
  getCgu() {
    return this.legalDocuments.getPublished('cgu');
  }

  @Get('privacy')
  @ApiOperation({ summary: 'Politique de confidentialité publiée (markdown / HTML / texte)' })
  getPrivacy() {
    return this.legalDocuments.getPublished('privacy');
  }

  @Get('trips/:token')
  @ApiOperation({ summary: 'Suivi trajet public (lien partagé, sans auth)' })
  async getSharedTrip(@Param('token') token: string) {
    const link = await this.prisma.tripShareLink.findUnique({ where: { token } });
    if (!link || link.expiresAt < new Date()) {
      throw new MovaHttpException(MovaErrorCode.NOT_FOUND, HttpStatus.NOT_FOUND, 'Lien expiré ou invalide.');
    }
    const ride = await this.prisma.ride.findUnique({ where: { id: link.rideId } });
    if (!ride) throw new MovaHttpException(MovaErrorCode.RIDE_NOT_FOUND, HttpStatus.NOT_FOUND);

    const trace = await this.tracking.getTrace(TrackingReferenceType.RIDE, ride.id);
    const lastPoint = trace.length ? trace[trace.length - 1] : null;

    return {
      status: toMobileRideStatus(ride.status),
      pickupAddress: ride.pickupAddress,
      dropoffAddress: ride.dropoffAddress,
      pickupLat: ride.pickupLat,
      pickupLng: ride.pickupLng,
      dropoffLat: ride.dropoffLat,
      dropoffLng: ride.dropoffLng,
      lastLocation: lastPoint ? { lat: lastPoint.lat, lng: lastPoint.lng, recordedAt: lastPoint.recordedAt } : null,
      trace: trace.map((p) => ({ lat: p.lat, lng: p.lng })),
      expiresAt: link.expiresAt.toISOString(),
      anonymized: true,
    };
  }
}
