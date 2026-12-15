import { Module } from '@nestjs/common';
import { MoneyControlService } from './money-control.service';
import { MoneyControlScheduler } from './money-control.scheduler';
import { PartnerAdvanceService } from '../payouts/partner-advance.service';

@Module({
  providers: [MoneyControlService, MoneyControlScheduler, PartnerAdvanceService],
  exports: [MoneyControlService],
})
export class MoneyControlModule {}
