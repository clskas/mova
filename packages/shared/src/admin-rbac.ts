import { UserRole } from './enums';

/** Permissions for admin panel endpoints (French labels in API docs). */
export enum AdminPermission {
  METRICS_READ = 'metrics:read',
  USERS_READ = 'users:read',
  USERS_WRITE = 'users:write',
  USERS_DELETE = 'users:delete',
  DRIVERS_READ = 'drivers:read',
  DRIVERS_WRITE = 'drivers:write',
  KYC_READ = 'kyc:read',
  KYC_WRITE = 'kyc:write',
  RIDES_READ = 'rides:read',
  RIDES_WRITE = 'rides:write',
  INCIDENTS_READ = 'incidents:read',
  INCIDENTS_WRITE = 'incidents:write',
  FRAUD_READ = 'fraud:read',
  FRAUD_WRITE = 'fraud:write',
  DELIVERIES_READ = 'deliveries:read',
  DELIVERIES_WRITE = 'deliveries:write',
  SCHEDULED_READ = 'scheduled:read',
  SCHEDULED_WRITE = 'scheduled:write',
  RESTAURANTS_READ = 'restaurants:read',
  RESTAURANTS_WRITE = 'restaurants:write',
  PRICING_READ = 'pricing:read',
  PRICING_WRITE = 'pricing:write',
  /** Zones géographiques (provinces / villes / communes). */
  ZONES_READ = 'zones:read',
  ZONES_WRITE = 'zones:write',
  /** Lieux & POI (suggestions, catalogue, seed) — séparé des zones. */
  POI_READ = 'poi:read',
  POI_WRITE = 'poi:write',
  /** Règles plateforme (config, annulations, docs requis). */
  RULES_READ = 'rules:read',
  RULES_WRITE = 'rules:write',
  /** Locations véhicules. */
  RENTALS_READ = 'rentals:read',
  RENTALS_WRITE = 'rentals:write',
  /** Déménagements. */
  MOVING_READ = 'moving:read',
  MOVING_WRITE = 'moving:write',
  /** Covoiturage. */
  CARPOOL_READ = 'carpool:read',
  CARPOOL_WRITE = 'carpool:write',
  PROMO_READ = 'promo:read',
  PROMO_WRITE = 'promo:write',
  SUBSCRIPTIONS_READ = 'subscriptions:read',
  SUBSCRIPTIONS_WRITE = 'subscriptions:write',
  WALLETS_READ = 'wallets:read',
  WALLETS_WRITE = 'wallets:write',
  PUBLICITES_READ = 'publicites:read',
  PUBLICITES_WRITE = 'publicites:write',
  CONTACTS_READ = 'contacts:read',
  CONTACTS_WRITE = 'contacts:write',
  CGU_READ = 'cgu:read',
  CGU_WRITE = 'cgu:write',
  /** SuperAdmin-only: politique de confidentialité. */
  PRIVACY_READ = 'privacy:read',
  PRIVACY_WRITE = 'privacy:write',
  /** SuperAdmin-only: maintenance mode + MM operator visibility. */
  SYSTEM_READ = 'system:read',
  SYSTEM_WRITE = 'system:write',
  /** Courant prépayé Enka : voir les commandes (agent Enka). */
  ELECTRICITY_READ = 'electricity:read',
  /** Courant prépayé Enka : traiter les commandes (acheté / impossible). */
  ELECTRICITY_WRITE = 'electricity:write',
  /** Courant prépayé Enka : frais, limites, horaires, rémunération agent. */
  ELECTRICITY_SETTINGS = 'electricity:settings',
  /** Courant prépayé Enka : solde SENGA chez Enka (achats de crédit revendeur, corrections). */
  ELECTRICITY_VENDOR = 'electricity:vendor',
  /** Avances SENGA chez les partenaires : voir les soldes et l'historique. */
  PARTNER_ADVANCE_READ = 'partner-advance:read',
  /** Avances SENGA chez les partenaires : dépôts, corrections, récupérations, réglages. */
  PARTNER_ADVANCE_WRITE = 'partner-advance:write',
}

export const ADMIN_PANEL_ROLES: UserRole[] = [
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.SUPPORT,
  UserRole.FINANCE,
  UserRole.CONTENT,
  UserRole.CITY_ADMIN,
];

export function isAdminPanelRole(role: string): role is UserRole {
  return ADMIN_PANEL_ROLES.includes(role as UserRole);
}

/** Endpoint-level permission matrix by admin role. */
export const ADMIN_ROLE_PERMISSIONS: Record<UserRole, AdminPermission[]> = {
  [UserRole.PASSENGER]: [],
  [UserRole.DRIVER]: [],
  [UserRole.RESTAURANT]: [],
  [UserRole.RENTAL_PARTNER]: [],
  [UserRole.SUPER_ADMIN]: Object.values(AdminPermission),
  [UserRole.ADMIN]: [
    AdminPermission.METRICS_READ,
    AdminPermission.USERS_READ,
    AdminPermission.USERS_WRITE,
    AdminPermission.DRIVERS_READ,
    AdminPermission.DRIVERS_WRITE,
    AdminPermission.KYC_READ,
    AdminPermission.KYC_WRITE,
    AdminPermission.RIDES_READ,
    AdminPermission.RIDES_WRITE,
    AdminPermission.INCIDENTS_READ,
    AdminPermission.INCIDENTS_WRITE,
    AdminPermission.FRAUD_READ,
    AdminPermission.FRAUD_WRITE,
    AdminPermission.DELIVERIES_READ,
    AdminPermission.DELIVERIES_WRITE,
    AdminPermission.SCHEDULED_READ,
    AdminPermission.SCHEDULED_WRITE,
    AdminPermission.RESTAURANTS_READ,
    AdminPermission.RESTAURANTS_WRITE,
    AdminPermission.PRICING_READ,
    AdminPermission.PRICING_WRITE,
    AdminPermission.ZONES_READ,
    AdminPermission.ZONES_WRITE,
    AdminPermission.POI_READ,
    AdminPermission.POI_WRITE,
    AdminPermission.RULES_READ,
    AdminPermission.RULES_WRITE,
    AdminPermission.RENTALS_READ,
    AdminPermission.RENTALS_WRITE,
    AdminPermission.MOVING_READ,
    AdminPermission.MOVING_WRITE,
    AdminPermission.CARPOOL_READ,
    AdminPermission.CARPOOL_WRITE,
    AdminPermission.PROMO_READ,
    AdminPermission.PROMO_WRITE,
    AdminPermission.SUBSCRIPTIONS_READ,
    AdminPermission.SUBSCRIPTIONS_WRITE,
    AdminPermission.WALLETS_READ,
    AdminPermission.PUBLICITES_READ,
    AdminPermission.PUBLICITES_WRITE,
    AdminPermission.CONTACTS_READ,
    AdminPermission.CONTACTS_WRITE,
    AdminPermission.CGU_READ,
    AdminPermission.CGU_WRITE,
    AdminPermission.ELECTRICITY_READ,
    AdminPermission.ELECTRICITY_WRITE,
    AdminPermission.ELECTRICITY_SETTINGS,
    AdminPermission.ELECTRICITY_VENDOR,
    AdminPermission.PARTNER_ADVANCE_READ,
    AdminPermission.PARTNER_ADVANCE_WRITE,
  ],
  [UserRole.SUPPORT]: [
    AdminPermission.METRICS_READ,
    AdminPermission.USERS_READ,
    AdminPermission.DRIVERS_READ,
    AdminPermission.KYC_READ,
    AdminPermission.KYC_WRITE,
    AdminPermission.RIDES_READ,
    AdminPermission.RIDES_WRITE,
    AdminPermission.INCIDENTS_READ,
    AdminPermission.INCIDENTS_WRITE,
    AdminPermission.FRAUD_READ,
    AdminPermission.DELIVERIES_READ,
    AdminPermission.DELIVERIES_WRITE,
    AdminPermission.SCHEDULED_READ,
    AdminPermission.SCHEDULED_WRITE,
    AdminPermission.RENTALS_READ,
    AdminPermission.RENTALS_WRITE,
    AdminPermission.MOVING_READ,
    AdminPermission.MOVING_WRITE,
    AdminPermission.CARPOOL_READ,
    AdminPermission.CARPOOL_WRITE,
    AdminPermission.PRICING_READ,
  ],
  [UserRole.FINANCE]: [
    AdminPermission.METRICS_READ,
    AdminPermission.RIDES_READ,
    AdminPermission.PRICING_READ,
    AdminPermission.PRICING_WRITE,
    AdminPermission.RULES_READ,
    AdminPermission.PROMO_READ,
    AdminPermission.PROMO_WRITE,
    AdminPermission.SUBSCRIPTIONS_READ,
    AdminPermission.SUBSCRIPTIONS_WRITE,
    AdminPermission.WALLETS_READ,
    AdminPermission.WALLETS_WRITE,
  ],
  [UserRole.CONTENT]: [
    AdminPermission.RESTAURANTS_READ,
    AdminPermission.RESTAURANTS_WRITE,
    AdminPermission.PRICING_READ,
    AdminPermission.ZONES_READ,
    AdminPermission.POI_READ,
    AdminPermission.SCHEDULED_READ,
    AdminPermission.SCHEDULED_WRITE,
    AdminPermission.RENTALS_READ,
    AdminPermission.RENTALS_WRITE,
    AdminPermission.PUBLICITES_READ,
    AdminPermission.PUBLICITES_WRITE,
  ],
  /** City-scoped ops: tarifs ville, chauffeurs/KYC/partenaires, dashboard — pas system/wallets. */
  [UserRole.CITY_ADMIN]: [
    AdminPermission.METRICS_READ,
    AdminPermission.USERS_READ,
    AdminPermission.DRIVERS_READ,
    AdminPermission.DRIVERS_WRITE,
    AdminPermission.KYC_READ,
    AdminPermission.KYC_WRITE,
    AdminPermission.RIDES_READ,
    AdminPermission.RIDES_WRITE,
    AdminPermission.INCIDENTS_READ,
    AdminPermission.INCIDENTS_WRITE,
    AdminPermission.DELIVERIES_READ,
    AdminPermission.DELIVERIES_WRITE,
    AdminPermission.RESTAURANTS_READ,
    AdminPermission.RESTAURANTS_WRITE,
    AdminPermission.SCHEDULED_READ,
    AdminPermission.RENTALS_READ,
    AdminPermission.RENTALS_WRITE,
    AdminPermission.MOVING_READ,
    AdminPermission.MOVING_WRITE,
    AdminPermission.CARPOOL_READ,
    AdminPermission.PRICING_READ,
    AdminPermission.PRICING_WRITE,
    AdminPermission.ZONES_READ,
    AdminPermission.ZONES_WRITE,
    AdminPermission.POI_READ,
    AdminPermission.POI_WRITE,
    AdminPermission.RULES_READ,
    AdminPermission.RULES_WRITE,
    /** Codes promo limités à managedCity (forcé côté admin-service). */
    AdminPermission.PROMO_READ,
    AdminPermission.PROMO_WRITE,
  ],
};

/** Niveaux d’accès UI (cases à cocher super-admin) → permissions API. */
export type AdminAccessLevel = {
  id: string;
  label: string;
  permissions: AdminPermission[];
};

export const ADMIN_ACCESS_LEVELS: AdminAccessLevel[] = [
  { id: 'dashboard', label: 'Tableau de bord', permissions: [AdminPermission.METRICS_READ] },
  {
    id: 'utilisateurs',
    label: 'Utilisateurs',
    permissions: [AdminPermission.USERS_READ, AdminPermission.USERS_WRITE, AdminPermission.USERS_DELETE],
  },
  {
    id: 'chauffeurs',
    label: 'Chauffeurs',
    permissions: [AdminPermission.DRIVERS_READ, AdminPermission.DRIVERS_WRITE],
  },
  { id: 'kyc', label: 'KYC', permissions: [AdminPermission.KYC_READ, AdminPermission.KYC_WRITE] },
  { id: 'courses', label: 'Courses', permissions: [AdminPermission.RIDES_READ, AdminPermission.RIDES_WRITE] },
  {
    id: 'livraisons',
    label: 'Livraisons',
    permissions: [AdminPermission.DELIVERIES_READ, AdminPermission.DELIVERIES_WRITE],
  },
  {
    id: 'restaurants',
    label: 'Partenaires',
    permissions: [AdminPermission.RESTAURANTS_READ, AdminPermission.RESTAURANTS_WRITE],
  },
  {
    id: 'tarifs',
    label: 'Tarifs',
    permissions: [AdminPermission.PRICING_READ, AdminPermission.PRICING_WRITE],
  },
  {
    id: 'regles',
    label: 'Règles plateforme',
    permissions: [AdminPermission.RULES_READ, AdminPermission.RULES_WRITE],
  },
  {
    id: 'zones',
    label: 'Zones géographiques',
    permissions: [AdminPermission.ZONES_READ, AdminPermission.ZONES_WRITE],
  },
  {
    id: 'lieux',
    label: 'Lieux et POI',
    permissions: [AdminPermission.POI_READ, AdminPermission.POI_WRITE],
  },
  {
    id: 'litiges',
    label: 'Litiges / SOS',
    permissions: [AdminPermission.INCIDENTS_READ, AdminPermission.INCIDENTS_WRITE],
  },
  { id: 'fraude', label: 'Fraude', permissions: [AdminPermission.FRAUD_READ, AdminPermission.FRAUD_WRITE] },
  {
    id: 'planifiees',
    label: 'Courses planifiées',
    permissions: [AdminPermission.SCHEDULED_READ, AdminPermission.SCHEDULED_WRITE],
  },
  {
    id: 'locations',
    label: 'Locations',
    permissions: [AdminPermission.RENTALS_READ, AdminPermission.RENTALS_WRITE],
  },
  {
    id: 'demenagements',
    label: 'Déménagements',
    permissions: [AdminPermission.MOVING_READ, AdminPermission.MOVING_WRITE],
  },
  {
    id: 'covoiturage',
    label: 'Covoiturage',
    permissions: [AdminPermission.CARPOOL_READ, AdminPermission.CARPOOL_WRITE],
  },
  {
    id: 'abonnements',
    label: 'Abonnements',
    permissions: [AdminPermission.SUBSCRIPTIONS_READ, AdminPermission.SUBSCRIPTIONS_WRITE],
  },
  {
    id: 'promos',
    label: 'Codes promo',
    permissions: [AdminPermission.PROMO_READ, AdminPermission.PROMO_WRITE],
  },
  {
    id: 'portefeuille',
    label: 'Portefeuille',
    permissions: [AdminPermission.WALLETS_READ, AdminPermission.WALLETS_WRITE],
  },
  {
    id: 'publicites',
    label: 'Publicités',
    permissions: [AdminPermission.PUBLICITES_READ, AdminPermission.PUBLICITES_WRITE],
  },
  {
    id: 'contacts',
    label: 'Contacts',
    permissions: [AdminPermission.CONTACTS_READ, AdminPermission.CONTACTS_WRITE],
  },
  { id: 'cgu', label: 'CGU', permissions: [AdminPermission.CGU_READ, AdminPermission.CGU_WRITE] },
  {
    id: 'privacy',
    label: 'Politique de confidentialité',
    permissions: [AdminPermission.PRIVACY_READ, AdminPermission.PRIVACY_WRITE],
  },
  {
    id: 'systeme',
    label: 'Système (maintenance, MM, SOS ops)',
    permissions: [AdminPermission.SYSTEM_READ, AdminPermission.SYSTEM_WRITE],
  },
  {
    id: 'courant-enka',
    label: 'Sombela nga Courant — traiter les commandes (agent Enka)',
    permissions: [AdminPermission.ELECTRICITY_READ, AdminPermission.ELECTRICITY_WRITE],
  },
  {
    id: 'courant-enka-reglages',
    label: 'Sombela nga Courant — réglages',
    permissions: [AdminPermission.ELECTRICITY_SETTINGS],
  },
  {
    id: 'courant-enka-solde',
    label: 'Sombela nga Courant — solde SENGA chez Enka (achats de crédit)',
    permissions: [AdminPermission.ELECTRICITY_VENDOR],
  },
  {
    id: 'avances-partenaires',
    label: 'Avances chez les partenaires — voir les soldes',
    permissions: [AdminPermission.PARTNER_ADVANCE_READ],
  },
  {
    id: 'avances-partenaires-gestion',
    label: 'Avances chez les partenaires — enregistrer dépôts et corrections',
    permissions: [AdminPermission.PARTNER_ADVANCE_READ, AdminPermission.PARTNER_ADVANCE_WRITE],
  },
];

const ALL_PERMISSION_VALUES = new Set<string>(Object.values(AdminPermission));

export function sanitizeAdminPermissions(raw?: string[] | null): AdminPermission[] {
  if (!raw?.length) return [];
  const out: AdminPermission[] = [];
  const seen = new Set<string>();
  for (const p of raw) {
    const key = String(p ?? '').trim();
    if (!ALL_PERMISSION_VALUES.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(key as AdminPermission);
  }
  return out;
}

/**
 * Anciens overrides custom n’avaient que pricing:read/write pour « Tarifs & règles / zones »
 * et scheduled pour « Planifiées / locations / … ». On élargit pour ne pas retirer l’accès.
 */
export function expandLegacyAccessPermissions(perms: AdminPermission[]): AdminPermission[] {
  const set = new Set(perms);
  const hasPricing = set.has(AdminPermission.PRICING_READ) || set.has(AdminPermission.PRICING_WRITE);
  const hasZones = set.has(AdminPermission.ZONES_READ) || set.has(AdminPermission.ZONES_WRITE);
  const hasRules = set.has(AdminPermission.RULES_READ) || set.has(AdminPermission.RULES_WRITE);
  if (hasPricing && !hasZones && !hasRules) {
    if (set.has(AdminPermission.PRICING_READ)) {
      set.add(AdminPermission.ZONES_READ);
      set.add(AdminPermission.RULES_READ);
    }
    if (set.has(AdminPermission.PRICING_WRITE)) {
      set.add(AdminPermission.ZONES_WRITE);
      set.add(AdminPermission.RULES_WRITE);
    }
  }
  // Avant la séparation Lieux/POI, zones:read/write couvrait aussi les suggestions POI.
  const hasPoi = set.has(AdminPermission.POI_READ) || set.has(AdminPermission.POI_WRITE);
  if (hasZones && !hasPoi) {
    if (set.has(AdminPermission.ZONES_READ)) set.add(AdminPermission.POI_READ);
    if (set.has(AdminPermission.ZONES_WRITE)) set.add(AdminPermission.POI_WRITE);
  }
  const hasScheduled = set.has(AdminPermission.SCHEDULED_READ) || set.has(AdminPermission.SCHEDULED_WRITE);
  const hasRentals = set.has(AdminPermission.RENTALS_READ) || set.has(AdminPermission.RENTALS_WRITE);
  const hasMoving = set.has(AdminPermission.MOVING_READ) || set.has(AdminPermission.MOVING_WRITE);
  const hasCarpool = set.has(AdminPermission.CARPOOL_READ) || set.has(AdminPermission.CARPOOL_WRITE);
  if (hasScheduled && !hasRentals && !hasMoving && !hasCarpool) {
    if (set.has(AdminPermission.SCHEDULED_READ)) {
      set.add(AdminPermission.RENTALS_READ);
      set.add(AdminPermission.MOVING_READ);
      set.add(AdminPermission.CARPOOL_READ);
    }
    if (set.has(AdminPermission.SCHEDULED_WRITE)) {
      set.add(AdminPermission.RENTALS_WRITE);
      set.add(AdminPermission.MOVING_WRITE);
      set.add(AdminPermission.CARPOOL_WRITE);
    }
  }
  const hasSubs = set.has(AdminPermission.SUBSCRIPTIONS_READ) || set.has(AdminPermission.SUBSCRIPTIONS_WRITE);
  const hasPromo = set.has(AdminPermission.PROMO_READ) || set.has(AdminPermission.PROMO_WRITE);
  if (hasSubs && !hasPromo) {
    if (set.has(AdminPermission.SUBSCRIPTIONS_READ)) set.add(AdminPermission.PROMO_READ);
    if (set.has(AdminPermission.SUBSCRIPTIONS_WRITE)) set.add(AdminPermission.PROMO_WRITE);
  }
  return [...set];
}

/** Permissions effectives : override explicite, sinon matrice du rôle. */
export function resolveAdminPermissions(
  role: string,
  overrides?: string[] | null,
): AdminPermission[] {
  if (!isAdminPanelRole(role)) return [];
  const custom = sanitizeAdminPermissions(overrides);
  if (custom.length > 0) return expandLegacyAccessPermissions(custom);
  return [...(ADMIN_ROLE_PERMISSIONS[role as UserRole] ?? [])];
}

export function hasAdminPermission(
  role: string,
  permission: AdminPermission,
  overrides?: string[] | null,
): boolean {
  return resolveAdminPermissions(role, overrides).includes(permission);
}

/** Cases cochées par défaut pour un rôle (niveaux dont au moins 1 permission est accordée). */
export function defaultAccessLevelIdsForRole(role: string): string[] {
  const perms = new Set(resolveAdminPermissions(role, null));
  return ADMIN_ACCESS_LEVELS.filter((level) => level.permissions.some((p) => perms.has(p))).map(
    (level) => level.id,
  );
}

/** Convertit les niveaux cochés en liste de permissions à persister. */
export function permissionsFromAccessLevelIds(levelIds: string[]): AdminPermission[] {
  const wanted = new Set(levelIds);
  const out: AdminPermission[] = [];
  const seen = new Set<string>();
  for (const level of ADMIN_ACCESS_LEVELS) {
    if (!wanted.has(level.id)) continue;
    for (const p of level.permissions) {
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

/** true si la liste custom est identique aux défauts du rôle (→ stocker []). */
export function permissionsMatchRoleDefaults(role: string, permissions: string[]): boolean {
  const a = new Set(resolveAdminPermissions(role, null));
  const b = new Set(sanitizeAdminPermissions(permissions));
  if (a.size !== b.size) return false;
  for (const p of a) if (!b.has(p)) return false;
  return true;
}

/** Sections menu admin dérivées des permissions (sans élargissement legacy). */
export function accessLevelIdsFromPermissions(permissions: string[]): string[] {
  const perms = new Set(sanitizeAdminPermissions(permissions));
  return ADMIN_ACCESS_LEVELS.filter((level) => level.permissions.some((p) => perms.has(p))).map(
    (level) => level.id,
  );
}
