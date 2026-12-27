import { applyMarkupToMenuItemPrices, customerPriceFromPartner, markupFeeFromPartner } from './food-catalog-markup.util';

describe('food-catalog-markup.util', () => {
  it('ajoute ceil(partner × %) au prix partenaire', () => {
    expect(markupFeeFromPartner(10000, 12)).toBe(1200);
    expect(customerPriceFromPartner(10000, 12)).toBe(11200);
  });

  it('arrondit le markup au plafond (ceil)', () => {
    expect(markupFeeFromPartner(10001, 12)).toBe(1201);
    expect(customerPriceFromPartner(10001, 12)).toBe(11202);
  });

  it('gère 0 % et montants nuls', () => {
    expect(customerPriceFromPartner(5000, 0)).toBe(5000);
    expect(customerPriceFromPartner(0, 12)).toBe(0);
  });

  it('ajoute aussi la marge au prix affiché en dollars', () => {
    expect(applyMarkupToMenuItemPrices({ name: 'Pizza', priceUsd: 10, unitPriceCdf: 23000 }, 12)).toMatchObject({
      priceUsd: 11.2,
      unitPriceCdf: 25760,
    });
    expect(applyMarkupToMenuItemPrices({ name: 'Fufu', unitPriceCdf: 5000 }, 12)).not.toHaveProperty('priceUsd');
  });
});
