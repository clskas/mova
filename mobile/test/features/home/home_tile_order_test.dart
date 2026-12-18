import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mova/features/home/home_screen.dart';

void main() {
  const a = SizedBox(key: Key('taxi'));
  const b = SizedBox(key: Key('delivery'));
  const c = SizedBox(key: Key('wallet'));
  final tiles = <String, Widget>{'taxi': a, 'delivery': b, 'wallet': c};

  test('ordre par défaut quand l’admin n’a rien réglé', () {
    expect(orderedHomeTiles(tiles, const []), [a, b, c]);
  });

  test('ordre de l’admin, tuiles cachées ignorées, oubliées à la fin', () {
    expect(orderedHomeTiles(tiles, const ['wallet', 'moving', 'taxi', 'wallet']), [c, a, b]);
  });
}
