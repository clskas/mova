import { Module } from '@nestjs/common';
import { ElectricityController } from './electricity.controller';
import { ElectricityInternalController } from './electricity-internal.controller';
import { ElectricityPaymentEventsService } from './electricity-payment-events.service';
import { ElectricityService } from './electricity.service';

/** Courant prépayé (Enka) : commande client, traitement par un agent, remboursement wallet. */
@Module({
  controllers: [ElectricityController, ElectricityInternalController],
  providers: [ElectricityService, ElectricityPaymentEventsService],
  exports: [ElectricityService],
})
export class ElectricityModule {}
