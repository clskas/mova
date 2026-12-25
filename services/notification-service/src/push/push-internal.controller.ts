import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { InternalApiGuard } from '../common/internal-api.guard';
import { PushTokensService } from './push-tokens.service';
import { WebPushService } from './web-push.service';

/** Device flavor of the Enka agents (admin console). Never accepted on the public route. */
export const ENKA_AGENT_FLAVOR = 'enka_agent';

/** admin-service only: it checks the staff permission before calling. */
@ApiTags('internal-push')
@Controller('internal/push/enka-agent')
@UseGuards(InternalApiGuard)
export class PushInternalController {
  constructor(
    private pushTokens: PushTokensService,
    private webPush: WebPushService,
  ) {}

  @Post('register')
  @HttpCode(200)
  async register(@Body() body: { userId?: string; token?: string }) {
    const userId = String(body?.userId ?? '');
    const token = String(body?.token ?? '');
    if (!userId || !WebPushService.isSubscription(token)) return { registered: false };
    await this.pushTokens.register(userId, token, 'web', ENKA_AGENT_FLAVOR);
    return { registered: this.webPush.isConfigured() };
  }

  @Post('unregister')
  @HttpCode(200)
  async unregister(@Body() body: { userId?: string; token?: string }) {
    await this.pushTokens.removeUserToken(String(body?.userId ?? ''), String(body?.token ?? ''));
    return { registered: false };
  }

  /** « Tester » button of the agent page. */
  @Post('test')
  @HttpCode(200)
  async test(@Body() body: { userId?: string }) {
    const sent = await this.webPush.sendToUsers([String(body?.userId ?? '')], ENKA_AGENT_FLAVOR, {
      title: 'Alerte de test',
      body: 'Les notifications de commandes de courant fonctionnent sur cet appareil.',
      tag: 'senga-courant-test',
      url: '/courant-enka',
    });
    return { sent };
  }
}
