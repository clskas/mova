import { DEFAULT_AUTOMATIONS } from '@mova/shared';
import { MARKET_RDC } from '@mova/shared';
import { ELECTRICITY_DEFAULTS } from '../electricity/electricity-settings';
import type { PlatformConfigService } from '../platform/platform-config.service';
import type { MergedPlatformConfig } from '../platform/platform-config.types';

/** Defaults alignés sur MARKET_RDC — mocks unitaires. */
export function mockPlatformConfig(
  overrides: Partial<MergedPlatformConfig> = {},
): PlatformConfigService {
  const base: MergedPlatformConfig = {
    interCity: { ...MARKET_RDC.interCity },
    delivery: { ...MARKET_RDC.delivery, maxFoodInterCityDistanceKm: 200 },
    matching: {
      ...MARKET_RDC.matching,
      scoreWeights: { ...MARKET_RDC.matching.scoreWeights },
    },
    scheduled: { ...MARKET_RDC.scheduled, maxScheduleDays: 7 },
    trip: {
      roadDistanceFactor: MARKET_RDC.trip.roadDistanceFactor,
      averageSpeedKmh: { ...MARKET_RDC.trip.averageSpeedKmh },
    },
    pricing: { ...MARKET_RDC.pricing },
    carpool: {
      matchRadiusKm: 5,
      relaxedRadiusMultiplier: 3,
      fareMultiplier: 0.65,
      maxPassengers: 3,
      maxDetourKm: 2.5,
    },
    driverOps: {
      requireDocumentsForJobs: false,
      documentsGracePeriodDays: 7,
      documentsGraceAnchorAt: null,
      requiredDriverDocuments: [],
      requiredRestaurantDocuments: [],
      requiredRentalCompanyDocuments: [],
      requiredRentalIndividualDocuments: [],
    },
    cashPayment: {
      autoConfirmEnabled: true,
      autoConfirmHours: 24,
      autoConfirmMaxCdf: 150_000,
    },
    unpaidFollowup: {
      enabled: true,
      reminder1Min: 5,
      driverCheckMin: 30,
      reminder2Min: 120,
      autoDisputeEnabled: true,
      autoDisputeHours: 24,
    },
    identityVerification: { smileIdInApp: false },
    electricity: { ...ELECTRICITY_DEFAULTS, openDays: [...ELECTRICITY_DEFAULTS.openDays] },
    automations: DEFAULT_AUTOMATIONS,
  };
  return {
    get: () => ({ ...base, ...overrides }),
    getOverrides: () => ({}),
    getDefaults: () => base,
    interCitySurchargeCdf: (km: number) =>
      Math.round(base.interCity.baseSurchargeCdf + km * base.interCity.perKmSurchargeCdf),
    refresh: jest.fn(),
    update: jest.fn(),
  } as unknown as PlatformConfigService;
}
