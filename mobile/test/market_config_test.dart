import 'package:flutter_test/flutter_test.dart';
import 'package:mova/core/config/market_config.dart';

void main() {
  group('MarketConfig.apiVehicleType', () {
    test('mappe les alias mobile vers Prisma', () {
      expect(MarketConfig.apiVehicleType('MOTO'), 'MOTO_TAXI');
      expect(MarketConfig.apiVehicleType('CONFORT'), 'COMFORT');
      expect(MarketConfig.apiVehicleType('STANDARD'), 'STANDARD');
      expect(MarketConfig.apiVehicleType('VIP'), 'VIP');
      expect(MarketConfig.apiVehicleType('MOTO_TAXI'), 'MOTO_TAXI');
    });

    test('normalise Taxi / Moto et alias courants', () {
      expect(MarketConfig.normalizeVehicleType('TAXI'), 'STANDARD');
      expect(MarketConfig.normalizeVehicleType('moto-taxi'), 'MOTO_TAXI');
      expect(MarketConfig.normalizeVehicleType('BIKE'), 'MOTO_TAXI');
      expect(MarketConfig.normalizeVehicleType('BERLINE'), 'STANDARD');
      expect(MarketConfig.normalizeVehicleType('CAR'), 'STANDARD');
      expect(MarketConfig.vehicleCategory('MOTO'), 'MOTO');
      expect(MarketConfig.vehicleCategory('TAXI'), 'TAXI');
      expect(MarketConfig.vehicleCategory('CONFORT'), 'TAXI');
      expect(MarketConfig.defaultTypeForCategory('MOTO'), 'MOTO_TAXI');
      expect(MarketConfig.defaultTypeForCategory('TAXI'), 'STANDARD');
      expect(MarketConfig.vehicleTypesForCategory('MOTO').map((v) => v.id), ['MOTO_TAXI']);
      expect(MarketConfig.vehicleTypesForCategory('TAXI').map((v) => v.id), ['STANDARD', 'COMFORT', 'VIP']);
    });

    test('matching chauffeur : catégorie exacte (+ Familiale pour Standard)', () {
      expect(MarketConfig.driverVehicleTypesForRide('MOTO'), ['MOTO_TAXI']);
      expect(MarketConfig.driverVehicleTypesForRide('TAXI'), ['STANDARD', 'FAMILIALE']);
      expect(MarketConfig.driverVehicleTypesForRide('STANDARD'), ['STANDARD', 'FAMILIALE']);
      expect(MarketConfig.driverVehicleTypesForRide('FAMILIALE'), ['FAMILIALE']);
      expect(MarketConfig.driverVehicleTypesForRide('CONFORT'), ['COMFORT']);
      expect(MarketConfig.driverVehicleTypesForRide('VIP'), ['VIP']);
    });
  });

  test('Mobile Money: 096 is an Airtel number', () {
    for (final phone in ['0960000001', '0970000001', '+243980000001', '+243990000001']) {
      expect(MarketConfig.mmPrefixMismatchFr('AIRTEL_MONEY', phone), isNull);
    }
    expect(MarketConfig.mmPrefixMismatchFr('MPESA', '0960000001'), isNotNull);
    expect(MarketConfig.mmPrefixMismatchFr('AIRTEL_MONEY', '0810000001'), isNotNull);
  });

  test('Mobile Money: a prefix the app does not know is left to the server', () {
    expect(MarketConfig.mmPrefixMismatchFr('AIRTEL_MONEY', '0950000001'), isNull);
    expect(MarketConfig.mmPrefixMismatchFr('AIRTEL_MONEY', '096'), isNotNull);
  });
}
