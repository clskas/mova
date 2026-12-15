import { Module } from '@nestjs/common';
import { InternalController } from './internal.controller';
import { TestCleanupService } from './test-cleanup.service';
import { PaymentInfoService } from './payment-info.service';
import { RidesModule } from '../rides/rides.module';
import { DeliveriesModule } from '../deliveries/deliveries.module';
import { ErrandsModule } from '../errands/errands.module';
import { ElectricityModule } from '../electricity/electricity.module';
import { GeoModule } from '../geo/geo.module';
import { CarpoolModule } from '../carpool/carpool.module';
import { MovingModule } from '../moving/moving.module';
import { RentalModule } from '../rental/rental.module';
import { PrismaModule } from '../prisma/prisma.module';
import { TrackingModule } from '../tracking/tracking.module';
import { PublicitesModule } from '../publicites/publicites.module';
import { PartnerKycModule } from '../partner-kyc/partner-kyc.module';
import { CompanyContactsModule } from '../company-contacts/company-contacts.module';
import { LegalDocumentsModule } from '../legal-documents/legal-documents.module';
import { UploadsModule } from '../uploads/uploads.module';

@Module({
  imports: [
    PrismaModule,
    RidesModule,
    DeliveriesModule,
    ErrandsModule,
    ElectricityModule,
    GeoModule,
    CarpoolModule,
    MovingModule,
    RentalModule,
    TrackingModule,
    PublicitesModule,
    PartnerKycModule,
    CompanyContactsModule,
    LegalDocumentsModule,
    UploadsModule,
  ],
  controllers: [InternalController],
  providers: [PaymentInfoService, TestCleanupService],
  exports: [PaymentInfoService],
})
export class InternalModule {}
