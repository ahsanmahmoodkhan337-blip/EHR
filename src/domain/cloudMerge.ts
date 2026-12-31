/**
 * cloudMerge — which copy of a student's work is kept when two devices differ.
 *
 * The rule before 2026-12-31 spread the local copy over a newer cloud copy, so
 * signing in on a laptop that held last week's record replaced this week's work
 * from the phone, and then saved the old record back to the cloud.
 *
 * The rule now, per patient encounter:
 *   - changed on one side only since this device last agreed with the cloud →
 *     the changed side is kept;
 *   - present on one side only → kept;
 *   - changed on both sides → the more recently worked copy is kept.
 *
 * "Worked" is `workUpdatedAt`, which moves only when the work itself changes. A
 * login or a page opening is not work and never makes an old copy look new.
 */
import type { PersistedUserData } from "../store/persistence";
import { encounterHasWork, type PipelineEncounter } from "../store/pipelineEncounter";

/** JSON with sorted keys: Postgres `jsonb` does not keep key order. */
export function stableJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v: unknown) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : v,
    ) ?? "null"
  );
}

/** Short fingerprint (cyrb53) — tells changed from unchanged, nothing more. */
export function fingerprint(value: unknown): string {
  const text = stableJson(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Bookkeeping, not student work. */
const NOT_WORK = new Set([
  "v",
  "updatedAt",
  "workUpdatedAt",
  "security",
  "mergedSpellings",
  "cloudWorkAt",
  "cloudPrints",
]);

/** The student's work only, without sync bookkeeping. */
export function workOf(blob: Partial<PersistedUserData>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(blob).filter(([k]) => !NOT_WORK.has(k)));
}

export function sameWork(a: Partial<PersistedUserData>, b: Partial<PersistedUserData>): boolean {
  return stableJson(workOf(a)) === stableJson(workOf(b));
}

/** When the work was last changed; a record from before the field uses its save time. */
export function workAt(blob: PersistedUserData): string {
  return blob.workUpdatedAt ?? blob.updatedAt ?? "";
}

/** Fingerprint of every encounter, remembered when device and cloud agree. */
export function encounterPrints(blob: PersistedUserData): Record<string, string> {
  return Object.fromEntries(
    Object.entries(blob.pipeline?.encounters ?? {}).map(([key, enc]) => [key, fingerprint(enc)]),
  );
}

/** Both lists' rows, one per id; the preferred side's version of a shared row. */
function unionById<T extends { id: string }>(preferred?: T[], other?: T[]): T[] | undefined {
  if (!preferred || !other) return preferred ?? other;
  const seen = new Set(preferred.map((row) => row.id));
  return [...other.filter((row) => !seen.has(row.id)), ...preferred];
}

export interface MergeResult {
  merged: PersistedUserData;
  /** The two copies had both moved on, so something had to be chosen. */
  conflict: boolean;
}

/**
 * Join this device's copy with the cloud's.
 * `localWorkedAt` replaces the local work time when the caller knows it is
 * misleading (an old copy touched while the first cloud read was in flight).
 */
export function mergeUserData(
  local: PersistedUserData | null,
  remote: PersistedUserData,
  at: string,
  localWorkedAt?: string,
): MergeResult {
  if (!local) return { merged: remote, conflict: false };

  const updatedAt = local.updatedAt > remote.updatedAt ? local.updatedAt : remote.updatedAt;
  // Device binding and the active session are cross-device truth.
  const security = remote.security ?? local.security;
  const mergedSpellings = [
    ...new Set([...(remote.mergedSpellings ?? []), ...(local.mergedSpellings ?? [])]),
  ];
  const shared = { updatedAt, security, ...(mergedSpellings.length ? { mergedSpellings } : {}) };

  const base = local.cloudWorkAt;
  if (sameWork(local, remote) || (base && workAt(remote) === base)) {
    return { merged: { ...local, ...shared }, conflict: false };
  }
  if (base && workAt(local) === base) {
    return { merged: { ...remote, ...shared }, conflict: false };
  }

  // Both moved on. A device that has never read the cloud holds little more than
  // the worked example, so the cloud is preferred there.
  const neverSynced = base === undefined && local.workUpdatedAt !== undefined;
  const preferLocal = !neverSynced && (localWorkedAt ?? workAt(local)) > workAt(remote);
  const [preferred, other] = preferLocal ? [local, remote] : [remote, local];

  const mine = local.pipeline?.encounters ?? {};
  const theirs = remote.pipeline?.encounters ?? {};
  const encounters: Record<string, PipelineEncounter> = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const a = mine[key];
    const b = theirs[key];
    if (!a || !b) {
      encounters[key] = (a ?? b)!;
      continue;
    }
    const print = local.cloudPrints?.[key];
    if (print && fingerprint(a) === print) encounters[key] = b;
    else if (print && fingerprint(b) === print) encounters[key] = a;
    else if (encounterHasWork(a) !== encounterHasWork(b)) encounters[key] = encounterHasWork(a) ? a : b;
    else encounters[key] = preferLocal ? a : b;
  }

  const pipeline = preferred.pipeline ?? other.pipeline;
  const sequence = Math.max(local.claimSequence ?? 0, remote.claimSequence ?? 0);
  return {
    conflict: true,
    merged: {
      ...other,
      ...preferred,
      ...shared,
      ...(pipeline ? { pipeline: { ...pipeline, encounters } } : {}),
      deniedClaims: unionById(preferred.deniedClaims, other.deniedClaims),
      arCalls: unionById(preferred.arCalls, other.arCalls),
      paRecords: unionById(preferred.paRecords, other.paRecords),
      ...(sequence ? { claimSequence: sequence } : {}),
      workUpdatedAt: at,
    },
  };
}
