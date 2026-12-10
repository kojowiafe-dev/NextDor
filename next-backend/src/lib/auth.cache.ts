/**
 * Short-lived cache of each user's live auth state (status, role, vendor,
 * token version), so the auth guards do not query the database on every
 * request. Entries live 15 seconds; evict one to make a change take effect
 * at once on this server instance.
 *
 * Kept apart from auth.guards so the user repository can evict entries
 * without importing the guards (which import the auth service, which
 * imports the repository).
 */

export interface CachedUserState {
  active: boolean;
  role: string;
  vendorId?: string;
  tokenVersion: number;
  expiresAt: number;
}

export const USER_STATE_CACHE_TTL_MS = 15_000;
const MAX_ENTRIES = 5000;
const userStateCache = new Map<string, CachedUserState>();

export function getCachedUserState(userId: string, now = Date.now()): CachedUserState | undefined {
  const cached = userStateCache.get(userId);
  return cached && cached.expiresAt > now ? cached : undefined;
}

export function setCachedUserState(userId: string, state: CachedUserState) {
  if (userStateCache.size > MAX_ENTRIES) userStateCache.clear();
  userStateCache.set(userId, state);
}

export function evictUserAuthCache(userId: string) {
  userStateCache.delete(userId);
}
