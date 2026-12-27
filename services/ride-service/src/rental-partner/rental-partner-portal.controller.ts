import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Request, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PartnerPromoDto } from '../promo/partner-promo.dto';
import { PartnerPromoService } from '../promo/partner-promo.service';
import { PartnerBillingService } from '../billing/partner-billing.service';
import { CreatePartnerVehicleDto, PartnerBookingActionDto, PartnerLogisticsDto, UploadPartnerVehiclePhotoDto, UpdateRentalBusinessDto, UpdateRentalUsdRateDto } from './rental-partner-portal.dto';
import { RentalPartnerPortalService } from './rental-partner-portal.service';
import { RentalPartnerRoleGuard } from './rental-partner-role.guard';
import { PartnerKycService } from '../partner-kyc/partner-kyc.service';

@ApiTags('rental-partner')
@Controller('rental-partner')
@UseGuards(JwtAuthGuard, RentalPartnerRoleGuard)
@ApiBearerAuth()
export class RentalPartnerPortalController {
  constructor(
    private portal: RentalPartnerPortalService,
    private partnerPromo: PartnerPromoService,
    private partnerBilling: PartnerBillingService,
    private partnerKyc: PartnerKycService,
  ) {}

  @Get('profile')
  @ApiOperation({ summary: 'Profil partenaire location' })
  profile(@Request() req: { user: { id: string } }) {
    return this.portal.getProfile(req.user.id);
  }

  @Patch('profile')
  @ApiOperation({ summary: 'Mettre à jour la fiche activité (nom, ville, adresse, GPS)' })
  updateProfile(@Request() req: { user: { id: string } }, @Body() dto: UpdateRentalBusinessDto) {
    return this.portal.updateBusiness(req.user.id, dto);
  }

  @Patch('location')
  @ApiOperation({ summary: 'Alias — mettre à jour la fiche activité de location' })
  updateLocation(@Request() req: { user: { id: string } }, @Body() dto: UpdateRentalBusinessDto) {
    return this.portal.updateBusiness(req.user.id, dto);
  }

  @Patch('usd-rate')
  @ApiOperation({ summary: 'Taux du dollar du loueur (null = taux SENGA)' })
  usdRate(@Request() req: { user: { id: string } }, @Body() dto: UpdateRentalUsdRateDto) {
    return this.portal.setUsdRate(req.user.id, dto.rateCdfPerUsd);
  }

  @Get('kyc')
  @ApiOperation({ summary: 'Dossier de validation loueur' })
  kyc(@Request() req: { user: { id: string } }) {
    return this.partnerKyc.getRentalDossier(req.user.id);
  }

  @Patch('kyc')
  @ApiOperation({ summary: 'Type de partenaire et informations société / payout' })
  kycProfile(
    @Request() req: { user: { id: string } },
    @Body()
    body: {
      partnerType?: 'COMPANY' | 'INDIVIDUAL';
      nif?: string;
      rccm?: string;
      payoutProvider?: string;
      payoutPhone?: string;
    },
  ) {
    return this.partnerKyc.updateRentalProfile(req.user.id, body);
  }

  @Post('kyc/document')
  @ApiOperation({ summary: 'Téléverser un justificatif du dossier loueur' })
  kycDocument(
    @Request() req: { user: { id: string } },
    @Body() body: { type: string; imageBase64: string; mimeType?: string },
  ) {
    return this.partnerKyc.uploadDocument(
      req.user.id,
      'RENTAL_PARTNER',
      body.type,
      body.imageBase64,
      body.mimeType,
    );
  }

  @Post('kyc/activation-pin')
  @ApiOperation({ summary: "Confirmer le PIN d'activation après validation du dossier" })
  kycActivationPin(@Request() req: { user: { id: string } }, @Body() body: { pin?: string }) {
    return this.partnerKyc.verifyActivationPin(req.user.id, 'RENTAL_PARTNER', body.pin ?? '');
  }

  @Get('dashboard')
  @ApiOperation({ summary: 'Tableau de bord partenaire location' })
  dashboard(@Request() req: { user: { id: string } }) {
    return this.portal.getDashboard(req.user.id);
  }

  @Get('analytics')
  @ApiOperation({ summary: 'Analytics période location' })
  analytics(
    @Request() req: { user: { id: string } },
    @Query('days') days?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.portal.getAnalytics(req.user.id, {
      days: days ? Number(days) : undefined,
      from,
      to,
    });
  }

  @Get('inbox')
  @ApiOperation({ summary: 'À traiter — inbox loueur' })
  inbox(@Request() req: { user: { id: string } }) {
    return this.portal.getInbox(req.user.id);
  }

  @Get('calendar')
  @ApiOperation({ summary: 'Calendrier disponibilités' })
  calendar(
    @Request() req: { user: { id: string } },
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.portal.getCalendar(req.user.id, { from, to });
  }

  @Post('calendar/blocks')
  @ApiOperation({ summary: 'Bloquer un véhicule (maintenance)' })
  createBlock(
    @Request() req: { user: { id: string } },
    @Body() body: { vehicleId: string; startDate: string; endDate: string; reason?: string },
  ) {
    return this.portal.createVehicleBlock(req.user.id, body);
  }

  @Delete('calendar/blocks/:id')
  @ApiOperation({ summary: 'Supprimer un blocage' })
  deleteBlock(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.portal.deleteVehicleBlock(req.user.id, id);
  }

  @Get('quality')
  @ApiOperation({ summary: 'SLA / qualité loueur' })
  quality(
    @Request() req: { user: { id: string } },
    @Query('days') days?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.portal.getQualitySla(req.user.id, {
      days: days ? Number(days) : undefined,
      from,
      to,
    });
  }

  @Get('vehicles')
  @ApiOperation({ summary: 'Mes véhicules soumis' })
  vehicles(
    @Request() req: { user: { id: string } },
    @Query('q') q?: string,
    @Query('status') status?: string,
    @Query('city') city?: string,
  ) {
    return this.portal.listVehicles(req.user.id, { q, status, city });
  }

  @Post('vehicles')
  @ApiOperation({ summary: 'Soumettre un véhicule (validation admin requise)' })
  create(@Request() req: { user: { id: string } }, @Body() dto: CreatePartnerVehicleDto) {
    return this.portal.createVehicle(req.user.id, dto);
  }

  @Patch('vehicles/:id')
  @ApiOperation({ summary: 'Modifier un véhicule en attente' })
  update(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: Partial<CreatePartnerVehicleDto>,
  ) {
    return this.portal.updateVehicle(req.user.id, id, dto);
  }

  @Get('vehicles/:id')
  @ApiOperation({ summary: 'Détail véhicule partenaire' })
  getVehicle(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.portal.getVehicle(req.user.id, id);
  }

  @Delete('vehicles/:id')
  @ApiOperation({ summary: 'Retirer un véhicule du catalogue' })
  deleteVehicle(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.portal.deleteVehicle(req.user.id, id);
  }

  @Post('vehicles/describe')
  @ApiOperation({ summary: 'Rédiger l’annonce d’un véhicule à partir de ses infos et photos (IA), à relire' })
  describe(@Request() req: { user: { id: string } }, @Body() dto: Partial<CreatePartnerVehicleDto>) {
    return this.portal.describeVehicle(req.user.id, dto);
  }

  @Post('vehicle-photo')
  @ApiOperation({ summary: 'Téléverser photo véhicule (base64)' })
  photo(@Request() req: { user: { id: string } }, @Body() dto: UploadPartnerVehiclePhotoDto) {
    return this.portal.uploadVehiclePhoto(req.user.id, dto.imageBase64, dto.mimeType);
  }

  @Get('bookings')
  @ApiOperation({ summary: 'Réservations sur mes véhicules' })
  bookings(
    @Request() req: { user: { id: string } },
    @Query('status') status?: string,
    @Query('vehicleId') vehicleId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.portal.listBookings(req.user.id, {
      status,
      vehicleId,
      from,
      to,
      q,
      skip: skip != null ? Number(skip) : undefined,
      take: take != null ? Number(take) : undefined,
    });
  }

  @Get('earnings')
  @ApiOperation({ summary: 'Solde et revenus location crédités' })
  earnings(@Request() req: { user: { id: string } }) {
    return this.portal.getEarnings(req.user.id);
  }

  @Get('earnings/report')
  @ApiOperation({ summary: 'Rapport financier filtré (JSON)' })
  earningsReport(
    @Request() req: { user: { id: string } },
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    return this.portal.getEarningsReport(req.user.id, {
      from,
      to,
      q,
      skip: skip != null ? Number(skip) : undefined,
      take: take != null ? Number(take) : undefined,
    });
  }

  @Get('earnings/report/csv')
  @ApiOperation({ summary: 'Rapport financier (CSV)' })
  @ApiProduces('text/csv')
  async earningsReportCsv(
    @Request() req: { user: { id: string } },
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
  ) {
    const csv = await this.portal.getEarningsReportCsv(req.user.id, { from, to, q });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mova-location-rapport.csv"');
    res.send(csv);
  }

  @Get('earnings/report/pdf')
  @ApiOperation({ summary: 'Rapport financier (PDF)' })
  @ApiProduces('application/pdf')
  async earningsReportPdf(
    @Request() req: { user: { id: string } },
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
  ) {
    const { buffer, filename } = await this.portal.getEarningsReportPdf(req.user.id, { from, to, q });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(buffer);
  }

  @Get('bookings/:id')
  @ApiOperation({ summary: 'Détail réservation' })
  booking(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.portal.getBooking(req.user.id, id);
  }

  @Patch('bookings/:id')
  @ApiOperation({ summary: 'Confirmer ou refuser une réservation' })
  updateBooking(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: PartnerBookingActionDto,
  ) {
    return this.portal.updateBookingStatus(req.user.id, id, dto.action);
  }

  @Patch('bookings/:id/logistics')
  @ApiOperation({ summary: 'Définir la logistique propriétaire (chauffeur ou remise sur place)' })
  updateLogistics(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: PartnerLogisticsDto,
  ) {
    return this.portal.updateLogistics(req.user.id, id, dto);
  }

  @Post('bookings/:id/cash/confirm')
  @ApiOperation({ summary: 'Confirmer paiement espèces (Cash reçu)' })
  confirmCash(
    @Request() req: { user: { id: string }; headers: { authorization?: string } },
    @Param('id') id: string,
  ) {
    return this.portal.confirmCashPayment(req.user.id, id);
  }

  @Post('bookings/:id/check-in')
  @ApiOperation({ summary: 'Check-in location (photos, km, signature)' })
  checkIn(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() body: { km?: number; photos?: string[]; signature?: string; holdDeposit?: boolean },
  ) {
    return this.portal.checkInBooking(req.user.id, id, body ?? {});
  }

  @Post('bookings/:id/check-out')
  @ApiOperation({ summary: 'Check-out location' })
  checkOut(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() body: { km?: number; photos?: string[]; signature?: string; pin?: string },
  ) {
    return this.portal.checkOutBooking(req.user.id, id, body ?? {});
  }

  @Patch('bookings/:id/deposit')
  @ApiOperation({ summary: 'Mettre à jour le statut de caution' })
  deposit(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() body: { status: 'NONE' | 'HELD' | 'RELEASED' | 'PARTIAL' | 'DISPUTED'; note?: string; heldCdf?: number },
  ) {
    return this.portal.updateDeposit(req.user.id, id, body);
  }

  @Post('bookings/:id/request-mova-driver')
  @ApiOperation({ summary: 'Demander un chauffeur MOVA' })
  requestMova(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.portal.requestMovaDriver(req.user.id, id);
  }

  @Get('promos')
  @ApiOperation({ summary: 'Codes promo du loueur' })
  listPromos(@Request() req: { user: { id: string } }) {
    return this.partnerPromo.listRentalPromos(req.user.id);
  }

  @Post('promos')
  @ApiOperation({ summary: 'Créer un code promo location' })
  createPromo(@Request() req: { user: { id: string } }, @Body() dto: PartnerPromoDto) {
    return this.partnerPromo.createRentalPromo(req.user.id, dto);
  }

  @Patch('promos/:id')
  @ApiOperation({ summary: 'Modifier un code promo location' })
  updatePromo(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Body() dto: Partial<PartnerPromoDto>,
  ) {
    return this.partnerPromo.updateRentalPromo(req.user.id, id, dto);
  }

  @Get('bookings/:id/receipt')
  @ApiOperation({ summary: 'Reçu partenaire réservation (JSON)' })
  bookingReceipt(@Request() req: { user: { id: string } }, @Param('id') id: string) {
    return this.partnerBilling.buildRentalPartnerReceipt(req.user.id, id);
  }

  @Get('bookings/:id/receipt/pdf')
  @ApiOperation({ summary: 'Reçu partenaire réservation (PDF)' })
  @ApiProduces('application/pdf')
  async bookingReceiptPdf(
    @Request() req: { user: { id: string } },
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.partnerBilling.getRentalPdf(req.user.id, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.send(buffer);
  }
}
