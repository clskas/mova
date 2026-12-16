import { Module } from '@nestjs/common';
import { ElectricityController } from './electricity.controller';
import { ElectricityInternalController } from './electricity-internal.controller';
import { ElectricityPaymentEventsService } from './electricity-payment-events.service';
import { ElectricityService } from './electricity.service';
import { ElectricityChatService } from './electricity-chat.service';
import { ElectricityVendorService } from './electricity-vendor.service';
import { EnkaVendorClient } from './enka-vendor.client';

/** Courant prépayé (Enka) : commande client, traitement par un agent, remboursement wallet. */
@Module({
  controllers: [ElectricityController, ElectricityInternalController],
  providers: [ElectricityService, ElectricityChatService, ElectricityPaymentEventsService, ElectricityVendorService, EnkaVendorClient],
  exports: [ElectricityService],
})
export class ElectricityModule {}
