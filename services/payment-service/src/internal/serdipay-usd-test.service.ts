import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  MovaErrorCode,
  MovaHttpException,
  afrisoftHubReference,
  afrisoftPayHubGetStatus,
  afrisoftPayHubInitiate,
  isAfrisoftPayHubClientConfigured,
  type MobileMoneyOperator,
} from '@mova/shared';

const OPERATORS: MobileMoneyOperator[] = ['MPESA', 'AIRTEL_MONEY', 'ORANGE_MONEY'];
/** A test, not a sale: keep it small. */
export const USD_TEST_MAX_USD = 5;
/** Real treasury withdrawal in dollars (super admin): 1 $ to this ceiling per operation. */
export const USD_WITHDRAW_MAX_USD = 5000;

/**
 * Super admin test (2026-12-01): one real Mobile Money collection in US dollars through the
 * AfriSoft Pay hub, to confirm SerdiPay accepts USD on our merchant account. It moves no
 * SENGA wallet: the hub confirmation finds no top-up (or payout) for this reference and moves
 * nothing. A PAYOUT test sends dollars from the merchant USD balance to the phone.
 * The dollars land on the merchant USD balance (SerdiPay dashboard).
 */
@Injectable()
export class SerdiPayUsdTestService {
  private readonly logger = new Logger(SerdiPayUsdTestService.name);
  private readonly get = (key: string) => this.config.get<string>(key);

  constructor(private config: ConfigService) {}

  async start(input: { phone: string; provider: string; amountUsd: number; direction?: string }) {
    // COLLECT = phone pays the merchant; PAYOUT = merchant USD balance pays the phone.
    const payout = (input.direction ?? '').toUpperCase() === 'PAYOUT';
    const provider = input.provider.trim().toUpperCase() as MobileMoneyOperator;
    if (!OPERATORS.includes(provider)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Opérateur inconnu.');
    }
    const amountUsd = Math.round(Number(input.amountUsd));
    if (!Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > USD_TEST_MAX_USD) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        `Test en dollars : montant entier entre 1 et ${USD_TEST_MAX_USD} $.`,
      );
    }
    if (!isAfrisoftPayHubClientConfigured(this.get)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Hub de paiement AfriSoft non configuré.',
      );
    }
    const reference = afrisoftHubReference('senga', payout ? 'usdtestout' : 'usdtest');
    const result = await afrisoftPayHubInitiate(this.get, {
      kind: payout ? 'B2C' : 'C2B',
      amountCdf: amountUsd,
      currency: 'USD',
      phone: input.phone,
      operator: provider,
      reference,
      purpose: payout ? 'usd_test_payout' : 'usd_test',
    });
    this.logger.log(
      `USD test ${payout ? 'payout' : 'collect'} ${reference} ${amountUsd} USD ${provider}: ${result.success ? 'sent' : 'refused'}`,
    );
    return {
      success: result.success,
      direction: payout ? 'PAYOUT' : 'COLLECT',
      reference,
      amountUsd,
      status: result.status ?? (result.success ? 'PENDING' : 'FAILED'),
      message: result.message,
    };
  }

  /**
   * Super admin: real withdrawal of dollars from the merchant USD balance at SerdiPay (the
   * operator's USD account) to a company Mobile Money number. The dollars collected (Enka orders
   * paid in $) live only on that balance: no SENGA wallet moves and the FC treasury is unchanged.
   */
  async withdrawTreasury(input: { phone: string; provider: string; amountUsd: number }) {
    const provider = input.provider.trim().toUpperCase() as MobileMoneyOperator;
    if (!OPERATORS.includes(provider)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Opérateur inconnu.');
    }
    const amountUsd = Math.round(Number(input.amountUsd) * 100) / 100;
    if (!Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > USD_WITHDRAW_MAX_USD) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.BAD_REQUEST,
        `Retrait en dollars : entre 1 et ${USD_WITHDRAW_MAX_USD} $ (centimes acceptés).`,
      );
    }
    if (!String(input.phone ?? '').trim()) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Indiquez le numéro qui reçoit.');
    }
    if (!isAfrisoftPayHubClientConfigured(this.get)) {
      throw new MovaHttpException(
        MovaErrorCode.VALIDATION_ERROR,
        HttpStatus.SERVICE_UNAVAILABLE,
        'Hub de paiement AfriSoft non configuré.',
      );
    }
    const reference = afrisoftHubReference('senga', 'usdwithdraw');
    const result = await afrisoftPayHubInitiate(this.get, {
      kind: 'B2C',
      amountCdf: amountUsd,
      currency: 'USD',
      phone: input.phone,
      operator: provider,
      reference,
      purpose: 'treasury_usd_withdraw',
    });
    this.logger.log(`Treasury USD withdraw ${reference} ${amountUsd} USD ${provider}: ${result.success ? 'sent' : 'refused'}`);
    return {
      success: result.success,
      direction: 'PAYOUT',
      reference,
      amountUsd,
      status: result.status ?? (result.success ? 'PENDING' : 'FAILED'),
      message: result.message,
    };
  }

  async status(reference: string) {
    const ref = reference.trim();
    if (!/^senga_usd(test(out)?|withdraw)_/.test(ref)) {
      throw new MovaHttpException(MovaErrorCode.VALIDATION_ERROR, HttpStatus.BAD_REQUEST, 'Référence de test invalide.');
    }
    const result = await afrisoftPayHubGetStatus(this.get, { reference: ref });
    return { success: result.success, reference: ref, status: result.status ?? null, message: result.message };
  }
}
