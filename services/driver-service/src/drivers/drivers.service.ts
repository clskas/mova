import { FaceCheckService } from './face-check.service';
import { Injectable, Logger } from '@nestjs/common';
import { KycStatus, VehicleType } from '@prisma/client';
import * as crypto from 'crypto';
import {
  MovaErrorCode,
  MovaHttpException,
  resolveInternalApiKey,
  resolveCityFromCoords,
  findServiceAreaByCoords,
  serviceUrl,
  MARKET_RDC,
  SERDIPAY_MIN_AMOUNT_CDF,
  KYC_DOCUMENT_LABELS,
  REQUIRED_DRIVER_KYC_TYPES,
  APP_REVIEW_DEMO_DRIVER_PHONE,
  normalizePhoneRdc,
  KYC_DOCUMENT_TYPES,
  OPTIONAL_DRIVER_KYC_TYPES,
  normalizeKycDocumentType,
  normalizeKycRejectNotes,
  allDriverJustificatifsApproved,
  kycDocumentLabel,
  driverVehicleTypesForRide,
  driverVehicleTypesForSearch,
  findServiceAreaByName,
  formatMovaPublicId,
  maskPhoneRdc,
  evaluateDriverDocuments,
  authNotifyUnreachableError,
  resolveJobsGateTypes,
  missingJobsGateTypes,
  buildDocumentsReminder,
  documentsGraceElapsed,
  type DriverDocumentsStatus,
  type AuthUserNotifyResult,
  type DocumentsReminder,
  normalizeDeclaredCargoVolume,
  normalizeDeclaredSeats,
  resolveVehiclePhotos,
  vehiclePhotoList,
  vehicleFitsPassengers,
  vehiclePassengerSeats,
  fetchAutomations,
  INTERNAL_API_KEY,
} from '@mova/shared';
import { normalizeDocumentNumber } from '../ocr/document-forgery';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateOnboardingDto } from './drivers.dto';
import { notifyDriverActivationPin, notifyDriverKycReject } from './kyc-notify';
import { OcrService } from '../ocr/ocr.service';
import { MatchingConfigService } from '../common/matching-config.service';
import { classifyAdminDriver } from './driver-admin-visibility';

export interface DriverCandidate {
  driverId: string;
  userId: string;
  lat: number;
  lng: number;
  rating: number;
  distanceKm: number;
  score: number;
  vehicleId?: string;
}

@Injectable()
export class DriversService {
  private readonly logger = new Logger(DriversService.name);
  private readonly kycApprovalsInFlight = new Map<string, ReturnType<DriversService['applyKycApproval']>>();
  constructor(
    private prisma: PrismaService,
    private ocrService: OcrService,
    private matchingConfig: MatchingConfigService,
    private faceCheck?: FaceCheckService,
  ) {}

  private documentsStatusFor(profile: {
    licenseExpiry?: Date | null;
    insuranceExpiry?: Date | null;
    technicalInspectionExpiry?: Date | null;
    fiscalStickerExpiry?: Date | null;
    documentsRenewalPending?: boolean;
    createdAt?: Date | null;
    vehicles?: { typeApprovalStatus?: KycStatus; typeApprovalNotes?: string | null; isActive?: boolean }[];
  }, checklist?: Array<{ type?: string; uploaded?: boolean; status?: string | null }>): DriverDocumentsStatus & {
    documentsReminder?: DocumentsReminder;
  } {
    const ops = this.matchingConfig.getDriverOps();
    const requireForJobs = ops.requireDocumentsForJobs === true;
    const graceElapsed = documentsGraceElapsed(
      profile.createdAt,
      ops.documentsGracePeriodDays,
      new Date(),
      ops.documentsGraceAnchorAt,
    );
    const enforceExpiry = requireForJobs && graceElapsed;
    const activeVehicle = profile.vehicles?.find((v) => v.isActive !== false) ?? profile.vehicles?.[0];
    const base = evaluateDriverDocuments(
      {
        licenseExpiry: profile.licenseExpiry,
        insuranceExpiry: profile.insuranceExpiry,
        technicalInspectionExpiry: profile.technicalInspectionExpiry,
        fiscalStickerExpiry: profile.fiscalStickerExpiry,
        documentsRenewalPending: profile.documentsRenewalPending,
        vehicleTypeApprovalStatus: activeVehicle?.typeApprovalStatus,
        vehicleTypeApprovalNotes: activeVehicle?.typeApprovalNotes,
      },
      new Date(),
      30,
      { requireDocumentsForJobs: enforceExpiry },
    );

    const gateTypes = resolveJobsGateTypes('DRIVER', ops);
    const missingKyc = checklist ? missingJobsGateTypes(checklist, gateTypes) : gateTypes;
    const reminder = buildDocumentsReminder({
      requireDocumentsForJobs: requireForJobs,
      gracePeriodDays: ops.documentsGracePeriodDays,
      createdAt: profile.createdAt,
      policyAnchorAt: ops.documentsGraceAnchorAt,
      missingTypes: missingKyc,
    });

    let canOperate = base.canOperate;
    let blockReason = base.blockReason;
    if (reminder.blocked) {
      canOperate = false;
      blockReason = reminder.message || blockReason;
    } else if (!graceElapsed && requireForJobs && !base.canOperate) {
      // Pendant le délai de grâce : laisser opérer mais garder le rappel.
      canOperate = activeVehicle?.typeApprovalStatus
        ? activeVehicle.typeApprovalStatus === 'APPROVED'
        : true;
      if (activeVehicle?.typeApprovalStatus && activeVehicle.typeApprovalStatus !== 'APPROVED') {
        canOperate = false;
        blockReason = base.blockReason;
      } else {
        canOperate = true;
        blockReason = undefined;
      }
    }

    return {
      ...base,
      canOperate,
      blockReason,
      documentsReminder: reminder.active || reminder.blocked ? reminder : undefined,
    };
  }

  private sameCalendarDay(a?: Date | null, b?: string | Date | null): boolean {
    if (!a && (b == null || b === '')) return true;
    if (!a || b == null || b === '') return false;
    const left = new Date(a);
    const right = new Date(b);
    if (Number.isNaN(left.getTime()) || Number.isNaN(right.getTime())) return false;
    return (
      left.getUTCFullYear() === right.getUTCFullYear() &&
      left.getUTCMonth() === right.getUTCMonth() &&
      left.getUTCDate() === right.getUTCDate()
    );
  }

  private markDocumentsRenewalIfNeeded(
    profile: {
      kycStatus: KycStatus;
      licenseExpiry?: Date | null;
      insuranceExpiry?: Date | null;
      technicalInspectionExpiry?: Date | null;
      fiscalStickerExpiry?: Date | null;
    },
    dto: UpdateOnboardingDto,
    profileData: Record<string, unknown>,
  ) {
    if (profile.kycStatus !== KycStatus.APPROVED) return;
    const expiryChanged =
      (dto.licenseExpiry !== undefined && !this.sameCalendarDay(profile.licenseExpiry, dto.licenseExpiry)) ||
      (dto.insuranceExpiry !== undefined && !this.sameCalendarDay(profile.insuranceExpiry, dto.insuranceExpiry)) ||
      (dto.technicalInspectionExpiry !== undefined &&
        !this.sameCalendarDay(profile.technicalInspectionExpiry, dto.technicalInspectionExpiry)) ||
      (dto.fiscalStickerExpiry !== undefined &&
        !this.sameCalendarDay(profile.fiscalStickerExpiry, dto.fiscalStickerExpiry));
    if (expiryChanged) {
      profileData.documentsRenewalPending = true;
      profileData.documentsRenewalRequestedAt = new Date();
    }
  }

  async createProfile(userId: string) {
    const profile = await this.prisma.driverProfile.upsert({
      where: { userId },
      // Pas de défaut Kinshasa : la ville vient du GPS (updateLocation) ou de l'admin.
      create: { userId },
      update: {},
    });
    await this.ensureDefaultVehicle(profile.id);
    return this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
  }

  private async ensureDefaultVehicle(driverProfileId: string) {
    const existing = await this.prisma.vehicle.findFirst({ where: { driverProfileId } });
    if (existing) return existing;
    return this.prisma.vehicle.create({
      data: {
        driverProfileId,
        type: VehicleType.STANDARD,
        make: 'Toyota',
        model: 'Corolla',
        plateNumber: `KIN-${driverProfileId.slice(0, 4).toUpperCase()}`,
        color: 'Noir',
        isActive: true,
      },
    });
  }

  async getOrCreateProfile(userId: string) {
    let profile = await this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
    if (!profile) {
      profile = await this.createProfile(userId);
    } else if (!profile.vehicles.length) {
      await this.ensureDefaultVehicle(profile.id);
      profile = await this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
    }
    return profile;
  }

  async findNearby(
    lat: number,
    lng: number,
    vehicleType: VehicleType,
    searchAttempt = 0,
    city?: string,
    opts?: { forDelivery?: boolean; minSeats?: number },
  ): Promise<DriverCandidate[]> {
    const matching = this.matchingConfig.get();
    const minSeats = Math.max(1, Math.floor(opts?.minSeats ?? 1));
    const effectiveRadius = Math.min(
      matching.initialRadiusKm + searchAttempt * matching.radiusIncrementKm,
      matching.maxRadiusKm,
    );
    const pickupCity = city ?? resolveCityFromCoords(lat, lng);
    // Goods vehicles (utility van, truck, tripoteur) are found for parcels and moves too.
    const compatibleTypes = driverVehicleTypesForSearch(vehicleType) as VehicleType[];
    if (!compatibleTypes.length) return [];
    // Only the drivers inside the search square (index isAvailable + position): the database
    // no longer sends every available driver of the country for each order.
    const box = searchBox(lat, lng, effectiveRadius);
    const drivers = await this.prisma.driverProfile.findMany({
      where: {
        isAvailable: true,
        kycStatus: KycStatus.APPROVED,
        activationPinVerifiedAt: { not: null },
        currentLat: { gte: box.minLat, lte: box.maxLat },
        currentLng: { gte: box.minLng, lte: box.maxLng },
        // Livraisons : livreurs (BOTH / DELIVERIES_ONLY). Courses : chauffeurs (BOTH / RIDES_ONLY).
        // Goods vehicles never take passenger rides: a move does not depend on « accepte les courses ».
        ...(opts?.forDelivery
          ? { acceptsDeliveries: true }
          : compatibleTypes.every((t) => t === 'UTILITAIRE' || t === 'CAMION' || t === 'TRIPOTEUR')
            ? {}
            : { acceptsRides: true }),
        vehicles: { some: { type: { in: compatibleTypes }, isActive: true, typeApprovalStatus: KycStatus.APPROVED } },
      },
      include: { vehicles: { where: { type: { in: compatibleTypes }, isActive: true, typeApprovalStatus: KycStatus.APPROVED } } },
    });
    const candidates: DriverCandidate[] = [];
    const priority = await this.priorityDrivers();
    for (const driver of drivers) {
      if (!this.documentsStatusFor(driver).canOperate) continue;
      if ((driver as { qualityBlockedAt?: Date | null }).qualityBlockedAt) continue;
      if (driver.currentLat == null || driver.currentLng == null) continue;
      // Group rides: only vehicles with enough passenger seats (undeclared = category default).
      const fitting = driver.vehicles.filter((v) => vehicleFitsPassengers(v, minSeats));
      if (fitting.length === 0) continue;
      const distanceKm = this.haversineKm(lat, lng, driver.currentLat, driver.currentLng);
      if (distanceKm > effectiveRadius) continue;
      const sameCity = driver.operatingCity === pickupCity;
      const rating = driver.ratingAvg;
      const baseScore =
        this.computeScore(distanceKm, rating, driver.totalRides) + (priority.ids.has(driver.userId) ? priority.boost : 0);
      candidates.push({
        driverId: driver.id,
        userId: driver.userId,
        lat: driver.currentLat,
        lng: driver.currentLng,
        rating,
        distanceKm,
        score: sameCity ? baseScore : baseScore * 0.85,
        vehicleId: fitting[0]?.id,
      });
    }
    return candidates.sort((a, b) => b.score - a.score);
  }

  async setAvailability(userId: string, isAvailable: boolean) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { vehicles: true },
    });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    if (profile.kycStatus !== KycStatus.APPROVED && isAvailable) {
      throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    }
    if (profile.kycStatus === KycStatus.APPROVED && !profile.activationPinVerifiedAt && isAvailable) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Activez votre compte avec le code PIN reçu après validation SENGA.',
      );
    }
    const activeVehicle = profile.vehicles?.find((v) => v.isActive !== false) ?? profile.vehicles?.[0];
    if (
      isAvailable &&
      activeVehicle?.typeApprovalStatus &&
      activeVehicle.typeApprovalStatus !== KycStatus.APPROVED
    ) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        activeVehicle.typeApprovalStatus === KycStatus.REJECTED
          ? "Type d'engin refusé par SENGA. Corrigez le type ou la photo dans Enregistrement."
          : "Type d'engin en attente de validation SENGA — vous ne pouvez pas encore recevoir de courses.",
      );
    }
    if (isAvailable && profile.qualityBlockedAt) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Compte suspendu pour qualité de service (notes trop basses). Contactez SENGA.',
      );
    }
    if (isAvailable) await this.faceCheck?.assertCanGoOnline(userId, profile.faceCheckedAt);
    const kyc = await this.getKycStatus(userId);
    const documentsStatus = this.documentsStatusFor(profile, kyc.checklist);
    if (isAvailable && !documentsStatus.canOperate) {
      throw new MovaHttpException(
        MovaErrorCode.DRIVER_DOCUMENTS_EXPIRED,
        undefined,
        documentsStatus.blockReason ?? documentsStatus.documentsReminder?.message,
      );
    }
    return this.prisma.driverProfile.update({ where: { userId }, data: { isAvailable } });
  }

  async updateLocation(userId: string, lat: number, lng: number) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    const data: { currentLat: number; currentLng: number; operatingCity?: string | null } = {
      currentLat: lat,
      currentLng: lng,
    };
    // Ne pas écraser une ville déjà fixée (admin / premier GPS réel).
    // Uniquement la zone géographique réelle — pas le « nearest » (évite faux Kinshasa).
    if (!profile?.operatingCity?.trim()) {
      const area = findServiceAreaByCoords(lat, lng);
      if (area) data.operatingCity = area.name;
    }
    return this.prisma.driverProfile.update({ where: { userId }, data });
  }

  /**
   * Corrige les operatingCity « Kinshasa » hérités du défaut Prisma alors que le
   * chauffeur n'a jamais été géolocalisé à Kinshasa (comptage admin faussé).
   */
  async reconcileOperatingCitiesFromGps(): Promise<{
    cleared: number;
    reassigned: number;
    keptKinshasa: number;
  }> {
    const profiles = await this.prisma.driverProfile.findMany({
      where: { operatingCity: { not: null } },
      select: { id: true, operatingCity: true, currentLat: true, currentLng: true },
    });
    let cleared = 0;
    let reassigned = 0;
    let keptKinshasa = 0;
    for (const p of profiles) {
      const current = (p.operatingCity ?? '').trim();
      if (!current) continue;
      const lat = p.currentLat;
      const lng = p.currentLng;
      if (lat == null || lng == null) {
        if (current.toLowerCase() === 'kinshasa') {
          await this.prisma.driverProfile.update({
            where: { id: p.id },
            data: { operatingCity: null },
          });
          cleared += 1;
        }
        continue;
      }
      const area = findServiceAreaByCoords(lat, lng);
      if (!area) {
        if (current.toLowerCase() === 'kinshasa') {
          await this.prisma.driverProfile.update({
            where: { id: p.id },
            data: { operatingCity: null },
          });
          cleared += 1;
        }
        continue;
      }
      if (area.name.toLowerCase() === current.toLowerCase()) {
        if (current.toLowerCase() === 'kinshasa') keptKinshasa += 1;
        continue;
      }
      await this.prisma.driverProfile.update({
        where: { id: p.id },
        data: { operatingCity: area.name },
      });
      reassigned += 1;
    }
    return { cleared, reassigned, keptKinshasa };
  }

  /** Internal: text-only AI task for another service (admin analytics, summaries, drafts). */
  runAiTextTask(task: string, context: Record<string, unknown>) {
    return this.ocrService.runTextTask(task, context);
  }

  /** Internal: vision task for another service (ride: receipts, moving volume). */
  runAiVisionTask(task: string, imageUrls: unknown, context: Record<string, unknown>) {
    return this.ocrService.runVisionTask(task, imageUrls, context);
  }

  /** Admin: ask Claude to re-check the active vehicle's photos now. */
  checkVehiclePhotos(userId: string) {
    return this.ocrService.checkVehiclePhotos(userId);
  }

  async scanDocument(userId: string, type: string) {
    let docType: string;
    try {
      docType = normalizeKycDocumentType(type);
    } catch {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Type de document KYC invalide.');
    }
    return this.ocrService.scanDocumentFields(userId, docType);
  }

  async uploadKyc(userId: string, type: string, url: string) {
    let docType: string;
    try {
      docType = normalizeKycDocumentType(type);
    } catch {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Type de document KYC invalide.');
    }

    if (docType === 'SELFIE') {
      const gate = await this.ocrService.verifySelfieUpload(userId, url);
      if (!gate.ok) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          gate.message ?? 'Selfie refusée — reprenez une photo claire de votre visage avec la caméra avant.',
        );
      }
    }

    const doc = await this.prisma.kycDocument.create({ data: { userId, type: docType, url } });
    if (docType === 'SELFIE') {
      this.ocrService.scheduleSelfieAnalysis(doc.id);
      void this.syncAuthAvatar(userId, url);
    } else {
      this.ocrService.scheduleAnalysis(doc.id);
    }
    const profile = await this.getOrCreateProfile(userId);
    if (profile) await this.ensureDefaultVehicle(profile.id);
    const renewalDocTypes = new Set([
      'DRIVERS_LICENSE',
      'VEHICLE_INSURANCE',
      'TECHNICAL_INSPECTION',
    ]);
    if (profile?.kycStatus === KycStatus.APPROVED) {
      if (renewalDocTypes.has(docType)) {
        await this.prisma.driverProfile.update({
          where: { userId },
          data: {
            documentsRenewalPending: true,
            documentsRenewalRequestedAt: new Date(),
          },
        });
      }
      return this.getOrCreateProfile(userId);
    }
    return this.prisma.driverProfile.update({
      where: { userId },
      data: { kycStatus: KycStatus.PENDING },
    });
  }

  private async syncAuthAvatar(userId: string, avatarUrl: string) {
    try {
      await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': resolveInternalApiKey(),
        },
        body: JSON.stringify({ avatarUrl }),
      });
    } catch (err) {
      this.logger.warn(`Avatar sync failed for ${userId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async lookupAuthUser(userId: string): Promise<{
    user: {
      id: string;
      phone: string | null;
      firstName?: string | null;
      lastName?: string | null;
      email?: string | null;
      role: string;
      status?: string | null;
    } | null;
    status: 'ok' | 'not_found' | 'unavailable';
  }> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        headers: { 'x-internal-api-key': resolveInternalApiKey() },
      });
      if (res.status === 404) return { user: null, status: 'not_found' };
      if (!res.ok) {
        this.logger.warn(`Auth user lookup ${userId} HTTP ${res.status}`);
        return { user: null, status: 'unavailable' };
      }
      const user = (await res.json()) as {
        id: string;
        phone: string | null;
        firstName?: string | null;
        lastName?: string | null;
        email?: string | null;
        role: string;
        status?: string | null;
      };
      return { user, status: 'ok' };
    } catch (e) {
      this.logger.warn(`Auth user lookup ${userId} failed: ${(e as Error).message}`);
      return { user: null, status: 'unavailable' };
    }
  }

  private async fetchAuthUser(userId: string) {
    const { user } = await this.lookupAuthUser(userId);
    return user;
  }

  private ocrFieldsFor(doc?: {
    ocrStatus?: string;
    ocrExtractedExpiry?: Date | null;
    ocrProfileExpiry?: Date | null;
    ocrConfidence?: number | null;
    ocrNotes?: string | null;
    ocrCheckedAt?: Date | null;
    ocrProviderResults?: unknown;
    extractedFields?: unknown;
    forgeryCheck?: unknown;
    id?: string;
  } | null) {
    if (!doc) return null;
    return {
      documentId: doc.id,
      status: doc.ocrStatus ?? 'PENDING',
      extractedExpiry: doc.ocrExtractedExpiry ?? null,
      profileExpiry: doc.ocrProfileExpiry ?? null,
      confidence: doc.ocrConfidence ?? null,
      notes: doc.ocrNotes ?? null,
      checkedAt: doc.ocrCheckedAt ?? null,
      providers: Array.isArray(doc.ocrProviderResults) ? doc.ocrProviderResults : [],
      extractedFields:
        doc.extractedFields && typeof doc.extractedFields === 'object' ? doc.extractedFields : null,
      forgeryCheck: doc.forgeryCheck && typeof doc.forgeryCheck === 'object' ? doc.forgeryCheck : null,
    };
  }

  /**
   * Other drivers who declared the same ID or licence number (typed with or without spaces).
   * A hint for the admin: one person may be registering several accounts, or using someone's papers.
   */
  async identityDuplicates(userId: string, profile: { idDocumentNumber?: string | null; licenseNumber?: string | null }) {
    const check = async (field: 'idDocumentNumber' | 'licenseNumber') => {
      const own = normalizeDocumentNumber(profile[field]);
      if (own.length < 5) return [];
      const others = await this.prisma.driverProfile.findMany({
        where: { userId: { not: userId }, [field]: { not: null } },
        select: { userId: true, idDocumentNumber: true, licenseNumber: true },
      });
      return others
        .filter((o) => normalizeDocumentNumber(o[field]) === own)
        .slice(0, 10)
        .map((o) => ({ userId: o.userId, publicId: formatMovaPublicId(o.userId, 'DRIVER') }));
    };
    const [idDocumentNumber, licenseNumber] = await Promise.all([check('idDocumentNumber'), check('licenseNumber')]);
    return { idDocumentNumber, licenseNumber };
  }

  async runKycOcr(documentId: string) {
    const doc = await this.prisma.kycDocument.findUnique({ where: { id: documentId } });
    if (!doc) throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Document KYC introuvable.');
    const [updated] = await Promise.all([
      this.ocrService.analyzeDocument(documentId),
      this.ocrService.checkDocumentForgery(documentId).catch(() => null),
    ]);
    const fresh = (await this.prisma.kycDocument.findUnique({ where: { id: documentId } })) ?? updated;
    return {
      documentId,
      userId: doc.userId,
      type: doc.type,
      ocr: this.ocrFieldsFor(fresh),
    };
  }

  async getKycStatus(userId: string) {
    const docs = await this.prisma.kycDocument.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
    const latestByType = new Map<string, (typeof docs)[number]>();
    for (const doc of docs) {
      try {
        const key = normalizeKycDocumentType(doc.type);
        if (!latestByType.has(key)) latestByType.set(key, doc);
      } catch {
        /* legacy unknown type */
      }
    }
    const checklist = [...REQUIRED_DRIVER_KYC_TYPES, ...OPTIONAL_DRIVER_KYC_TYPES].map((type) => {
      const doc = latestByType.get(type);
      return {
        type,
        label: KYC_DOCUMENT_LABELS[type],
        required: REQUIRED_DRIVER_KYC_TYPES.includes(type),
        uploaded: !!doc,
        status: doc?.status ?? null,
        notes: doc?.notes ?? null,
        documentId: doc?.id ?? null,
        url: doc?.url ?? null,
        ocr: this.ocrFieldsFor(doc),
      };
    });
    const requiredComplete = REQUIRED_DRIVER_KYC_TYPES.every((t) => latestByType.has(t));
    return {
      documents: docs,
      checklist,
      requiredComplete,
      allJustificatifsApproved: allDriverJustificatifsApproved(checklist),
    };
  }

  async getOnboarding(userId: string) {
    const [profile, kyc, user] = await Promise.all([
      this.getOrCreateProfile(userId),
      this.getKycStatus(userId),
      this.fetchAuthUser(userId),
    ]);
    const vehicle = profile?.vehicles.find((v) => v.isActive) ?? profile?.vehicles[0];
    const publicId = formatMovaPublicId(userId, 'DRIVER');
    return {
      publicId,
      user: user
        ? {
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            phone: user.phone,
            phoneMasked: maskPhoneRdc(user.phone),
          }
        : null,
      profile: {
        licenseNumber: profile?.licenseNumber,
        idDocumentNumber: profile?.idDocumentNumber,
        operatingCity: profile?.operatingCity,
        licenseExpiry: profile?.licenseExpiry,
        insuranceExpiry: profile?.insuranceExpiry,
        technicalInspectionExpiry: profile?.technicalInspectionExpiry,
        fiscalStickerExpiry: profile?.fiscalStickerExpiry,
        payoutProvider: profile?.payoutProvider,
        payoutPhone: profile?.payoutPhone,
        charterAcceptedAt: profile?.charterAcceptedAt,
        trainingCompletedAt: profile?.trainingCompletedAt,
        onboardingCompleted: profile?.onboardingCompleted ?? false,
        documentsRenewalPending: profile?.documentsRenewalPending ?? false,
        documentsRenewalRequestedAt: profile?.documentsRenewalRequestedAt,
        documentsStatus: this.documentsStatusFor(profile ?? {}, kyc.checklist),
        kycStatus: profile?.kycStatus,
        activationPinVerified: !!profile?.activationPinVerifiedAt,
        needsActivationPin: profile?.kycStatus === KycStatus.APPROVED && !profile?.activationPinVerifiedAt,
      },
      vehicle: vehicle
        ? {
            id: vehicle.id,
            type: vehicle.type,
            make: vehicle.make,
            model: vehicle.model,
            plateNumber: vehicle.plateNumber,
            color: vehicle.color,
            imageUrl: vehicle.imageUrl,
            photoUrls: vehiclePhotoList(vehicle),
            photoCheck: vehicle.photoCheck ?? null,
            passengerSeats: vehiclePassengerSeats(vehicle.type, vehicle.passengerSeats),
            passengerSeatsDeclared: vehicle.passengerSeats != null,
            cargoVolumeM3: vehicle.cargoVolumeM3,
            typeApprovalStatus: vehicle.typeApprovalStatus,
            typeApprovalNotes: vehicle.typeApprovalNotes,
            typeApprovedAt: vehicle.typeApprovedAt,
          }
        : null,
      vehicleTypeApprovalStatus: vehicle?.typeApprovalStatus,
      kyc,
    };
  }

  async updateOnboarding(userId: string, dto: UpdateOnboardingDto) {
    const profile = await this.getOrCreateProfile(userId);
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);

    const profileData: Record<string, unknown> = {};
    if (dto.licenseNumber !== undefined) profileData.licenseNumber = dto.licenseNumber;
    if (dto.idDocumentNumber !== undefined) profileData.idDocumentNumber = dto.idDocumentNumber;
    if (dto.operatingCity !== undefined) {
      const area = findServiceAreaByName(dto.operatingCity);
      if (!area) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Choisissez une ville SENGA de la RDC.',
        );
      }
      profileData.operatingCity = area.name;
    }
    if (dto.licenseExpiry !== undefined) profileData.licenseExpiry = new Date(dto.licenseExpiry);
    if (dto.insuranceExpiry !== undefined) profileData.insuranceExpiry = new Date(dto.insuranceExpiry);
    if (dto.technicalInspectionExpiry !== undefined) {
      profileData.technicalInspectionExpiry = new Date(dto.technicalInspectionExpiry);
    }
    if (dto.fiscalStickerExpiry !== undefined) {
      profileData.fiscalStickerExpiry = new Date(dto.fiscalStickerExpiry);
    }
    if (dto.payoutProvider !== undefined) profileData.payoutProvider = dto.payoutProvider;
    if (dto.payoutPhone !== undefined) profileData.payoutPhone = dto.payoutPhone;
    if (dto.charterAccepted === true) profileData.charterAcceptedAt = new Date();
    if (dto.trainingCompleted === true) profileData.trainingCompletedAt = new Date();
    if (dto.onboardingCompleted === true) profileData.onboardingCompleted = true;

    this.markDocumentsRenewalIfNeeded(profile, dto, profileData);

    await this.prisma.driverProfile.update({ where: { userId }, data: profileData });

    if (
      dto.plateNumber ||
      dto.vehicleMake ||
      dto.vehicleModel ||
      dto.vehicleType ||
      dto.vehicleColor ||
      dto.vehicleImageUrl ||
      dto.vehiclePhotoUrls !== undefined ||
      dto.vehiclePassengerSeats !== undefined ||
      dto.vehicleCargoVolumeM3 !== undefined
    ) {
      const vehicle = profile.vehicles.find((v) => v.isActive) ?? profile.vehicles[0];
      if (vehicle) {
        // Seats are checked against the (new) type: a moto carries 1 passenger.
        let passengerSeats: number | null | undefined;
        if (dto.vehiclePassengerSeats !== undefined) {
          passengerSeats = normalizeDeclaredSeats(dto.vehicleType ?? vehicle.type, dto.vehiclePassengerSeats);
          if (passengerSeats == null) {
            throw new MovaHttpException(
              MovaErrorCode.VALIDATION_ERROR,
              undefined,
              'Nombre de places invalide pour ce type de véhicule (moto : 1 ; voiture : 1 à 8).',
            );
          }
        } else if (dto.vehicleType !== undefined && vehicle.passengerSeats != null) {
          // Type changed: keep the declaration only if still valid for the new type.
          if (normalizeDeclaredSeats(dto.vehicleType, vehicle.passengerSeats) == null) passengerSeats = null;
        }
        // Cargo volume only exists for utilitaire / camion, checked against the (new) type.
        let cargoVolumeM3: number | null | undefined;
        if (dto.vehicleCargoVolumeM3 !== undefined) {
          cargoVolumeM3 = normalizeDeclaredCargoVolume(dto.vehicleType ?? vehicle.type, dto.vehicleCargoVolumeM3);
          if (cargoVolumeM3 == null) {
            throw new MovaHttpException(
              MovaErrorCode.VALIDATION_ERROR,
              undefined,
              'Volume utile invalide : utilitaire 1 à 25 m³, camion 5 à 100 m³.',
            );
          }
        } else if (dto.vehicleType !== undefined && vehicle.cargoVolumeM3 != null) {
          if (normalizeDeclaredCargoVolume(dto.vehicleType, vehicle.cargoVolumeM3) == null) cargoVolumeM3 = null;
        }
        // A list of photos (new app) wins; a single photo (older app) becomes a list of one.
        const photos =
          dto.vehiclePhotoUrls !== undefined
            ? resolveVehiclePhotos({ photoUrls: dto.vehiclePhotoUrls })
            : dto.vehicleImageUrl !== undefined
              ? resolveVehiclePhotos({ imageUrl: dto.vehicleImageUrl })
              : undefined;
        const typeOrPhotoChanged = dto.vehicleType !== undefined || photos !== undefined;
        await this.prisma.vehicle.update({
          where: { id: vehicle.id },
          data: {
            ...(dto.plateNumber !== undefined ? { plateNumber: dto.plateNumber } : {}),
            ...(dto.vehicleMake !== undefined ? { make: dto.vehicleMake } : {}),
            ...(dto.vehicleModel !== undefined ? { model: dto.vehicleModel } : {}),
            ...(dto.vehicleType !== undefined ? { type: dto.vehicleType } : {}),
            ...(dto.vehicleColor !== undefined ? { color: dto.vehicleColor } : {}),
            ...(photos ? { imageUrl: photos.imageUrl, photoUrls: photos.photoUrls } : {}),
            ...(passengerSeats !== undefined ? { passengerSeats } : {}),
            ...(cargoVolumeM3 !== undefined ? { cargoVolumeM3 } : {}),
            ...(typeOrPhotoChanged
              ? { typeApprovalStatus: KycStatus.PENDING, typeApprovalNotes: null, typeApprovedAt: null }
              : {}),
          },
        });
        // New photos or type: Claude re-checks the photos for the admin (async, never blocks).
        if (typeOrPhotoChanged) this.ocrService.scheduleVehiclePhotoCheck(userId);
        // Changing type/photo reopens admin review — take driver offline immediately.
        if (typeOrPhotoChanged) {
          await this.prisma.driverProfile.update({
            where: { userId },
            data: { isAvailable: false },
          });
        }
      }
    }

    if (dto.onboardingCompleted) {
      await this.prisma.driverProfile.update({
        where: { userId },
        data: { kycStatus: KycStatus.PENDING },
      });
    }

    return this.getOnboarding(userId);
  }

  async reviewDocumentsRenewal(userId: string, approved: boolean, notes?: string) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { vehicles: true },
    });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    if (!profile.documentsRenewalPending) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Aucun renouvellement de documents en attente pour ce chauffeur.',
      );
    }
    if (!approved) {
      await this.prisma.driverProfile.update({
        where: { userId },
        data: { isAvailable: false },
      });
      return {
        userId,
        documentsRenewalPending: true,
        approved: false,
        notes: notes ?? null,
        message: 'Renouvellement refusé — le chauffeur reste bloqué jusqu’à correction.',
      };
    }
    const nextProfile = {
      ...profile,
      documentsRenewalPending: false,
    };
    const documentsStatus = this.documentsStatusFor(nextProfile);
    if (!documentsStatus.valid) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        documentsStatus.blockReason ?? 'Les dates saisies ne sont pas encore valides.',
      );
    }
    const updated = await this.prisma.driverProfile.update({
      where: { userId },
      data: { documentsRenewalPending: false },
      include: { vehicles: true },
    });
    return {
      userId,
      documentsRenewalPending: false,
      approved: true,
      notes: notes ?? null,
      documentsStatus: this.documentsStatusFor(updated),
      message: 'Renouvellement validé — le chauffeur peut repasser en ligne.',
    };
  }

  /** Admin correction of a vehicle's passenger seats (null = back to the category default). */
  async setVehiclePassengerSeats(userId: string, seats: number | null) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    const vehicle = profile.vehicles.find((v) => v.isActive) ?? profile.vehicles[0];
    if (!vehicle) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Aucun véhicule enregistré pour ce chauffeur.');
    }
    let passengerSeats: number | null = null;
    if (seats != null) {
      passengerSeats = normalizeDeclaredSeats(vehicle.type, seats);
      if (passengerSeats == null) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Nombre de places invalide pour ce type de véhicule (moto : 1 ; voiture : 1 à 8).',
        );
      }
    }
    await this.prisma.vehicle.update({ where: { id: vehicle.id }, data: { passengerSeats } });
    return {
      userId,
      vehicleId: vehicle.id,
      vehicleType: vehicle.type,
      passengerSeats: vehiclePassengerSeats(vehicle.type, passengerSeats),
      passengerSeatsDeclared: passengerSeats != null,
    };
  }

  /** Admin correction of a utilitaire / camion cargo volume (null = not declared). */
  async setVehicleCargoVolume(userId: string, volumeM3: number | null) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    const vehicle = profile.vehicles.find((v) => v.isActive) ?? profile.vehicles[0];
    if (!vehicle) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Aucun véhicule enregistré pour ce chauffeur.');
    }
    let cargoVolumeM3: number | null = null;
    if (volumeM3 != null) {
      cargoVolumeM3 = normalizeDeclaredCargoVolume(vehicle.type, volumeM3);
      if (cargoVolumeM3 == null) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Volume utile invalide : utilitaire 1 à 25 m³, camion 5 à 100 m³ (autres véhicules : sans volume).',
        );
      }
    }
    await this.prisma.vehicle.update({ where: { id: vehicle.id }, data: { cargoVolumeM3 } });
    return { userId, vehicleId: vehicle.id, vehicleType: vehicle.type, cargoVolumeM3 };
  }

  async reviewVehicleTypeApproval(
    userId: string,
    approved: boolean,
    notes?: string,
    vehicleType?: VehicleType,
  ) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { vehicles: true },
    });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    const vehicle = profile.vehicles.find((v) => v.isActive) ?? profile.vehicles[0];
    if (!vehicle) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Aucun véhicule enregistré pour ce chauffeur.',
      );
    }
    const status = approved ? KycStatus.APPROVED : KycStatus.REJECTED;
    const nextType = vehicleType ?? vehicle.type;
    await this.prisma.vehicle.update({
      where: { id: vehicle.id },
      data: {
        ...(vehicleType ? { type: vehicleType } : {}),
        typeApprovalStatus: status,
        typeApprovalNotes: notes?.trim() || null,
        typeApprovedAt: approved ? new Date() : null,
      },
    });
    if (!approved) {
      await this.prisma.driverProfile.update({ where: { userId }, data: { isAvailable: false } });
    }
    const refreshed = await this.getOrCreateProfile(userId);
    const documentsStatus = this.documentsStatusFor(refreshed ?? { vehicles: [] });
    const typeChanged = Boolean(vehicleType && vehicleType !== vehicle.type);
    return {
      userId,
      vehicleId: vehicle.id,
      previousVehicleType: vehicle.type,
      vehicleType: nextType,
      typeApprovalStatus: status,
      typeApprovalNotes: notes?.trim() || null,
      documentsStatus,
      message: approved
        ? typeChanged
          ? `Type d'engin modifié (${vehicle.type} → ${nextType}) et validé — le chauffeur peut passer en ligne si le reste du dossier est conforme.`
          : 'Type d\'engin validé — le chauffeur peut passer en ligne si le reste du dossier est conforme.'
        : 'Type d\'engin refusé — le chauffeur doit corriger sa déclaration ou sa photo.',
    };
  }

  async verifyActivationPin(userId: string, pin: string) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    if (profile.kycStatus !== KycStatus.APPROVED) {
      throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING, undefined, 'Dossier pas encore validé par SENGA.');
    }
    const trimmed = String(pin ?? '').trim();
    if (!/^\d{6}$/.test(trimmed)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Code PIN incorrect.');
    }
    // No time expiry: PIN stays valid until used or admin regenerates (was 72h → « invalide » if late).
    const matchesStored = profile.activationPin != null && profile.activationPin === trimmed;
    const ok = matchesStored || (await this.loginPinMatches(userId, trimmed));
    if (!ok) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'Code PIN incorrect.');
    }
    await this.prisma.driverProfile.update({
      where: { userId },
      data: {
        activationPinVerifiedAt: new Date(),
        activationPin: null,
        activationPinExpiresAt: null,
      },
    });
    await this.syncAuthDriverActive(userId);
    return this.getProfileWithUser(userId);
  }

  /** App Review demo driver: repaired at most once per process (cheap no-op afterwards). */
  private readonly appReviewReady = new Set<string>();

  /**
   * Keeps the Senga Driver account given to Apple fully registered: KYC approved, activation
   * done, selfie on file, documents valid, vehicles approved, plus example rides in its
   * history. Only for APP_REVIEW_DEMO_DRIVER_PHONE (a reserved demo number).
   */
  private async ensureAppReviewDemoReady(userId: string, phone?: string | null) {
    if (!phone || normalizePhoneRdc(phone) !== APP_REVIEW_DEMO_DRIVER_PHONE) return;
    if (this.appReviewReady.has(userId)) return;
    try {
      const profile = await this.getOrCreateProfile(userId);
      const now = new Date();
      const inTwoYears = new Date(now.getTime() + 2 * 365 * 24 * 3600 * 1000);
      const soon = new Date(now.getTime() + 60 * 24 * 3600 * 1000);
      const valid = (d?: Date | null) => (d && d > soon ? d : inTwoYears);
      await this.prisma.driverProfile.update({
        where: { userId },
        data: {
          kycStatus: KycStatus.APPROVED,
          activationPinVerifiedAt: profile.activationPinVerifiedAt ?? now,
          onboardingCompleted: true,
          documentsRenewalPending: false,
          licenseExpiry: valid(profile.licenseExpiry),
          insuranceExpiry: valid(profile.insuranceExpiry),
          technicalInspectionExpiry: valid(profile.technicalInspectionExpiry),
          fiscalStickerExpiry: valid(profile.fiscalStickerExpiry),
        },
      });
      await this.prisma.vehicle.updateMany({
        where: { driverProfileId: profile.id },
        data: { typeApprovalStatus: KycStatus.APPROVED, isActive: true },
      });
      await this.prisma.kycDocument.updateMany({ where: { userId }, data: { status: KycStatus.APPROVED } });
      const selfie = await this.prisma.kycDocument.findFirst({
        where: { userId, type: KYC_DOCUMENT_TYPES.SELFIE },
      });
      if (!selfie) {
        await this.prisma.kycDocument.create({
          data: {
            userId,
            type: KYC_DOCUMENT_TYPES.SELFIE,
            url: 'https://senga.afri-soft.com/app-review/demo-driver-selfie.png',
            status: KycStatus.APPROVED,
            notes: 'App Review demo account',
          },
        });
      }
      // Example completed rides (ride-service checks the number again).
      await fetch(serviceUrl('ride', '/internal/app-review/demo-driver-history'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': resolveInternalApiKey() },
        body: JSON.stringify({ driverUserId: userId }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => undefined);
      this.appReviewReady.add(userId);
      this.logger.log(`App Review demo driver kept ready (${userId})`);
    } catch (e) {
      this.logger.warn(`App Review demo driver repair failed: ${(e as Error).message}`);
    }
  }

  async getProfileWithUser(userId: string) {
    const user = await this.fetchAuthUser(userId);
    await this.ensureAppReviewDemoReady(userId, user?.phone);
    const profile = await this.getOrCreateProfile(userId);
    const kyc = await this.getKycStatus(userId);
    const documentsStatus = this.documentsStatusFor(profile, kyc.checklist);
    if (!documentsStatus.canOperate && profile.isAvailable) {
      await this.prisma.driverProfile.update({ where: { userId }, data: { isAvailable: false } });
      profile.isAvailable = false;
    }
    const pinVerified = !!profile?.activationPinVerifiedAt;
    const acceptsRides = profile?.acceptsRides !== false;
    const acceptsDeliveries = profile?.acceptsDeliveries !== false;
    const serviceMode =
      !acceptsRides ? 'DELIVERIES_ONLY' : !acceptsDeliveries ? 'RIDES_ONLY' : 'BOTH';
    const activeVehicle = profile?.vehicles?.find((v) => v.isActive !== false) ?? profile?.vehicles?.[0];
    return {
      ...profile,
      acceptsRides,
      acceptsDeliveries,
      serviceMode,
      documentsStatus,
      documentsReminder: documentsStatus.documentsReminder,
      kycChecklist: kyc.checklist,
      publicId: formatMovaPublicId(userId, 'DRIVER'),
      user,
      activationPinVerified: pinVerified,
      needsActivationPin: profile?.kycStatus === KycStatus.APPROVED && !pinVerified,
      documentsRenewalPending: profile?.documentsRenewalPending ?? false,
      documentsRenewalRequestedAt: profile?.documentsRenewalRequestedAt,
      vehicleTypeApprovalStatus: activeVehicle?.typeApprovalStatus ?? null,
      vehicleTypeApprovalPending: activeVehicle?.typeApprovalStatus === KycStatus.PENDING,
    };
  }

  private generateActivationPin() {
    return crypto.randomInt(100000, 999999).toString();
  }

  /** Same 6-digit login PIN issued at KYC (auth localPinHash) — fallback if profile.activationPin drifted. */
  private async loginPinMatches(userId: string, pin: string): Promise<boolean> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}/verify-login-pin`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': resolveInternalApiKey(),
        },
        body: JSON.stringify({ pin }),
      });
      return res.ok;
    } catch (e) {
      this.logger.warn(`Verify login PIN threw for ${userId}: ${(e as Error).message}`);
      return false;
    }
  }

  private sendActivationPinNotify(userId: string, pin: string): Promise<AuthUserNotifyResult> {
    return notifyDriverActivationPin(userId, pin);
  }

  /** Keep Utilisateurs badge in sync: APPROVED dossier ⇒ User.status ACTIVE (not PENDING_KYC). */
  private async syncAuthDriverActive(userId: string): Promise<void> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': resolveInternalApiKey(),
        },
        body: JSON.stringify({ status: 'ACTIVE', role: 'DRIVER' }),
      });
      if (!res.ok) {
        this.logger.warn(`Could not set auth user ACTIVE for ${userId}: HTTP ${res.status}`);
      }
    } catch (e) {
      this.logger.warn(`Could not set auth user ACTIVE for ${userId}: ${(e as Error).message}`);
    }
  }

  private async syncAuthDriverPendingKyc(userId: string): Promise<void> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}`), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-api-key': resolveInternalApiKey(),
        },
        body: JSON.stringify({ status: 'PENDING_KYC', role: 'DRIVER' }),
      });
      if (!res.ok) {
        this.logger.warn(`Could not set auth user PENDING_KYC for ${userId}: HTTP ${res.status}`);
      }
    } catch (e) {
      this.logger.warn(`Could not set auth user PENDING_KYC for ${userId}: ${(e as Error).message}`);
    }
  }

  private sendKycRejectNotify(
    userId: string,
    opts: { documentType?: string; reason: string },
  ): Promise<AuthUserNotifyResult> {
    return notifyDriverKycReject(userId, opts);
  }

  private async issueAccountLoginPin(
    userId: string,
    opts?: { pin?: string; notify?: boolean },
  ): Promise<{
    loginPin?: string;
    smsSent?: boolean;
    emailSent?: boolean;
    hasPhone?: boolean;
    hasEmail?: boolean;
    smsError?: string;
    emailError?: string;
    emailMasked?: string;
  }> {
    try {
      const res = await fetch(serviceUrl('auth', `/internal/users/${userId}/issue-login-pin`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-api-key': resolveInternalApiKey() },
        body: JSON.stringify({
          purpose: 'driver_kyc',
          pin: opts?.pin,
          notify: opts?.notify === true,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        loginPin?: string;
        smsSent?: boolean;
        emailSent?: boolean;
        hasPhone?: boolean;
        hasEmail?: boolean;
        smsError?: string;
        emailError?: string;
        emailMasked?: string;
        message?: string;
      };
      if (!res.ok) {
        return {
          smsSent: false,
          emailSent: false,
          hasPhone: false,
          hasEmail: false,
          emailError: json.message || `Auth issue-login-pin HTTP ${res.status}`,
          emailMasked: json.emailMasked,
        };
      }
      return json;
    } catch (e) {
      this.logger.warn(`Account login PIN issue failed for ${userId}: ${(e as Error).message}`);
      return {
        smsSent: false,
        emailSent: false,
        hasPhone: false,
        hasEmail: false,
        emailError: authNotifyUnreachableError((e as Error).message),
      };
    }
  }

  private async resolveOnePin(userId: string): Promise<string> {
    const issued = await this.issueAccountLoginPin(userId, { notify: false });
    if (typeof issued.loginPin === 'string' && /^\d{6}$/.test(issued.loginPin)) {
      return issued.loginPin;
    }
    const pin = this.generateActivationPin();
    await this.issueAccountLoginPin(userId, { pin, notify: false });
    return pin;
  }

  /**
   * Persist activation PIN locally, then notify via auth issueLoginPin (User.email / User.phone
   * + MessageAI-safe « Votre accès SENGA » template). Falls back to notifyAuthUser copy.
   */
  private async deliverActivationPin(userId: string, pin: string): Promise<AuthUserNotifyResult> {
    const issued = await this.issueAccountLoginPin(userId, { pin, notify: true });
    if (issued.hasEmail === true || issued.hasPhone === true || issued.emailSent || issued.smsSent) {
      return {
        smsSent: issued.smsSent === true,
        emailSent: issued.emailSent === true,
        hasPhone: issued.hasPhone === true,
        hasEmail: issued.hasEmail === true,
        smsError: issued.smsError,
        emailError: issued.emailError,
        emailMasked: issued.emailMasked,
      };
    }
    const fallback = await this.sendActivationPinNotify(userId, pin);
    if (fallback.hasEmail || fallback.hasPhone || fallback.emailSent || fallback.smsSent) {
      return {
        ...fallback,
        emailMasked: fallback.emailMasked || issued.emailMasked,
        emailError: fallback.emailError || issued.emailError,
      };
    }
    return {
      smsSent: false,
      emailSent: false,
      hasPhone: fallback.hasPhone,
      hasEmail: fallback.hasEmail,
      smsError: issued.smsError || fallback.smsError,
      emailError: issued.emailError || fallback.emailError,
      emailMasked: issued.emailMasked || fallback.emailMasked,
    };
  }

  /**
   * « Approuver le dossier » clicked twice (or twice in a row while SMS / e-mail are still
   * being sent) must not issue a second PIN: the second one overwrote the first, so the
   * driver received two codes and only the last one worked.
   * - same request still running → share its result (no second SMS / e-mail);
   * - dossier already approved with a PIN not used yet → send that same PIN again.
   * Only « Renvoyer le PIN » (regenerateActivationPin) issues a new one on purpose.
   */
  private applyKycApprovalOnce(userId: string) {
    const running = this.kycApprovalsInFlight.get(userId);
    if (running) return running;
    const task = this.applyKycApproval(userId).finally(() => this.kycApprovalsInFlight.delete(userId));
    this.kycApprovalsInFlight.set(userId, task);
    return task;
  }

  private async applyKycApproval(userId: string) {
    const existing = await this.prisma.driverProfile.findUnique({ where: { userId } });
    const unusedPin =
      existing?.kycStatus === KycStatus.APPROVED &&
      !existing.activationPinVerifiedAt &&
      typeof existing.activationPin === 'string' &&
      /^\d{6}$/.test(existing.activationPin)
        ? existing.activationPin
        : null;
    const pin = unusedPin ?? (await this.resolveOnePin(userId));
    const defaultExpiry = new Date();
    defaultExpiry.setUTCFullYear(defaultExpiry.getUTCFullYear() + 2);
    await this.prisma.driverProfile.upsert({
      where: { userId },
      create: {
        userId,
        kycStatus: KycStatus.APPROVED,
        activationPin: pin,
        activationPinVerifiedAt: null,
        activationPinExpiresAt: null,
        isAvailable: false,
        licenseExpiry: defaultExpiry,
        insuranceExpiry: defaultExpiry,
        technicalInspectionExpiry: defaultExpiry,
      },
      update: {
        kycStatus: KycStatus.APPROVED,
        activationPin: pin,
        activationPinVerifiedAt: null,
        activationPinExpiresAt: null,
        isAvailable: false,
        ...(existing?.licenseExpiry == null ? { licenseExpiry: defaultExpiry } : {}),
        ...(existing?.insuranceExpiry == null ? { insuranceExpiry: defaultExpiry } : {}),
        ...(existing?.technicalInspectionExpiry == null ? { technicalInspectionExpiry: defaultExpiry } : {}),
      },
    });
    // Utilisateurs badge reads User.status — must leave PENDING_KYC once dossier is approved.
    await this.syncAuthDriverActive(userId);
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    if (profile) {
      await this.ensureDefaultVehicle(profile.id);
      // Do NOT auto-approve vehicle type here — admin must validate type separately
      // ("Valider ce type d'engin"). Drivers stay offline until type is APPROVED.
      await this.prisma.driverProfile.update({
        where: { userId },
        data: { isAvailable: false },
      });
    }
    const notified = await this.deliverActivationPin(userId, pin);
    return {
      pin,
      loginPin: pin,
      ...notified,
    };
  }

  async getProfile(userId: string) {
    return this.getOrCreateProfile(userId);
  }

  async getEarnings(userId: string) {
    await fetch(serviceUrl('payment', `/internal/driver-payouts/sync/${userId}`), {
      method: 'POST',
      headers: { 'x-internal-api-key': resolveInternalApiKey() },
    }).catch(() => undefined);

    const profile = await this.getOrCreateProfile(userId);

    const fetchJson = async (url: string) => {
      try {
        const res = await fetch(url, { headers: { 'x-internal-api-key': resolveInternalApiKey() } });
        if (!res.ok) return null;
        return res.json();
      } catch {
        return null;
      }
    };

    const [earnings, wallet, cashVirtual] = await Promise.all([
      fetchJson(serviceUrl('ride', `/internal/rides/driver/${userId}/earnings`)),
      fetchJson(serviceUrl('payment', `/internal/wallets/${userId}`)),
      fetchJson(serviceUrl('payment', `/internal/earnings/driver/${userId}/cash-virtual`)),
    ]);

    const earningsData = earnings ?? {
      totalCdf: 0,
      todayCdf: 0,
      weekCdf: 0,
      monthCdf: 0,
      rideCount: 0,
      deliveryCount: 0,
      rideEarningsCdf: 0,
      deliveryEarningsCdf: 0,
    };
    const walletData = wallet ?? { balanceCdf: 0 };
    const balance = walletData.balanceCdf ?? 0;

    return {
      ...earningsData,
      walletBalanceCdf: balance,
      withdrawableCdf: cashVirtual?.withdrawableCdf ?? balance,
      cashEarningsCdf: cashVirtual?.cashEarningsCdf ?? 0,
      prepaidEarningsCdf: cashVirtual?.prepaidEarningsCdf ?? 0,
      currency: 'CDF',
      payoutProvider: profile?.payoutProvider ?? null,
      payoutPhone: profile?.payoutPhone ?? null,
      payoutPhoneMasked: profile?.payoutPhone ? maskPhoneRdc(profile.payoutPhone) : null,
      payoutConfigured: !!profile?.payoutPhone,
      minWithdrawCdf: SERDIPAY_MIN_AMOUNT_CDF,
    };
  }

  async getEarningsActivity(
    userId: string,
    query: { from?: string; to?: string; type?: string; q?: string; skip?: number; take?: number },
  ) {
    const params = new URLSearchParams();
    if (query.from) params.set('from', query.from);
    if (query.to) params.set('to', query.to);
    if (query.type) params.set('type', query.type);
    if (query.q) params.set('q', query.q);
    params.set('skip', String(query.skip ?? 0));
    params.set('take', String(Math.min(query.take ?? 50, 100)));

    const url = serviceUrl('ride', `/internal/rides/driver/${userId}/payout-items?${params.toString()}`);
    try {
      const res = await fetch(url, { headers: { 'x-internal-api-key': resolveInternalApiKey() } });
      if (!res.ok) return { items: [], pagination: { total: 0, skip: 0, take: 50 }, summary: { netCdf: 0, count: 0 } };
      return res.json();
    } catch {
      return { items: [], pagination: { total: 0, skip: 0, take: 50 }, summary: { netCdf: 0, count: 0 } };
    }
  }

  /** Asks the payment service to send the withdrawal code to the account's phone. */
  async withdrawOtp(
    userId: string,
    amountCdf: number,
    opts: { provider?: string; phone?: string; accountPhone?: string | null },
  ) {
    const profile = await this.getOrCreateProfile(userId);
    const payoutPhone = (opts.phone?.trim() || profile?.payoutPhone?.trim() || '').trim();
    const payoutProvider = (opts.provider?.trim() || profile?.payoutProvider?.trim() || 'MPESA').trim();
    if (!payoutPhone) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Configurez votre numéro Mobile Money dans Mon dossier (étape Paiement).',
      );
    }
    let res: Response;
    try {
      res = await fetch(serviceUrl('payment', `/internal/wallets/${userId}/withdraw/otp`), {
        method: 'POST',
        headers: { 'x-internal-api-key': resolveInternalApiKey(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amountCdf,
          provider: payoutProvider,
          phone: payoutPhone,
          accountPhone: opts.accountPhone ?? undefined,
        }),
      });
    } catch {
      throw new MovaHttpException(MovaErrorCode.INTERNAL_ERROR, undefined, 'Service paiement indisponible.');
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown> & {
      message?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        body.error?.message ?? body.message ?? 'Code de retrait impossible à envoyer.',
      );
    }
    return body;
  }

  async withdraw(
    userId: string,
    amountCdf: number,
    opts?: { provider?: string; phone?: string; otp?: string; accountPhone?: string | null },
  ) {
    const profile = await this.getOrCreateProfile(userId);
    const payoutPhone = (opts?.phone?.trim() || profile?.payoutPhone?.trim() || '').trim();
    const payoutProvider =
      (opts?.provider?.trim() || profile?.payoutProvider?.trim() || 'MPESA').trim();
    if (!payoutPhone) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Configurez votre numéro Mobile Money dans Mon dossier (étape Paiement).',
      );
    }

    await fetch(serviceUrl('payment', `/internal/driver-payouts/sync/${userId}`), {
      method: 'POST',
      headers: { 'x-internal-api-key': resolveInternalApiKey() },
    }).catch(() => undefined);

    let res: Response;
    try {
      res = await fetch(serviceUrl('payment', `/internal/wallets/${userId}/withdraw`), {
        method: 'POST',
        headers: {
          'x-internal-api-key': resolveInternalApiKey(),
          'Content-Type': 'application/json',
        },
        // Same rules as the wallet: a code sent to the account phone, or a payout to the
        // account's own number. Never a free destination without a code.
        body: JSON.stringify({
          amountCdf,
          provider: payoutProvider,
          phone: payoutPhone,
          userInitiated: true,
          otp: opts?.otp,
          accountPhone: opts?.accountPhone ?? undefined,
        }),
      });
    } catch {
      throw new MovaHttpException(MovaErrorCode.INTERNAL_ERROR, undefined, 'Service paiement indisponible.');
    }

    const body = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      message?: string;
      error?: { message?: string; code?: string };
      balanceCdf?: number;
      amountCdf?: number;
      provider?: string;
      phoneMasked?: string;
      reference?: string;
    };

    if (!res.ok) {
      const msg = body.error?.message ?? body.message ?? 'Retrait impossible.';
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, msg);
    }

    return {
      success: true,
      message: body.message ?? `Retrait de ${amountCdf} FC en cours vers ${maskPhoneRdc(payoutPhone)}`,
      amountCdf: body.amountCdf ?? amountCdf,
      provider: body.provider ?? payoutProvider,
      phoneMasked: body.phoneMasked ?? maskPhoneRdc(payoutPhone),
      balanceCdf: body.balanceCdf,
      reference: body.reference,
    };
  }

  /**
   * Admin KYC queue. For PENDING, include:
   * - open justificatifs (PENDING / REJECTED), and
   * - every document belonging to drivers whose dossier is still PENDING / REJECTED
   *   (all docs APPROVED but « Approuver le dossier » not clicked yet).
   * A plain `status=APPROVED` take:500 used to drop those dossiers once the last
   * open doc was approved (they competed with historical APPROVED rows).
   */
  async pendingKyc(status?: string, city?: string) {
    const normalized = String(status ?? 'PENDING').trim().toUpperCase();
    const cityTrim = city?.trim() || '';
    const cityKey = cityTrim.toLowerCase();

    // CITY_ADMIN: resolve in-city drivers first, then only load their documents
    // (never fetch nationwide PENDING docs then hope a post-filter catches leaks).
    let scopedUserIds: string[] | null = null;
    if (cityTrim) {
      const cityProfiles = await this.prisma.driverProfile.findMany({
        where: {
          operatingCity: { equals: cityTrim, mode: 'insensitive' as const },
          ...(normalized === 'PENDING'
            ? { kycStatus: { in: [KycStatus.PENDING, KycStatus.REJECTED] } }
            : normalized === 'APPROVED' || normalized === 'REJECTED'
              ? { kycStatus: normalized as KycStatus }
              : {}),
        },
        select: { userId: true },
        orderBy: { updatedAt: 'desc' },
        take: 2000,
      });
      scopedUserIds = cityProfiles.map((p) => p.userId);
      if (scopedUserIds.length === 0) return [];
    }

    let docs: Awaited<ReturnType<typeof this.prisma.kycDocument.findMany>>;
    if (normalized === 'PENDING') {
      const openUserIds =
        scopedUserIds ??
        (
          await this.prisma.driverProfile.findMany({
            where: { kycStatus: { in: [KycStatus.PENDING, KycStatus.REJECTED] } },
            select: { userId: true },
            orderBy: { updatedAt: 'desc' },
            take: 1000,
          })
        ).map((p) => p.userId);
      docs = await this.prisma.kycDocument.findMany({
        where: {
          ...(scopedUserIds ? { userId: { in: scopedUserIds } } : {}),
          OR: [
            { status: { in: [KycStatus.PENDING, KycStatus.REJECTED] } },
            ...(openUserIds.length > 0 ? [{ userId: { in: openUserIds } }] : []),
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 2000,
      });
    } else {
      const statusWhere =
        normalized === 'ALL'
          ? {}
          : normalized === 'APPROVED' || normalized === 'REJECTED'
            ? { status: normalized as KycStatus }
            : { status: KycStatus.PENDING };
      docs = await this.prisma.kycDocument.findMany({
        where: {
          ...statusWhere,
          ...(scopedUserIds ? { userId: { in: scopedUserIds } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 2000,
      });
    }
    const userIds = [...new Set(docs.map((d) => d.userId))];
    const [users, profiles] = await Promise.all([
      Promise.all(userIds.map((id) => this.fetchAuthUser(id))),
      userIds.length
        ? this.prisma.driverProfile.findMany({
            where: { userId: { in: userIds } },
            select: { userId: true, operatingCity: true },
          })
        : Promise.resolve([] as { userId: string; operatingCity: string | null }[]),
    ]);
    const userById = new Map(users.filter(Boolean).map((u) => [u!.id, u!]));
    const cityByUser = new Map(profiles.map((p) => [p.userId, p.operatingCity]));
    return docs
      .map((doc) => {
        const user = userById.get(doc.userId);
        const displayName = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
        const publicId = formatMovaPublicId(doc.userId, 'DRIVER');
        const operatingCity = cityByUser.get(doc.userId) ?? null;
        return {
          ...doc,
          typeLabel: KYC_DOCUMENT_LABELS[doc.type as keyof typeof KYC_DOCUMENT_LABELS] ?? kycDocumentLabel(doc.type),
          partnerKind: 'DRIVER' as const,
          partnerKindLabel: 'Chauffeur',
          displayName: displayName || publicId,
          publicId,
          phone: user?.phone ?? null,
          email: user?.email ?? null,
          operatingCity,
        };
      })
      .filter((doc) => !cityKey || (doc.operatingCity?.trim().toLowerCase() ?? '') === cityKey);
  }

  async approveKyc(documentId: string, approved: boolean, notes?: string) {
    let reason: string | undefined;
    try {
      reason = normalizeKycRejectNotes(approved, notes);
    } catch (e) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, (e as Error).message);
    }
    const doc = await this.prisma.kycDocument.update({
      where: { id: documentId },
      data: { status: approved ? KycStatus.APPROVED : KycStatus.REJECTED, notes: reason ?? notes ?? null },
    });
    if (approved) {
      return { ...doc };
    }
    await this.prisma.driverProfile.upsert({
      where: { userId: doc.userId },
      create: { userId: doc.userId, kycStatus: KycStatus.PENDING },
      update: { kycStatus: KycStatus.PENDING },
    });
    const notified = await this.sendKycRejectNotify(doc.userId, {
      documentType: doc.type,
      reason: reason ?? notes ?? '',
    });
    return { ...doc, ...notified };
  }

  async setDriverKycStatus(
    userId: string,
    approved: boolean,
    notes?: string,
    opts?: { autoActivate?: boolean },
  ) {
    let reason: string | undefined;
    try {
      reason = normalizeKycRejectNotes(approved, notes);
    } catch (e) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, (e as Error).message);
    }
    const status = approved ? KycStatus.APPROVED : KycStatus.REJECTED;
    // Activation possible sans tous les justificatifs : la grâce / requireDocumentsForJobs
    // coupe les notifications plus tard si les docs manquent encore.
    await this.prisma.kycDocument.updateMany({
      where: { userId },
      data: { status, ...(reason ? { notes: reason } : {}) },
    });
    let activationPin: string | undefined;
    let loginPin: string | undefined;
    let notified: AuthUserNotifyResult = {
      smsSent: false,
      emailSent: false,
      hasPhone: false,
      hasEmail: false,
    };
    if (approved) {
      const issued = await this.applyKycApprovalOnce(userId);
      activationPin = issued.pin;
      loginPin = issued.loginPin;
      notified = issued;
      // Seed / App Review: skip the post-KYC activation PIN gate so Online works immediately.
      if (opts?.autoActivate === true && process.env.ALLOW_TEST_OTP === 'true') {
        await this.prisma.driverProfile.update({
          where: { userId },
          data: { activationPinVerifiedAt: new Date() },
        });
      }
    } else {
      await this.prisma.driverProfile.upsert({
        where: { userId },
        create: { userId, kycStatus: status },
        update: { kycStatus: status, activationPin: null, activationPinVerifiedAt: null, activationPinExpiresAt: null },
      });
      await this.syncAuthDriverPendingKyc(userId);
      notified = await this.sendKycRejectNotify(userId, { reason: reason ?? notes ?? '' });
    }
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } });
    return { ...profile, activationPin, loginPin, ...notified };
  }

  async updateRating(userId: string, ratingAvg: number) {
    return this.prisma.driverProfile.update({ where: { userId }, data: { ratingAvg } });
  }

  async countDrivers() {
    return this.prisma.driverProfile.count();
  }

  async getAdminStats() {
    const [total, available, pendingKyc, approved] = await Promise.all([
      this.prisma.driverProfile.count(),
      this.prisma.driverProfile.count({ where: { isAvailable: true, kycStatus: KycStatus.APPROVED } }),
      this.prisma.driverProfile.count({ where: { kycStatus: KycStatus.PENDING } }),
      this.prisma.driverProfile.count({ where: { kycStatus: KycStatus.APPROVED } }),
    ]);
    return { total, available, pendingKyc, approved };
  }

  async regenerateActivationPin(userId: string) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    if (profile.kycStatus !== KycStatus.APPROVED) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        undefined,
        'Le KYC doit être approuvé avant de générer un PIN.',
      );
    }
    const pin = await this.resolveOnePin(userId);
    await this.prisma.driverProfile.update({
      where: { userId },
      data: {
        activationPin: pin,
        activationPinVerifiedAt: null,
        activationPinExpiresAt: null,
        isAvailable: false,
      },
    });
    // Heal Utilisateurs badge for dossiers already APPROVED before this sync shipped.
    await this.syncAuthDriverActive(userId);
    const notified = await this.deliverActivationPin(userId, pin);
    return {
      activationPin: pin,
      loginPin: pin,
      ...notified,
      userId,
      publicId: formatMovaPublicId(userId, 'DRIVER'),
    };
  }

  private kycUploadSummary(userId: string, docs: { userId: string; type: string; status?: string }[]) {
    const userDocs = docs.filter((d) => d.userId === userId);
    const latest = new Map<string, { type: string; status?: string }>();
    for (const doc of userDocs) {
      try {
        const key = normalizeKycDocumentType(doc.type);
        if (!latest.has(key)) latest.set(key, { type: key, status: doc.status });
      } catch {
        /* legacy */
      }
    }
    const checklist = [...REQUIRED_DRIVER_KYC_TYPES, ...OPTIONAL_DRIVER_KYC_TYPES].map((type) => ({
      type,
      required: REQUIRED_DRIVER_KYC_TYPES.includes(type),
      uploaded: latest.has(type),
      status: latest.get(type)?.status ?? null,
    }));
    const uploadedRequired = REQUIRED_DRIVER_KYC_TYPES.filter((t) => latest.has(t)).length;
    return {
      kycDocumentsUploaded: uploadedRequired,
      kycDocumentsRequired: REQUIRED_DRIVER_KYC_TYPES.length,
      kycDocumentsComplete: REQUIRED_DRIVER_KYC_TYPES.every((t) => latest.has(t)),
      kycAllJustificatifsApproved: allDriverJustificatifsApproved(checklist),
    };
  }

  async listDriversAdmin(
    skip = 0,
    take = 50,
    filters?: {
      kycStatus?: KycStatus;
      isAvailable?: boolean;
      includeHidden?: boolean;
      operatingCity?: string;
      q?: string;
    },
  ) {
    const where = {
      ...(filters?.kycStatus ? { kycStatus: filters.kycStatus } : {}),
      ...(filters?.isAvailable !== undefined ? { isAvailable: filters.isAvailable } : {}),
      ...(filters?.operatingCity?.trim()
        ? { operatingCity: { equals: filters.operatingCity.trim(), mode: 'insensitive' as const } }
        : {}),
    };
    const rows = await this.prisma.driverProfile.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: { vehicles: true },
    });
    const userIds = rows.map((p) => p.userId);
    const allDocs =
      userIds.length > 0
        ? await this.prisma.kycDocument.findMany({
            where: { userId: { in: userIds } },
            orderBy: { createdAt: 'desc' },
            select: { userId: true, type: true, status: true },
          })
        : [];
    const lookups = await Promise.all(userIds.map((id) => this.lookupAuthUser(id)));
    const lookupById = new Map(userIds.map((id, i) => [id, lookups[i]!]));
    // Heal Utilisateurs: APPROVED dossiers stuck on User.status PENDING_KYC.
    await Promise.all(
      rows
        .filter((p) => p.kycStatus === KycStatus.APPROVED)
        .map(async (p) => {
          const user = lookupById.get(p.userId)?.user;
          if (user && String(user.status ?? '').toUpperCase() === 'PENDING_KYC') {
            await this.syncAuthDriverActive(p.userId);
            user.status = 'ACTIVE';
          }
        }),
    );
    const mapped = rows.map((p) => {
      const kycSummary = this.kycUploadSummary(p.userId, allDocs);
      const documentsStatus = this.documentsStatusFor(p);
      const lookup = lookupById.get(p.userId);
      const user = lookup?.user ?? null;
      const visibility = classifyAdminDriver(user, {
        onboardingCompleted: p.onboardingCompleted,
        kycDocumentsUploaded: kycSummary.kycDocumentsUploaded,
        kycStatus: p.kycStatus,
        authLookup: lookup?.status ?? 'unavailable',
      });
      return {
        ...p,
        publicId: formatMovaPublicId(p.userId, 'DRIVER'),
        firstName: user?.firstName ?? null,
        lastName: user?.lastName ?? null,
        phone: user?.phone ?? null,
        email: user?.email ?? null,
        userRole: visibility.userRole ?? user?.role ?? null,
        orphan: visibility.reason === 'orphan',
        hiddenReason: visibility.reason,
        activationPinVerified: !!p.activationPinVerifiedAt,
        ...kycSummary,
        readyForReview: p.onboardingCompleted && p.kycStatus === KycStatus.PENDING,
        documentsStatus,
        documentsCanOperate: documentsStatus.canOperate,
        documentsRenewalPending: p.documentsRenewalPending ?? false,
        _hidden: visibility.hidden,
      };
    });
    let visible = filters?.includeHidden ? mapped : mapped.filter((d) => !d._hidden);
    const tokens = (filters?.q ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length > 0) {
      visible = visible.filter((d) => {
        const plates = (d.vehicles ?? [])
          .map((v) => v.plateNumber)
          .filter(Boolean)
          .join(' ');
        const hay = [
          d.userId,
          d.publicId,
          d.firstName,
          d.lastName,
          d.phone,
          d.email,
          d.operatingCity,
          d.kycStatus,
          plates,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return tokens.every((token) => hay.includes(token));
      });
    }
    const total = visible.length;
    const data = visible.slice(skip, skip + take).map(({ _hidden, ...row }) => row);
    return { data, total, skip, take };
  }

  async getDriverAdminDetail(userId: string) {
    const [profile, kyc, lookup] = await Promise.all([
      this.prisma.driverProfile.findUnique({ where: { userId }, include: { vehicles: true } }),
      this.getKycStatus(userId),
      this.lookupAuthUser(userId),
    ]);
    if (!profile) {
      throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING, undefined, 'Profil chauffeur introuvable.');
    }
    const user = lookup.user;
    const vehicle = profile.vehicles.find((v) => v.isActive) ?? profile.vehicles[0];
    const documentsStatus = this.documentsStatusFor(profile);
    const visibility = classifyAdminDriver(user, {
      onboardingCompleted: profile.onboardingCompleted,
      kycDocumentsUploaded: kyc.checklist.filter((c) => c.required && c.uploaded).length,
      kycStatus: profile.kycStatus,
      authLookup: lookup.status,
    });
    return {
      id: profile.id,
      userId,
      publicId: formatMovaPublicId(userId, 'DRIVER'),
      userRole: visibility.userRole ?? user?.role ?? null,
      orphan: visibility.reason === 'orphan',
      hiddenReason: visibility.reason,
      user: user
        ? {
            firstName: user.firstName,
            lastName: user.lastName,
            email: user.email,
            phone: user.phone,
            phoneMasked: maskPhoneRdc(user.phone),
            role: user.role,
          }
        : null,
      licenseNumber: profile?.licenseNumber,
      idDocumentNumber: profile?.idDocumentNumber,
      identityDuplicates: await this.identityDuplicates(userId, profile),
      operatingCity: profile?.operatingCity ?? null,
      licenseExpiry: profile?.licenseExpiry,
      insuranceExpiry: profile?.insuranceExpiry,
      technicalInspectionExpiry: profile?.technicalInspectionExpiry,
      fiscalStickerExpiry: profile?.fiscalStickerExpiry,
      documentsRenewalPending: profile?.documentsRenewalPending ?? false,
      documentsRenewalRequestedAt: profile?.documentsRenewalRequestedAt,
      payoutProvider: profile?.payoutProvider,
      payoutPhone: profile?.payoutPhone,
      charterAcceptedAt: profile?.charterAcceptedAt,
      trainingCompletedAt: profile?.trainingCompletedAt,
      onboardingCompleted: profile?.onboardingCompleted ?? false,
      kycStatus: profile?.kycStatus,
      isAvailable: profile?.isAvailable,
      acceptsRides: profile?.acceptsRides !== false,
      acceptsDeliveries: profile?.acceptsDeliveries !== false,
      serviceMode:
        profile?.acceptsRides === false
          ? 'DELIVERIES_ONLY'
          : profile?.acceptsDeliveries === false
            ? 'RIDES_ONLY'
            : 'BOTH',
      ratingAvg: profile?.ratingAvg,
      totalRides: profile?.totalRides,
      activationPinVerified: !!profile?.activationPinVerifiedAt,
      activationPinVerifiedAt: profile?.activationPinVerifiedAt,
      activationPin:
        profile?.kycStatus === KycStatus.APPROVED && profile?.activationPin ? profile.activationPin : undefined,
      activationPinPending: profile?.kycStatus === KycStatus.APPROVED && !profile?.activationPinVerifiedAt,
      canGenerateActivationPin:
        profile?.kycStatus === KycStatus.APPROVED && !profile?.activationPinVerifiedAt,
      readyForReview: profile?.onboardingCompleted && profile?.kycStatus === KycStatus.PENDING,
      kycDocumentsUploaded: kyc.checklist.filter((c) => c.required && c.uploaded).length,
      kycDocumentsRequired: kyc.checklist.filter((c) => c.required).length,
      kycDocumentsComplete: kyc.requiredComplete,
      kycAllJustificatifsApproved: kyc.allJustificatifsApproved,
      vehicles: profile?.vehicles ?? [],
      vehicle: vehicle
        ? {
            id: vehicle.id,
            type: vehicle.type,
            make: vehicle.make,
            model: vehicle.model,
            plateNumber: vehicle.plateNumber,
            color: vehicle.color,
            imageUrl: vehicle.imageUrl,
            photoUrls: vehiclePhotoList(vehicle),
            photoCheck: vehicle.photoCheck ?? null,
            passengerSeats: vehiclePassengerSeats(vehicle.type, vehicle.passengerSeats),
            passengerSeatsDeclared: vehicle.passengerSeats != null,
            cargoVolumeM3: vehicle.cargoVolumeM3,
            typeApprovalStatus: vehicle.typeApprovalStatus,
            typeApprovalNotes: vehicle.typeApprovalNotes,
            typeApprovedAt: vehicle.typeApprovedAt,
          }
        : null,
      vehicleTypeApprovalPending: vehicle?.typeApprovalStatus === KycStatus.PENDING,
      vehicleTypeApprovalStatus: vehicle?.typeApprovalStatus,
      kyc,
      createdAt: profile?.createdAt,
      documentsStatus,
      documentsCanOperate: documentsStatus.canOperate,
    };
  }

  async updateDriverAdmin(
    userId: string,
    data: {
      isAvailable?: boolean;
      active?: boolean;
      serviceMode?: 'BOTH' | 'RIDES_ONLY' | 'DELIVERIES_ONLY';
      acceptsDeliveries?: boolean;
      acceptsRides?: boolean;
      operatingCity?: string;
    },
  ) {
    const profile = await this.prisma.driverProfile.findUnique({ where: { userId } });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);

    if (data.operatingCity !== undefined) {
      const area = findServiceAreaByName(data.operatingCity);
      if (!area) {
        throw new MovaHttpException(
          MovaErrorCode.VALIDATION_ERROR,
          undefined,
          'Choisissez une ville SENGA de la RDC.',
        );
      }
      await this.prisma.driverProfile.update({
        where: { userId },
        data: { operatingCity: area.name },
      });
      return this.getDriverAdminDetail(userId);
    }

    if (
      data.serviceMode !== undefined ||
      data.acceptsDeliveries !== undefined ||
      data.acceptsRides !== undefined
    ) {
      let acceptsRides = profile.acceptsRides !== false;
      let acceptsDeliveries = profile.acceptsDeliveries !== false;
      if (data.serviceMode === 'RIDES_ONLY') {
        acceptsRides = true;
        acceptsDeliveries = false;
      } else if (data.serviceMode === 'DELIVERIES_ONLY') {
        acceptsRides = false;
        acceptsDeliveries = true;
      } else if (data.serviceMode === 'BOTH') {
        acceptsRides = true;
        acceptsDeliveries = true;
      } else {
        if (data.acceptsDeliveries !== undefined) acceptsDeliveries = data.acceptsDeliveries === true;
        if (data.acceptsRides !== undefined) acceptsRides = data.acceptsRides === true;
      }
      if (!acceptsDeliveries && !acceptsRides) {
        acceptsRides = true;
      }
      await this.prisma.driverProfile.update({
        where: { userId },
        data: {
          acceptsDeliveries,
          acceptsRides,
        },
      });
      return this.getDriverAdminDetail(userId);
    }
    if (data.active !== undefined) return this.setDriverActive(userId, data.active);
    if (data.isAvailable !== undefined) return this.setAvailability(userId, data.isAvailable);
    return profile;
  }

  async setDriverActive(userId: string, active: boolean) {
    const profile = await this.prisma.driverProfile.findUnique({
      where: { userId },
      include: { vehicles: true },
    });
    if (!profile) throw new MovaHttpException(MovaErrorCode.DRIVER_KYC_PENDING);
    // "Activer" ne met PAS en ligne sans type d'engin validé + docs opérationnels.
    let isAvailable = false;
    if (active && profile.kycStatus === KycStatus.APPROVED) {
      const documentsStatus = this.documentsStatusFor(profile);
      isAvailable = documentsStatus.canOperate === true && !!profile.activationPinVerifiedAt;
    }
    return this.prisma.driverProfile.update({
      where: { userId },
      data: { isAvailable },
    });
  }

  async purgeUserData(userId: string) {
    await this.prisma.kycDocument.deleteMany({ where: { userId } });
    await this.prisma.incident.deleteMany({ where: { userId } });
    await this.prisma.driverProfile.deleteMany({ where: { userId } });
    return { deleted: true, userId };
  }

  private priorityCache: { at: number; ids: Set<string>; boost: number } | null = null;

  /** SENGA Plus drivers with « priorité » get a score boost (Admin → Automatisations). */
  private async priorityDrivers(): Promise<{ ids: Set<string>; boost: number }> {
    const cfg = (await fetchAutomations()).subscriptions;
    if (!cfg.enabled || cfg.priorityBoost <= 0) return { ids: new Set(), boost: 0 };
    if (this.priorityCache && Date.now() - this.priorityCache.at < 300_000) {
      return { ids: this.priorityCache.ids, boost: cfg.priorityBoost };
    }
    try {
      const res = await fetch(serviceUrl('payment', '/internal/subscriptions/priority-drivers'), {
        headers: { 'x-internal-api-key': INTERNAL_API_KEY },
        signal: AbortSignal.timeout(4000),
      });
      const body = res.ok ? ((await res.json()) as { userIds?: string[] }) : { userIds: [] };
      this.priorityCache = { at: Date.now(), ids: new Set(body.userIds ?? []), boost: cfg.priorityBoost };
    } catch {
      this.priorityCache = { at: Date.now(), ids: this.priorityCache?.ids ?? new Set(), boost: cfg.priorityBoost };
    }
    return { ids: this.priorityCache.ids, boost: cfg.priorityBoost };
  }

  private computeScore(distanceKm: number, rating: number, totalRides: number, acceptanceRate = 0.85): number {
    const matching = this.matchingConfig.get();
    const w = matching.scoreWeights;
    const proximityScore = Math.max(0, 1 - distanceKm / matching.maxRadiusKm);
    const ratingScore = rating / 5;
    const acceptanceScore = Math.min(1, acceptanceRate);
    const seniorityScore = Math.min(1, totalRides / 500);
    return (
      w.proximity * proximityScore +
      w.rating * ratingScore +
      w.acceptanceRate * acceptanceScore +
      w.seniority * seniorityScore
    );
  }

  private haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
}

/**
 * Square around the pickup that contains the search circle (radius in km). The exact distance
 * is still checked after; the square only lets the database skip far drivers (pure, tested).
 */
export function searchBox(lat: number, lng: number, radiusKm: number) {
  const r = Math.max(0, radiusKm) * 1.05;
  const dLat = r / 111.32;
  const cos = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const dLng = r / (111.32 * cos);
  return { minLat: lat - dLat, maxLat: lat + dLat, minLng: lng - dLng, maxLng: lng + dLng };
}
