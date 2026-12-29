import { Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import { TestCleanupService } from './test-cleanup.service';
import { ApiTags } from '@nestjs/swagger';
import {
  CarpoolStatus,
  CommissionServiceType,
  DeliveryStatus,
  ErrandCategory,
  ErrandOrderStatus,
  MovingRequestStatus,
  MovingVehicleCategory,
  PricingTimeKind,
  RentalInquiryStatus,
  RideStatus,
  ScheduledRideStatus,
  VehicleType,
  SurchargeType,
} from '@prisma/client';
import type { Response } from 'express';
import { MovaErrorCode, MovaHttpException } from '@mova/shared';
import { InternalApiGuard } from '../common/internal-api.guard';
import { CarpoolService } from '../carpool/carpool.service';
import { DeliveriesService } from '../deliveries/deliveries.service';
import { ErrandsService } from '../errands/errands.service';
import { ErrandCategoryEstimateService } from '../errands/errand-category-estimate.service';
import { GeoService } from '../geo/geo.service';
import { PoiSuggestionsService } from '../geo/poi-suggestions.service';
import { MovingService } from '../moving/moving.service';
import { MovingVehiclePricingService } from '../moving/moving-vehicle-pricing.service';
import { PlatformConfigService } from '../platform/platform-config.service';
import { ParcelWeightBandService } from '../platform/parcel-weight-band.service';
import { ClientAppsConfigService } from '../platform/client-apps-config.service';
import { ContentTranslationService } from '../content-translation/content-translation.service';
import { GENERATED_LANGUAGES, normalizeAppLanguage } from '@mova/shared';
import { PlatformVendorsService } from '../platform/platform-vendors.service';
import { PaymentInfoService } from './payment-info.service';
import { PricingAdminService } from '../rides/pricing-admin.service';
import { PricingTimeWindowService } from '../rides/pricing-time-window.service';
import { RentalService } from '../rental/rental.service';
import { ScheduledRidesService } from '../rides/scheduled-rides.service';
import { RidesService } from '../rides/rides.service';
import { FraudService } from '../fraud/fraud.service';
import { TrackingService } from '../tracking/tracking.service';
import { PublicitesService } from '../publicites/publicites.service';
import { PartnerKycService } from '../partner-kyc/partner-kyc.service';
import { CompanyContactsService } from '../company-contacts/company-contacts.service';
import { LegalDocumentsService } from '../legal-documents/legal-documents.service';
import { UploadsService } from '../uploads/uploads.service';
import { ClientAppsConfig } from '@mova/shared';

@ApiTags('internal')
@Controller('internal')
@UseGuards(InternalApiGuard)
export class InternalController {
  constructor(
    private rides: RidesService,
    private testCleanup: TestCleanupService,
    private uploads: UploadsService,
    private deliveries: DeliveriesService,
    private errands: ErrandsService,
    private errandCategoryEstimates: ErrandCategoryEstimateService,
    private scheduledRides: ScheduledRidesService,
    private pricingAdmin: PricingAdminService,
    private pricingTimeWindows: PricingTimeWindowService,
    private paymentInfo: PaymentInfoService,
    private geo: GeoService,
    private poiSuggestions: PoiSuggestionsService,
    private carpool: CarpoolService,
    private moving: MovingService,
    private movingVehiclePricing: MovingVehiclePricingService,
    private platformConfig: PlatformConfigService,
    private parcelWeightBands: ParcelWeightBandService,
    private clientAppsConfig: ClientAppsConfigService,
    private translations: ContentTranslationService,
    private platformVendors: PlatformVendorsService,
    private rental: RentalService,
    private tracking: TrackingService,
    private fraud: FraudService,
    private publicites: PublicitesService,
    private partnerKyc: PartnerKycService,
    private companyContacts: CompanyContactsService,
    private legalDocuments: LegalDocumentsService,
  ) {}

  /** Test rides / services to void (preview changes nothing). */
  @Post('test-cleanup/preview')
  testCleanupPreview(@Body() body: { before?: string; userIds?: string[]; maxMinutes?: number; includeCancelled?: boolean; anyDuration?: boolean }) {
    return this.testCleanup.preview(body ?? {});
  }

  @Post('test-cleanup/apply')
  testCleanupApply(
    @Body() body: { before?: string; userIds?: string[]; maxMinutes?: number; includeCancelled?: boolean; anyDuration?: boolean; confirmKeys?: string[] },
  ) {
    return this.testCleanup.apply(body ?? {}, body?.confirmKeys ?? []);
  }

  @Get('fraud/signals')
  fraudSignals(@Query('days') days?: string, @Query('minPair') minPair?: string) {
    return this.fraud.getSignals(Number(days ?? 30), Number(minPair ?? 2));
  }

  @Get('tracking/:type/:id/trace')
  getGpsTrace(@Param('type') type: string, @Param('id') id: string) {
    const referenceType = this.tracking.normalizeType(type);
    return this.tracking.getTraceSummary(referenceType, id);
  }

  @Get('services/:referenceType/:referenceId/payment-info')
  getPaymentInfo(@Param('referenceType') referenceType: string, @Param('referenceId') referenceId: string) {
    return this.paymentInfo.getPaymentInfo(referenceType, referenceId);
  }

  /** Passager choisit espèces : désactive le séquestre tant qu'il n'est pas encaissé. */
  @Post('services/:referenceType/:referenceId/switch-to-cash')
  async switchServiceToCash(
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body('userId') userId?: string,
  ) {
    const type = referenceType.toUpperCase();
    if (type === 'DELIVERY') {
      return this.deliveries.switchToCashCod(referenceId, userId);
    }
    if (type === 'ERRAND') {
      return this.errands.switchToCashCod(referenceId, userId);
    }
    throw new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      undefined,
      'Basculer en espèces non supporté pour ce type de service.',
    );
  }

  @Get('rides/stats')
  stats() {
    return this.rides.getStats();
  }

  @Get('drivers/on-duty')
  listOnDutyDrivers() {
    return this.rides.listOnDutyDriverIds();
  }

  /** Account deletion (auth-service): is this user in a ride or delivery right now? */
  @Get('users/:userId/active-jobs')
  activeJobs(@Param('userId') userId: string) {
    return this.rides.userActiveJobs(userId);
  }

  @Delete('users/:userId/data')
  purgeUserData(@Param('userId') userId: string) {
    return this.rides.purgeUserData(userId);
  }

  @Get('rides/reports')
  reports(
    @Query('days') days?: string,
    @Query('city') city?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('includeTests') includeTests?: string,
  ) {
    return this.rides.getReportAnalytics(Number(days ?? 30), city, { from, to }, {
      includeTests: includeTests === 'true' || includeTests === '1',
    });
  }

  @Get('rides/passengers-by-city')
  passengersByCity(@Query('city') city?: string, @Query('take') take?: string) {
    return this.rides.listPassengerIdsByCity(city ?? '', Number(take ?? 2000));
  }

  @Get('rides/driver/:userId/earnings')
  earnings(@Param('userId') userId: string) {
    return this.rides.getDriverEarnings(userId);
  }

  @Get('rides/driver/:userId/payout-items')
  driverPayoutItems(
    @Param('userId') userId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('type') type?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.rides.getDriverPayoutItems(userId, {
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      referenceType: type,
      q,
      skip: Number(skip ?? 0),
      take: Number(take ?? 50),
    });
  }

  @Get('rides/:id/payout')
  ridePayout(@Param('id') id: string) {
    return this.rides.getRidePayout(id);
  }

  @Get('services/:referenceType/:referenceId/payout')
  servicePayout(@Param('referenceType') referenceType: string, @Param('referenceId') referenceId: string) {
    return this.rides.getServicePayout(referenceType, referenceId);
  }

  @Get('services/DELIVERY/:referenceId/food-settlement')
  foodDeliverySettlement(@Param('referenceId') referenceId: string) {
    return this.rides.getFoodDeliverySettlement(referenceId);
  }

  @Get('services/RENTAL/:referenceId/rental-settlement')
  rentalSettlement(@Param('referenceId') referenceId: string) {
    return this.rides.getRentalSettlement(referenceId);
  }

  @Get('rides')
  listRides(
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.rides.listForAdmin({ status, from, to, skip: Number(skip ?? 0), take: Number(take ?? 50) });
  }

  @Get('rides/summary')
  ridesSummary(@Query('from') from?: string, @Query('to') to?: string, @Query('city') city?: string) {
    return this.rides.summaryForAdmin({ from, to, city: city ?? null });
  }

  @Get('rides/:id')
  getRide(@Param('id') id: string) {
    return this.rides.getRide(id);
  }

  @Get('passengers/:userId/unpaid-ride')
  passengerUnpaidRide(@Param('userId') userId: string) {
    return this.rides.findPassengerUnpaidRide(userId);
  }

  @Post('rides/:id/cancel')
  cancelRide(@Param('id') id: string, @Body('reason') reason?: string) {
    return this.rides.adminCancelRide(id, reason);
  }

  @Patch('rides/:id/status')
  updateRideStatus(@Param('id') id: string, @Body('status') status: RideStatus, @Body('reason') reason?: string) {
    return this.rides.adminUpdateStatus(id, status, reason);
  }

  @Patch('rides/:id/assign')
  assignRideDriver(@Param('id') id: string, @Body('driverId') driverId: string) {
    return this.rides.adminAssignDriver(id, driverId);
  }

  @Get('deliveries')
  async listDeliveries(
    @Query('status') status?: string,
    @Query('type') type?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    const opts = {
      status,
      type,
      from,
      to,
      search,
      skip: Number(skip ?? 0),
      take: Number(take ?? 50),
    };
    const limit = Math.min(opts.take, 200);

    if (type === 'ERRAND') {
      return this.errands.listForAdmin({ status, from, to, search, skip: opts.skip, take: limit });
    }
    if (type && type !== 'ERRAND') {
      return this.deliveries.listForAdmin({ ...opts, take: limit });
    }

    const fetchEach = limit + opts.skip;
    const [deliveries, errands] = await Promise.all([
      this.deliveries.listForAdmin({ status, from, to, search, skip: 0, take: fetchEach }),
      this.errands.listForAdmin({ status, from, to, search, skip: 0, take: fetchEach }),
    ]);
    return [...deliveries, ...errands]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(opts.skip, opts.skip + limit);
  }

  @Get('deliveries/:id')
  async getDelivery(@Param('id') id: string) {
    try {
      return await this.deliveries.getDeliveryAdmin(id);
    } catch (error) {
      if (error instanceof MovaHttpException && error.code === MovaErrorCode.DELIVERY_NOT_FOUND) {
        return this.errands.getAdmin(id);
      }
      throw error;
    }
  }

  @Patch('deliveries/:id/status')
  async updateDeliveryStatus(
    @Param('id') id: string,
    @Body('status') status: DeliveryStatus | ErrandOrderStatus,
    @Body('adminUserId') adminUserId?: string,
  ) {
    try {
      return await this.deliveries.updateStatusAdmin(id, status as DeliveryStatus, adminUserId);
    } catch (error) {
      if (error instanceof MovaHttpException && error.code === MovaErrorCode.DELIVERY_NOT_FOUND) {
        return this.errands.adminUpdateStatus(id, status as ErrandOrderStatus);
      }
      throw error;
    }
  }

  @Post('deliveries/:id/cancel')
  async cancelDelivery(@Param('id') id: string, @Body('reason') reason?: string) {
    try {
      return await this.deliveries.adminCancelDelivery(id, reason);
    } catch (error) {
      if (error instanceof MovaHttpException && error.code === MovaErrorCode.DELIVERY_NOT_FOUND) {
        return this.errands.adminCancel(id, reason);
      }
      throw error;
    }
  }

  @Patch('deliveries/:id/assign')
  async assignDelivery(@Param('id') id: string, @Body('driverId') driverId: string) {
    try {
      return await this.deliveries.adminAssignDriver(id, driverId);
    } catch (error) {
      if (error instanceof MovaHttpException && error.code === MovaErrorCode.DELIVERY_NOT_FOUND) {
        return this.errands.adminAssignDriver(id, driverId);
      }
      throw error;
    }
  }

  @Get('scheduled-rides')
  listScheduled(@Query('take') take?: string) {
    return this.scheduledRides.listForAdmin(Number(take ?? 50));
  }

  @Post('scheduled-rides/:id/cancel')
  cancelScheduled(@Param('id') id: string, @Body('reason') reason?: string) {
    return this.scheduledRides.adminCancel(id, reason);
  }

  @Patch('scheduled-rides/:id/status')
  updateScheduledStatus(@Param('id') id: string, @Body('status') status: ScheduledRideStatus) {
    return this.scheduledRides.adminUpdateStatus(id, status);
  }

  @Patch('scheduled-rides/:id/assign')
  assignScheduled(@Param('id') id: string, @Body('driverId') driverId: string) {
    return this.scheduledRides.adminAssignDriver(id, driverId);
  }

  @Get('restaurants')
  listRestaurants() {
    return this.deliveries.listRestaurantsAdmin();
  }

  @Post('restaurants/ensure')
  ensureRestaurant(@Body() body: { ownerUserId?: string; name?: string }) {
    const ownerUserId = body.ownerUserId?.trim();
    if (!ownerUserId) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'ownerUserId requis.');
    }
    return this.deliveries.ensureRestaurantForOwner(ownerUserId, body.name);
  }

  @Post('restaurants')
  createRestaurant(@Body() body: Record<string, unknown>) {
    return this.deliveries.upsertRestaurant(null, body);
  }

  @Patch('restaurants/:id')
  updateRestaurant(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.deliveries.upsertRestaurant(id, body);
  }

  @Delete('restaurants/:id')
  deleteRestaurant(@Param('id') id: string) {
    return this.deliveries.deleteRestaurant(id);
  }

  @Get('partner-kyc/pending')
  partnerKycPending(
    @Query('status') status?: string,
    @Query('includeHidden') includeHidden?: string,
  ) {
    return this.partnerKyc.listPendingAdmin(
      status,
      includeHidden === 'true' || includeHidden === '1',
    );
  }

  @Post('partner-kyc/documents/:id/review')
  reviewPartnerKycDocument(
    @Param('id') id: string,
    @Body() body: { approved?: boolean; notes?: string },
  ) {
    return this.partnerKyc.reviewDocument(id, body.approved === true, body.notes);
  }

  @Patch('partner-kyc/:subject/:userId')
  reviewPartnerKycSubject(
    @Param('subject') subject: string,
    @Param('userId') userId: string,
    @Body() body: { approved?: boolean; notes?: string },
  ) {
    const sub = subject === 'RENTAL_PARTNER' ? 'RENTAL_PARTNER' : 'RESTAURANT';
    return this.partnerKyc.reviewSubject(userId, sub, body.approved === true, body.notes);
  }

  @Post('partner-kyc/:subject/:userId/login-pin')
  issuePartnerLoginPin(@Param('subject') subject: string, @Param('userId') userId: string) {
    return this.partnerKyc.issueLoginPin(userId);
  }

  @Post('rental-partners/ensure')
  ensureRentalPartner(@Body() body: { ownerUserId?: string }) {
    const ownerUserId = body.ownerUserId?.trim();
    if (!ownerUserId) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, undefined, 'ownerUserId requis.');
    }
    return this.partnerKyc.ensureRentalProfile(ownerUserId);
  }

  @Get('rental-partners')
  listRentalPartners() {
    return this.rental.listPartnerProfilesAdmin();
  }

  @Get('publicites')
  listPublicites() {
    return this.publicites.listAdmin();
  }

  @Post('publicites')
  createPublicite(@Body() body: Record<string, unknown>) {
    return this.publicites.create(body);
  }

  @Patch('publicites/:id')
  updatePublicite(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.publicites.update(id, body);
  }

  @Delete('publicites/:id')
  deletePublicite(@Param('id') id: string) {
    return this.publicites.remove(id);
  }

  @Get('company-contacts')
  listCompanyContacts(@Query('search') search?: string) {
    return this.companyContacts.listAdmin(search);
  }

  @Post('company-contacts')
  createCompanyContact(@Body() body: Record<string, unknown>) {
    return this.companyContacts.create(body as { name?: string; title?: string | null; department?: string | null; phone?: string | null; email?: string | null; notes?: string | null; isPublic?: boolean; sortOrder?: number });
  }

  @Patch('company-contacts/:id')
  updateCompanyContact(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.companyContacts.update(id, body as { name?: string; title?: string | null; department?: string | null; phone?: string | null; email?: string | null; notes?: string | null; isPublic?: boolean; sortOrder?: number });
  }

  @Delete('company-contacts/:id')
  deleteCompanyContact(@Param('id') id: string) {
    return this.companyContacts.remove(id);
  }

  @Get('cgu')
  listCgu() {
    return this.legalDocuments.listAdmin('cgu');
  }

  @Post('cgu')
  createCgu(@Body() body: Record<string, unknown>) {
    return this.legalDocuments.create(
      body as { version?: string; title?: string; body?: string; format?: string },
      'cgu',
    );
  }

  @Patch('cgu/:id')
  updateCgu(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.legalDocuments.update(id, body as { version?: string; title?: string; body?: string; format?: string });
  }

  @Post('cgu/:id/publish')
  publishCgu(@Param('id') id: string) {
    return this.legalDocuments.publish(id);
  }

  @Post('cgu/:id/unpublish')
  unpublishCgu(@Param('id') id: string) {
    return this.legalDocuments.unpublish(id);
  }

  @Delete('cgu/:id')
  deleteCgu(@Param('id') id: string) {
    return this.legalDocuments.remove(id);
  }

  @Get('privacy')
  listPrivacy() {
    return this.legalDocuments.listAdmin('privacy');
  }

  @Post('privacy')
  createPrivacy(@Body() body: Record<string, unknown>) {
    return this.legalDocuments.create(
      body as { version?: string; title?: string; body?: string; format?: string },
      'privacy',
    );
  }

  @Patch('privacy/:id')
  updatePrivacy(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.legalDocuments.update(id, body as { version?: string; title?: string; body?: string; format?: string });
  }

  @Post('privacy/:id/publish')
  publishPrivacy(@Param('id') id: string) {
    return this.legalDocuments.publish(id);
  }

  @Post('privacy/:id/unpublish')
  unpublishPrivacy(@Param('id') id: string) {
    return this.legalDocuments.unpublish(id);
  }

  @Delete('privacy/:id')
  deletePrivacy(@Param('id') id: string) {
    return this.legalDocuments.remove(id);
  }

  @Get('pricing-rules')
  listPricing(@Query('city') city?: string) {
    return this.pricingAdmin.listRules(city);
  }

  @Post('pricing-rules/:vehicleType')
  createPricing(@Param('vehicleType') vehicleType: VehicleType, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.createRule(vehicleType, body as never);
  }

  @Patch('pricing-rules/:vehicleType')
  updatePricing(@Param('vehicleType') vehicleType: VehicleType, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updateRule(vehicleType, body);
  }

  @Delete('pricing-rules/:vehicleType')
  deletePricing(@Param('vehicleType') vehicleType: VehicleType, @Query('city') city: string) {
    return this.pricingAdmin.deleteRule(vehicleType, city);
  }

  @Get('surcharges')
  listSurcharges() {
    return this.pricingAdmin.listSurcharges();
  }

  @Patch('surcharges/:type')
  updateSurcharge(@Param('type') type: SurchargeType, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updateSurcharge(type, body);
  }

  @Get('moving-vehicle-categories')
  listMovingVehicleCategories() {
    return this.movingVehiclePricing.listAll();
  }

  @Patch('moving-vehicle-categories/:category')
  updateMovingVehicleCategory(
    @Param('category') category: string,
    @Body() body: { label?: string; multiplier?: number; sortOrder?: number; isActive?: boolean },
  ) {
    return this.movingVehiclePricing.update(category as MovingVehicleCategory, body);
  }

  @Get('platform-config')
  getPlatformConfig() {
    return {
      config: this.platformConfig.get(),
      overrides: this.platformConfig.getOverrides(),
      defaults: this.platformConfig.getDefaults(),
    };
  }

  @Patch('platform-config')
  updatePlatformConfig(@Body() body: Record<string, unknown>) {
    return this.platformConfig.update(body as never);
  }

  /** Server texts in Swahili / Lingala for the gateway and the other services. */
  @Get('i18n/:lang/server')
  serverDictionary(@Param('lang') lang: string) {
    const code = normalizeAppLanguage(lang);
    if (!GENERATED_LANGUAGES.includes(code)) return { lang: code, strings: {}, total: 0, done: 0 };
    return this.translations.dictionary(code, 'server');
  }

  /** Example history for the Senga Driver App Review demo account (only that number). */
  @Post('app-review/demo-driver-history')
  ensureAppReviewDemoHistory(@Body() body: { driverUserId?: string }) {
    return this.rides.ensureAppReviewDemoHistory(String(body?.driverUserId ?? ''));
  }

  @Get('client-apps-config')
  getClientAppsConfig() {
    return this.clientAppsConfig.getAdmin();
  }

  @Patch('client-apps-config')
  updateClientAppsConfig(@Body() body: Partial<ClientAppsConfig>) {
    return this.clientAppsConfig.update(body);
  }

  @Get('platform-vendors')
  listPlatformVendors() {
    return this.platformVendors.list();
  }

  @Post('platform-vendors')
  createPlatformVendor(@Body() body: Record<string, unknown>) {
    return this.platformVendors.create(body as never);
  }

  @Patch('platform-vendors/:id')
  updatePlatformVendor(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.platformVendors.update(id, body as never);
  }

  @Delete('platform-vendors/:id')
  deletePlatformVendor(@Param('id') id: string) {
    return this.platformVendors.remove(id);
  }

  @Post('platform-vendors/run-alerts')
  runPlatformVendorAlerts() {
    return this.platformVendors.runExpiryAlerts();
  }

  @Get('cancellation-policies')
  listCancellationPolicies() {
    return this.pricingAdmin.listCancellationPolicies();
  }

  @Patch('cancellation-policies/:vehicleType')
  updateCancellationPolicy(@Param('vehicleType') vehicleType: VehicleType, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updateCancellationPolicy(vehicleType, body as never);
  }

  @Get('parcel-weight-bands')
  listParcelWeightBands() {
    return this.parcelWeightBands.listAll();
  }

  @Patch('parcel-weight-bands/:category')
  updateParcelWeightBand(
    @Param('category') category: string,
    @Body() body: { label?: string; maxKg?: number; multiplier?: number; sortOrder?: number; isActive?: boolean },
  ) {
    return this.parcelWeightBands.update(category as never, body);
  }

  @Get('delivery-pricing-rules')
  listDeliveryPricing() {
    return this.pricingAdmin.listDeliveryPricingRules();
  }

  @Patch('delivery-pricing-rules/:category')
  updateDeliveryPricing(@Param('category') category: string, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updateDeliveryPricingRule(category, body);
  }

  @Get('errand-category-estimates')
  listErrandCategoryEstimates() {
    return this.errandCategoryEstimates.listAll();
  }

  @Post('errand-category-estimates')
  createErrandCategoryEstimate(
    @Body()
    body: {
      category: ErrandCategory;
      label: string;
      perItemCdf: number;
      keywordPattern?: string | null;
      sortOrder?: number;
      isActive?: boolean;
    },
  ) {
    return this.errandCategoryEstimates.create(body);
  }

  @Patch('errand-category-estimates/:category')
  updateErrandCategoryEstimate(
    @Param('category') category: ErrandCategory,
    @Body()
    body: Partial<{
      label: string;
      perItemCdf: number;
      keywordPattern: string | null;
      sortOrder: number;
      isActive: boolean;
    }>,
  ) {
    return this.errandCategoryEstimates.update(category, body);
  }

  @Delete('errand-category-estimates/:category')
  deleteErrandCategoryEstimate(@Param('category') category: ErrandCategory) {
    return this.errandCategoryEstimates.deactivate(category);
  }

  @Get('pricing-time-windows')
  listPricingTimeWindows(@Query('city') city?: string) {
    return this.pricingTimeWindows.listForCity(city);
  }

  @Post('pricing-time-windows')
  createPricingTimeWindow(
    @Body()
    body: {
      city: string;
      kind: PricingTimeKind;
      startHour: number;
      endHour: number;
      label?: string | null;
      sortOrder?: number;
      isActive?: boolean;
    },
  ) {
    return this.pricingTimeWindows.create(body);
  }

  @Patch('pricing-time-windows/:id')
  updatePricingTimeWindow(
    @Param('id') id: string,
    @Body()
    body: Partial<{
      kind: PricingTimeKind;
      startHour: number;
      endHour: number;
      label: string | null;
      sortOrder: number;
      isActive: boolean;
    }>,
  ) {
    return this.pricingTimeWindows.update(id, body);
  }

  @Delete('pricing-time-windows/:id')
  deletePricingTimeWindow(@Param('id') id: string) {
    return this.pricingTimeWindows.remove(id);
  }

  @Get('commissions')
  listCommissions() {
    return this.pricingAdmin.listCommissions();
  }

  @Patch('commissions/:serviceType')
  updateCommission(@Param('serviceType') serviceType: CommissionServiceType, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updateCommission(serviceType, body as never);
  }

  @Get('promo-codes')
  listPromoCodes() {
    return this.pricingAdmin.listPromoCodes();
  }

  @Post('promo-codes')
  createPromoCode(@Body() body: Record<string, unknown>) {
    return this.pricingAdmin.createPromoCode(body as never);
  }

  @Patch('promo-codes/:id')
  updatePromoCode(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.pricingAdmin.updatePromoCode(id, body);
  }

  @Get('communes')
  listCommunes(@Query('city') city?: string) {
    return this.geo.getCommunes(city);
  }

  @Post('communes')
  createCommune(@Body() body: { name: string; city: string; lat: number; lng: number }) {
    return this.geo.createCommune(body);
  }

  @Patch('communes/:id')
  updateCommune(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.geo.updateCommune(id, body);
  }

  @Delete('communes/:id')
  deleteCommune(@Param('id') id: string) {
    return this.geo.deleteCommune(id);
  }

  @Get('provinces')
  listProvinces() {
    return this.geo.listProvinces();
  }

  @Post('provinces')
  createProvince(@Body('name') name: string) {
    return this.geo.createProvince(name);
  }

  @Patch('provinces/:id')
  updateProvince(@Param('id') id: string, @Body() body: { name?: string; isActive?: boolean }) {
    return this.geo.updateProvince(id, body);
  }

  @Delete('provinces/:id')
  deleteProvince(@Param('id') id: string) {
    return this.geo.deleteProvince(id);
  }

  @Post('provinces/bulk-active')
  setAllProvincesActive(@Body() body: { isActive: boolean }) {
    return this.geo.setAllProvincesActive(body.isActive === true);
  }

  @Get('cities')
  listCities(@Query('provinceId') provinceId?: string) {
    return this.geo.listCities(provinceId);
  }

  @Get('cities/catalog')
  citiesCatalog(@Query('activeOnly') activeOnly?: string) {
    return this.geo.listCitiesCatalog({ activeOnly: activeOnly === 'true' });
  }

  @Post('cities')
  createCity(@Body() body: {
    name: string;
    slug: string;
    provinceId: string;
    centerLat: number;
    centerLng: number;
    minLat?: number;
    maxLat?: number;
    minLng?: number;
    maxLng?: number;
    isActive?: boolean;
  }) {
    return this.geo.createCity(body);
  }

  @Patch('cities/:id')
  updateCity(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.geo.updateCity(id, body);
  }

  @Delete('cities/:id')
  deleteCity(@Param('id') id: string) {
    return this.geo.deleteCity(id);
  }

  @Post('cities/bulk-active')
  setAllCitiesActive(@Body() body: { isActive: boolean }) {
    return this.geo.setAllCitiesActive(body.isActive === true);
  }

  @Post('poi/seed')
  seedPois(@Query('city') city?: string) {
    return this.geo.importPois(city ?? 'RDC', false);
  }

  @Get('poi-catalog')
  listPoiCatalog(
    @Query('city') city?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.geo.listCatalogPlaces({
      city,
      q,
      skip: Number(skip ?? 0),
      take: Number(take ?? 80),
      from,
      to,
    });
  }

  @Get('poi-catalog/:id')
  getPoiCatalog(@Param('id') id: string) {
    return this.geo.getCatalogPlace(id);
  }

  @Patch('poi-catalog/:id')
  updatePoiCatalog(
    @Param('id') id: string,
    @Body()
    body: {
      name?: string;
      address?: string | null;
      category?: string;
      city?: string;
      lat?: number;
      lng?: number;
    },
  ) {
    return this.geo.updateCatalogPlace(id, body);
  }

  @Get('poi-suggestions')
  listPoiSuggestions(
    @Query('status') status?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
    @Query('city') city?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.poiSuggestions.listForAdmin({
      status: status as 'PENDING' | 'APPROVED' | 'REJECTED' | undefined,
      skip: Number(skip ?? 0),
      take: Number(take ?? 50),
      city,
      from,
      to,
    });
  }

  @Get('poi-suggestions/:id')
  getPoiSuggestion(@Param('id') id: string) {
    return this.poiSuggestions.getSuggestion(id);
  }

  @Post('poi-suggestions/:id/approve')
  approvePoiSuggestion(@Param('id') id: string, @Body() body: { reviewedBy?: string }) {
    return this.poiSuggestions.approve(id, body);
  }

  @Post('poi-suggestions/:id/reject')
  rejectPoiSuggestion(@Param('id') id: string, @Body() body: { reason?: string; reviewedBy?: string }) {
    return this.poiSuggestions.reject(id, body);
  }

  @Get('carpool')
  listCarpool(@Query('take') take?: string) {
    return this.carpool.listForAdmin(Number(take ?? 50));
  }

  @Post('carpool/:id/cancel')
  cancelCarpool(@Param('id') id: string) {
    return this.carpool.adminCancel(id);
  }

  @Patch('carpool/:id/status')
  updateCarpoolStatus(@Param('id') id: string, @Body('status') status: CarpoolStatus) {
    return this.carpool.adminUpdateStatus(id, status);
  }

  @Get('moving')
  listMoving(@Query('take') take?: string) {
    return this.moving.listForAdmin(Number(take ?? 50));
  }

  @Post('moving/:id/cancel')
  cancelMoving(@Param('id') id: string) {
    return this.moving.adminCancel(id);
  }

  @Patch('moving/:id/status')
  updateMovingStatus(@Param('id') id: string, @Body('status') status: MovingRequestStatus) {
    return this.moving.adminUpdateStatus(id, status);
  }

  @Patch('moving/:id/assign')
  assignMoving(@Param('id') id: string, @Body('driverId') driverId: string) {
    return this.moving.adminAssignDriver(id, driverId);
  }

  @Get('rental-inquiries')
  listRental(@Query('take') take?: string) {
    return this.rental.listForAdmin(Number(take ?? 50));
  }

  @Post('rental-inquiries/:id/cancel')
  cancelRental(@Param('id') id: string) {
    return this.rental.adminCancel(id);
  }

  @Patch('rental-inquiries/:id/status')
  updateRentalStatus(
    @Param('id') id: string,
    @Body('status') status: RentalInquiryStatus,
    @Body('forceOverride') forceOverride?: boolean,
  ) {
    return this.rental.adminUpdateStatus(id, status, forceOverride === true);
  }

  @Patch('rental-inquiries/:id/assign')
  assignRental(@Param('id') id: string, @Body('driverId') driverId: string) {
    return this.rental.adminAssignDriver(id, driverId);
  }

  @Post('rental-inquiries/:id/mark-paid')
  markRentalPaid(@Param('id') id: string) {
    return this.rental.markPaid(id);
  }

  @Get('rental-vehicles')
  listRentalVehicles() {
    return this.rental.listVehiclesAdmin();
  }

  @Post('rental-vehicles')
  createRentalVehicle(@Body() body: Record<string, unknown>) {
    return this.rental.upsertVehicleAdmin(null, body);
  }

  @Patch('rental-vehicles/:id')
  updateRentalVehicle(@Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.rental.upsertVehicleAdmin(id, body);
  }

  @Delete('rental-vehicles/:id')
  deleteRentalVehicle(@Param('id') id: string) {
    return this.rental.deleteVehicleAdmin(id);
  }

  /** Push existing Postgres uploaded_media blobs to Supabase Storage (idempotent). */
  @Post('uploads/sync-supabase')
  syncUploadsToSupabase(
    @Body() body?: { limit?: number; category?: 'parcels' | 'menu' | 'vehicles' | 'moving' | 'kyc' },
  ) {
    return this.uploads.syncPostgresMediaToSupabase({
      limit: body?.limit,
      category: body?.category,
    });
  }

  /**
   * Inter-service media read (selfie KYC gate, OCR). Avoids JWT on public GET /uploads/kyc.
   */
  @Get('uploads/:category/:filename')
  serveUpload(
    @Param('category') category: string,
    @Param('filename') filename: string,
    @Res() res: Response,
  ) {
    const allowed = new Set(['parcels', 'menu', 'vehicles', 'moving', 'kyc', 'electricity']);
    if (!allowed.has(category)) {
      throw new NotFoundException('Fichier introuvable');
    }
    return this.uploads.serveUploadedFile(
      category as 'parcels' | 'menu' | 'vehicles' | 'moving' | 'kyc' | 'electricity',
      filename,
      res,
    );
  }
}
