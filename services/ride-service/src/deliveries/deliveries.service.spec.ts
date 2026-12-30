import { DeliveriesService } from './deliveries.service';
import { CreateParcelDeliveryDto } from './deliveries.dto';
import { PricingService } from '../rides/pricing.service';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { mockPlatformConfig } from '../platform/platform-config.mock';
import { PARCEL_WEIGHT_BAND_DEFAULTS } from '../platform/parcel-weight-band.service';
import { creditRestaurantEscrow, releaseEscrowPayout } from '../common/escrow.util';
import { __clearOffersLookupCache } from '../common/offers-lookup-cache';
import { __clearSharedOffersCache } from '../common/shared-offers-cache';

jest.mock('../common/driver-eligibility.util', () => ({
  assertDriverEligibleForParcel: jest.fn().mockResolvedValue(undefined),
  assertDriverCanReceiveJobs: jest.fn().mockResolvedValue(undefined),
  driverCanReceiveJobs: jest.fn().mockReturnValue(true),
  driverAcceptsDeliveries: jest.fn().mockReturnValue(true),
  fetchDriverProfileSnapshot: jest.fn().mockResolvedValue({ acceptsDeliveries: true }),
  assertNotOwnRequest: jest.requireActual('../common/driver-eligibility.util').assertNotOwnRequest,
}));
jest.mock('../common/escrow.util', () => ({
  releaseEscrowPayout: jest.fn().mockResolvedValue({ success: true }),
  refundEscrow: jest.fn().mockResolvedValue({ success: true }),
  settleEscrowPartial: jest.fn().mockResolvedValue({ success: true }),
  freezeEscrow: jest.fn().mockResolvedValue({ success: true }),
  recordWalletEscrow: jest.fn().mockResolvedValue({ success: true }),
  creditRestaurantEscrow: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('../common/sms-notify.util', () => ({
  sendPlatformSms: jest.fn().mockResolvedValue({ sent: true }),
  deliveryPinSms: jest.fn().mockReturnValue('PIN'),
}));
jest.mock('../common/internal-lookup.util', () => ({
  fetchAuthUserBrief: jest.fn().mockResolvedValue({ phone: '+243810000000' }),
}));

describe('DeliveriesService', () => {
  const pricing = {
    haversineKm: jest.fn().mockReturnValue(1600),
    estimateFare: jest.fn().mockResolvedValue({ estimatedFareCdf: 10000, formatted: '10 000 FC', totalCdf: 10000, surchargeCdf: 0 }),
    withInterCitySurcharge: jest.fn().mockImplementation((fare, isInterCity) =>
      isInterCity ? { ...fare, estimatedFareCdf: fare.estimatedFareCdf + 20000, totalCdf: fare.totalCdf + 20000 } : fare,
    ),
  } as unknown as PricingService;

  const prisma = {
    delivery: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    deliveryEvent: { create: jest.fn() },
    deliveryRating: { findUnique: jest.fn().mockResolvedValue(null) },
    restaurant: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      delete: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    restaurantDriver: { findUnique: jest.fn() },
  };

  const surcharges = {
    get: jest.fn().mockImplementation((type: string) => {
      if (type === 'DELIVERY_FOOD') return Promise.resolve({ baseFeeCdf: 3000, multiplier: 1.0 });
      if (type === 'DELIVERY_EXPRESS') return Promise.resolve({ baseFeeCdf: 0, multiplier: 1.35 });
      return Promise.resolve({ baseFeeCdf: 0, multiplier: 1.0 });
    }),
  };

  const promo = { validate: jest.fn() };
  const redis = { publish: jest.fn() };
  const trackingService = { getTrace: jest.fn().mockResolvedValue([]) };
  const matching = { findNearbyDrivers: jest.fn().mockResolvedValue([]) };
  const commission = {
    get: jest.fn().mockResolvedValue({ platformPercent: 15 }),
    splitGross: jest.fn().mockImplementation((gross: number, percent: number) => ({
      driverNetCdf: Math.round(gross * (1 - percent / 100)),
      platformFeeCdf: Math.round(gross * (percent / 100)),
    })),
  };
  const routing = {
    resolveRoadDistance: jest.fn().mockResolvedValue({ distanceKm: 4.5, source: 'estimated' }),
    roadDistanceKm: jest.fn().mockResolvedValue(4.5),
  };

  const parcelWeightBands = {
    resolve: jest.fn().mockImplementation(async (weightKg?: number) => {
      const band = PARCEL_WEIGHT_BAND_DEFAULTS.find((b) => (weightKg ?? 0) <= b.maxKg) ?? PARCEL_WEIGHT_BAND_DEFAULTS[3];
      return { category: band.category, multiplier: band.multiplier };
    }),
    getMultiplier: jest.fn().mockImplementation(async (category: string) => {
      return PARCEL_WEIGHT_BAND_DEFAULTS.find((b) => b.category === category)?.multiplier ?? 1;
    }),
  };

  const service = new DeliveriesService(
    prisma as never,
    pricing,
    surcharges as never,
    promo as never,
    redis as never,
    trackingService as never,
    matching as never,
    commission as never,
    routing as never,
    mockPlatformConfig(),
    parcelWeightBands as never,
    { broadcastOfferTaken: jest.fn() } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    commission.get.mockResolvedValue({ platformPercent: 15 });
    commission.splitGross.mockImplementation((gross: number, percent: number) => ({
      driverNetCdf: Math.round(gross * (1 - percent / 100)),
      platformFeeCdf: Math.round(gross * (percent / 100)),
    }));
  });

  it('ignore les champs inconnus (ex. city) à la création d’un restaurant', async () => {
    prisma.restaurant.create.mockResolvedValue({ id: 'r-1' });
    await service.upsertRestaurant(null, {
      name: 'Resto',
      cuisine: 'Congolaise',
      address: 'Butembo',
      lat: 0.14,
      lng: 29.29,
      city: 'Butembo',
    });
    const data = prisma.restaurant.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty('city');
    expect(data).toMatchObject({ name: 'Resto', lat: 0.14, lng: 29.29 });
  });

  it('rejette les coordonnées hors Kinshasa', async () => {
    await expect(
      service.estimateParcel({
        pickupLat: 0,
        pickupLng: 0,
        pickupAddress: 'Test',
        dropoffLat: -4.34,
        dropoffLng: 15.32,
        dropoffAddress: 'Kalamu',
        weightCategory: 'DOCUMENTS',
      }),
    ).rejects.toBeInstanceOf(MovaHttpException);
  });

  it('enrichit l\'estimation colis (CDF, communes, breakdown)', async () => {
    const result = await service.estimateParcel({
      pickupLat: -4.32,
      pickupLng: 15.31,
      pickupAddress: 'Gombe',
      dropoffLat: -4.34,
      dropoffLng: 15.32,
      dropoffAddress: 'Kalamu',
      weightCategory: 'LARGE' satisfies CreateParcelDeliveryDto['weightCategory'],
    });
    expect(result.estimatedPriceCdf).toBe(15000);
    expect(result.currency).toBe('CDF');
    expect(result.city).toBe('Kinshasa');
    expect(result.isInterCity).toBe(false);
    expect(result.priceBreakdown).toBeDefined();
  });

  it('accepte et majore un colis inter-villes', async () => {
    (pricing.haversineKm as jest.Mock).mockReturnValueOnce(1600);
    const result = await service.estimateParcel({
      pickupLat: -4.3217,
      pickupLng: 15.3125,
      pickupAddress: 'Gombe, Kinshasa',
      dropoffLat: -11.6647,
      dropoffLng: 27.4794,
      dropoffAddress: 'Centre, Lubumbashi',
      weightCategory: 'DOCUMENTS',
    });
    expect(result.isInterCity).toBe(true);
    expect(result.pickupCity).toBe('Kinshasa');
    expect(result.dropoffCity).toBe('Lubumbashi');
    expect(result.estimatedPriceCdf).toBeGreaterThan(20000);
  });

  it('calcule le total repas = articles (avec markup FOOD) + frais livraison', async () => {
    commission.get.mockResolvedValue({ platformPercent: 12 });
    prisma.restaurant.findUnique.mockResolvedValue({
      id: 'r1',
      name: 'Chez Flore',
      lat: -4.31,
      lng: 15.3,
      isActive: true,
      isAcceptingOrders: true,
      kycStatus: 'APPROVED',
      menuItems: [{ name: 'Poulet', priceCdf: 5000, isAvailable: true }],
    });
    const result = await service.estimateFood({
      restaurantId: 'r1',
      items: [{ name: 'Poulet', quantity: 2, unitPriceCdf: 5000 }],
      deliveryAddress: 'Gombe',
      deliveryLat: -4.32,
      deliveryLng: 15.31,
    });
    // 2 × 5000 catalogue + 12 % markup = 2 × 5600 = 11200
    expect(result.itemsPartnerSubtotalCdf).toBe(10000);
    expect(result.itemsMarkupCdf).toBe(1200);
    expect(result.itemsSubtotalCdf).toBe(11200);
    expect(result.foodMarkupPercent).toBe(12);
    expect(result.estimatedPriceCdf).toBeGreaterThan(11200);
  });

  it('convertit un prix en dollars au taux de la boutique', async () => {
    commission.get.mockResolvedValue({ platformPercent: 0 });
    prisma.restaurant.findUnique.mockResolvedValue({
      id: 'r1',
      name: 'Chez Flore',
      lat: -4.31,
      lng: 15.3,
      isActive: true,
      isAcceptingOrders: true,
      kycStatus: 'APPROVED',
      usdToCdfRate: 2500,
      menuItems: [{ name: 'Pizza', priceUsd: 10, unitPriceCdf: 23000, isAvailable: true }],
    });
    const result = await service.estimateFood({
      restaurantId: 'r1',
      items: [{ name: 'Pizza', quantity: 2, unitPriceCdf: 1 }],
      deliveryAddress: 'Gombe',
      deliveryLat: -4.32,
      deliveryLng: 15.31,
    });
    expect(result.itemsPartnerSubtotalCdf).toBe(50000);
  });

  it('la liste des boutiques lit le taux de chaque boutique', async () => {
    commission.get.mockResolvedValue({ platformPercent: 0 });
    const shop = { name: 'Chez Flore', cuisine: 'Pizza', lat: -4.31, lng: 15.3, rating: 4, ownerUserId: 'o1' };
    // Like the database: only the selected columns come back.
    prisma.restaurant.findMany.mockImplementation(async ({ select }: { select: Record<string, boolean> }) =>
      [{ ...shop, id: 'r1', usdToCdfRate: 2500, menuItems: [{ name: 'Pizza', priceUsd: 10, unitPriceCdf: 23000 }] }].map(
        (row) => Object.fromEntries(Object.entries(row).filter(([k]) => select[k])),
      ),
    );
    const { data } = await service.listRestaurants(-4.32, 15.31);
    expect(data[0].menuItems[0].unitPriceCdf).toBe(25000);
    expect(data[0].minMenuPriceCdf).toBe(25000);
  });

  it('ne montre pas les données privées du commerce aux clients', async () => {
    commission.get.mockResolvedValue({ platformPercent: 0 });
    const secret = {
      ownerUserId: 'o1', nif: 'NIF-1', rccm: 'RCCM-1', payoutProvider: 'ORANGE', payoutPhone: '+243890000000',
      kycNotes: 'note interne', activationPinVerifiedAt: new Date(), usdToCdfRate: 2500, stockAlertThreshold: 5,
    };
    const row = {
      id: 'r1', name: 'Chez Flore', cuisine: 'Pizza', address: 'Gombe', lat: -4.31, lng: 15.3, rating: 4,
      isActive: true, isAcceptingOrders: true, kycStatus: 'APPROVED',
      menuItems: [{ name: 'Pizza', unitPriceCdf: 23000 }], ...secret,
    };
    prisma.restaurant.findUnique.mockResolvedValue(row);
    prisma.restaurant.findMany.mockResolvedValue([row]);
    const detail = await service.getRestaurant('r1');
    const { data } = await service.listRestaurants(-4.32, 15.31);
    for (const shown of [detail, data[0]]) {
      expect(shown).toMatchObject({ id: 'r1', name: 'Chez Flore', address: 'Gombe' });
      expect(shown.menuItems).toHaveLength(1);
      for (const key of [...Object.keys(secret), 'kycStatus']) expect(shown).not.toHaveProperty(key);
    }
  });

  it('refuse un restaurant non validé par SENGA', async () => {
    prisma.restaurant.findUnique.mockResolvedValue({
      id: 'r-pending',
      name: 'Chez Flore',
      lat: -4.31,
      lng: 15.3,
      isActive: true,
      isAcceptingOrders: true,
      kycStatus: 'PENDING',
      menuItems: [{ name: 'Poulet', priceCdf: 5000, isAvailable: true }],
    });
    await expect(
      service.estimateFood({
        restaurantId: 'r-pending',
        items: [{ name: 'Poulet', quantity: 1, unitPriceCdf: 5000 }],
        deliveryAddress: 'Gombe',
        deliveryLat: -4.32,
        deliveryLng: 15.31,
      }),
    ).rejects.toBeInstanceOf(MovaHttpException);
  });

  it('createParcel assigns a 4-digit delivery pin', async () => {
    prisma.delivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      id: 'del-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      events: [],
    }));
    prisma.deliveryEvent.create.mockResolvedValue({});
    const dto = {
      pickupLat: -4.32,
      pickupLng: 15.31,
      pickupAddress: 'Gombe',
      dropoffLat: -4.34,
      dropoffLng: 15.32,
      dropoffAddress: 'Kalamu',
      weightCategory: 'DOCUMENTS' as const,
    };
    await service.createParcel('u1', dto);
    expect(prisma.delivery.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          deliveryPin: expect.stringMatching(/^\d{4}$/),
        }),
      }),
    );
  });

  it('liste les restaurants Kinshasa pour des coords Gombe', async () => {
    prisma.restaurant.findMany.mockResolvedValue([
      {
        id: 'r1',
        name: 'Chez Flore',
        cuisine: 'Congolais',
        address: 'Gombe, Kinshasa',
        lat: -4.3105,
        lng: 15.3032,
        rating: 4.6,
        imageUrl: null,
        menuItems: [],
      },
      {
        id: 'r2',
        name: 'Le Roxy',
        cuisine: 'Grill',
        address: 'Lubumbashi',
        lat: -11.664,
        lng: 27.48,
        rating: 4.3,
        imageUrl: null,
        menuItems: [],
      },
    ]);
    const result = await service.listRestaurants(-4.3217, 15.3125);
    expect(result.data).toHaveLength(1);
    expect(result.data[0].name).toBe('Chez Flore');
    expect(result.data[0].deliveryEtaMin).toBeGreaterThan(0);
  });

  it('inclut les restaurants de la même ville même sans Kinshasa dans l\'adresse', async () => {
    prisma.restaurant.findMany.mockResolvedValue([
      {
        id: 'r1',
        name: 'Chez Flore',
        cuisine: 'Congolais',
        address: 'Gombe',
        lat: -4.3105,
        lng: 15.3032,
        rating: 4.6,
        imageUrl: null,
        menuItems: [],
      },
      {
        id: 'r2',
        name: 'Limoncello',
        cuisine: 'Italien',
        address: 'Malepe',
        lat: -4.335,
        lng: 15.29,
        rating: 4.5,
        imageUrl: null,
        menuItems: [],
      },
      {
        id: 'r3',
        name: 'Le Roxy',
        cuisine: 'Grill',
        address: 'Centre',
        lat: -11.664,
        lng: 27.48,
        rating: 4.3,
        imageUrl: null,
        menuItems: [],
      },
    ]);
    const result = await service.listRestaurants(-4.3217, 15.3125);
    expect(result.data.map((r) => r.name)).toEqual(['Chez Flore', 'Limoncello']);
  });

  it('filtre restaurants par cuisine, ETA, prix et distance', async () => {
    const restaurants = [
      {
        id: 'r1',
        name: 'Chez Flore',
        cuisine: 'Congolais',
        address: 'Gombe',
        lat: -4.3105,
        lng: 15.3032,
        rating: 4.6,
        imageUrl: null,
        menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }],
      },
      {
        id: 'r2',
        name: 'Limoncello',
        cuisine: 'Italien',
        address: 'Malepe',
        lat: -4.335,
        lng: 15.29,
        rating: 4.5,
        imageUrl: null,
        menuItems: [{ name: 'Pizza', unitPriceCdf: 15000 }],
      },
    ];
    prisma.restaurant.findMany.mockImplementation(({ where }: { where?: { cuisine?: { contains?: string } } }) => {
      const cuisine = where?.cuisine?.contains?.toLowerCase();
      const rows = cuisine
        ? restaurants.filter((r) => r.cuisine.toLowerCase().includes(cuisine))
        : restaurants;
      return Promise.resolve(rows);
    });

    const byCuisine = await service.listRestaurants(-4.3217, 15.3125, 'Italien');
    expect(byCuisine.data.map((r) => r.name)).toEqual(['Limoncello']);

    const byPrice = await service.listRestaurants(-4.3217, 15.3125, undefined, undefined, 10000);
    expect(byPrice.data.map((r) => r.name)).toEqual(['Chez Flore']);

    const byEta = await service.listRestaurants(-4.3217, 15.3125, undefined, 25);
    expect(byEta.data).toHaveLength(0);

    const byDistance = await service.listRestaurants(-4.3217, 15.3125, undefined, undefined, undefined, 2);
    expect(byDistance.data).toHaveLength(0);

    const byDistanceWide = await service.listRestaurants(-4.3217, 15.3125, undefined, undefined, undefined, 10);
    expect(byDistanceWide.data).toHaveLength(2);
  });

  it('filtre restaurants par commerceType et renvoie le champ', async () => {
    prisma.restaurant.findMany.mockImplementation(
      ({ where }: { where?: { commerceType?: string } }) => {
        const rows = [
          {
            id: 'r1',
            name: 'Chez Flore',
            cuisine: 'Congolais',
            address: 'Gombe',
            lat: -4.3105,
            lng: 15.3032,
            rating: 4.6,
            imageUrl: null,
            menuItems: [],
            commerceType: 'RESTAURANT',
          },
          {
            id: 'r2',
            name: 'Pharma Plus',
            cuisine: 'Santé',
            address: 'Gombe',
            lat: -4.312,
            lng: 15.305,
            rating: 4.4,
            imageUrl: null,
            menuItems: [],
            commerceType: 'PHARMACY',
          },
        ];
        const filtered = where?.commerceType
          ? rows.filter((r) => r.commerceType === where.commerceType)
          : rows;
        return Promise.resolve(filtered);
      },
    );

    const pharmacies = await service.listRestaurants(
      -4.3217,
      15.3125,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'PHARMACY',
    );
    expect(pharmacies.data).toHaveLength(1);
    expect(pharmacies.data[0]).toMatchObject({ name: 'Pharma Plus', commerceType: 'PHARMACY' });

    await service.listRestaurants(
      -4.3217,
      15.3125,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'not-a-type',
    );
    expect(prisma.restaurant.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.not.objectContaining({ commerceType: expect.anything() }),
      }),
    );
  });

  it('createParcel garanti : pas d\'alerte livreur avant séquestre', async () => {
    prisma.delivery.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...data,
      id: 'del-escrow',
      createdAt: new Date(),
      updatedAt: new Date(),
      events: [],
    }));
    prisma.deliveryEvent.create.mockResolvedValue({});
    await service.createParcel('u1', {
      pickupLat: -4.32,
      pickupLng: 15.31,
      pickupAddress: 'Gombe',
      dropoffLat: -4.34,
      dropoffLng: 15.32,
      dropoffAddress: 'Kalamu',
      weightCategory: 'DOCUMENTS',
    });
    expect(prisma.delivery.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ guaranteed: true, escrowReady: false }),
      }),
    );
    expect(matching.findNearbyDrivers).not.toHaveBeenCalled();
  });

  it('refuse l\'assignation tant que le séquestre n\'est pas SUCCESS', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      type: 'PARCEL',
      status: 'PENDING',
      driverId: null,
      guaranteed: true,
      escrowReady: false,
      estimatedPriceCdf: 8000,
      weightCategory: 'DOCUMENTS',
    });
    await expect(service.acceptDelivery('d1', 'drv-1')).rejects.toMatchObject({
      code: MovaErrorCode.DELIVERY_ESCROW_REQUIRED,
    });
    expect(prisma.delivery.update).not.toHaveBeenCalled();
  });

  it('refuse DELIVERED si le PIN est faux (pas de versement)', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: 'drv',
      status: 'IN_TRANSIT',
      type: 'PARCEL',
      guaranteed: true,
      deliveryPin: '4821',
      fundsFrozenAt: null,
      pinAttemptCount: 0,
    });
    prisma.delivery.update.mockResolvedValue({});
    await expect(service.updateStatus('d1', 'DELIVERED' as never, 'drv', '0000')).rejects.toBeInstanceOf(
      MovaHttpException,
    );
    expect(prisma.delivery.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ pinAttemptCount: { increment: 1 } }) }),
    );
  });

  it('refuse l\'acceptation tant que le séquestre n\'est pas prêt', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: null,
      type: 'PARCEL',
      status: 'PENDING',
      guaranteed: true,
      escrowReady: false,
      estimatedPriceCdf: 8000,
      weightCategory: 'DOCUMENTS',
    });
    await expect(service.acceptDelivery('d1', 'drv')).rejects.toMatchObject({
      code: MovaErrorCode.DELIVERY_ESCROW_REQUIRED,
    });
    expect(prisma.delivery.update).not.toHaveBeenCalled();
  });

  it('OWN : refuse un livreur hors flotte partenaire', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: null,
      type: 'FOOD',
      status: 'READY_FOR_PICKUP',
      restaurantId: 'r1',
      guaranteed: true,
      escrowReady: true,
      escrowAmountCdf: 15000,
      estimatedPriceCdf: 15000,
      deliveryPin: '1234',
      pickupLat: -4.32,
      pickupLng: 15.31,
    });
    prisma.restaurant.findUnique.mockResolvedValue({ courierMode: 'OWN' });
    prisma.restaurantDriver.findUnique.mockResolvedValue(null);
    await expect(service.acceptDelivery('d1', 'external-drv')).rejects.toMatchObject({
      code: MovaErrorCode.DELIVERY_INVALID_STATUS,
    });
    expect(prisma.delivery.update).not.toHaveBeenCalled();
  });

  it('OWN : accepte un livreur de la flotte partenaire', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: null,
      type: 'FOOD',
      status: 'READY_FOR_PICKUP',
      restaurantId: 'r1',
      guaranteed: true,
      escrowReady: true,
      escrowAmountCdf: 15000,
      estimatedPriceCdf: 15000,
      deliveryPin: '1234',
      pickupLat: -4.32,
      pickupLng: 15.31,
    });
    prisma.restaurant.findUnique.mockResolvedValue({ courierMode: 'OWN' });
    prisma.restaurantDriver.findUnique.mockResolvedValue({ isActive: true });
    prisma.delivery.update.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: 'fleet-drv',
      type: 'FOOD',
      status: 'PICKED_UP',
      restaurantId: 'r1',
      restaurant: { name: 'Chez Mama', ownerUserId: 'own-1' },
      events: [],
      estimatedPriceCdf: 15000,
      pickupLat: -4.32,
      pickupLng: 15.31,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.deliveryEvent.create.mockResolvedValue({});
    await service.acceptDelivery('d1', 'fleet-drv');
    expect(prisma.delivery.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ courierSource: 'RESTAURANT', driverId: 'fleet-drv' }),
      }),
    );
  });

  it('audit : un livreur ne prend pas sa propre commande', async () => {
    prisma.delivery.findUnique.mockResolvedValue({ id: 'd-own', userId: 'same', type: 'PARCEL', status: 'PENDING', driverId: null });
    await expect(service.acceptDelivery('d-own', 'same')).rejects.toThrow('propre demande');
  });

  it('audit : le livreur ne peut pas annuler la commande du client', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd-c', userId: 'client', driverId: 'drv', type: 'PARCEL', status: 'PICKED_UP', guaranteed: true,
    });
    prisma.delivery.update.mockClear();
    await expect(service.updateStatus('d-c', 'CANCELLED' as never, 'drv')).rejects.toThrow('ne peut pas annuler');
    expect(prisma.delivery.update).not.toHaveBeenCalled();
  });

  it('audit : « injoignable » seulement en route', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd-u', userId: 'client', driverId: 'drv', type: 'PARCEL', status: 'PICKED_UP', events: [],
    });
    await expect(service.markUnreachable('d-u', 'drv')).rejects.toThrow('En route');
  });

  it('acceptDelivery : un second livreur concurrent reçoit 409, sans second crédit restaurant', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      type: 'FOOD',
      status: 'READY_FOR_PICKUP',
      restaurantId: 'r1',
      driverId: null,
      escrowReady: true,
      escrowAmountCdf: 15000,
      estimatedPriceCdf: 15000,
      deliveryPin: '1234',
      pickupLat: -4.32,
      pickupLng: 15.31,
    });
    prisma.restaurant.findUnique.mockResolvedValue({ courierMode: 'OWN' });
    prisma.restaurantDriver.findUnique.mockResolvedValue({ isActive: true });
    prisma.delivery.update.mockRejectedValue(Object.assign(new Error('not found'), { code: 'P2025' }));
    const credit = jest.spyOn(service as never, 'creditRestaurantAtPickup' as never);
    await expect(service.acceptDelivery('d1', 'fleet-drv')).rejects.toMatchObject({ status: 409 });
    expect(prisma.delivery.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'd1', driverId: null, status: 'READY_FOR_PICKUP' } }),
    );
    expect(credit).not.toHaveBeenCalled();
  });

  describe('code de retrait (remise du partenaire au livreur)', () => {
    const order = (over: Record<string, unknown> = {}) => ({
      id: 'd1', userId: 'u1', driverId: null, type: 'FOOD', status: 'READY_FOR_PICKUP', restaurantId: 'r1',
      restaurant: { id: 'r1', name: 'Pharma', ownerUserId: 'own-1' }, events: [], items: [],
      guaranteed: true, escrowReady: true, escrowAmountCdf: 15000, estimatedPriceCdf: 15000,
      deliveryPin: '1234', pickupCode: null, pickupAttemptCount: 0, pickupConfirmedBy: null,
      pickupLat: -4.32, pickupLng: 15.31, createdAt: new Date(), updatedAt: new Date(), ...over,
    });
    const waiting = (over: Record<string, unknown> = {}) => order({ driverId: 'drv', pickupCode: '4821', ...over });
    const useOrder = (row: Record<string, unknown>) => {
      prisma.delivery.findUnique.mockResolvedValue(row);
      prisma.delivery.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ ...row, ...data }));
      prisma.delivery.updateMany.mockResolvedValue({ count: 1 });
      prisma.deliveryEvent.create.mockResolvedValue({});
      prisma.restaurant.findUnique.mockResolvedValue({ courierMode: 'PLATFORM' });
      prisma.restaurantDriver.findUnique.mockResolvedValue(null);
    };
    const firstUpdate = () => prisma.delivery.update.mock.calls[0][0].data;

    it('nouvelle application : la commande attend chez le partenaire, qui n’est pas encore crédité', async () => {
      useOrder(order());
      const res = await service.acceptDelivery('d1', 'drv', { pickupCode: true });
      expect(firstUpdate().status).toBeUndefined();
      expect(firstUpdate().pickupCode).toMatch(/^\d{4}$/);
      expect(firstUpdate().pickupCode).not.toBe('1234');
      expect(creditRestaurantEscrow).not.toHaveBeenCalled();
      // The courier sees his code, never the customer's.
      expect(res.delivery).toMatchObject({ status: 'READY_FOR_PICKUP', pickupCode: firstUpdate().pickupCode, deliveryPin: null });
    });

    it('ancienne application : rien ne change', async () => {
      useOrder(order());
      await service.acceptDelivery('d1', 'drv');
      expect(firstUpdate()).toMatchObject({ status: 'PICKED_UP' });
      expect(firstUpdate().pickupCode).toBeUndefined();
      expect(creditRestaurantEscrow).toHaveBeenCalledTimes(1);
    });

    it('livreur du partenaire, ou plusieurs partenaires : pas de code', async () => {
      useOrder(order());
      prisma.restaurantDriver.findUnique.mockResolvedValue({ isActive: true });
      await service.acceptDelivery('d1', 'drv', { pickupCode: true });
      expect(firstUpdate()).toMatchObject({ status: 'PICKED_UP' });
      jest.clearAllMocks();
      useOrder(order({ restaurantId: null }));
      await service.acceptDelivery('d1', 'drv', { pickupCode: true });
      expect(firstUpdate()).toMatchObject({ status: 'PICKED_UP' });
    });

    it('bon code : remise enregistrée, partenaire crédité une fois', async () => {
      useOrder(waiting());
      await service.confirmPickupByPartner('d1', '4821', 'own-1');
      expect(prisma.delivery.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'PICKED_UP', pickupConfirmedBy: 'PARTNER' });
      expect(creditRestaurantEscrow).toHaveBeenCalledTimes(1);
    });

    it('mauvais code : refusé et compté ; bloqué après 5', async () => {
      useOrder(waiting());
      await expect(service.confirmPickupByPartner('d1', '0000', 'own-1')).rejects.toThrow('incorrect');
      expect(firstUpdate()).toEqual({ pickupAttemptCount: { increment: 1 } });
      useOrder(waiting({ pickupAttemptCount: 5 }));
      await expect(service.confirmPickupByPartner('d1', '4821', 'own-1')).rejects.toThrow('Trop de codes');
      expect(creditRestaurantEscrow).not.toHaveBeenCalled();
    });

    it('double clic : le second ne crédite pas', async () => {
      useOrder(waiting());
      prisma.delivery.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.confirmPickupByPartner('d1', '4821', 'own-1')).rejects.toMatchObject({ status: 409 });
      expect(creditRestaurantEscrow).not.toHaveBeenCalled();
    });

    it('sans réseau chez le partenaire : le livreur déclare, le partenaire confirme plus tard', async () => {
      useOrder(waiting());
      await service.updateStatus('d1', 'IN_TRANSIT' as never, 'drv');
      expect(firstUpdate()).toMatchObject({ status: 'IN_TRANSIT', pickupConfirmedBy: 'COURIER' });
      expect(creditRestaurantEscrow).not.toHaveBeenCalled();
      useOrder(waiting({ status: 'IN_TRANSIT', pickupConfirmedBy: 'COURIER' }));
      await service.confirmPickupByPartner('d1', '4821', 'own-1');
      expect(prisma.delivery.updateMany.mock.calls[0][0].data).toEqual({ pickupConfirmedBy: 'PARTNER' });
      expect(creditRestaurantEscrow).toHaveBeenCalledTimes(1);
    });

    it('le livreur ne peut ni livrer ni se déclarer « récupéré » avant la remise ; le client non plus', async () => {
      useOrder(waiting());
      await expect(service.updateStatus('d1', 'PICKED_UP' as never, 'drv')).rejects.toBeDefined();
      await expect(service.updateStatus('d1', 'DELIVERED' as never, 'drv', '1234')).rejects.toBeDefined();
      await expect(service.updateStatus('d1', 'IN_TRANSIT' as never, 'u1')).rejects.toBeDefined();
      expect(prisma.delivery.update).not.toHaveBeenCalled();
    });

    it('annulation avec livreur en route : même règle d’argent qu’avant (partenaire payé)', async () => {
      useOrder(waiting());
      const settle = jest.spyOn(service as never, 'settleGuaranteedDelivery' as never);
      await service.updateStatus('d1', 'CANCELLED' as never, 'u1');
      expect(settle).toHaveBeenCalledWith(expect.anything(), 'AFTER_PICKUP');
      expect(creditRestaurantEscrow).toHaveBeenCalledTimes(1);
    });

    it('admin : confirme la remise à la place du partenaire, avec son nom', async () => {
      useOrder(waiting());
      await service.updateStatusAdmin('d1', 'PICKED_UP' as never, 'adm-1');
      expect(firstUpdate()).toMatchObject({ pickupConfirmedBy: 'ADMIN' });
      expect(prisma.deliveryEvent.create.mock.calls[0][0].data.metadata).toMatchObject({ adminUserId: 'adm-1' });
      expect(creditRestaurantEscrow).toHaveBeenCalledTimes(1);
    });

    it('le client ne voit jamais le code de retrait', async () => {
      useOrder(waiting());
      const res = await service.getDelivery('d1', 'u1');
      expect(JSON.stringify(res)).not.toContain('4821');
    });
  });

  it('PIN déjà livré : idempotent, pas de second split', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: 'drv',
      status: 'DELIVERED',
      type: 'PARCEL',
      guaranteed: true,
      payoutReleasedAt: new Date(),
      events: [],
      estimatedPriceCdf: 8000,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const result = await service.updateStatus('d1', 'DELIVERED' as never, 'drv', '4821');
    expect(result.alreadyDelivered).toBe(true);
    expect(prisma.delivery.update).not.toHaveBeenCalled();
    expect(releaseEscrowPayout).not.toHaveBeenCalled();
  });

  it('PIN correct : split livreur (release escrow)', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: 'drv',
      status: 'IN_TRANSIT',
      type: 'PARCEL',
      guaranteed: true,
      deliveryPin: '4821',
      fundsFrozenAt: null,
      payoutReleasedAt: null,
      pinAttemptCount: 0,
      estimatedPriceCdf: 8000,
      pickupLat: -4.32,
      pickupLng: 15.31,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.delivery.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'd1',
      userId: 'u1',
      driverId: 'drv',
      type: 'PARCEL',
      status: data.status ?? 'DELIVERED',
      guaranteed: true,
      events: [],
      restaurant: null,
      estimatedPriceCdf: 8000,
      pickupLat: -4.32,
      pickupLng: 15.31,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    prisma.deliveryEvent.create.mockResolvedValue({});
    await service.updateStatus('d1', 'DELIVERED' as never, 'drv', '4821');
    expect(releaseEscrowPayout).toHaveBeenCalledWith('DELIVERY', 'd1');
  });

  it('repas : crédit resto à l\'enlèvement, indépendant du last-mile', async () => {
    prisma.delivery.findUnique.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: null,
      type: 'FOOD',
      status: 'READY_FOR_PICKUP',
      restaurantId: 'r1',
      guaranteed: true,
      escrowReady: true,
      escrowAmountCdf: 15000,
      estimatedPriceCdf: 15000,
      deliveryPin: '1234',
      pickupLat: -4.32,
      pickupLng: 15.31,
    });
    prisma.restaurant.findUnique.mockResolvedValue({ courierMode: 'HYBRID' });
    prisma.restaurantDriver.findUnique.mockResolvedValue({ isActive: true });
    prisma.delivery.update.mockResolvedValue({
      id: 'd1',
      userId: 'u1',
      driverId: 'fleet-drv',
      type: 'FOOD',
      status: 'PICKED_UP',
      restaurantId: 'r1',
      restaurant: { name: 'Chez Mama', ownerUserId: 'own-1' },
      events: [],
      estimatedPriceCdf: 15000,
      pickupLat: -4.32,
      pickupLng: 15.31,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    prisma.deliveryEvent.create.mockResolvedValue({});
    await service.acceptDelivery('d1', 'fleet-drv');
    expect(creditRestaurantEscrow).toHaveBeenCalledWith('DELIVERY', 'd1');
    expect(releaseEscrowPayout).not.toHaveBeenCalled();
  });

  it('supprime définitivement un restaurant sans commandes actives', async () => {
    prisma.restaurant.findUnique.mockResolvedValue({ id: 'r-fake', name: 'Chez Flore' });
    prisma.delivery.count.mockResolvedValue(0);
    prisma.delivery.updateMany.mockResolvedValue({ count: 2 });
    prisma.restaurant.delete.mockResolvedValue({ id: 'r-fake', name: 'Chez Flore' });

    const result = await service.deleteRestaurant('r-fake');
    expect(result).toEqual({ id: 'r-fake', deleted: true, name: 'Chez Flore' });
    expect(prisma.delivery.updateMany).toHaveBeenCalledWith({
      where: { restaurantId: 'r-fake' },
      data: { restaurantId: null },
    });
    expect(prisma.restaurant.delete).toHaveBeenCalledWith({ where: { id: 'r-fake' } });
  });

  it('refuse de supprimer un restaurant avec commandes en cours', async () => {
    prisma.restaurant.findUnique.mockResolvedValue({ id: 'r1', name: 'Resto Beni' });
    prisma.delivery.count.mockResolvedValue(3);

    await expect(service.deleteRestaurant('r1')).rejects.toMatchObject({
      code: MovaErrorCode.VALIDATION_ERROR,
    });
    expect(prisma.restaurant.delete).not.toHaveBeenCalled();
  });

  describe('upsertRestaurant', () => {
    it('ignore le champ city (absent de la table restaurants)', async () => {
      (prisma.restaurant.create as jest.Mock).mockResolvedValue({ id: 'r1' });
      await service.upsertRestaurant(null, { name: 'Boutique', city: 'Butembo', lat: 0.14, lng: 29.29 });
      const arg = (prisma.restaurant.create as jest.Mock).mock.calls[0][0];
      expect(arg.data).toEqual({ name: 'Boutique', lat: 0.14, lng: 29.29 });
    });
  });

  describe('listForAdmin (filtres admin Livraisons)', () => {
    it('donne de quoi joindre le client et le livreur, même sans nom ni téléphone', async () => {
      const lookup = jest.requireMock('../common/internal-lookup.util').fetchAuthUserBrief as jest.Mock;
      lookup
        .mockResolvedValueOnce({ id: 'u1', phone: '+243810000000' })
        .mockResolvedValueOnce({ id: 'drv', name: 'Livreur', email: 'livreur@example.com' });
      prisma.delivery.findMany.mockResolvedValue([
        { id: 'd1', type: 'FOOD', status: 'PICKED_UP', userId: 'u1', driverId: 'drv', createdAt: new Date() },
      ]);
      const [row] = await service.listForAdmin();
      expect(row).toMatchObject({ passengerPhone: '+243810000000', driverName: 'Livreur', driverEmail: 'livreur@example.com' });
      expect(row.passengerName).toBeUndefined();
    });

    it('un statut de courses/commissions ne fait pas planter la liste : aucune livraison', async () => {
      await expect(service.listForAdmin({ status: 'ASSIGNED' })).resolves.toEqual([]);
      expect(prisma.delivery.findMany).not.toHaveBeenCalled();
    });

    it('la date « au » couvre toute la journée choisie (Kinshasa)', async () => {
      prisma.delivery.findMany.mockResolvedValue([]);
      await service.listForAdmin({ from: '2026-11-08', to: '2026-11-08', status: 'DELIVERED' });
      const where = prisma.delivery.findMany.mock.calls[0][0].where;
      expect(where.status).toBe('DELIVERED');
      expect(where.createdAt.gte.toISOString()).toBe('2026-11-07T23:00:00.000Z');
      expect(where.createdAt.lte.toISOString()).toBe('2026-11-08T22:59:59.999Z');
    });
  });
});

// The offer lists keep driver lookups 10 s: never across tests.
beforeEach(() => {
  __clearOffersLookupCache();
  __clearSharedOffersCache();
});
