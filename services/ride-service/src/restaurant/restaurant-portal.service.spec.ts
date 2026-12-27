import { PartnerKycStatus } from '@prisma/client';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { RestaurantPortalService } from './restaurant-portal.service';

describe('RestaurantPortalService', () => {
  const restaurant = {
    id: 'resto-1',
    ownerUserId: 'owner-1',
    name: 'Chez Test',
    cuisine: 'Congolaise',
    address: 'Gombe',
    lat: -4.31,
    lng: 15.3,
    rating: 4.5,
    kycStatus: PartnerKycStatus.PENDING,
    menuItems: [],
    isAcceptingOrders: false,
    promotionLabel: null,
    prepTimeMin: 20,
    courierMode: 'PLATFORM',
    commerceType: 'PHARMACY',
  };

  const prisma = {
    restaurant: {
      findFirst: jest.fn(),
      update: jest.fn(),
    },
  };
  const redis = { publish: jest.fn() };
  const uploads = { uploadMenuPhoto: jest.fn() };
  const partnerBilling = {};
  const deliveries = {
    ensureRestaurantForOwner: jest.fn(),
  };

  const partnerKyc = {
    getRestaurantDossier: jest.fn().mockResolvedValue({
      canOperate: true,
      documentsRequiredForJobs: false,
      documentsJobsGateOk: true,
    }),
  };

  const service = new RestaurantPortalService(
    prisma as never,
    redis as never,
    uploads as never,
    partnerBilling as never,
    deliveries as never,
    partnerKyc as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    deliveries.ensureRestaurantForOwner.mockResolvedValue({ ...restaurant });
    prisma.restaurant.findFirst.mockResolvedValue({ ...restaurant });
  });

  describe('taux du dollar de la boutique', () => {
    const currency = { usdToCdfRate: 2300, dualCurrency: { resto: true } };
    const withRates = new RestaurantPortalService(
      prisma as never,
      redis as never,
      uploads as never,
      partnerBilling as never,
      deliveries as never,
      partnerKyc as never,
      { get: () => ({ currency }) } as never,
    );
    const shop = {
      ...restaurant,
      kycStatus: PartnerKycStatus.APPROVED,
      menuItems: [
        { name: 'Pizza', priceUsd: 10, unitPriceCdf: 23000 },
        { name: 'Fufu', unitPriceCdf: 5000 },
      ],
    };

    it('enregistre le taux, puis revient au taux SENGA avec null', async () => {
      prisma.restaurant.update.mockImplementation(async ({ data }: { data: object }) => ({ ...shop, ...data }));
      await expect(withRates.setUsdRate('owner-1', 2500)).resolves.toEqual({
        own: 2500, senga: 2300, effective: 2500, enabled: true,
      });
      expect(prisma.restaurant.update).toHaveBeenCalledWith({ where: { id: 'resto-1' }, data: { usdToCdfRate: 2500 } });
      await expect(withRates.setUsdRate('owner-1', null)).resolves.toMatchObject({ own: null, effective: 2300 });
    });

    it('refuse un taux impossible sans rien enregistrer', async () => {
      await expect(withRates.setUsdRate('owner-1', 25)).rejects.toBeInstanceOf(MovaHttpException);
      expect(prisma.restaurant.update).not.toHaveBeenCalled();
    });

    it('affiche et enregistre les prix en dollars au taux de la boutique', async () => {
      const owned = { ...shop, usdToCdfRate: 2500 };
      deliveries.ensureRestaurantForOwner.mockResolvedValue(owned);
      prisma.restaurant.findFirst.mockResolvedValue(owned);
      const menu = await withRates.getMenu('owner-1');
      expect(menu.menuItems.map((i) => i.unitPriceCdf)).toEqual([25000, 5000]);

      prisma.restaurant.update.mockImplementation(async ({ data }: { data: object }) => ({ ...owned, ...data }));
      const saved = await withRates.updateMenu('owner-1', { menuItems: [{ name: 'Pizza', priceUsd: 4, unitPriceCdf: 1 }] as never });
      expect(saved.menuItems[0]).toMatchObject({ priceUsd: 4, unitPriceCdf: 10000 });
    });
  });

  it('refuse de publier le menu si le KYC n\'est pas validé', async () => {
    await expect(
      service.updateMenu('owner-1', {
        menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }],
      }),
    ).rejects.toMatchObject({
      code: MovaErrorCode.VALIDATION_ERROR,
    });
    await expect(service.updateMenu('owner-1', { menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }] })).rejects.toBeInstanceOf(
      MovaHttpException,
    );
    await expect(service.updateMenu('owner-1', { menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }] })).rejects.toThrow(
      /validé avant de publier le menu/,
    );
    expect(prisma.restaurant.update).not.toHaveBeenCalled();
  });

  it('autorise la publication du menu après validation SENGA', async () => {
    deliveries.ensureRestaurantForOwner.mockResolvedValue({
      ...restaurant,
      kycStatus: PartnerKycStatus.APPROVED,
    });
    prisma.restaurant.update.mockResolvedValue({
      ...restaurant,
      kycStatus: PartnerKycStatus.APPROVED,
      menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }],
    });
    const result = await service.updateMenu('owner-1', {
      menuItems: [{ name: 'Poulet', unitPriceCdf: 8000 }],
    });
    expect(prisma.restaurant.update).toHaveBeenCalled();
    expect(result.menuItems).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Poulet', unitPriceCdf: 8000 })]),
    );
  });

  it('conserve tailles, options et stock à la publication', async () => {
    deliveries.ensureRestaurantForOwner.mockResolvedValue({
      ...restaurant,
      kycStatus: PartnerKycStatus.APPROVED,
    });
    prisma.restaurant.update.mockImplementation(async ({ data }: { data: { menuItems: unknown } }) => ({
      ...restaurant,
      kycStatus: PartnerKycStatus.APPROVED,
      menuItems: data.menuItems,
    }));
    const result = await service.updateMenu('owner-1', {
      menuItems: [
        {
          name: 'Burger',
          unitPriceCdf: 10000,
          stockQty: 4,
          sizes: [{ label: 'XL', priceCdf: 12000 }],
          options: [{ label: 'Bacon', priceCdf: 1500 }],
          requiresPrescription: false,
        },
      ],
    });
    expect(result.menuItems[0]).toMatchObject({
      name: 'Burger',
      stockQty: 4,
      sizes: [{ label: 'XL', priceCdf: 12000 }],
      options: [{ label: 'Bacon', priceCdf: 1500 }],
    });
  });

  it('refuse l\'upload photo menu sans KYC validé', async () => {
    await expect(service.uploadMenuPhoto('owner-1', 'base64')).rejects.toThrow(/validé avant de publier le menu/);
    expect(uploads.uploadMenuPhoto).not.toHaveBeenCalled();
  });

  it('expose commerceType sur le profil partenaire', async () => {
    const profile = await service.getProfile('owner-1');
    expect(profile.commerceType).toBe('PHARMACY');
    expect(profile.courierMode).toBe('PLATFORM');
  });

  it('refuse au partenaire de s’auto-accorder OWN/HYBRID (SuperAdmin only)', async () => {
    await expect(service.updateCourierMode('owner-1', 'OWN')).rejects.toMatchObject({
      code: MovaErrorCode.AUTH_FORBIDDEN,
    });
    await expect(service.updateCourierMode('owner-1', 'HYBRID')).rejects.toMatchObject({
      code: MovaErrorCode.AUTH_FORBIDDEN,
    });
    await expect(service.addDriver('owner-1', { phone: '+243970000000' })).rejects.toMatchObject({
      code: MovaErrorCode.AUTH_FORBIDDEN,
    });
    await expect(service.removeDriver('owner-1', 'drv-1')).rejects.toMatchObject({
      code: MovaErrorCode.AUTH_FORBIDDEN,
    });
    const fleet = await service.listDrivers('owner-1');
    expect(fleet.courierMode).toBe('PLATFORM');
    expect(fleet.allowInternalCouriers).toBe(false);
    expect(fleet.drivers).toEqual([]);
  });

  it('enregistre commerceType à l’onboarding (completeSetup)', async () => {
    const prisma = (service as unknown as { prisma: { restaurant: { update: jest.Mock } } }).prisma;
    prisma.restaurant.update.mockResolvedValueOnce({
      ...restaurant,
      name: 'Pharma Plus',
      cuisine: 'Santé',
      address: 'Victoire',
      lat: -4.3,
      lng: 15.3,
      commerceType: 'PHARMACY',
    });
    const result = await service.updateLocation('owner-1', {
      name: 'Pharma Plus',
      cuisine: 'Santé',
      address: 'Victoire',
      lat: -4.3,
      lng: 15.3,
      commerceType: 'PHARMACY',
      completeSetup: true,
    });
    expect(prisma.restaurant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ commerceType: 'PHARMACY' }),
      }),
    );
    expect(result.commerceType).toBe('PHARMACY');
  });
});
