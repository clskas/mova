import { CorporateModule } from '../corporate/corporate.module';
import { Module } from '@nestjs/common';
import { InternalController } from './internal.controller';
import { SerdiPayUsdTestService } from './serdipay-usd-test.service';
import { HubAdminProxyService } from './hub-admin-proxy.service';
import { WalletModule } from '../wallet/wallet.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { DriverPayoutModule } from '../payouts/driver-payout.module';
import { PaymentsModule } from '../payments/payments.module';
import { DriverDebtLedgerModule } from '../ledger/driver-debt-ledger.module';
import { RentalPayoutModule } from '../payouts/rental-payout.module';
import { MoneyControlModule } from '../controls/money-control.module';
import { PartnerAdvanceInternalController } from './partner-advance.internal.controller';
import { PartnerAdvanceService } from '../payouts/partner-advance.service';

@Module({
  imports: [CorporateModule, WalletModule, SubscriptionsModule, DriverPayoutModule, PaymentsModule, DriverDebtLedgerModule, RentalPayoutModule, MoneyControlModule],
  controllers: [InternalController, PartnerAdvanceInternalController],
  providers: [SerdiPayUsdTestService, HubAdminProxyService, PartnerAdvanceService],
})
export class InternalModule {}
