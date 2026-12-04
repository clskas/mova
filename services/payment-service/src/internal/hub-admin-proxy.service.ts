import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afrisoftPayHubAdminGet, type AfriSoftHubAdminQuery } from '@mova/shared';

/** SENGA admin → payment hub back office (all apps' payments, read-only). */
@Injectable()
export class HubAdminProxyService {
  private readonly get = (key: string) => this.config.get<string>(key);

  constructor(private config: ConfigService) {}

  async fetch(what: 'summary' | 'payments', q: AfriSoftHubAdminQuery) {
    const res = await afrisoftPayHubAdminGet(this.get, what, q);
    if (!res.ok) {
      const msg = typeof res.json.message === 'string' ? res.json.message : 'Hub de paiement injoignable.';
      throw new HttpException({ message: msg }, res.status >= 400 && res.status < 600 ? res.status : HttpStatus.BAD_GATEWAY);
    }
    return res.json;
  }
}
