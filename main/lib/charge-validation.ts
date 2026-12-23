import Decimal from 'decimal.js';

/** Validate a normalized delivery_charge against tenant currency precision and safe integer bounds. */
export function validateDeliveryChargeForOrder(
  amount: number,
  _orderType: string | undefined | null,
  decimals: number,
  minorFactor: number,
): number {
  if (amount === 0) return 0;
  const dec = new Decimal(amount);
  if (dec.decimalPlaces() > decimals) {
    throw Object.assign(
      new Error(
        decimals === 0
          ? 'Delivery charge must be a whole number for this currency'
          : `Delivery charge supports at most ${decimals} decimal places`,
      ),
      { statusCode: 400 },
    );
  }
  if (!Number.isSafeInteger(Math.round(amount * minorFactor))) {
    throw Object.assign(new Error('Delivery charge exceeds the supported currency precision'), {
      statusCode: 400,
    });
  }
  return amount;
}
