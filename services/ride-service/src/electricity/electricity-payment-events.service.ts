import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { MOVA_EVENTS, PaymentCompletedPayload, RedisService } from '@mova/shared';
import { ElectricityService } from './electricity.service';

/** payment.completed (Wallet ou callback Mobile Money) → la commande passe « payée ». */
@Injectable()
export class ElectricityPaymentEventsService implements OnModuleInit {
  private readonly logger = new Logger(ElectricityPaymentEventsService.name);

  constructor(
    private redis: RedisService,
    private electricity: ElectricityService,
  ) {}

  onModuleInit() {
    this.redis.sub.subscribe(MOVA_EVENTS.PAYMENT_COMPLETED, (err) => {
      if (err) this.logger.warn(`Redis subscribe unavailable: ${err.message}`);
    });
    this.redis.sub.on('message', (channel, message) => {
      if (channel !== MOVA_EVENTS.PAYMENT_COMPLETED) return;
      try {
        const payload = JSON.parse(message) as PaymentCompletedPayload;
        if ((payload.referenceType ?? '').toUpperCase() !== 'ELECTRICITY' || !payload.referenceId) return;
        void this.electricity.onPaymentCompleted(payload.referenceId).catch((e) => {
          this.logger.warn(`electricity payment ${payload.referenceId}: ${(e as Error).message}`);
        });
      } catch (e) {
        this.logger.warn('Electricity payment handler error', e);
      }
    });
  }
}
