import {
  findServiceAreaByCoords,
  formatCdf,
  getCommunesForArea,
  getServiceArea,
  isInDrcTerritory,
  KINSHASA_BOUNDS,
  KINSHASA_COMMUNES,
  MovaErrorCode,
  MovaHttpException,
  rdcTerritoryOutOfBoundsMessage,
  resolveCityFromCoords,
  canCancelDelivery,
} from '@mova/shared';
import { Delivery, DeliveryEvent, DeliveryStatus, DeliveryType, ErrandOrder, ErrandOrderStatus } from '@prisma/client';
import { computeDriverEta } from '../matching/eta.util';
import { tripDistanceKm } from '../common/geo.util';

export { KINSHASA_BOUNDS };

export function assertServiceAreaCoords(lat: number, lng: number, _areaId?: string): void {
  if (!isInDrcTerritory(lat, lng)) {
    throw new MovaHttpException(
      MovaErrorCode.VALIDATION_ERROR,
      undefined,
      rdcTerritoryOutOfBoundsMessage(),
    );
  }
}

/** @deprecated Alias — utiliser assertServiceAreaCoords */
export function assertKinshasaCoords(lat: number, lng: number): void {
  assertServiceAreaCoords(lat, lng);
}

export function detectCommune(lat: number, lng: number, address?: string, areaId?: string): string | null {
  const area = areaId ? getServiceArea(areaId) : findServiceAreaByCoords(lat, lng);
  if (!area) return null;

  const districts = area.id === 'kinshasa' ? KINSHASA_COMMUNES : (area.districts ?? getCommunesForArea(area.id));
  const districtNames = districts.map((d) => d.name.toLowerCase());

  if (address) {
    const lower = address.toLowerCase();
    for (const name of districtNames) {
      if (lower.includes(name)) return name.charAt(0).toUpperCase() + name.slice(1);
    }
  }

  let best: { name: string; lat: number; lng: number } | null = null;
  let bestDist = Infinity;
  for (const district of districts) {
    const d = (district.lat - lat) ** 2 + (district.lng - lng) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = district;
    }
  }
  return best?.name ?? null;
}

const PARCEL_TIMELINE: { status: DeliveryStatus; label: string }[] = [
  { status: DeliveryStatus.PENDING, label: 'Commande enregistrée' },
  { status: DeliveryStatus.PICKED_UP, label: 'Colis récupéré' },
  { status: DeliveryStatus.IN_TRANSIT, label: 'En transit vers le destinataire' },
  { status: DeliveryStatus.DELIVERED, label: 'Colis livré' },
];

const FOOD_TIMELINE: { status: DeliveryStatus; label: string }[] = [
  { status: DeliveryStatus.PENDING, label: 'Envoyée au restaurant' },
  { status: DeliveryStatus.RESTAURANT_CONFIRMED, label: 'Acceptée' },
  { status: DeliveryStatus.PICKED_UP, label: 'En route' },
  { status: DeliveryStatus.DELIVERED, label: 'Livré' },
];

/** Indice d'avancement UI repas (4 étapes) — inclut les statuts restaurant. */
function foodStatusIndex(status: DeliveryStatus): number {
  switch (status) {
    case DeliveryStatus.PENDING:
      return 0;
    case DeliveryStatus.RESTAURANT_CONFIRMED:
    case DeliveryStatus.READY_FOR_PICKUP:
      return 1;
    case DeliveryStatus.PICKED_UP:
    case DeliveryStatus.IN_TRANSIT:
      return 2;
    case DeliveryStatus.DELIVERED:
      return 3;
    default:
      return -1;
  }
}

const EXPRESS_TIMELINE: { status: DeliveryStatus; label: string }[] = [
  { status: DeliveryStatus.PENDING, label: 'Express enregistré' },
  { status: DeliveryStatus.PICKED_UP, label: 'Colis express récupéré' },
  { status: DeliveryStatus.IN_TRANSIT, label: 'Livraison prioritaire en cours' },
  { status: DeliveryStatus.DELIVERED, label: 'Express livré' },
];

const STATUS_ORDER: DeliveryStatus[] = [
  DeliveryStatus.PENDING,
  DeliveryStatus.PICKED_UP,
  DeliveryStatus.IN_TRANSIT,
  DeliveryStatus.DELIVERED,
];

export function buildParcelTimeline(
  delivery: Pick<Delivery, 'status' | 'type'>,
  events?: Pick<DeliveryEvent, 'event' | 'createdAt'>[],
): { label: string; done: boolean; at?: string }[] {
  if (delivery.status === DeliveryStatus.CANCELLED) {
    return [{ label: 'Livraison annulée', done: true }];
  }
  const steps =
    delivery.type === DeliveryType.FOOD
      ? FOOD_TIMELINE
      : delivery.type === DeliveryType.EXPRESS
        ? EXPRESS_TIMELINE
        : PARCEL_TIMELINE;
  const currentIdx =
    delivery.type === DeliveryType.FOOD
      ? foodStatusIndex(delivery.status)
      : STATUS_ORDER.indexOf(delivery.status);
  return steps.map((step, idx) => {
    const event = events?.find((e) => e.event === step.status || e.event === delivery.status);
    return {
      label: step.label,
      done: idx <= currentIdx,
      ...(event ? { at: event.createdAt.toISOString() } : {}),
    };
  });
}

/** Timeline courses/commissions */
export function buildErrandTimeline(status: string, completedAt?: Date | null): { label: string; done: boolean; at?: string }[] {
  const steps = [
    { key: 'PENDING', label: 'Commande enregistrée' },
    { key: 'ASSIGNED', label: 'Coursier assigné' },
    { key: 'IN_PROGRESS', label: 'Courses en cours' },
    { key: 'COMPLETED', label: 'Courses livrées' },
  ];
  const order = steps.map((s) => s.key);
  const currentIdx = order.indexOf(status);
  if (status === 'CANCELLED') return [{ label: 'Commande annulée', done: true }];
  return steps.map((step, idx) => ({
    label: step.label,
    done: idx <= currentIdx,
    ...(step.key === 'COMPLETED' && completedAt ? { at: completedAt.toISOString() } : {}),
  }));
}

/** Timeline déménagement */
export function buildMovingTimeline(status: string, completedAt?: Date | null): { label: string; done: boolean; at?: string }[] {
  const steps = [
    { key: 'PENDING', label: 'Demande enregistrée' },
    { key: 'ASSIGNED', label: 'Équipe assignée' },
    { key: 'IN_PROGRESS', label: 'Déménagement en cours' },
    { key: 'COMPLETED', label: 'Déménagement terminé' },
  ];
  const order = steps.map((s) => s.key);
  const currentIdx = order.indexOf(status);
  if (status === 'CANCELLED') return [{ label: 'Demande annulée', done: true }];
  return steps.map((step, idx) => ({
    label: step.label,
    done: idx <= currentIdx,
    ...(step.key === 'COMPLETED' && completedAt ? { at: completedAt.toISOString() } : {}),
  }));
}

/** Code PIN 4 chiffres pour confirmation de livraison (Glovo-style). */
export function generateDeliveryPin(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

export function computeDeliveryEtaMinutes(
  courierLat: number,
  courierLng: number,
  dropoffLat: number,
  dropoffLng: number,
): number {
  return computeDriverEta(courierLat, courierLng, dropoffLat, dropoffLng).etaMinutes;
}

export type CourierProfile = {
  userId: string;
  name?: string;
  rating?: number;
  phone?: string;
  lat?: number | null;
  lng?: number | null;
};

export function mockErrandCourierLocation(
  order: Pick<ErrandOrder, 'status' | 'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng'>,
): { lat: number; lng: number; ts: number } | null {
  if (!order.pickupLat || !order.pickupLng || !order.dropoffLat || !order.dropoffLng) return null;
  if (order.status === ErrandOrderStatus.COMPLETED || order.status === ErrandOrderStatus.CANCELLED) return null;
  const progress =
    order.status === ErrandOrderStatus.PENDING
      ? 0.1
      : order.status === ErrandOrderStatus.ASSIGNED
        ? 0.25
        : order.status === ErrandOrderStatus.IN_PROGRESS
          ? 0.65
          : 0.4;
  return {
    lat: order.pickupLat + (order.dropoffLat - order.pickupLat) * progress,
    lng: order.pickupLng + (order.dropoffLng - order.pickupLng) * progress,
    ts: Date.now(),
  };
}

export function resolveErrandCourierLocation(
  order: Pick<ErrandOrder, 'status' | 'driverId' | 'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng'>,
  courier?: CourierProfile | null,
): { lat: number; lng: number; ts: number; source: 'gps' | 'pickup' | 'estimated' } | null {
  if (courier?.lat != null && courier?.lng != null) {
    return { lat: courier.lat, lng: courier.lng, ts: Date.now(), source: 'gps' };
  }
  if (order.driverId && order.pickupLat != null && order.pickupLng != null) {
    return { lat: order.pickupLat, lng: order.pickupLng, ts: Date.now(), source: 'pickup' };
  }
  const mock = mockErrandCourierLocation(order);
  return mock ? { ...mock, source: 'estimated' as const } : null;
}

export function enrichErrandTrackingFields(
  order: ErrandOrder,
  formatted: Record<string, unknown>,
  courier?: CourierProfile | null,
) {
  const courierLoc = resolveErrandCourierLocation(order, courier);
  let etaMinutes: number | null = null;
  if (
    courierLoc &&
    order.dropoffLat != null &&
    order.dropoffLng != null &&
    order.status !== ErrandOrderStatus.COMPLETED &&
    order.status !== ErrandOrderStatus.CANCELLED
  ) {
    etaMinutes = computeDeliveryEtaMinutes(courierLoc.lat, courierLoc.lng, order.dropoffLat, order.dropoffLng);
  } else if (order.durationMin != null && order.status === ErrandOrderStatus.PENDING) {
    etaMinutes = Math.max(15, Math.ceil(order.durationMin + 10));
  }
  return {
    ...formatted,
    deliveryLat: order.dropoffLat,
    deliveryLng: order.dropoffLng,
    courierLocation: courierLoc,
    courierPositionSource: courierLoc?.source ?? null,
    courierPositionEstimated: courierLoc?.source === 'estimated',
    etaMinutes,
    courier: courier
      ? {
          userId: courier.userId,
          name: courier.name ?? `Livreur ${courier.userId.slice(0, 6)}`,
          rating: courier.rating ?? 4.5,
          phone: courier.phone ?? '',
        }
      : null,
  };
}

/** Position mock coursier (interpolation selon statut) — uniquement sans livreur assigné */
export function mockCourierLocation(
  delivery: Pick<Delivery, 'status' | 'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng'>,
): { lat: number; lng: number; ts: number } | null {
  if (!delivery.pickupLat || !delivery.pickupLng || !delivery.dropoffLat || !delivery.dropoffLng) return null;
  if (delivery.status === DeliveryStatus.DELIVERED || delivery.status === DeliveryStatus.CANCELLED) return null;
  const progress =
    delivery.status === DeliveryStatus.PENDING ||
    delivery.status === DeliveryStatus.RESTAURANT_CONFIRMED ||
    delivery.status === DeliveryStatus.READY_FOR_PICKUP
      ? 0.1
      : delivery.status === DeliveryStatus.PICKED_UP
        ? 0.35
        : delivery.status === DeliveryStatus.IN_TRANSIT
          ? 0.7
          : 0.5;
  return {
    lat: delivery.pickupLat + (delivery.dropoffLat - delivery.pickupLat) * progress,
    lng: delivery.pickupLng + (delivery.dropoffLng - delivery.pickupLng) * progress,
    ts: Date.now(),
  };
}

export function resolveCourierLocation(
  delivery: Pick<Delivery, 'status' | 'driverId' | 'pickupLat' | 'pickupLng' | 'dropoffLat' | 'dropoffLng'>,
  courier?: CourierProfile | null,
): { lat: number; lng: number; ts: number; source: 'gps' | 'pickup' | 'estimated' } | null {
  if (courier?.lat != null && courier?.lng != null) {
    return { lat: courier.lat, lng: courier.lng, ts: Date.now(), source: 'gps' };
  }
  if (delivery.driverId) {
    if (delivery.pickupLat != null && delivery.pickupLng != null) {
      return { lat: delivery.pickupLat, lng: delivery.pickupLng, ts: Date.now(), source: 'pickup' };
    }
    return null;
  }
  const mock = mockCourierLocation(delivery);
  return mock ? { ...mock, source: 'estimated' as const } : null;
}

export function foodClientStatusLabel(
  status: DeliveryStatus,
  opts?: { guaranteed?: boolean; escrowReady?: boolean; pickupConfirmed?: boolean },
): string {
  if (status === DeliveryStatus.PENDING) return 'En attente du restaurant';
  if (status === DeliveryStatus.PICKED_UP && opts?.pickupConfirmed) return 'Récupérée par le livreur';
  if (status === DeliveryStatus.RESTAURANT_CONFIRMED) {
    if (opts?.guaranteed && !opts.escrowReady) return 'Acceptée — en attente de votre paiement';
    return 'En préparation';
  }
  return (
    {
      [DeliveryStatus.READY_FOR_PICKUP]: 'Prête — livreur en route',
      [DeliveryStatus.PICKED_UP]: 'Livreur assigné',
      [DeliveryStatus.IN_TRANSIT]: 'En livraison',
      [DeliveryStatus.DELIVERED]: 'Commande livrée',
      [DeliveryStatus.CANCELLED]: 'Commande annulée',
    } as Partial<Record<DeliveryStatus, string>>
  )[status] ?? status;
}

export function formatParcelDelivery(
  delivery: Delivery & { events?: DeliveryEvent[]; restaurant?: { id: string; name: string; cuisine?: string | null } | null },
  courier?: CourierProfile | null,
) {
  const priceCdf = delivery.finalPriceCdf ?? delivery.estimatedPriceCdf;
  const guaranteed = Boolean((delivery as Delivery & { guaranteed?: boolean }).guaranteed);
  const fundsFrozen = Boolean((delivery as Delivery & { fundsFrozenAt?: Date | null }).fundsFrozenAt);
  const escrowReady = Boolean((delivery as Delivery & { escrowReady?: boolean }).escrowReady);
  const paymentReady = guaranteed
    ? delivery.status !== DeliveryStatus.CANCELLED &&
      !fundsFrozen &&
      !escrowReady &&
      (delivery.type !== DeliveryType.FOOD || delivery.status === DeliveryStatus.RESTAURANT_CONFIRMED)
    : delivery.status === DeliveryStatus.DELIVERED;
  const city = resolveCityFromCoords(delivery.pickupLat ?? 0, delivery.pickupLng ?? 0);
  const dropLat = delivery.dropoffLat ?? delivery.deliveryLat;
  const dropLng = delivery.dropoffLng ?? delivery.deliveryLng;
  const resolvedDistanceKm = tripDistanceKm(
    delivery.pickupLat,
    delivery.pickupLng,
    dropLat,
    dropLng,
    delivery.distanceKm,
  );
  const courierLoc = resolveCourierLocation(delivery, courier);
  let etaMinutes: number | null = null;
  if (
    courierLoc &&
    dropLat != null &&
    dropLng != null &&
    delivery.status !== DeliveryStatus.DELIVERED &&
    delivery.status !== DeliveryStatus.CANCELLED
  ) {
    etaMinutes = computeDeliveryEtaMinutes(courierLoc.lat, courierLoc.lng, dropLat, dropLng);
  } else if (delivery.durationMin != null && delivery.status === DeliveryStatus.PENDING) {
    etaMinutes = Math.max(15, Math.ceil(delivery.durationMin + 10));
  }
  return {
    id: delivery.id,
    type: delivery.type,
    status: delivery.status,
    statusLabel:
      delivery.type === DeliveryType.FOOD
        ? foodClientStatusLabel(delivery.status, { guaranteed, escrowReady, pickupConfirmed: Boolean(delivery.pickupConfirmedBy) })
        : delivery.status,
    pickupLat: delivery.pickupLat,
    pickupLng: delivery.pickupLng,
    pickupAddress: delivery.pickupAddress,
    pickupCommune: detectCommune(delivery.pickupLat ?? 0, delivery.pickupLng ?? 0, delivery.pickupAddress ?? undefined),
    dropoffLat: dropLat,
    dropoffLng: dropLng,
    dropoffAddress: delivery.dropoffAddress ?? delivery.deliveryAddress,
    deliveryLat: delivery.deliveryLat,
    deliveryLng: delivery.deliveryLng,
    deliveryAddress: delivery.deliveryAddress,
    dropoffCommune: detectCommune(delivery.dropoffLat ?? 0, delivery.dropoffLng ?? 0, delivery.dropoffAddress ?? undefined),
    photoUrl: delivery.photoUrl,
    weightCategory: delivery.weightCategory,
    vehicleType: (delivery as Delivery & { vehicleType?: string | null }).vehicleType ?? null,
    estimatedPriceCdf: delivery.estimatedPriceCdf,
    finalPriceCdf: delivery.finalPriceCdf,
    priceCdf,
    formattedPrice: formatCdf(priceCdf),
    currency: 'CDF',
    city,
    distanceKm: resolvedDistanceKm,
    durationMin: delivery.durationMin,
    paymentReady,
    restaurant: delivery.restaurant ? { id: delivery.restaurant.id, name: delivery.restaurant.name, cuisine: delivery.restaurant.cuisine } : undefined,
    createdAt: delivery.createdAt.toISOString(),
    // Why it was cancelled (the partner's refusal reason), for the customer's screen.
    cancelReason:
      delivery.status === 'CANCELLED'
        ? ((([...(delivery.events ?? [])].reverse().find((e) => e.event === 'CANCELLED')?.metadata as { reason?: string } | null)
            ?.reason ?? null) as string | null)
        : null,
    deliveryPin: delivery.deliveryPin ?? null,
    guaranteed,
    escrowReady,
    escrowAmountCdf: (delivery as Delivery & { escrowAmountCdf?: number | null }).escrowAmountCdf ?? priceCdf,
    fundsFrozen,
    payoutReleased: Boolean((delivery as Delivery & { payoutReleasedAt?: Date | null }).payoutReleasedAt),
    receiptConfirmedAt: (delivery as Delivery & { receiptConfirmedAt?: Date | null }).receiptConfirmedAt?.toISOString?.() ?? null,
    etaMinutes,
    timeline: buildParcelTimeline(delivery, delivery.events),
    courierLocation: courierLoc,
    courierPositionSource: courierLoc?.source ?? null,
    courierPositionEstimated: courierLoc?.source === 'estimated',
    courier: courier
      ? {
          userId: courier.userId,
          name: courier.name ?? `Livreur ${courier.userId.slice(0, 6)}`,
          rating: courier.rating ?? 4.5,
          phone: courier.phone ?? '',
        }
      : null,
    ...canCancelDelivery({ status: delivery.status, type: delivery.type, guaranteed }),
  };
}
