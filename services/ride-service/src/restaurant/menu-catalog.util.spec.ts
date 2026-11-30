import {
  assertOrderCatalogConstraints,
  decrementMenuStock,
  flattenMenuItems,
  normalizeMenuCatalogInput,
  parseMenuCatalog,
  prepareUsdPricesForSave,
  publicCatalogItems,
} from './menu-catalog.util';

describe('menu-catalog.util', () => {
  it('parses legacy flat array and preserves sizes/options', () => {
    const catalog = parseMenuCatalog([
      {
        name: 'Pizza',
        unitPriceCdf: 15000,
        sizes: [{ label: 'Grande', priceCdf: 18000 }],
        options: [{ label: 'Fromage', priceCdf: 2000 }],
      },
    ]);
    expect(catalog.items).toHaveLength(1);
    expect(catalog.items[0].sizes?.[0].label).toBe('Grande');
    expect(catalog.items[0].options?.[0].label).toBe('Fromage');
  });

  it('parses structured { categories, items }', () => {
    const catalog = parseMenuCatalog({
      categories: [{ id: 'c1', name: 'Boissons', sortOrder: 0 }],
      items: [{ name: 'Eau', unitPriceCdf: 500, categoryId: 'c1', stockQty: 12 }],
    });
    expect(catalog.categories[0].name).toBe('Boissons');
    expect(catalog.items[0].stockQty).toBe(12);
    expect(flattenMenuItems({ categories: catalog.categories, items: catalog.items })).toHaveLength(1);
  });

  it('normalize preserves stock and pharmacy flags', () => {
    const { stored, items } = normalizeMenuCatalogInput({
      categories: [{ name: 'Médicaments', sortOrder: 0 }],
      menuItems: [
        {
          name: 'Paracétamol',
          unitPriceCdf: 2000,
          stockQty: 5,
          ageRestricted: true,
          requiresPrescription: true,
        },
      ],
    });
    expect(Array.isArray(stored)).toBe(false);
    expect(items[0].requiresPrescription).toBe(true);
    expect(items[0].ageRestricted).toBe(true);
    expect(items[0].stockQty).toBe(5);
  });

  it('rejects insufficient stock and missing Rx ack', () => {
    const menu = [
      { name: 'Sirop', unitPriceCdf: 3000, stockQty: 1, requiresPrescription: true },
    ];
    expect(() =>
      assertOrderCatalogConstraints(menu, [{ name: 'Sirop', quantity: 2, prescriptionAcknowledged: true }]),
    ).toThrow(/Stock insuffisant|Rupture/);
    expect(() =>
      assertOrderCatalogConstraints(menu, [{ name: 'Sirop', quantity: 1, prescriptionAcknowledged: false }]),
    ).toThrow(/Ordonnance/);
  });

  it('decrements stock best-effort', () => {
    const next = decrementMenuStock(
      [{ name: 'Riz', unitPriceCdf: 1000, stockQty: 10 }],
      [{ name: 'Riz', quantity: 3 }],
    ) as { stockQty: number }[];
    expect(next[0].stockQty).toBe(7);
  });
});

describe('menu-catalog.util — prices in US dollars', () => {
  const menu = [
    { name: 'Riz', unitPriceCdf: 5000 },
    { name: 'Parfum', priceUsd: 5, unitPriceCdf: 13000 },
    { name: 'Montre', priceUsd: 20 },
  ];

  it('keeps FC-only catalogs unchanged', () => {
    expect(flattenMenuItems([{ name: 'Riz', unitPriceCdf: 5000 }], 2800)).toEqual([
      expect.objectContaining({ name: 'Riz', unitPriceCdf: 5000 }),
    ]);
  });

  it('sells dollar items at the current rate', () => {
    const items = publicCatalogItems(menu, 2800);
    expect(items.map((i) => [i.name, i.unitPriceCdf])).toEqual([
      ['Riz', 5000],
      ['Parfum', 14000],
      ['Montre', 56000],
    ]);
  });

  it('without a rate keeps the stored FC price and hides items with none', () => {
    const items = publicCatalogItems(menu, 0);
    expect(items.map((i) => [i.name, i.unitPriceCdf])).toEqual([
      ['Riz', 5000],
      ['Parfum', 13000],
    ]);
  });

  it('on save, converts dollar prices when the shop may use them', () => {
    const items = parseMenuCatalog(menu).items;
    const out = prepareUsdPricesForSave(items, { usdAllowed: true, usdToCdfRate: 2800 });
    expect(out.find((i) => i.name === 'Montre')).toMatchObject({ priceUsd: 20, unitPriceCdf: 56000 });
  });

  it('on save, drops dollar prices when dual currency is off', () => {
    const items = parseMenuCatalog(menu).items;
    const out = prepareUsdPricesForSave(items.slice(0, 2), { usdAllowed: false, usdToCdfRate: 0 });
    expect(out[1]).toEqual(expect.objectContaining({ name: 'Parfum', unitPriceCdf: 13000 }));
    expect(out[1]).not.toHaveProperty('priceUsd');
    expect(() => prepareUsdPricesForSave(items, { usdAllowed: false, usdToCdfRate: 0 })).toThrow(/prix en FC/);
  });
});
