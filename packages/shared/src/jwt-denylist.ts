import { RedisService } from './redis.module';

export const JWT_DENY_JTI_PREFIX = 'auth:jwt:deny:';
export const JWT_DENY_USER_PREFIX = 'auth:jwt:deny-user:';
export const JWT_DENY_AFRISOFT_PREFIX = 'auth:jwt:deny-afrisoft:';
/** Match default JWT_EXPIRES_IN=7d so a revoked token cannot outlive the list. */
export const JWT_DENY_TTL_SEC = 7 * 24 * 60 * 60;

export async function denyJwtJti(redis: RedisService, jti?: string | null): Promise<void> {
  const id = jti?.trim();
  if (!id) return;
  await redis.client.set(`${JWT_DENY_JTI_PREFIX}${id}`, '1', 'EX', JWT_DENY_TTL_SEC);
}

export async function denyJwtUser(redis: RedisService, userId?: string | null): Promise<void> {
  const id = userId?.trim();
  if (!id) return;
  await redis.client.set(`${JWT_DENY_USER_PREFIX}${id}`, '1', 'EX', JWT_DENY_TTL_SEC);
}

/** Closes the sessions a Compte AfriSoft has opened until now; a new sign-in works at once. */
export async function denyJwtAfrisoft(redis: RedisService, afs: string): Promise<void> {
  await redis.client.set(`${JWT_DENY_AFRISOFT_PREFIX}${afs}`, String(Math.floor(Date.now() / 1000)), 'EX', JWT_DENY_TTL_SEC);
}

/** Clear user-level JWT revoke (ex. after blacklist deactivate). */
export async function allowJwtUser(redis: RedisService, userId?: string | null): Promise<void> {
  const id = userId?.trim();
  if (!id) return;
  await redis.client.del(`${JWT_DENY_USER_PREFIX}${id}`);
}

/**
 * Returns true if this token or user is revoked.
 * Redis down → false (fail-open). Callers that move money still revalidate the user.
 */
export async function isJwtDenied(
  redis: RedisService | undefined,
  payload: { jti?: string; sub?: string; afs?: string; iat?: number },
): Promise<boolean> {
  if (!redis?.client) return false;
  try {
    if (payload.jti) {
      const denied = await redis.client.get(`${JWT_DENY_JTI_PREFIX}${payload.jti}`);
      if (denied) return true;
    }
    if (payload.sub) {
      const denied = await redis.client.get(`${JWT_DENY_USER_PREFIX}${payload.sub}`);
      if (denied) return true;
    }
    if (payload.afs) {
      const since = await redis.client.get(`${JWT_DENY_AFRISOFT_PREFIX}${payload.afs}`);
      if (since && (payload.iat ?? 0) < Number(since)) return true;
    }
    return false;
  } catch {
    return false;
  }
}
