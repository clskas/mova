import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { InternalApiGuard } from '../common/internal-api.guard';
import { PartnerAdvanceService, type AdvanceActor } from '../payouts/partner-advance.service';

type ActorBody = { actorUserId?: string; actorName?: string };

function actorOf(body: ActorBody | undefined): AdvanceActor {
  return { userId: body?.actorUserId ?? null, name: body?.actorName ?? null };
}

/** Avances SENGA chez les partenaires — appelé par admin-service et ride-service (portail partenaire). */
@ApiTags('Internal')
@Controller('internal/partner-advances')
@UseGuards(InternalApiGuard)
export class PartnerAdvanceInternalController {
  constructor(private advances: PartnerAdvanceService) {}

  @Get()
  list() {
    return this.advances.list();
  }

  @Get(':restaurantId')
  detail(
    @Param('restaurantId') restaurantId: string,
    @Query('month') month?: string,
    @Query('take') take?: string,
  ) {
    return this.advances.detail(restaurantId, { month, take: take ? Number(take) : undefined });
  }

  @Patch(':restaurantId')
  settings(
    @Param('restaurantId') restaurantId: string,
    @Body() body: { restaurantName?: string; enabled?: boolean; lowThresholdCdf?: number; negativeLimitCdf?: number },
  ) {
    return this.advances.upsertSettings(restaurantId, body ?? {});
  }

  @Post(':restaurantId/deposit')
  deposit(
    @Param('restaurantId') restaurantId: string,
    @Body() body: ActorBody & { amountCdf: number; method?: string; note?: string; receiptUrl?: string; requestId?: string },
  ) {
    return this.advances.deposit(restaurantId, body, actorOf(body));
  }

  @Post(':restaurantId/withdraw')
  withdraw(
    @Param('restaurantId') restaurantId: string,
    @Body() body: ActorBody & { amountCdf: number; note?: string; receiptUrl?: string; requestId?: string },
  ) {
    return this.advances.withdraw(restaurantId, body, actorOf(body));
  }

  @Post(':restaurantId/adjust')
  adjust(
    @Param('restaurantId') restaurantId: string,
    @Body() body: ActorBody & { amountCdf: number; note: string; deliveryId?: string; requestId?: string },
  ) {
    return this.advances.adjust(restaurantId, body, actorOf(body));
  }

  /** Portail partenaire : « J'ai reçu » ou contestation d'un dépôt. */
  @Post(':restaurantId/entries/:entryId/respond')
  respond(
    @Param('restaurantId') restaurantId: string,
    @Param('entryId') entryId: string,
    @Body() body: { action?: 'CONFIRM' | 'DISPUTE'; note?: string },
  ) {
    return this.advances.respondToDeposit(restaurantId, entryId, {
      action: body?.action === 'DISPUTE' ? 'DISPUTE' : body?.action === 'CONFIRM' ? 'CONFIRM' : ('' as never),
      note: body?.note,
    });
  }
}
