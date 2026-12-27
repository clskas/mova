import { publicBookedVehicle, publicShop } from './public-shop.util';

describe('données publiques d’un commerce', () => {
  it('ne garde que les champs publics, même si une colonne est ajoutée plus tard', () => {
    const shop = { id: 'r1', name: 'Chez Flore', lat: -4.3, imageUrl: null, payoutPhone: 'x', nif: 'x', newColumn: 'x' };
    expect(publicShop(shop)).toEqual({ id: 'r1', name: 'Chez Flore', lat: -4.3, imageUrl: null });
  });

  it('retire le compte et le téléphone du propriétaire du véhicule réservé', () => {
    expect(
      publicBookedVehicle({ name: 'RAV4', ownerName: 'Marie', ownerUserId: 'o1', ownerContactPhone: 'x', approvalStatus: 'APPROVED' }),
    ).toEqual({ name: 'RAV4', ownerName: 'Marie' });
    expect(publicBookedVehicle(null)).toBeNull();
  });
});
