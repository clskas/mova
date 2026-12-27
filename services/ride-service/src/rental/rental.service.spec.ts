import { RentalService } from './rental.service';
import { MovaHttpException } from '@mova/shared';
import { fetchServicePaymentStatus } from '../common/payment-status.util';

jest.mock('../common/payment-status.util', () => ({
  fetchServicePaymentStatus: jest.fn(),
}));
jest.mock('../common/escrow.util', () => ({
  refundEscrow: jest.fn().mockResolvedValue({ success: true }),
  releaseEscrowPayout: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('../common/internal-lookup.util', () => ({
  fetchAuthUserBrief: jest.fn().mockResolvedValue({ name: 'Passager', phone: '+243800000000' }),
}));
jest.mock('../common/driver-eligibility.util', () => ({
  assertDriverCanReceiveJobs: jest.fn().mockResolvedValue(undefined),
  assertDriverEligibleForRentalLogistics: jest.fn().mockResolvedValue(undefined),
}));

const fetchPayment = fetchServicePaymentStatus as jest.MockedFunction<typeof fetchServicePaymentStatus>;

describe('RentalService', () => {
  const prisma = {
    rentalInquiry: {
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
      findFirst: jest.fn(),
    },
    rentalVehicle: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
    rentalPartnerProfile: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn() },
  };
  const redis = { publish: jest.fn().mockResolvedValue(1) };
  const promo = {
    peek: jest.fn(),
    redeem: jest.fn(),
    applyDiscount: jest.fn((price: number) => price),
  };
  const tripShare = { generateCompletionPin: jest.fn().mockReturnValue('1234') };

  const service = new RentalService(prisma as never, redis as never, promo as never, tripShare as never);

  beforeEach(() => {
    jest.clearAllMocks();
    fetchPayment.mockResolvedValue({
      referenceType: 'RENTAL',
      referenceId: 'r1',
      isPaid: false,
      paymentStatus: null,
      escrowHeld: false,
      payoutReleased: false,
      fundsFrozen: false,
    });
  });

  const baseVehicle = {
    id: 'v1',
    name: 'Toyota RAV4',
    make: 'Toyota',
    model: 'RAV4',
    year: 2022,
    category: 'SUV',
    transmission: 'AUTO',
    city: 'Kinshasa',
    seats: 5,
    dailyRateCdf: 75000,
    depositCdf: 150000,
    weeklyDiscountPct: 10,
    rating: 4.8,
    ownerName: 'Marie L.',
    ownerBadge: 'SUPER_HOST',
    ownerContactPhone: '+243898765432',
    features: ['Climatisation', 'GPS'],
    cancellationPolicy: null,
    mileageUnlimited: true,
    limitedMileageFeeCdf: 20000,
    imageUrl: null,
    isActive: true,
  };

  describe('taux du dollar du loueur', () => {
    const currency = { usdToCdfRate: 2300, dualCurrency: { location: true } };
    const profile = { userId: 'p1', usdToCdfRate: null as number | null };
    const update = jest.fn();
    const db = {
      rentalPartnerProfile: { update: jest.fn(), findUnique: jest.fn() },
      rentalVehicle: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update },
      $transaction: (fn: (tx: unknown) => unknown) => fn(db),
    };
    const rates = new RentalService(
      db as never, redis as never, promo as never, tripShare as never,
    );
    (rates as unknown as { clientApps: unknown }).clientApps = { get: () => ({ currency }) };
    const usdVehicle = { ...baseVehicle, ownerUserId: 'p1', dailyRateCdf: 69000, dailyRateUsd: 30, approvalStatus: 'APPROVED', createdAt: new Date(), updatedAt: new Date() };

    beforeEach(() => {
      db.rentalPartnerProfile.update.mockImplementation(async ({ data }) => ({ ...profile, ...data }));
      db.rentalPartnerProfile.findUnique.mockResolvedValue({ ...profile, usdToCdfRate: 2500 });
      db.rentalVehicle.findMany.mockResolvedValue([{ id: 'v1', dailyRateUsd: 30 }]);
      db.rentalVehicle.findFirst.mockResolvedValue(usdVehicle);
      db.rentalVehicle.findUnique.mockResolvedValue(usdVehicle);
      update.mockImplementation(async ({ data }) => ({ ...usdVehicle, ...data }));
    });

    it('recalcule les véhicules en dollars, puis revient au taux SENGA', async () => {
      await expect(rates.setOwnerUsdRate('p1', 2500)).resolves.toMatchObject({ own: 2500, effective: 2500 });
      expect(update).toHaveBeenLastCalledWith({ where: { id: 'v1' }, data: { dailyRateCdf: 75000 } });
      await expect(rates.setOwnerUsdRate('p1', null)).resolves.toMatchObject({ own: null, effective: 2300 });
      expect(update).toHaveBeenLastCalledWith({ where: { id: 'v1' }, data: { dailyRateCdf: 69000 } });
      await expect(rates.setOwnerUsdRate('p1', 25)).rejects.toBeInstanceOf(MovaHttpException);
    });

    it('garde le nouveau tarif en dollars d’un véhicule publié, au taux du loueur', async () => {
      await rates.updateVehicleForOwner('p1', 'v1', { dailyRateCdf: 1, dailyRateUsd: 40 });
      expect(update.mock.calls[0][0].data).toMatchObject({ dailyRateUsd: 40, dailyRateCdf: 100000 });
    });

    it('repasse un véhicule en francs quand le formulaire n’envoie plus de dollars', async () => {
      await rates.updateVehicleForOwner('p1', 'v1', { dailyRateCdf: 80000 });
      expect(update.mock.calls[0][0].data).toMatchObject({ dailyRateUsd: null, dailyRateCdf: 80000 });
    });

    it('garde le tarif en dollars quand l’admin valide le véhicule', async () => {
      await rates.upsertVehicleAdmin('v1', { approvalStatus: 'APPROVED', isActive: true });
      expect(update.mock.calls[0][0].data).toMatchObject({ dailyRateUsd: 30, dailyRateCdf: 75000 });
      await rates.upsertVehicleAdmin('v1', { dailyRateCdf: 90000 });
      expect(update.mock.calls[1][0].data).toMatchObject({ dailyRateUsd: null, dailyRateCdf: 90000 });
    });
  });

  function futureDates(days = 2) {
    const start = new Date();
    start.setDate(start.getDate() + 1);
    const end = new Date(start);
    end.setDate(end.getDate() + days);
    return { start, end };
  }

  it('crée une demande de location avec message de confirmation', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalInquiry.create.mockResolvedValue({
      id: 'r1',
      status: 'PENDING',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      vehicle: null,
    });
    const result = await service.create('user-1', {
      vehicleType: 'SUV',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      pickupAddress: 'Gombe',
    });
    expect(result.inquiry.status).toBe('PENDING');
    expect(result.message).toContain('24h');
  });

  it('estime une location depuis le catalogue', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      mileageType: 'LIMITED',
    });
    expect(result.days).toBe(2);
    expect(result.totalCdf).toBe(75000 * 2 + 150000);
  });

  it('calcule un devis horaire', async () => {
    const start = new Date();
    start.setDate(start.getDate() + 1);
    start.setHours(9, 0, 0, 0);
    const end = new Date(start);
    end.setHours(13, 0, 0, 0);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      rentalPeriod: 'HOURLY',
    });
    expect(result.rentalPeriod).toBe('HOURLY');
    expect(result.hours).toBe(4);
    expect(result.days).toBe(0);
    expect(result.breakdown.rentalFeeCdf).toBe(Math.ceil(75000 / 8) * 4);
    expect(result.breakdown.weeklyDiscountCdf).toBe(0);
  });

  it('applique remise hebdomadaire', async () => {
    const start = new Date();
    start.setDate(start.getDate() + 1);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      rentalPeriod: 'WEEKLY',
    });
    expect(result.breakdown.weeklyDiscountCdf).toBeGreaterThan(0);
    expect(result.totalCdf).toBeLessThan(75000 * 7 + 150000);
  });

  it('ajoute frais inter-ville et assurance premium', async () => {
    const { start, end } = futureDates(3);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      pickupCity: 'Kinshasa',
      returnCity: 'Lubumbashi',
      insuranceTier: 'PREMIUM',
      addOns: { childSeat: true, gps: true },
    });
    expect(result.breakdown.interCityFeeCdf).toBe(15000);
    expect(result.breakdown.insuranceFeeCdf).toBeGreaterThan(0);
    expect(result.breakdown.addOnsFeeCdf).toBe(5000);
  });

  it('ne facture pas le GPS si déjà intégré au véhicule', async () => {
    const { start, end } = futureDates(3);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      addOns: { gps: true, childSeat: true },
    });
    expect(result.breakdown.addOnsFeeCdf).toBe(5000);
  });

  it('n\'ajoute pas de frais pour kilométrage limité (forfait inclus)', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      mileageType: 'LIMITED',
    });
    expect(result.breakdown.mileageFeeCdf).toBe(0);
  });

  it('majore le kilométrage illimité', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalVehicle.findUnique.mockResolvedValue(baseVehicle);
    const result = await service.quote({
      vehicleId: 'v1',
      startDate: start.toISOString(),
      endDate: end.toISOString(),
      mileageType: 'UNLIMITED',
    });
    expect(result.breakdown.mileageFeeCdf).toBe(20000);
  });

  it('filtre et trie le catalogue', async () => {
    prisma.rentalVehicle.findMany.mockResolvedValue([baseVehicle]);
    const result = await service.listVehicles({
      city: 'Kinshasa',
      category: 'suv',
      sort: 'rating',
    });
    expect(prisma.rentalVehicle.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          city: { equals: 'Kinshasa', mode: 'insensitive' },
          category: { equals: 'SUV', mode: 'insensitive' },
        }),
        orderBy: [{ rating: 'desc' }, { dailyRateCdf: 'asc' }],
      }),
    );
    expect(result.data[0].ownerBadge).toBe('SUPER_HOST');
  });

  it('retourne timeline statut sur get inquiry', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalInquiry.findUnique.mockResolvedValue({
      id: 'r1',
      userId: 'user-1',
      status: 'CONFIRMED',
      vehicleId: 'v1',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      pickupAddress: 'Gombe',
      pickupCity: 'Kinshasa',
      returnCity: 'Kinshasa',
      rentalPeriod: 'DAILY',
      mileageType: 'UNLIMITED',
      insuranceTier: 'BASIC',
      addOns: {},
      contactPhone: '+243812345678',
      notes: null,
      estimatedPriceCdf: 300000,
      totalCdf: 300000,
      createdAt: new Date(),
      updatedAt: new Date(),
      logisticsMode: 'SELF_PASSENGER',
      passengerDriverName: null,
      passengerDriverPhone: null,
      ownerDriverName: null,
      ownerDriverPhone: null,
      driverId: null,
      vehicle: { name: 'RAV4', ownerName: 'Marie', ownerContactPhone: '+243898765432', ownerBadge: 'PRO' },
    });
    const result = await service.get('r1', 'user-1');
    expect(result.ownerContactPhone).toBe('+243898765432');
    expect(result.timeline).toHaveLength(6);
    expect(result.timeline[2].label).toBe('Confirmée');
    expect(result.timeline[2].completed).toBe(true);
    expect(result.nextStepHint).toContain('Prépayez');
    expect(result.canConfirmHandover).toBe(false);
    expect(result.paymentReady).toBe(true);
    expect(result.canCancel).toBe(true);
  });

  it('cache le téléphone du propriétaire tant que la location n’est pas confirmée', async () => {
    const { start, end } = futureDates(2);
    const row = {
      id: 'r1', userId: 'user-1', vehicleId: 'v1', vehicleType: 'SUV', startDate: start, endDate: end,
      rentalPeriod: 'DAILY', estimatedPriceCdf: 300000, totalCdf: 300000, logisticsMode: 'SELF_PASSENGER',
      driverId: null, createdAt: new Date(), updatedAt: new Date(),
      vehicle: { ...baseVehicle, ownerUserId: 'o1', approvalStatus: 'APPROVED' },
    };
    prisma.rentalInquiry.findUnique.mockResolvedValue({ ...row, status: 'PENDING' });
    const pending = await service.get('r1', 'user-1');
    expect(pending.ownerContactPhone).toBeNull();
    expect(pending.vehicle).toMatchObject({ id: 'v1', name: 'Toyota RAV4' });
    expect(JSON.stringify(pending)).not.toContain(baseVehicle.ownerContactPhone);
    expect(pending.vehicle).not.toHaveProperty('ownerUserId');

    prisma.rentalInquiry.findUnique.mockResolvedValue({ ...row, status: 'CONFIRMED' });
    const confirmed = await service.get('r1', 'user-1');
    expect(confirmed.ownerContactPhone).toBe(baseVehicle.ownerContactPhone);
    expect(confirmed.vehicle).not.toHaveProperty('ownerContactPhone');
  });

  it('indique canCancel false quand la location est en cours', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalInquiry.findUnique.mockResolvedValue({
      id: 'r1',
      userId: 'user-1',
      status: 'IN_PROGRESS',
      vehicleId: 'v1',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      pickupAddress: 'Gombe',
      pickupCity: 'Kinshasa',
      returnCity: 'Kinshasa',
      rentalPeriod: 'DAILY',
      mileageType: 'UNLIMITED',
      insuranceTier: 'BASIC',
      addOns: {},
      contactPhone: '+243812345678',
      notes: null,
      estimatedPriceCdf: 300000,
      totalCdf: 300000,
      createdAt: new Date(),
      updatedAt: new Date(),
      logisticsMode: 'SELF_PASSENGER',
      passengerDriverName: null,
      passengerDriverPhone: null,
      ownerDriverName: null,
      ownerDriverPhone: null,
      driverId: null,
      vehicle: { name: 'RAV4', ownerName: 'Marie', ownerContactPhone: '+243898765432', ownerBadge: 'PRO' },
    });
    const result = await service.get('r1', 'user-1');
    expect(result.canCancel).toBe(false);
  });

  it('passe en cours quand le passager confirme la réception', async () => {
    const { start, end } = futureDates(2);
    const inquiry = {
      id: 'r1',
      userId: 'user-1',
      status: 'CONFIRMED',
      vehicleId: 'v1',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      vehicle: { name: 'RAV4', ownerName: 'Marie', ownerContactPhone: '+243898765432', ownerBadge: 'PRO' },
    };
    fetchPayment.mockResolvedValue({
      referenceType: 'RENTAL',
      referenceId: 'r1',
      isPaid: true,
      paymentStatus: 'COMPLETED',
      escrowHeld: true,
      payoutReleased: false,
      fundsFrozen: false,
    });
    prisma.rentalInquiry.findUnique.mockResolvedValue(inquiry);
    prisma.rentalInquiry.update.mockResolvedValue({ ...inquiry, status: 'IN_PROGRESS' });

    const result = await service.passengerConfirmHandover('r1', 'user-1');

    expect(prisma.rentalInquiry.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'IN_PROGRESS' } }),
    );
    expect(result.status).toBe('IN_PROGRESS');
    expect(result.canConfirmHandover).toBe(false);
  });

  it('refuse la remise sans séquestre', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalInquiry.findUnique.mockResolvedValue({
      id: 'r1',
      userId: 'user-1',
      status: 'CONFIRMED',
      startDate: start,
      endDate: end,
      vehicle: { name: 'RAV4' },
    });
    await expect(service.passengerConfirmHandover('r1', 'user-1')).rejects.toBeInstanceOf(MovaHttpException);
    expect(prisma.rentalInquiry.update).not.toHaveBeenCalled();
  });

  it('démarre automatiquement à la date de début sur lecture', async () => {
    const start = new Date();
    start.setDate(start.getDate() - 1);
    const end = new Date();
    end.setDate(end.getDate() + 2);
    const inquiry = {
      id: 'r1',
      userId: 'user-1',
      status: 'CONFIRMED',
      vehicleId: 'v1',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      pickupAddress: 'Gombe',
      pickupCity: 'Kinshasa',
      returnCity: 'Kinshasa',
      rentalPeriod: 'DAILY',
      mileageType: 'UNLIMITED',
      insuranceTier: 'BASIC',
      addOns: {},
      contactPhone: '+243812345678',
      notes: null,
      estimatedPriceCdf: 300000,
      totalCdf: 300000,
      createdAt: new Date(),
      updatedAt: new Date(),
      logisticsMode: 'SELF_PASSENGER',
      passengerDriverName: null,
      passengerDriverPhone: null,
      ownerDriverName: null,
      ownerDriverPhone: null,
      driverId: null,
      vehicle: { name: 'RAV4', ownerName: 'Marie', ownerContactPhone: '+243898765432', ownerBadge: 'PRO' },
    };
    fetchPayment.mockResolvedValue({
      referenceType: 'RENTAL',
      referenceId: 'r1',
      isPaid: true,
      paymentStatus: 'COMPLETED',
      escrowHeld: true,
      payoutReleased: false,
      fundsFrozen: false,
    });
    prisma.rentalInquiry.findUnique.mockResolvedValue(inquiry);
    prisma.rentalInquiry.update.mockResolvedValue({ ...inquiry, status: 'IN_PROGRESS' });

    const result = await service.get('r1', 'user-1');

    expect(prisma.rentalInquiry.update).toHaveBeenCalled();
    expect(result.status).toBe('IN_PROGRESS');
  });

  it('ne démarre pas automatiquement sans séquestre', async () => {
    const start = new Date();
    start.setDate(start.getDate() - 1);
    const end = new Date();
    end.setDate(end.getDate() + 2);
    const inquiry = {
      id: 'r1',
      userId: 'user-1',
      status: 'CONFIRMED',
      vehicleId: 'v1',
      vehicleType: 'SUV',
      startDate: start,
      endDate: end,
      pickupAddress: 'Gombe',
      pickupCity: 'Kinshasa',
      returnCity: 'Kinshasa',
      rentalPeriod: 'DAILY',
      mileageType: 'UNLIMITED',
      insuranceTier: 'BASIC',
      addOns: {},
      contactPhone: '+243812345678',
      notes: null,
      estimatedPriceCdf: 300000,
      totalCdf: 300000,
      createdAt: new Date(),
      updatedAt: new Date(),
      logisticsMode: 'SELF_PASSENGER',
      passengerDriverName: null,
      passengerDriverPhone: null,
      ownerDriverName: null,
      ownerDriverPhone: null,
      driverId: null,
      vehicle: { name: 'RAV4', ownerName: 'Marie', ownerContactPhone: '+243898765432', ownerBadge: 'PRO' },
    };
    prisma.rentalInquiry.findUnique.mockResolvedValue(inquiry);

    const result = await service.get('r1', 'user-1');

    expect(prisma.rentalInquiry.update).not.toHaveBeenCalled();
    expect(result.status).toBe('CONFIRMED');
    expect(result.paymentReady).toBe(true);
  });

  it('bloque la publication d\'un véhicule tant que le loueur n\'est pas validé', async () => {
    prisma.rentalPartnerProfile.findUnique.mockResolvedValue({ userId: 'owner-1', kycStatus: 'PENDING' });
    await expect(
      service.createVehicleForOwner('owner-1', { name: 'RAV4', category: 'SUV', dailyRateCdf: 75000 }),
    ).rejects.toBeInstanceOf(MovaHttpException);
    expect(prisma.rentalVehicle.create).not.toHaveBeenCalled();
  });

  it('refuse une location si le loueur n\'est pas validé', async () => {
    const { start, end } = futureDates(2);
    prisma.rentalVehicle.findUnique.mockResolvedValue({
      ...baseVehicle,
      ownerUserId: 'owner-1',
      approvalStatus: 'APPROVED',
    });
    prisma.rentalPartnerProfile.findUnique.mockResolvedValue({ userId: 'owner-1', kycStatus: 'PENDING' });
    await expect(
      service.quote({
        vehicleId: 'v1',
        startDate: start.toISOString(),
        endDate: end.toISOString(),
      }),
    ).rejects.toBeInstanceOf(MovaHttpException);
  });
});
