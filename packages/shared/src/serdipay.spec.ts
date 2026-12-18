import {
  extractSerdiPayPaymentPrompt,
  mapSerdiPayPaymentFailure,
  mapSerdiPayTokenFailure,
  SERDIPAY_B2C_CHANNEL_DISABLED_FR,
  SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR,
  SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR,
  SERDIPAY_C2B_CHANNEL_DISABLED_FR,
  AFRISOFT_HUB_HMAC_FR,
  SERDIPAY_CHANNEL_DISABLED_GENERIC_FR,
  SERDIPAY_MERCHANT_UNAUTHENTICATED_FR,
  SERDIPAY_MIN_AMOUNT_CDF,
  __resetSerdiPayTokenCache,
  isSerdiPayAuthConfigured,
  isSerdiPayChannelDisabledError,
  isSerdiPayMerchantFloatLowError,
  isSerdiPayPaymentConfigured,
  isSerdiPaySmsConfigured,
  isSerdiPayUnauthenticatedError,
  serdiPayDisburseMobileMoney,
  serdiPayGetAccessToken,
  serdiPayInitiateMobileMoney,
  serdiPayNormalizePhone,
  serdiPayNormalizeSmsPhone,
  serdiPaySanitizeSmsText,
  serdiPaySendSms,
  serdiPayTelecomCode,
  useSerdiPayMobileMoney,
} from './serdipay';

describe('serdipay Public API', () => {
  const env: Record<string, string> = {};
  const get = (k: string) => env[k];

  beforeEach(() => {
    for (const k of Object.keys(env)) delete env[k];
    __resetSerdiPayTokenCache();
    jest.restoreAllMocks();
  });

  it('normalizes phones and telecom codes per doc', () => {
    expect(serdiPayNormalizePhone('+243994972450')).toBe('243994972450');
    expect(serdiPayNormalizePhone('0994972450')).toBe('243994972450');
    expect(serdiPayNormalizeSmsPhone('+243994972450')).toBe('+243994972450');
    expect(serdiPayNormalizeSmsPhone('0994972450')).toBe('+243994972450');
    expect(serdiPaySanitizeSmsText('Votre code SENGA : 111111. Valide 10 minutes.')).toBe(
      'Votre code SENGA 111111 Valide 10 minutes',
    );
    expect(serdiPaySanitizeSmsText('Votre code SENGA est 111111\nAbCdEfGhIjK')).toBe(
      'Votre code SENGA est 111111\nAbCdEfGhIjK',
    );
    expect(serdiPaySanitizeSmsText('RECU Token Montant 50.00 USD No.Jeton 12')).toBe(
      'RECU Token Montant 50.00 USD No.Jeton 12',
    );
    // 422 « only letters, digits, spaces and . , - : / ' are accepted » (Nouvelle course, dettes).
    const ride = serdiPaySanitizeSmsText(
      'SENGA Driver: Nouvelle course SENGA. Course disponible · Gombe · 5 000 FC (prix proposé) · +500 FC prime',
    );
    expect(ride).toBe('SENGA Driver Nouvelle course SENGA Course disponible - Gombe - 5 000 FC prix propose - 500 FC prime');
    expect(ride).toMatch(/^[A-Za-z0-9 .,\-:/'\n]+$/);
    const debt = serdiPaySanitizeSmsText('SENGA — Vous devez 5 111 FC à SENGA (commissions) – réglez-les aujourd’hui & merci');
    expect(debt).toBe("SENGA - Vous devez 5 111 FC a SENGA commissions - reglez-les aujourd'hui et merci");
    expect(serdiPaySanitizeSmsText('Volume constaté 12 m³')).toBe('Volume constate 12 m3');
    expect(serdiPayTelecomCode('AIRTEL_MONEY')).toBe('AM');
    expect(serdiPayTelecomCode('ORANGE_MONEY')).toBe('OM');
    expect(serdiPayTelecomCode('MPESA')).toBe('MP');
    expect(serdiPayTelecomCode('AFRIMONEY')).toBe('AF');
    expect(serdiPayTelecomCode('MP')).toBe('MP');
    expect(serdiPayTelecomCode('OM')).toBe('OM');
  });

  it('forwards a SerdiPay C2B payment_url / ussd when the JSON actually has one', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({
          message: 'ok',
          payment: {
            status: 'pending',
            transactionId: 'OM1',
            payment_url: 'https://pay.example/om',
            ussd: '*144*4*6#',
          },
        }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayInitiateMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 2300,
      phone: '+243890000001',
      reference: 'senga_topup_om',
    });
    expect(result.success).toBe(true);
    expect(result.paymentUrl).toBe('https://pay.example/om');
    expect(result.ussdCode).toBe('*144*4*6#');
    const payBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(payBody.telecom).toBe('OM');
    expect(payBody.clientPhone).toBe('243890000001');
  });

  it('does not invent a USSD code when SerdiPay only returns a tx id', () => {
    expect(extractSerdiPayPaymentPrompt({ payment: { transactionId: 'X' } })).toEqual({});
    expect(extractSerdiPayPaymentPrompt({ ussd: 'pending' })).toEqual({});
    expect(extractSerdiPayPaymentPrompt({ redirect_url: 'https://pay.example/om' })).toEqual({
      paymentUrl: 'https://pay.example/om',
    });
    expect(extractSerdiPayPaymentPrompt({ ussd_string: '*144*4*6#' }).ussdCode).toBe('*144*4*6#');
  });

  it('requires full payment credentials for MM gateway', () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'pw';
    expect(isSerdiPayAuthConfigured(get)).toBe(true);
    expect(isSerdiPayPaymentConfigured(get)).toBe(false);
    expect(useSerdiPayMobileMoney(get)).toBe(false);
    expect(isSerdiPaySmsConfigured(get)).toBe(false);

    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';
    // No SERDIPAY_API_PASSWORD: merchant sheet uses portal Password as api_password
    expect(isSerdiPayPaymentConfigured(get)).toBe(true);
    expect(useSerdiPayMobileMoney(get)).toBe(true);
  });

  it('uses portal Password as api_password when SERDIPAY_API_PASSWORD is unset', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'portal-pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({ message: 'ok', payment: { status: 'pending', transactionId: 'TX1' } }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    await serdiPayInitiateMobileMoney(get, {
      operator: 'AIRTEL_MONEY',
      amountCdf: 400,
      phone: '+243994972450',
      reference: 'topup_ref_fallback',
    });
    const payBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(payBody.api_password).toBe('portal-pw');
  });

  it('accepts legacy CLIENT_ID / CLIENT_SECRET aliases for auth', () => {
    env.SERDIPAY_CLIENT_ID = 'legacy@example.com';
    env.SERDIPAY_CLIENT_SECRET = 'legacy-pw';
    expect(isSerdiPayAuthConfigured(get)).toBe(true);
  });

  it('get-token posts JSON email/password to Public API path', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ access_token: 'tok-abc' }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const auth = await serdiPayGetAccessToken(get);
    expect(auth).toEqual({ ok: true, token: 'tok-abc' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://apis.serdipay.com/api/public-api/v1/merchant/get-token',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'm@example.com', password: 'secret' }),
      }),
    );
  });

  it('C2B posts payment-merchant body with telecom codes (Word C2B route)', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({ message: 'topup_ref_1', payment: { status: 'pending', transactionId: 'SERDXYZ' } }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayInitiateMobileMoney(get, {
      operator: 'AIRTEL_MONEY',
      amountCdf: 400,
      phone: '+243994972450',
      reference: 'topup_ref_1',
    });
    expect(result.success).toBe(true);
    expect(result.providerRef).toBe('sp_SERDXYZ');
    const payCall = fetchMock.mock.calls[1];
    expect(payCall[0]).toBe('https://apis.serdipay.com/api/public-api/v1/merchant/payment-merchant');
    expect(JSON.parse(payCall[1].body)).toEqual({
      api_id: 'APIX',
      api_password: 'apipw',
      merchantCode: '466551',
      merchant_pin: '1234',
      clientPhone: '243994972450',
      amount: 400,
      currency: 'CDF',
      telecom: 'AM',
    });
  });

  it('B2C posts payment-client (Word B2C route)', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({ message: 'ok', payment: { transactionId: 'SERDPAY' } }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    await serdiPayDisburseMobileMoney(get, {
      operator: 'MPESA',
      amountCdf: 500,
      phone: '0994972450',
      reference: 'payout_ref_1',
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://apis.serdipay.com/api/public-api/v1/merchant/payment-client',
    );
    const b2cBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(b2cBody.telecom).toBe('MP');
    expect(b2cBody.currency).toBe('CDF');
    expect(b2cBody.amount).toBe(500);
    expect(b2cBody).not.toHaveProperty('channel');
    expect(b2cBody.channel).toBeUndefined();
  });

  it('C2B can send USD (SerdiPay accepts it on our merchant account)', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 'tok-usd' }) })
      .mockResolvedValueOnce({ ok: true, status: 102, json: async () => ({ message: 'ok', payment: { transactionId: 'SERDUSD1' } }) });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    await serdiPayInitiateMobileMoney(get, {
      operator: 'MPESA',
      amountCdf: 1,
      phone: '+243810000001',
      reference: 'senga_usdtest_1',
      currency: 'USD',
    });
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.currency).toBe('USD');
    expect(body.amount).toBe(1);
  });

  it('B2C sends integer CDF (2300) not major units (2.30)', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({ message: 'ok', payment: { transactionId: 'SERD2300' } }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    await serdiPayDisburseMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 2300,
      phone: '+243970000001',
      reference: 'senga_withdraw_2300',
    });
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.amount).toBe(2300);
    expect(body.amount).not.toBe(2.3);
    expect(body.currency).toBe('CDF');
    expect(body.telecom).toBe('OM');
    expect(body.clientPhone).toBe('243970000001');
  });

  it('B2C (retrait) en USD : devise USD et centimes envoyés à SerdiPay', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_API_PASSWORD = 'apipw';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ access_token: 'tok-usd-b2c' }) })
      .mockResolvedValueOnce({ ok: true, status: 102, json: async () => ({ message: 'ok', payment: { transactionId: 'SERDUSDB2C' } }) });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const res = await serdiPayDisburseMobileMoney(get, {
      operator: 'MPESA',
      amountCdf: 1.5,
      phone: '0812345678',
      reference: 'usd_withdraw_1',
      currency: 'USD',
    });
    expect(fetchMock.mock.calls[1][0]).toBe('https://apis.serdipay.com/api/public-api/v1/merchant/payment-client');
    const body = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body.currency).toBe('USD');
    expect(body.amount).toBe(1.5);
    expect(body.telecom).toBe('MP');
    expect(res.success).toBe(true);
  });

  it('maps SerdiPay merchant-float English to French (not the user SENGA wallet)', () => {
    expect(isSerdiPayMerchantFloatLowError('Your Balance is low')).toBe(true);
    expect(mapSerdiPayPaymentFailure(400, 'Your Balance is low', 'Your Balance is low', undefined, 'b2c')).toBe(
      SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR,
    );
    expect(mapSerdiPayPaymentFailure(400, 'Failed to process the payment', 'Your Balance is low', undefined, 'b2c')).toBe(
      SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR,
    );
    expect(SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR).toMatch(/versement Mobile Money/i);
    expect(SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR).toMatch(/n’a pas été débité|n'a pas été débité/);
    expect(mapSerdiPayPaymentFailure(400, 'Your Balance is low', 'Your Balance is low', undefined, 'c2b')).toBe(
      SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR,
    );
    expect(SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR).toMatch(/temporairement indisponible/i);
    expect(SERDIPAY_C2B_MERCHANT_FLOAT_LOW_FR).toMatch(/n’a pas été crédité|n'a pas été crédité/);
    expect(SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR).not.toMatch(/Your Balance is low/i);
  });

  it('surfaces merchant-float English from payment-client as French', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'portal-pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          message: 'Failed to process the payment',
          error: 'Your Balance is low',
        }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayDisburseMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 2300,
      phone: '+243970000001',
      reference: 'senga_withdraw_float',
    });
    expect(result.success).toBe(false);
    expect(result.message).toBe(SERDIPAY_B2C_MERCHANT_FLOAT_LOW_FR);
    expect(result.message).not.toMatch(/Your Balance is low/i);
  });

  it('refuses SMS when SERDIPAY_SMS_API_ID/KEY unset', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'secret';
    const result = await serdiPaySendSms(get, { to: '+243900000010', message: 'OTP 123456' });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Impossible d'envoyer le code par SMS/);
    expect(result.message).not.toMatch(/SERDIPAY_/);
    expect(isSerdiPaySmsConfigured(get)).toBe(false);
  });

  it('maps SerdiPay 402 amount-range errors to French min/max copy', () => {
    // Production C2B quote (commit 5c67b42) — not a serdipay.com marketing sample.
    expect(SERDIPAY_MIN_AMOUNT_CDF).toBe(1000);
    expect(
      mapSerdiPayPaymentFailure(
        402,
        'Failed to process the payment',
        'Payment Failed, The amount is not within allowed range! min: 2300 -  max : 5750000 CDF',
      ),
    ).toMatch(/minimum 2[\s\u202f]?300 FC/i);
    expect(mapSerdiPayPaymentFailure(402, 'Failed to process the payment')).toMatch(/2[\s\u202f]?300/);
  });

  it('maps get-token failures away from debit-style solde copy', () => {
    expect(mapSerdiPayTokenFailure(400, 'Failed to get the token')).toMatch(
      /Paiement Mobile Money temporairement indisponible/i,
    );
    expect(mapSerdiPayTokenFailure(400, 'Failed to get the token')).not.toMatch(/Failed to get the token/i);
  });

  it('maps Laravel Unauthenticated to French merchant-auth (not SENGA session)', () => {
    expect(isSerdiPayUnauthenticatedError('Unauthenticated.')).toBe(true);
    expect(mapSerdiPayPaymentFailure(401, 'Unauthenticated.', 'Unauthenticated.', undefined, 'c2b')).toBe(
      SERDIPAY_MERCHANT_UNAUTHENTICATED_FR,
    );
    expect(SERDIPAY_MERCHANT_UNAUTHENTICATED_FR).not.toMatch(/Veuillez vous connecter/i);
    expect(SERDIPAY_MERCHANT_UNAUTHENTICATED_FR).not.toMatch(/Unauthenticated/i);
  });

  it('retries C2B once after payment-merchant 401 Unauthenticated', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'portal-pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-stale' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Unauthenticated.' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-fresh' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 102,
        json: async () => ({ message: 'ok', payment: { transactionId: 'SDRETRY' } }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayInitiateMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 2300,
      phone: '+243840000001',
      reference: 'senga_topup_retry',
    });
    expect(result.success).toBe(true);
    expect(result.providerRef).toBe('sp_SDRETRY');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/get-token/);
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/payment-merchant/);
    expect(String(fetchMock.mock.calls[2][0])).toMatch(/get-token/);
    expect(String(fetchMock.mock.calls[3][0])).toMatch(/payment-merchant/);
    const retryBody = JSON.parse(fetchMock.mock.calls[3][1].body as string);
    expect(retryBody.telecom).toBe('OM');
    expect(retryBody.clientPhone).toBe('243840000001');
    expect((fetchMock.mock.calls[3][1].headers as { Authorization: string }).Authorization).toBe(
      'Bearer tok-fresh',
    );
  });

  it('maps AfriMomo channel0 merchant-not-allowed to French (B2C vs C2B)', () => {
    const raw = 'Payment Failed, Merchant is not allowed to use this channel0';
    expect(isSerdiPayChannelDisabledError(raw)).toBe(true);
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'b2c')).toBe(
      SERDIPAY_B2C_CHANNEL_DISABLED_FR,
    );
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'c2b')).toBe(
      SERDIPAY_C2B_CHANNEL_DISABLED_FR,
    );
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'c2b')).toMatch(
      /n’est pas disponible|n'est pas disponible/i,
    );
    expect(mapSerdiPayPaymentFailure(400, raw)).toBe(SERDIPAY_CHANNEL_DISABLED_GENERIC_FR);
    expect(mapSerdiPayPaymentFailure(400, raw)).not.toMatch(/channel0/i);
    expect(mapSerdiPayPaymentFailure(400, raw)).not.toMatch(/Payment Failed/i);
  });

  it('maps SerdiPay « B2C Detail error notification » to French (never leak English)', () => {
    const raw = 'B2C Detail error notification';
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'c2b')).toMatch(/opérateur/i);
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'c2b')).not.toMatch(/B2C Detail/i);
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'b2c')).toMatch(/versement/i);
    expect(mapSerdiPayPaymentFailure(400, raw, raw, undefined, 'b2c')).not.toMatch(/B2C Detail/i);
  });

  it('surfaces SerdiPay B2C channel0 as French and never sends channel:0', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'portal-pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          message: 'Failed to process the payment',
          error: 'Payment Failed, Merchant is not allowed to use this channel0',
        }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayDisburseMobileMoney(get, {
      operator: 'MPESA',
      amountCdf: 2300,
      phone: '+243810000001',
      reference: 'senga_withdraw_test',
    });
    expect(result.success).toBe(false);
    expect(result.message).toBe(SERDIPAY_B2C_CHANNEL_DISABLED_FR);
    expect(result.message).not.toMatch(/channel0/i);
    const payBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(payBody.telecom).toBe('MP');
    expect(payBody).not.toHaveProperty('channel');
  });

  it('surfaces SerdiPay C2B 402 amount detail instead of generic Failed to process', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'portal-pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'tok-abc' }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 402,
        json: async () => ({
          message: 'Failed to process the payment',
          error: 'Payment Failed, The amount is not within allowed range! min: 2300 -  max : 5750000 CDF',
        }),
      });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPayInitiateMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 500,
      phone: '+243970000001',
      reference: 'senga_topup_test',
    });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/minimum 2[\s\u202f]?300 FC/i);
    expect(result.message).not.toMatch(/Failed to process/i);
  });

  it('posts SMS body per sms-api.pdf (apiId, apiKey, phone, senderId, text)', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER_ID = 'SerdiPay';
    env.SERDIPAY_SMS_BASE_URL = 'https://apis.serdipay.com';
    expect(isSerdiPaySmsConfigured(get)).toBe(true);

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: 'SMS sent successfully.', data: { sms_api_id: 2 } }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPaySendSms(get, {
      to: '0994972450',
      message: 'Votre code MOVA : 123456. Valide 10 minutes.',
    });
    expect(result.success).toBe(true);
    expect(result.message).toMatch(/SMS sent successfully/);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://apis.serdipay.com/api/sms-api/v1/send',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    // DreamDigital rejects +243… — send 243… with required senderId first.
    expect(body).toEqual({
      apiId: 'APISMSDEMO',
      apiKey: 'test-sms-key',
      phone: '243994972450',
      senderId: 'SerdiPay',
      text: 'Votre code MOVA 123456 Valide 10 minutes',
    });
    // No Bearer / get-token for SMS API
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('202 « SMS accepted for delivery » is a success, sent once (no second SMS)', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER_ID = 'SerdiPay';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ message: 'SMS accepted for delivery.' }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPaySendSms(get, { to: '+243994972450', message: 'Code SENGA 123456' });
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries when SerdiPay 200 embeds DreamDigital Invalid Destination Address', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER_ID = 'SerdiPay';
    const failDd = {
      ok: true,
      status: 200,
      json: async () => ({
        message: 'SMS sent successfully.',
        data: {
          response: JSON.stringify({
            status: 'F',
            remarks: 'Invalid Destination Address',
            phonenumber: '+243994972450',
          }),
        },
      }),
    };
    const okDd = {
      ok: true,
      status: 200,
      json: async () => ({
        message: 'SMS sent successfully.',
        data: {
          response: JSON.stringify({ status: 'S', remarks: 'Message Submitted' }),
        },
      }),
    };
    const fetchMock = jest.fn().mockResolvedValueOnce(failDd).mockResolvedValueOnce(okDd);
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPaySendSms(get, { to: '+243994972450', message: 'Code SENGA 123456' });
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const second = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(first.phone).toBe('243994972450');
    expect(second.phone).toBe('0994972450');
  });

  it('maps get-token 400 to French merchant-auth message (no C2B call)', async () => {
    env.SERDIPAY_EMAIL = 'm@example.com';
    env.SERDIPAY_PASSWORD = 'pw';
    env.SERDIPAY_API_ID = 'APIX';
    env.SERDIPAY_MERCHANT_CODE = '466551';
    env.SERDIPAY_MERCHANT_PIN = '1234';

    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        message: 'Failed to get the token',
        error: 'Something went wrong, Please Try later',
      }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const auth = await serdiPayGetAccessToken(get);
    expect(auth.ok).toBe(false);
    if (auth.ok === false) {
      expect(auth.message).toMatch(/Paiement Mobile Money temporairement indisponible/i);
      expect(auth.message).not.toMatch(/Failed to get the token/i);
    }

    const mm = await serdiPayInitiateMobileMoney(get, {
      operator: 'ORANGE_MONEY',
      amountCdf: 500,
      phone: '+243970000001',
      reference: 'senga_topup_test',
    });
    expect(mm.success).toBe(false);
    expect(mm.message).toMatch(/Paiement Mobile Money temporairement indisponible/i);
    // Only get-token, never payment-merchant
    expect(fetchMock).toHaveBeenCalledTimes(2); // token attempted twice (no cache on failure)
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/get-token/);
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/get-token/);
  });

  it('surfaces 403 credit errors from SMS API', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER_ID = 'SerdiPay';
    (global as unknown as { fetch: typeof fetch }).fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: 'not enough sms' }),
    }) as unknown as typeof fetch;

    const result = await serdiPaySendSms(get, { to: '+243812345678', message: 'hi' });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/Crédit SMS|not enough sms/i);
  });

  it('retries local 0… then +243 when DreamDigital rejects formats', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER_ID = 'SENGA';
    const failDd = {
      ok: true,
      status: 200,
      json: async () => ({
        message: 'SMS sent successfully.',
        data: {
          response: JSON.stringify({ status: 'F', remarks: 'Invalid Destination Address' }),
        },
      }),
    };
    const ok = {
      ok: true,
      status: 200,
      json: async () => ({ message: 'SMS sent successfully.' }),
    };
    const fetchMock = jest.fn().mockResolvedValueOnce(failDd).mockResolvedValueOnce(ok);
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const result = await serdiPaySendSms(get, { to: '+243812345678', message: 'Votre code SENGA : 123456' });
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    const second = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(first.phone).toBe('243812345678');
    expect(first.senderId).toBe('SENGA');
    expect(first.text).toBe('Votre code SENGA 123456');
    expect(second.phone).toBe('0812345678');
    expect(second.senderId).toBe('SENGA');
  });

  it('accepts SERDIPAY_SMS_SENDER alias for senderId', async () => {
    env.SERDIPAY_SMS_API_ID = 'APISMSDEMO';
    env.SERDIPAY_SMS_API_KEY = 'test-sms-key';
    env.SERDIPAY_SMS_SENDER = 'SerdiPay';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ message: 'SMS sent successfully.' }),
    });
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    await serdiPaySendSms(get, { to: '+243812345678', message: 'hi' });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.senderId).toBe('SerdiPay');
    expect(body.phone).toBe('243812345678');
  });
});
