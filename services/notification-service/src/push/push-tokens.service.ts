import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Browser subscriptions are stored as JSON: they go through Web Push, never through FCM. */
const isFcmToken = (token: string) => !token.startsWith('{');

@Injectable()
export class PushTokensService {
  constructor(private prisma: PrismaService) {}

  async register(userId: string, token: string, platform?: string, appFlavor = 'driver', language?: string, callRing = false) {
    const lang = ['fr', 'en', 'sw', 'ln'].includes(language ?? '') ? language : undefined;
    return this.prisma.pushDevice.upsert({
      where: { token },
      create: { userId, token, platform, appFlavor, callRing, ...(lang ? { language: lang } : {}) },
      update: { userId, platform, appFlavor, callRing, ...(lang ? { language: lang } : {}), updatedAt: new Date() },
    });
  }

  /** Language of each device that does not run the app in French (token → 'en' | 'sw' | 'ln'). */
  async nonFrenchTokens(tokens: string[]): Promise<Map<string, string>> {
    if (tokens.length === 0) return new Map();
    const rows = await this.prisma.pushDevice.findMany({
      where: { token: { in: tokens }, language: { not: 'fr' } },
      select: { token: true, language: true },
    });
    return new Map(rows.map((r) => [r.token, r.language]));
  }

  async tokensForUsers(
    userIds: string[],
    appFlavor = 'driver',
    platform?: string,
  ): Promise<string[]> {
    if (userIds.length === 0) return [];
    const platformFilter =
      platform?.toLowerCase() === 'ios'
        ? { platform: { in: ['ios', 'iOS', 'IOS'] } }
        : platform?.toLowerCase() === 'android'
          ? { platform: { in: ['android', 'Android', 'ANDROID'] } }
          : platform
            ? { platform }
            : {};
    const rows = await this.prisma.pushDevice.findMany({
      where: {
        userId: { in: userIds },
        appFlavor,
        ...platformFilter,
      },
      select: { token: true },
    });
    return rows.map((r) => r.token);
  }

  /**
   * Devices whose app rings by itself on a call push. App versions before 1.0.96 do not:
   * they keep the plain chat push.
   */
  async callRingTokens(userId: string, appFlavor: string): Promise<{ token: string; platform: string | null }[]> {
    return this.prisma.pushDevice.findMany({
      where: { userId, appFlavor, callRing: true },
      select: { token: true, platform: true },
    });
  }

  /** Every device of these users that does not ring by itself on a call push. */
  async tokensWithoutCallRing(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.prisma.pushDevice.findMany({
      where: { userId: { in: userIds }, callRing: false },
      select: { token: true },
    });
    return [...new Set(rows.map((r) => r.token))].filter(isFcmToken);
  }

  /** User IDs among [userIds] that have at least one FCM token for [appFlavor]. */
  async userIdsWithTokens(userIds: string[], appFlavor = 'driver'): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.prisma.pushDevice.findMany({
      where: { userId: { in: userIds }, appFlavor },
      select: { userId: true },
      distinct: ['userId'],
    });
    return rows.map((r) => r.userId);
  }

  /** Tous les tokens FCM d’un utilisateur (passenger + driver) — requis pour SOS. */
  async tokensForUsersAnyFlavor(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.prisma.pushDevice.findMany({
      where: { userId: { in: userIds } },
      select: { token: true },
    });
    return [...new Set(rows.map((r) => r.token))].filter(isFcmToken);
  }

  /** Users having at least one device of this flavor. */
  async userIdsOfFlavor(appFlavor: string): Promise<string[]> {
    const rows = await this.prisma.pushDevice.findMany({
      where: { appFlavor },
      select: { userId: true },
      distinct: ['userId'],
      take: 200,
    });
    return rows.map((r) => r.userId);
  }

  async removeUserToken(userId: string, token: string) {
    return this.prisma.pushDevice.deleteMany({ where: { userId, token } });
  }

  async removeToken(token: string) {
    return this.prisma.pushDevice.deleteMany({ where: { token } });
  }
}
