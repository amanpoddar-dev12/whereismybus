import { DBSchema, IDBPDatabase, openDB } from 'idb';
import { BusRoute, RealTransitStop, RouteStop, UpiTicketPass } from '../types/transit';

const DB_NAME = 'wimb-offline-db';
const DB_VERSION = 2;
const MAX_CACHED_ROUTES = 15;
const STATIC_STOPS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const STATIC_ROUTES_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

export interface CachedRouteRecord {
  id: string;
  routeNumber: string;
  operator: string;
  origin: string;
  destination: string;
  viewedAt: number;
  route: BusRoute;
}

export interface ActiveTicketRecord {
  id: string;
  routeNumber: string;
  issuedAt: number;
  expiresAt: number;
  validationHash: string;
  qrPayload: string;
  ticket: UpiTicketPass;
}

export interface HomeWorkPresets {
  homeStopName?: string;
  homeLat?: number;
  homeLon?: number;
  workStopName?: string;
  workLat?: number;
  workLon?: number;
}

export interface UserPreferenceRecord {
  key: string;
  updatedAt: number;
  value: HomeWorkPresets | string[] | Record<string, unknown>;
}

export type StaticCachedStop = Omit<RealTransitStop, 'distanceFromUserMeters'>;

export interface CityStopsCacheRecord {
  cityKey: string;
  updatedAt: number;
  expiresAt: number;
  stops: StaticCachedStop[];
}

export type StaticCachedRoute = Omit<BusRoute, 'buses' | 'stops'> & {
  stops: Array<Omit<RouteStop, 'liveArrivalIso' | 'liveDepartureIso'>>;
};

export interface StaticRoutesCacheRecord {
  cacheKey: string;
  cityId: string;
  updatedAt: number;
  expiresAt: number;
  routes: StaticCachedRoute[];
}

interface WimbOfflineDB extends DBSchema {
  cached_routes: {
    key: string;
    value: CachedRouteRecord;
    indexes: { 'by-viewedAt': number };
  };
  active_tickets: {
    key: string;
    value: ActiveTicketRecord;
    indexes: { 'by-issuedAt': number };
  };
  user_preferences: {
    key: string;
    value: UserPreferenceRecord;
  };
  city_stops_cache: {
    key: string;
    value: CityStopsCacheRecord;
  };
  static_routes_cache: {
    key: string;
    value: StaticRoutesCacheRecord;
  };
}

let dbPromise: Promise<IDBPDatabase<WimbOfflineDB>> | null = null;

function getDb(): Promise<IDBPDatabase<WimbOfflineDB>> | null {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return null;
  }
  if (!dbPromise) {
    dbPromise = openDB<WimbOfflineDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('cached_routes')) {
          const routeStore = db.createObjectStore('cached_routes', {
            keyPath: 'id',
          });
          routeStore.createIndex('by-viewedAt', 'viewedAt');
        }
        if (!db.objectStoreNames.contains('active_tickets')) {
          const ticketStore = db.createObjectStore('active_tickets', {
            keyPath: 'id',
          });
          ticketStore.createIndex('by-issuedAt', 'issuedAt');
        }
        if (!db.objectStoreNames.contains('user_preferences')) {
          db.createObjectStore('user_preferences', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('city_stops_cache')) {
          db.createObjectStore('city_stops_cache', { keyPath: 'cityKey' });
        }
        if (!db.objectStoreNames.contains('static_routes_cache')) {
          db.createObjectStore('static_routes_cache', { keyPath: 'cacheKey' });
        }
      },
    });
  }
  return dbPromise;
}

/**
 * Generates a deterministic cryptographic validation hash for offline QR verification.
 */
export async function computeTicketValidationHash(
  ticket: UpiTicketPass
): Promise<string> {
  const raw = `${ticket.id}|${ticket.routeNumber}|${ticket.utrNumber}|${ticket.totalFareInr}|${ticket.issuedAt}|${ticket.qrSeed}`;
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const encoded = new TextEncoder().encode(raw);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
        .slice(0, 24)
        .toUpperCase();
    }
  } catch {
    // Fallback to deterministic FNV-1a hash
  }
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `WIMB-${(h >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

/**
 * Caches a recently viewed route (metadata, polyline, stops, schedules) and prunes to last 15 routes.
 */
export async function cacheViewedRoute(route: BusRoute): Promise<void> {
  try {
    const db = await getDb();
    if (!db) return;

    await db.put('cached_routes', {
      id: route.id,
      routeNumber: route.routeNumber,
      operator: route.operator,
      origin: route.origin,
      destination: route.destination,
      viewedAt: Date.now(),
      route,
    });

    const allByDate = await db.getAllFromIndex('cached_routes', 'by-viewedAt');
    if (allByDate.length > MAX_CACHED_ROUTES) {
      const excess = allByDate.slice(0, allByDate.length - MAX_CACHED_ROUTES);
      const tx = db.transaction('cached_routes', 'readwrite');
      await Promise.all(excess.map((item) => tx.store.delete(item.id)));
      await tx.done;
    }
  } catch {
    // Ignore IndexedDB quota/private-mode errors gracefully
  }
}

export async function getCachedRoutes(): Promise<BusRoute[]> {
  try {
    const db = await getDb();
    if (!db) return [];
    const records = await db.getAllFromIndex('cached_routes', 'by-viewedAt');
    return records.reverse().map((r) => r.route);
  } catch {
    return [];
  }
}

export async function getCachedRouteById(id: string): Promise<BusRoute | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const rec = await db.get('cached_routes', id);
    return rec?.route ?? null;
  } catch {
    return null;
  }
}

/**
 * Saves an issued UPI ticket pass + cryptographic validation hash for offline verification.
 */
export async function saveActiveTicket(ticket: UpiTicketPass): Promise<void> {
  try {
    const db = await getDb();
    if (!db) return;
    const validationHash = await computeTicketValidationHash(ticket);
    const qrPayload = JSON.stringify({
      id: ticket.id,
      route: ticket.routeNumber,
      op: ticket.operator,
      from: ticket.originStop,
      to: ticket.destinationStop,
      fare: ticket.totalFareInr,
      utr: ticket.utrNumber,
      exp: ticket.expiresAt,
      sig: validationHash,
    });

    await db.put('active_tickets', {
      id: ticket.id,
      routeNumber: ticket.routeNumber,
      issuedAt: ticket.issuedAt,
      expiresAt: ticket.expiresAt,
      validationHash,
      qrPayload,
      ticket,
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function getActiveTickets(): Promise<ActiveTicketRecord[]> {
  try {
    const db = await getDb();
    if (!db) return [];
    const records = await db.getAllFromIndex('active_tickets', 'by-issuedAt');
    return records.reverse();
  } catch {
    return [];
  }
}

export async function saveUserPreference(
  key: string,
  value: UserPreferenceRecord['value']
): Promise<void> {
  try {
    const db = await getDb();
    if (!db) return;
    await db.put('user_preferences', {
      key,
      updatedAt: Date.now(),
      value,
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function getUserPreference<T = UserPreferenceRecord['value']>(
  key: string
): Promise<T | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const rec = await db.get('user_preferences', key);
    return (rec?.value as T) ?? null;
  } catch {
    return null;
  }
}

/**
 * Persists static city stop metadata with an expiry. Never stores user distance, live bus positions, or ETAs.
 */
export async function saveStaticCityStops(
  cityKey: string,
  stops: RealTransitStop[],
  ttlMs = STATIC_STOPS_TTL_MS
): Promise<void> {
  try {
    const db = await getDb();
    if (!db || stops.length === 0) return;
    const now = Date.now();
    const staticStops: StaticCachedStop[] = stops.map((s) => ({
      stopId: s.stopId,
      name: s.name,
      stopCode: s.stopCode,
      description: s.description,
      lat: s.lat,
      lon: s.lon,
      modes: s.modes,
      agencyPrefix: s.agencyPrefix,
      source: s.source,
      isHub: s.isHub,
    }));
    await db.put('city_stops_cache', {
      cityKey,
      updatedAt: now,
      expiresAt: now + ttlMs,
      stops: staticStops,
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function loadStaticCityStops(
  cityKey: string
): Promise<{ stops: RealTransitStop[]; updatedAt: number } | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const rec = await db.get('city_stops_cache', cityKey);
    if (!rec) return null;
    if (Date.now() > rec.expiresAt) {
      await db.delete('city_stops_cache', cityKey);
      return null;
    }
    return {
      stops: rec.stops,
      updatedAt: rec.updatedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Persists static route corridor metadata (stops, polyline, fares) with an expiry.
 * Explicitly strips live bus positions, speeds, and ETAs so stale live data is never persisted.
 */
export async function saveStaticCityRoutes(
  cacheKey: string,
  cityId: string,
  routes: BusRoute[],
  ttlMs = STATIC_ROUTES_TTL_MS
): Promise<void> {
  try {
    const db = await getDb();
    if (!db || routes.length === 0) return;
    const now = Date.now();
    const staticRoutes: StaticCachedRoute[] = routes.slice(0, 40).map((r) => ({
      id: r.id,
      routeNumber: r.routeNumber,
      operator: r.operator,
      agencyUrl: r.agencyUrl,
      serviceType: r.serviceType,
      isElectric: r.isElectric,
      isAC: r.isAC,
      womenFreeEligible: r.womenFreeEligible,
      womenSchemeName: r.womenSchemeName,
      name: r.name,
      headsign: r.headsign,
      origin: r.origin,
      destination: r.destination,
      boardingStopName: r.boardingStopName,
      boardingStopId: r.boardingStopId,
      boardingStopLat: r.boardingStopLat,
      boardingStopLon: r.boardingStopLon,
      baseFareInr: r.baseFareInr,
      maxFareInr: r.maxFareInr,
      dataSourceLabel: r.dataSourceLabel,
      polyline: r.polyline,
      fullTripLoaded: r.fullTripLoaded,
      stops: r.stops.map(({ liveArrivalIso: _la, liveDepartureIso: _ld, ...rest }) => rest),
    }));
    await db.put('static_routes_cache', {
      cacheKey,
      cityId,
      updatedAt: now,
      expiresAt: now + ttlMs,
      routes: staticRoutes,
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

export async function loadStaticCityRoutes(
  cacheKey: string
): Promise<{ routes: BusRoute[]; updatedAt: number } | null> {
  try {
    const db = await getDb();
    if (!db) return null;
    const rec = await db.get('static_routes_cache', cacheKey);
    if (!rec) return null;
    if (Date.now() > rec.expiresAt) {
      await db.delete('static_routes_cache', cacheKey);
      return null;
    }
    return {
      routes: rec.routes.map((sr) => ({
        ...sr,
        buses: [], // Never hydrate live positions or ETAs from static cache
      })),
      updatedAt: rec.updatedAt,
    };
  } catch {
    return null;
  }
}
