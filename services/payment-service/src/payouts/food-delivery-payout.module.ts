import { Module } from '@nestjs/common';
import { WalletModule } from '../wallet/wallet.module';
import { DriverPayoutModule } from './driver-payout.module';
import { DriverDebtLedgerModule } from '../ledger/driver-debt-ledger.module';
import { FoodDeliveryPayoutService } from './food-delivery-payout.service';
import { PartnerAdvanceService } from './partner-advance.service';

@Module({
  imports: [WalletModule, DriverPayoutModule, DriverDebtLedgerModule],
  providers: [FoodDeliveryPayoutService, PartnerAdvanceService],
  exports: [FoodDeliveryPayoutService, PartnerAdvanceService],
})
export class FoodDeliveryPayoutModule {}
