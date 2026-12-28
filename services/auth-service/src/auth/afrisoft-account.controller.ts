import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  RawBodyRequest,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { MovaHttpException } from '@mova/shared';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Request, Response } from 'express';
import { UsersService } from '../users/users.service';
import { AfrisoftAccountService, AfrisoftApp, isAfrisoftApp } from './afrisoft-account.service';

const TOLERANCE_SECONDS = 300;

class AfrisoftLoginDto {
  @IsString() @MinLength(1) @MaxLength(1024) code!: string;
  @IsString() @MinLength(43) @MaxLength(128) codeVerifier!: string;
  @IsIn(['client', 'pro']) app!: AfrisoftApp;
}

class AfrisoftLinkDto {
  @IsString() @MaxLength(4096) ticket!: string;
  @IsOptional() @IsBoolean() consent?: boolean;
}

@ApiTags('auth')
@Controller('auth/afrisoft')
export class AfrisoftAccountController {
  private readonly logger = new Logger('CompteAfriSoft');

  constructor(
    private readonly afrisoft: AfrisoftAccountService,
    private readonly users: UsersService,
    private readonly config: ConfigService,
  ) {}

  @Get('config/:app')
  @ApiOperation({ summary: 'Compte AfriSoft : réglages pour l’application (ou éteint)' })
  appConfig(@Param('app') app: string) {
    return this.afrisoft.appConfig(app);
  }

  @Get('retour/:app')
  @ApiOperation({ summary: 'Compte AfriSoft : retour de la page de connexion vers l’application' })
  callback(@Param('app') app: string, @Query() query: Record<string, unknown>, @Res() res: Response) {
    if (!isAfrisoftApp(app)) throw new NotFoundException();
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.redirect(302, this.afrisoft.appLink(app, query));
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Compte AfriSoft : connexion' })
  login(@Body() dto: AfrisoftLoginDto) {
    return this.afrisoft.login(dto);
  }

  @Post('lier')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Compte AfriSoft : relier un compte SENGA existant' })
  link(@Body() dto: AfrisoftLinkDto, @Headers('authorization') authorization?: string) {
    return this.afrisoft.link({
      ticket: dto.ticket,
      consent: dto.consent === true,
      accessToken: authorization?.replace(/^Bearer\s+/i, ''),
    });
  }

  /**
   * Requests from « Mon compte » (Compte AfriSoft). « verifier »: may this person leave?
   * « supprimer »: 7 days later, checked again, then erased. May come several times.
   * Expected answers: 200 { resultat: "ok" } or 409 { raison }. Anything else counts as an outage.
   */
  @Post('suppression')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Compte AfriSoft : demande de suppression signée' })
  async deletion(
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-afrisoft-timestamp') timestamp = '',
    @Headers('x-afrisoft-signature') signature = '',
  ) {
    const reply = (status: number, content: object) => {
      res.status(status);
      return content;
    };
    if (!this.isSigned(req, timestamp, signature)) return reply(401, { resultat: 'refuse' });
    const { sub, action } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof sub !== 'string' || !sub || (action !== 'verifier' && action !== 'supprimer')) {
      return reply(400, { resultat: 'illisible' });
    }
    try {
      await this.users.leaveAfrisoft(sub, action === 'supprimer');
      return { resultat: 'ok' };
    } catch (err) {
      if (err instanceof MovaHttpException && err.getStatus() === HttpStatus.CONFLICT) {
        const raison = err.message.charAt(0).toLowerCase() + err.message.slice(1);
        return reply(409, { resultat: 'refus', raison: raison.slice(0, 200) });
      }
      this.logger.error(`deletion: ${err instanceof Error ? err.message : String(err)}`);
      return reply(503, { resultat: 'panne' });
    }
  }

  private isSigned(req: RawBodyRequest<Request>, timestamp: string, signature: string): boolean {
    const key = (this.config.get<string>('COMPTE_AFRISOFT_SUPPRESSION_CLE') ?? '').trim();
    if (!key || !req.rawBody || !/^\d{10}$/.test(timestamp)) return false;
    if (Math.abs(Date.now() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
    const path = req.originalUrl.split('?')[0];
    const expected = createHmac('sha256', key).update(`${timestamp}.POST.${path}.`).update(req.rawBody).digest();
    const received = Buffer.from(signature, 'hex');
    return received.length === expected.length && timingSafeEqual(received, expected);
  }
}
