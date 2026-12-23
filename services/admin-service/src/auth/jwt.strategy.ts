import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { assertActiveUserStatus, isAdminPanelRole, isJwtDenied, MovaJwtPayload, RedisService, resolveJwtSecret } from '@mova/shared';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    @Optional() private readonly redis?: RedisService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: resolveJwtSecret(config.get('JWT_SECRET')),
    });
  }

  async validate(payload: MovaJwtPayload) {
    if (await isJwtDenied(this.redis, payload)) {
      throw new UnauthorizedException('Session révoquée');
    }
    try {
      assertActiveUserStatus(payload.status);
    } catch {
      throw new UnauthorizedException('Compte suspendu');
    }
    if (!isAdminPanelRole(payload.role)) {
      throw new UnauthorizedException('Accès réservé au panneau admin SENGA');
    }
    // Signed in without the second code (old session, or token taken from the passenger app).
    if (payload.mfa !== true) {
      throw new UnauthorizedException('Reconnectez-vous : la double vérification est obligatoire.');
    }
    return { id: payload.sub, role: payload.role, status: payload.status, managedCity: payload.managedCity, permissions: payload.permissions };
  }
}
