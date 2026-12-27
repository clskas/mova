/**
 * What a customer may read about a shop. Allow-list on purpose: a column added to the
 * table later (payout account, tax numbers, review notes...) stays private by default.
 */
const PUBLIC_SHOP_FIELDS = [
  'id', 'name', 'cuisine', 'address', 'lat', 'lng', 'rating', 'imageUrl', 'promotionLabel',
  'commerceType', 'openingHours', 'prepTimeMin', 'isActive', 'isAcceptingOrders',
] as const;

type PublicShopField = (typeof PUBLIC_SHOP_FIELDS)[number];

export function publicShop<T extends object>(shop: T): Pick<T, Extract<keyof T, PublicShopField>> {
  const source = shop as Record<string, unknown>;
  return Object.fromEntries(
    PUBLIC_SHOP_FIELDS.filter((field) => source[field] !== undefined).map((field) => [field, source[field]]),
  ) as Pick<T, Extract<keyof T, PublicShopField>>;
}

/** Vehicle inside a booking: the owner's account id and phone are not part of it. */
export function publicBookedVehicle<T extends object | null | undefined>(vehicle: T): T {
  if (!vehicle) return vehicle;
  const {
    ownerUserId: _account,
    ownerContactPhone: _phone,
    approvalStatus: _approval,
    ...rest
  } = vehicle as Record<string, unknown>;
  return rest as T;
}
