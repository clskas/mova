import { Module } from '@nestjs/common';
import { HubAppsRegistry } from './hub-apps.registry';
import { HubHmacGuard } from './hub-hmac.guard';
import { HubPaymentsController } from './hub-payments.controller';
import { HubPaymentsService } from './hub-payments.service';
import { HubAdminService } from './hub-admin.service';
import { HubDashboardController } from './hub-dashboard.controller';

@Module({
  controllers: [HubPaymentsController, HubDashboardController],
  providers: [HubAppsRegistry, HubHmacGuard, HubPaymentsService, HubAdminService],
  exports: [HubAppsRegistry, HubPaymentsService],
})
export class HubModule {}
