export interface PaymentInitResult {
  success: boolean;
  /** True when the gateway accepted the request but settlement is async (webhook). */
  pending?: boolean;
  transactionId?: string;
  providerRef?: string;
  /** CinetPay hosted checkout URL (open in WebView / browser). */
  paymentUrl?: string;
  /** Aggregator-supplied USSD to dial — never invent *144#. */
  ussdCode?: string;
  message?: string;
}
export interface PaymentInitOptions {
  currency?: 'CDF' | 'USD';
}

export interface PaymentProvider {
  readonly name: string;
  /** With `currency: 'USD'`, `amountCdf` is in dollars (cents allowed). */
  initiatePayment(
    amountCdf: number,
    phone: string,
    reference: string,
    options?: PaymentInitOptions,
  ): Promise<PaymentInitResult>;
  verifyPayment(providerRef: string): Promise<boolean>;
}
