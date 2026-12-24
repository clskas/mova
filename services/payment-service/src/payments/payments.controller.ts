import { CorporateService } from '../corporate/corporate.service';
import { Body, Controller, Get, Param, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ProcessPaymentDto } from './payments.dto';
import { PaymentsService } from './payments.service';

@ApiTags('payments')
@Controller('payments')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class PaymentsController {
  constructor(private paymentsService: PaymentsService, private corporate: CorporateService) {}

  @Get('corporate/me')
  @ApiOperation({ summary: 'Mon entreprise (paiement des courses par l’entreprise)' })
  corporateMe(@Request() req: { user: { id: string } }) {
    return this.corporate.membership(req.user.id).then((m) => ({ membership: m }));
  }

  @Get('rides/unpaid')
  @ApiOperation({ summary: 'Course terminée en attente de paiement (passager)' })
  getUnpaidRide(@Request() req: { user: { id: string } }) {
    return this.paymentsService.findPassengerUnpaidRide(req.user.id);
  }

  @Get('rides/pending-cash')
  @ApiOperation({ summary: 'Course terminée — espèces en attente de confirmation (chauffeur)' })
  getDriverPendingCash(@Request() req: { user: { id: string } }) {
    return this.paymentsService.findDriverPendingCashRide(req.user.id);
  }

  @Get('rides/:rideId/status')
  @ApiOperation({ summary: 'Statut paiement course (passager — polling Mobile Money)' })
  getRidePaymentStatus(@Request() req: { user: { id: string } }, @Param('rideId') rideId: string) {
    return this.paymentsService.getPassengerRidePaymentStatus(rideId, req.user.id);
  }

  @Post('rides/:rideId')
  @ApiOperation({ summary: 'Payer une course' })
  payRide(@Request() req: { user: { id: string } }, @Param('rideId') rideId: string, @Body() dto: ProcessPaymentDto) {
    return this.paymentsService.payRide(rideId, req.user.id, dto.method, dto.phone, undefined, dto);
  }

  @Post('rides/:rideId/mobile-money/cancel-pending')
  @ApiOperation({ summary: 'Annuler un paiement Mobile Money en cours (PIN Cancel / abandon)' })
  cancelPendingMmRide(@Request() req: { user: { id: string } }, @Param('rideId') rideId: string) {
    return this.paymentsService.cancelPendingMobileMoneyRide(rideId, req.user.id);
  }

  @Post('services/:referenceType/:referenceId/mobile-money/cancel-pending')
  @ApiOperation({ summary: 'Annuler un paiement Mobile Money service en cours' })
  cancelPendingMmService(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.paymentsService.cancelPendingMobileMoneyService(referenceType, referenceId, req.user.id);
  }

  @Post('rides/:rideId/cash/confirm')
  @ApiOperation({ summary: 'Confirmer paiement espèces (chauffeur — Cash reçu)' })
  confirmCashRide(
    @Request() req: { user: { id: string } },
    @Param('rideId') rideId: string,
  ) {
    return this.paymentsService.confirmCashRide(rideId, req.user.id);
  }

  @Post('rides/:rideId/cash/dispute')
  @ApiOperation({ summary: 'Signaler espèces non reçues (chauffeur — litige)' })
  disputeCashRide(
    @Request() req: { user: { id: string } },
    @Param('rideId') rideId: string,
    @Body() body: { reason?: string },
  ) {
    return this.paymentsService.disputeCashRide(rideId, req.user.id, body?.reason);
  }

  @Post('rides/:rideId/cash/claim-paid')
  @ApiOperation({ summary: 'Passager déclare avoir remis les espèces' })
  claimCashPaidRide(
    @Request() req: { user: { id: string } },
    @Param('rideId') rideId: string,
  ) {
    return this.paymentsService.claimCashPaidRide(rideId, req.user.id);
  }

  @Post('services/:referenceType/:referenceId/cash/confirm')
  @ApiOperation({ summary: 'Confirmer paiement espèces service (chauffeur — Cash reçu)' })
  confirmCashService(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.paymentsService.confirmCashService(referenceType, referenceId, req.user.id);
  }

  @Post('services/:referenceType/:referenceId/cash/dispute')
  @ApiOperation({ summary: 'Signaler espèces non reçues (service — litige)' })
  disputeCashService(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() body: { reason?: string },
  ) {
    return this.paymentsService.disputeCashService(
      referenceType,
      referenceId,
      req.user.id,
      body?.reason,
    );
  }

  @Post('services/:referenceType/:referenceId/cash/claim-paid')
  @ApiOperation({ summary: 'Client déclare avoir remis les espèces (service)' })
  claimCashPaidService(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.paymentsService.claimCashPaidService(referenceType, referenceId, req.user.id);
  }

  @Get('services/:referenceType/:referenceId/status')
  @ApiOperation({ summary: 'Statut paiement service (passager — polling Mobile Money)' })
  getServicePaymentStatus(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.paymentsService.getPassengerServicePaymentStatus(referenceType, referenceId, req.user.id);
  }

  @Get('services/:referenceType/:referenceId/info')
  @ApiOperation({ summary: 'Aperçu paiement service (montant, PIN espèces)' })
  getServicePaymentInfo(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
  ) {
    return this.paymentsService.getServicePaymentPreview(referenceType, referenceId, req.user.id);
  }

  @Post('services/:referenceType/:referenceId')
  @ApiOperation({ summary: 'Payer un service terminé (livraison, course, déménagement, location, covoiturage)' })
  payService(
    @Request() req: { user: { id: string } },
    @Param('referenceType') referenceType: string,
    @Param('referenceId') referenceId: string,
    @Body() dto: ProcessPaymentDto,
  ) {
    return this.paymentsService.payService(referenceType, referenceId, req.user.id, dto.method, dto.phone, undefined, dto);
  }

  @Get('cash-debts/summary')
  @ApiOperation({ summary: 'Dettes espèces ouvertes (chauffeur/livreur)' })
  getCashDebtSummary(@Request() req: { user: { id: string } }) {
    return this.paymentsService.getDriverCashDebtSummary(req.user.id);
  }

  @Post('cash-debts/settle')
  @ApiOperation({ summary: 'Régler les dettes espèces depuis le portefeuille' })
  settleCashDebts(@Request() req: { user: { id: string } }) {
    return this.paymentsService.settleDriverCashDebtFromWallet(req.user.id);
  }

  @Post('cash-debts/cash-request')
  @ApiOperation({ summary: 'Générer un code/QR pour payer la dette espèces au guichet SENGA' })
  createCashDebtCashRequest(@Request() req: { user: { id: string } }) {
    return this.paymentsService.createCashDebtCashRequest(req.user.id);
  }

  @Get('cash-debts/cash-request')
  @ApiOperation({ summary: 'Demande de paiement espèces en cours (chauffeur)' })
  getCashDebtCashRequest(@Request() req: { user: { id: string } }) {
    return this.paymentsService.getActiveCashDebtCashRequest(req.user.id);
  }

  @Get('cash-debts/cash-request/:requestId/status')
  @ApiOperation({ summary: 'Statut d\'une demande de paiement espèces' })
  getCashDebtCashRequestStatus(
    @Request() req: { user: { id: string } },
    @Param('requestId') requestId: string,
  ) {
    return this.paymentsService.getCashDebtCashRequestStatus(req.user.id, requestId);
  }
}
