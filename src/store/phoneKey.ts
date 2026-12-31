/**
 * phoneKey — one student, one storage key, however the number is typed.
 *
 * Login has always treated `03001234567`, `+923001234567` and `00923001234567`
 * as the same student, but saved work was keyed by the exact text typed. A
 * student who enrolled one way and signed in another way opened an empty record.
 * Owner decision 2026-12-31: work is keyed by one canonical form.
 *
 * Nothing is deleted when old keys are adopted: records saved under another
 * spelling are copied or merged, and the originals stay where they were.
 */

/** The digits that identify a student, without country code or leading zeros. */
export function normalizePhone(phone: string): string {
  let d = (phone || "").replace(/\D/g, "");
  // Strip international dialing prefix (00)
  if (d.startsWith("00")) d = d.slice(2);
  // Strip common country codes (PK 92, Saudi 966, Qatar 974, India 91) so
  // 03105265337 == +923105265337 == 00923105265337 == 3105265337 and
  // +966559091460 == 0559091460, +97466047531 == 0097466047531.
  const cc = d.match(/^(92|966|974|91)/);
  if (cc && d.length >= 11) d = d.slice(cc[0].length);
  // Strip leading zero(es) from local format
  if (d.startsWith("0")) d = d.replace(/^0+/, "");
  return d;
}

/** The one key form: local format with a leading zero (`03001234567`). */
export function canonicalPhone(phone: string): string {
  const digits = normalizePhone(phone);
  return digits ? `0${digits}` : (phone || "").trim();
}

/** The country code these local digits belong to, when the shape says so. */
function countryCodeFor(digits: string): string | null {
  if (/^3\d{9}$/.test(digits)) return "92";
  if (/^5\d{8}$/.test(digits)) return "966";
  if (/^\d{8}$/.test(digits)) return "974";
  if (/^[6-9]\d{9}$/.test(digits)) return "91";
  return null;
}

/**
 * Every spelling a record may have been saved under, canonical form first.
 * `alsoTyped` carries the exact text the student typed, for unusual spacing.
 */
export function phoneSpellings(phone: string, alsoTyped?: string): string[] {
  const digits = normalizePhone(phone);
  const all = [canonicalPhone(phone)];
  if (digits) {
    all.push(digits, `+${digits}`);
    const cc = countryCodeFor(digits);
    if (cc) all.push(`+${cc}${digits}`, `${cc}${digits}`, `00${cc}${digits}`);
    if (cc === "92") {
      const [a, b] = [digits.slice(0, 3), digits.slice(3)];
      all.push(`0${a}-${b}`, `0${a} ${b}`, `+92 ${a} ${b}`, `+92-${a}-${b}`);
    }
  }
  all.push(phone.trim());
  if (alsoTyped && normalizePhone(alsoTyped) === digits) all.push(alsoTyped.trim());
  return [...new Set(all.filter(Boolean))];
}

/** Per-student localStorage keys, as `<prefix><phone>`. `hh_userdata_` is merged separately. */
const COPIED_PREFIXES = [
  "hh_dental_track_",
  "hh_medical_case_",
  "hh_coding_draft_",
  "hh_ehr_ls_",
  "hh_scores_",
  "hh_streak_",
  "hh_challenges_",
] as const;

/** Set once per student, so a later Reset is not undone by the old spellings. */
const ADOPTED_PREFIX = "hh_phone_key_adopted_";

/** localStorage keys holding `prefix` under another spelling of this phone. */
function otherSpellings(storage: Storage, prefix: string, canonical: string): string[] {
  const target = normalizePhone(canonical);
  const found: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const phone = key.slice(prefix.length);
    if (phone === canonical || !/^\+?[\d\s()-]{7,}$/.test(phone)) continue;
    if (normalizePhone(phone) === target) found.push(key);
  }
  return found;
}

/**
 * Bring work saved on this device under another spelling to the canonical key.
 * Runs once per student per device. A key that already exists is never replaced.
 * `mergeUserData` joins `hh_userdata_` records, where two spellings can both
 * hold real encounters.
 */
export function adoptOtherSpellings(
  phone: string,
  mergeUserData: (canonical: string, olderRaw: string) => void,
): void {
  try {
    const storage = localStorage;
    const canonical = canonicalPhone(phone);
    if (!normalizePhone(phone) || storage.getItem(ADOPTED_PREFIX + canonical)) return;
    for (const prefix of COPIED_PREFIXES) {
      if (storage.getItem(prefix + canonical) !== null) continue;
      const source = otherSpellings(storage, prefix, canonical)[0];
      const value = source ? storage.getItem(source) : null;
      if (value !== null) storage.setItem(prefix + canonical, value);
    }
    for (const key of otherSpellings(storage, "hh_userdata_", canonical)) {
      const raw = storage.getItem(key);
      if (raw) mergeUserData(canonical, raw);
    }
    storage.setItem(ADOPTED_PREFIX + canonical, new Date().toISOString());
  } catch (e) {
    // Not marked as adopted, so the next sign-in tries again.
    console.warn("phoneKey: could not adopt work saved under another spelling", e);
  }
}
