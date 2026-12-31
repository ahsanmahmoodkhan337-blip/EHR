/**
 * Persistence — Per-user two-layer storage for appointments and encounter state
 *
 * Layer 1 (always on): localStorage keyed by the logged-in student's phone.
 *   Every student's data lives under `hh_userdata_<phone>`, so it survives
 *   refresh and follows the student across sessions on the same device.
 *
 * Layer 2 (optional): Supabase sync for cross-device continuity. Falls back
 *   silently to localStorage-only when the `user_data` table does not exist
 *   yet (e.g. Supabase not provisioned / env vars missing) — same graceful
 *   degradation pattern as accessStore.syncFromSupabase().
 *
 * This module is storage-agnostic: the patientStore, pipelineStore and the
 * appointment state in routes/index.tsx each read/write their own slice of
 * the same per-user blob via `loadUserData` / `saveUserData`.
 */
import { supabase } from "./supabase";
import type { CaseState } from "./patientStore";
import type { DeniedClaim, ARCallRecord, PARecordStore, Role } from "./pipelineStore";
import {
  encounterKey,
  normalizePipelineStore,
  type ClaimFormData,
  type PipelineEncounter,
  type PipelineStoreState,
} from "./pipelineEncounter";
import { MEDICAL_PROVIDER_PROFILE } from "../data/claims/providerProfile";
import {
  frequencyFromResubmissionCode,
  typeOfBillDefaultForPos,
} from "../data/claims/typeOfBill";
import type { Appointment } from "../components/TabsEpic/DailySchedule";
import type { AccountSecurityState } from "./accountSecurity";
import { migrateClaimData } from "../utils/claimAutoFill";
import { claimNumberSequence, claimStatusFromLegacy, mintClaimNumber } from "../domain/claimStatus";
import { appendStatusEvent, makeStatusEvent } from "../domain/statusEvent";
import { encounterPrints, mergeUserData, sameWork, workAt } from "../domain/cloudMerge";
import { phoneSpellings } from "./phoneKey";
import { describeStorageError, markFailed, writeAutosaved } from "./autosave";

const STORAGE_PREFIX = "hh_userdata_";
/**
 * v2 added the structured CMS-1500 record (`pipeline.claimForm`).
 * v3 made the pipeline one encounter per patient (`activePatientId` +
 * `encounters`), so picking a patient loads their work instead of wiping it.
 * v4 is the status engine (`specs/status-engine.md` §8): every claim gets a
 * claim number, a claim status, and a MIGRATED timeline entry. Nothing is
 * invented — no `accepted`, no money, no CARC.
 * v5 is money cycle slice 2: every encounter gains `remittances` (the 835s the
 * payer sent) and `ledger` (the posted money). Both start empty on a migrated
 * record — no payment, no adjustment and no patient balance is invented for a
 * claim that was saved before the ledger existed, and a claim status carried
 * from v4 stays exactly what it said.
 * v6 is money cycle slice 3: every encounter gains `arItems` — what the student
 * has done to each AR work-queue item. It starts empty, because the queue itself
 * is derived from the posted 835 and the ledger: nothing is invented, no item is
 * marked worked, and no money moves on a migrated record. A claim saved with a
 * posted 835 gets its queue items the moment the record loads, because they were
 * always in the money — they were only never shown.
 * v7 is the CMS-1500 field-table corrections: box 9's other-coverage block now
 * prints 9a / 9b / 9d as their own boxes, so a claim saved before this — whose
 * `otherInsurancePlan` held `planName · groupNumber` — is split, first part to
 * 9d and second to 9a, with nothing dropped. Every claim also gains box 25's
 * SSN/EIN indicator (from the provider profile the claim was built from), 24I
 * `XX` on every service line (24J is an NPI on every path), and the new boxes
 * blank. Nothing is invented: a value the old record never held stays empty.
 * v8 is the UB-04 (CMS-1450) field table. Every claim gains the institutional
 * locators — type of bill, statement period, admission and discharge boxes,
 * condition / occurrence / value codes, the payer block 50–65, the diagnosis
 * block 66–72, the procedure block 73–74, the provider block 76–79, remarks and
 * the code-code field — and every service line gains locator 42 (revenue code)
 * and 48 (non-covered charges). A saved claim's values are carried forward
 * verbatim; the new locators start blank, except the two that are facts rather
 * than data about the patient: locator 4 is derived from the service line's own
 * place of service, and locator 66 is "0" because this simulator only codes
 * ICD-10-CM. No revenue code, no admission and no authorisation is invented.
 */
const BLOB_VERSION = 8;

export interface PersistedUserData {
  v: number;
  updatedAt: string;
  appointments?: Appointment[];
  caseStates?: Record<string, CaseState>;
  pipeline?: PipelineStoreState;
  currentRole?: Role;
  deniedClaims?: DeniedClaim[];
  arCalls?: ARCallRecord[];
  paRecords?: PARecordStore[];
  security?: AccountSecurityState;
  /**
   * The highest claim-number sequence this student has ever minted, shared by
   * both tracks (`store/claimSequence.ts`). Optional and additive: a record
   * saved before it existed simply has none, and the sequence reads the claim
   * numbers still on the record instead. Nothing is invented, and no claim
   * number already saved is changed by its absence.
   */
  claimSequence?: number;
  /**
   * When the student's work last changed. `updatedAt` also moves on a login, so
   * it cannot say which device holds the newer work. Optional and additive.
   */
  workUpdatedAt?: string;
  /** Other spellings of this phone whose cloud rows are already joined in. */
  mergedSpellings?: string[];
  /** This device only: the cloud's work time when the two last agreed. */
  cloudWorkAt?: string;
  /** This device only: each encounter's fingerprint at that moment. */
  cloudPrints?: Record<string, string>;
}

/** localStorage key for a given phone. */
export function userDataKey(phone: string): string {
  return `${STORAGE_PREFIX}${phone}`;
}

/**
 * Schema migration.
 * v1 → v2 back-fills `pipeline.claimForm` from the legacy `claimData` box map
 * and makes sure the new fields exist, so a student who had a claim open before
 * the CMS-1500 replica shipped keeps their data.
 * v2 → v3 turns the single stored encounter into that patient's encounter in
 * the per-patient map, so a student mid-workflow keeps their place.
 * v3 → v4 (status engine, `specs/status-engine.md` §8) gives every claim a claim
 * number, a claim status read from the old `PipelineStatus`, and one MIGRATED
 * timeline entry saying exactly what was migrated. The rules, in order:
 *   - `pending` / `charted` / `coded` → no claim (null number, null status);
 *   - `billed` → `submitted` — **never `accepted`**, because no 277CA happened;
 *   - `denied` → `denied`, and the old denial code string is carried **verbatim**
 *     in the entry's text — never translated into a CARC;
 *   - `paid` → `paid` with no `amountCents` (invent no money) and `migrated`;
 *   - `reprocessed` → `reprocessed`;
 *   - an encounter with an open claim form but no recorded claim status starts as
 *     a `draft` claim: it exists, nothing was submitted, and nothing is claimed;
 *   - `deniedClaims` rows keep every field, gain `patientId` / `claimId` /
 *     `claimNumber`, and a row whose old `encounterId` was `"unknown"` keeps its
 *     place in the unassigned bucket instead of being dropped.
 * `caseStates.*` are not migrated: they were never persisted, so they are
 * projections now, not a source of truth.
 *
 * v4 → v5 adds `remittances` and `ledger` to every encounter (normalised to
 * empty arrays by `normalizeEncounter`) and changes nothing else: a claim saved
 * before the ledger existed keeps its status and gains no money.
 */
function migrateBlob(parsed: PersistedUserData): PersistedUserData {
  if ((parsed.v ?? 1) >= BLOB_VERSION) return parsed;
  const pipeline = parsed.pipeline as unknown as
    | (Partial<PipelineEncounter> & { claimForm?: PipelineEncounter["claimForm"] })
    | undefined;
  if (pipeline && !("encounters" in pipeline)) {
    if (!pipeline.claimForm) pipeline.claimForm = migrateClaimData(pipeline.claimData ?? {});
    if (!Array.isArray(pipeline.codingLines)) pipeline.codingLines = [];
  }
  const normalized = pipeline
    ? normalizePipelineStore(pipeline, parsed.currentRole ?? "scribe")
    : parsed.pipeline;
  // The blob's own timestamp, so a reload does not keep re-dating the migration.
  const at = parsed.updatedAt || new Date().toISOString();
  const migrated = normalized ? migratePipelineToV4(normalized, at) : normalized;
  const withClaims = migrated ? migrateClaimFormsToV7(migrated) : migrated;
  const withUb04 = withClaims ? migrateClaimsToV8(withClaims) : withClaims;
  return {
    ...parsed,
    pipeline: withUb04,
    deniedClaims:
      parsed.deniedClaims && withUb04
        ? migrateDeniedClaimsToV4(parsed.deniedClaims, withUb04.encounters)
        : parsed.deniedClaims,
    v: BLOB_VERSION,
  };
}

/**
 * v6 → v7 — the CMS-1500 field-table corrections, applied to every saved claim.
 *
 * A claim saved before this build holds `otherInsurancePlan` =
 * `"planName · groupNumber"`, because the two were joined for what was then
 * labelled 9a. The paper now prints the group number in 9a and the plan name in
 * 9d, so the value is split on that separator: the first part becomes 9d, the
 * rest becomes 9a, and nothing is dropped. 24I is `XX` on every line because
 * 24J is an NPI on every path, and box 25's SSN/EIN indicator comes from the
 * provider profile the claim was built from — both profiles are EIN. The new
 * boxes (9b, 10d, 11a SEX, 15 QUAL.) start blank: the old record never held
 * them, and inventing them would teach a value the student never captured.
 */
export function migrateClaimFormToV7(form: ClaimFormData): ClaimFormData {
  const next: ClaimFormData = { ...form };

  const joined = String(next.otherInsurancePlan ?? "");
  if (!next.otherInsuredPolicyGroup && joined.includes(" · ")) {
    const at = joined.indexOf(" · ");
    next.otherInsurancePlan = joined.slice(0, at).trim();
    next.otherInsuredPolicyGroup = joined.slice(at + 3).trim();
  }

  next.otherInsuredPolicyGroup = next.otherInsuredPolicyGroup ?? "";
  next.otherInsuredDob = next.otherInsuredDob ?? "";
  next.otherInsuredSex = next.otherInsuredSex ?? "";
  next.claimCodes = next.claimCodes ?? "";
  next.insuredSex = next.insuredSex ?? "";
  next.similarIllnessQualifier = next.similarIllnessQualifier ?? "";
  next.federalTaxIdType = next.federalTaxIdType || MEDICAL_PROVIDER_PROFILE.taxIdType;
  next.serviceLines = (next.serviceLines ?? []).map((line) => ({
    ...line,
    idQualifier: line.idQualifier || "XX",
  }));
  return next;
}

/** Apply the v7 claim corrections to every encounter that has a claim open. */
function migrateClaimFormsToV7(store: PipelineStoreState): PipelineStoreState {
  const encounters: Record<string, PipelineEncounter> = {};
  for (const [key, encounter] of Object.entries(store.encounters)) {
    encounters[key] = encounter.claimForm
      ? { ...encounter, claimForm: migrateClaimFormToV7(encounter.claimForm) }
      : encounter;
  }
  return { ...store, encounters };
}

/** The UB-04 locators this build adds, all of them blank unless noted. */
const UB04_BLANK_LOCATORS = [
  "medicalRecordNumber",
  "statementFrom",
  "statementThrough",
  "admissionDate",
  "admissionHour",
  "admissionType",
  "admissionSource",
  "dischargeHour",
  "patientStatus",
  "conditionCodes",
  "accidentState",
  "occurrenceCodes",
  "occurrenceSpan",
  "responsibleParty",
  "valueCodes",
  "releaseOfInformation",
  "assignmentOfBenefits",
  "otherProviderIdQualifier",
  "otherProviderId",
  "insuredGroupName",
  "insuranceGroupNumber",
  "treatmentAuthorizationCode",
  "documentControlNumber",
  "admittingDiagnosis",
  "patientReasonVisit",
  "ppsCode",
  "eciCode",
  "principalProcedureCode",
  "principalProcedureDate",
  "principalProcedureQualifier",
  "otherProcedureCode",
  "otherProcedureDate",
  "attendingQualifier",
  "attendingLastName",
  "attendingFirstName",
  "operatingProviderNpi",
  "otherProviderNpi",
  "otherProviderNpi2",
  "remarks",
  "codeCodeA",
  "codeCodeB",
  "codeCodeC",
  "codeCodeD",
] as const;

/**
 * v7 → v8 — the UB-04 (CMS-1450) field table.
 *
 * The institutional locators are added to every saved claim, blank, so a claim
 * worked before the UB-04 existed opens on the institutional paper with its
 * patient, codes and charges intact and every other box empty. Two locators are
 * not blank, because they are facts the record already holds rather than data
 * about the patient:
 *
 *  - locator 4 (type of bill) is the service line's own place of service read
 *    back through `POS_TYPE_OF_BILL_DEFAULTS`, with the frequency digit taken
 *    from the resubmission code the claim already carries;
 *  - locator 66 is "0" — this simulator only ever codes ICD-10-CM.
 *
 * Every service line gains locator 42 (revenue code, blank — it is the Coder's
 * decision) and locator 48 (non-covered charges, 0).
 */
export function migrateClaimFormToV8(
  form: PipelineEncounter["claimForm"],
): PipelineEncounter["claimForm"] {
  if (!form) return form;
  const next = { ...form } as ClaimFormData & Record<string, unknown>;

  for (const key of UB04_BLANK_LOCATORS) {
    if (next[key] === undefined || next[key] === null) next[key] = "";
  }
  if (typeof next.coveredDays !== "number") next.coveredDays = 0;
  if (typeof next.priorPayments !== "number") next.priorPayments = 0;
  if (typeof next.estimatedAmountDue !== "number") next.estimatedAmountDue = 0;
  if (!next.diagnosisVersion) next.diagnosisVersion = "0";
  if (!next.principalDiagnosis) next.principalDiagnosis = next.diagnosisCodes?.[0] ?? "";
  if (!next.otherDiagnoses) next.otherDiagnoses = (next.diagnosisCodes ?? []).slice(1).join(", ");

  const lines = next.serviceLines ?? [];
  next.serviceLines = lines.map((line) => ({
    ...line,
    revenueCode: line.revenueCode ?? "",
    nonCovered: typeof line.nonCovered === "number" ? line.nonCovered : 0,
  }));

  if (!next.typeOfBill) {
    const pos = lines[0]?.placeOfService ?? "";
    const fallback = typeOfBillDefaultForPos(pos);
    if (fallback?.typeOfBill) {
      next.typeOfBill = `${fallback.typeOfBill.slice(0, 2)}${frequencyFromResubmissionCode(
        next.resubmissionCode,
      )}`;
    }
  }

  return next as PipelineEncounter["claimForm"];
}

/** Apply the v8 UB-04 migration to every encounter that has a claim open. */
function migrateClaimsToV8(store: PipelineStoreState): PipelineStoreState {
  const encounters: Record<string, PipelineEncounter> = {};
  for (const [key, encounter] of Object.entries(store.encounters)) {
    encounters[key] = encounter.claimForm
      ? { ...encounter, claimForm: migrateClaimFormToV8(encounter.claimForm) }
      : encounter;
  }
  return { ...store, encounters };
}

/**
 * Give every claim in a v3 store a number, a status and its MIGRATED entry.
 * Numbers continue past the highest one already present, so a number is never
 * reused and a re-run cannot mint a second one for the same claim.
 */
function migratePipelineToV4(store: PipelineStoreState, at: string): PipelineStoreState {
  let sequence = Object.values(store.encounters).reduce(
    (max, enc) => Math.max(max, claimNumberSequence(enc.claimNumber)),
    0,
  );
  const nextNumber = () => mintClaimNumber((sequence += 1));

  const encounters: Record<string, PipelineEncounter> = {};
  for (const [key, encounter] of Object.entries(store.encounters)) {
    encounters[key] = migrateEncounterToV4(encounter, at, nextNumber);
  }
  return { ...store, encounters };
}

function migrateEncounterToV4(
  encounter: PipelineEncounter,
  at: string,
  nextNumber: () => string,
): PipelineEncounter {
  // Already migrated (or written by this build): leave it exactly as it is.
  if (encounter.claimNumber) return encounter;

  const legacyStatus = encounter.status;
  const recorded = claimStatusFromLegacy(legacyStatus);
  const claimExists = recorded !== null || !!encounter.claimForm;
  if (!claimExists) {
    return {
      ...encounter,
      claimNumber: null,
      claimStatus: null,
      claimStatusMigrated: false,
      holds: [],
      statusEvents: encounter.statusEvents ?? [],
    };
  }

  const claimNumber = nextNumber();
  const claimStatus = recorded ?? "draft";
  const event = makeStatusEvent(
    {
      entityType: "claim",
      entityId: claimNumber,
      patientId: encounter.patientId,
      claimNumber,
      at,
      from: null,
      to: claimStatus,
      by: "system",
      jobRole: "system",
      reasonCode: "MIGRATED",
      reason: migrationReason(legacyStatus, recorded, encounter.denialInfo?.code),
    },
    encounter.statusEvents,
  );

  return {
    ...encounter,
    claimNumber,
    claimStatus,
    claimStatusMigrated: true,
    holds: [],
    statusEvents: appendStatusEvent(encounter.statusEvents ?? [], event),
  };
}

/**
 * One plain-English sentence saying what the old record held. The old denial
 * code is quoted exactly as saved — this migration assigns no CARC, because
 * translating an unrecognised string into one would teach the wrong code.
 */
function migrationReason(
  legacyStatus: PipelineEncounter["status"],
  recorded: ReturnType<typeof claimStatusFromLegacy>,
  denialCode: string | undefined,
): string {
  if (!recorded) {
    return `Migrated from an earlier saved record: a claim was open on this encounter but its status was never recorded, so it starts as a draft. Nothing has been submitted.`;
  }
  switch (recorded) {
    case "submitted":
      return `Migrated from an earlier saved record: status "${legacyStatus}" → submitted. No 277CA was ever recorded, so this claim is not shown as accepted.`;
    case "denied":
      return denialCode
        ? `Migrated from an earlier saved record: status "${legacyStatus}". The denial code as saved was "${denialCode}" — carried over exactly as recorded, with no CARC assigned.`
        : `Migrated from an earlier saved record: status "${legacyStatus}". No denial code was recorded.`;
    case "paid":
      return `Migrated from an earlier saved record: status "${legacyStatus}". No payment amount was recorded, so none is shown.`;
    case "reprocessed":
      return `Migrated from an earlier saved record: status "${legacyStatus}".`;
    default:
      return `Migrated from an earlier saved record: status "${legacyStatus}".`;
  }
}

/**
 * `deniedClaims` rows carry their patient and their claim number after v4.
 * A row whose old `encounterId` was `"unknown"` lands in the unassigned bucket
 * (patientId null) and is kept, never dropped — the AR screen shows it as a
 * claim with no patient attached.
 */
function migrateDeniedClaimsToV4(
  rows: DeniedClaim[],
  encounters: Record<string, PipelineEncounter>,
): DeniedClaim[] {
  return rows.map((row) => {
    const rawId = row.encounterId;
    const patientId = row.patientId ?? (rawId && rawId !== "unknown" ? rawId : null);
    const encounter = patientId ? encounters[encounterKey(patientId)] : undefined;
    const claimNumber = row.claimNumber ?? encounter?.claimNumber ?? undefined;
    return {
      ...row,
      patientId,
      // The claim number is this build's claim identity, so the id mirrors it.
      claimId: row.claimId ?? claimNumber,
      claimNumber,
    };
  });
}


/** Read the full per-user blob from localStorage (null when absent/corrupt). */
export function loadUserData(phone: string | null | undefined): PersistedUserData | null {
  if (!phone) return null;
  try {
    const raw = localStorage.getItem(userDataKey(phone));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedUserData;
    if (!parsed || typeof parsed !== "object") return null;
    return migrateBlob(parsed);
  } catch (e) {
    console.warn("loadUserData: failed to parse storage for", phone, e);
    return null;
  }
}

/**
 * Write a slice of the per-user blob. Merges into whatever is already stored
 * for this phone so the patient and pipeline stores never clobber each other.
 * Layer 2 (Supabase) is fire-and-forget; failures are logged, never thrown.
 */
export function saveUserData(phone: string | null | undefined, slice: Partial<PersistedUserData>): void {
  if (!phone) return;
  let blob: PersistedUserData;
  try {
    const existing = loadUserData(phone);
    const now = new Date().toISOString();
    blob = { ...existing, ...slice, v: BLOB_VERSION, updatedAt: now };
    // Signing in and opening a page save too. Only a real change to the work
    // moves its time — otherwise an old copy looks newer than the cloud's.
    if (!sessionStartWorkAt.has(phone)) {
      sessionStartWorkAt.set(phone, existing ? workAt(existing) : "");
    }
    const changed = !sameWork(existing ?? {}, blob);
    blob.workUpdatedAt = changed ? now : existing ? workAt(existing) : "";
    // A record from before these fields: "" = last agreement unknown.
    if (existing && existing.workUpdatedAt === undefined) blob.cloudWorkAt ??= "";
  } catch (e) {
    // Building the blob failed, so nothing was written. Say so rather than
    // leaving the student believing the screen is saved (spec item 9).
    markFailed("Encounter", describeStorageError(e));
    console.warn("saveUserData: could not build the record for", phone, e);
    return;
  }
  // The write reports itself: "saving" → "saved at HH:MM", or "not saved" with
  // the reason and a retry. It is never silent (plan: Known Risks).
  const wrote = writeAutosaved(userDataKey(phone), JSON.stringify(blob), "Encounter");
  if (wrote) {
    // Layer 2 — cross-device sync. Never blocks the UI, and never changes what
    // the indicator says about the local copy the student is relying on.
    void pushToSupabase(phone);
  }
}

/** Remove this user's local copy entirely (used only on explicit data reset). */
export function clearUserData(phone: string | null | undefined): void {
  if (!phone) return;
  try {
    localStorage.removeItem(userDataKey(phone));
  } catch (e) {
    console.warn("clearUserData failed for", phone, e);
  }
}

// ─── Cross-device sync ─────────────────────────────────────────────

/** Phones whose cloud copy has been read since this page loaded. */
const pulled = new Set<string>();
/** Phones whose cloud read has failed since this page loaded (offline work). */
const pullFailed = new Set<string>();
/** When each phone's work was last changed, as of this page's first save. */
const sessionStartWorkAt = new Map<string, string>();
/** One push at a time per phone, so an older save can never land last. */
const pushes = new Map<string, Promise<void>>();

/** A store that holds work in memory: saves what is pending, takes what arrives. */
export interface WorkHolder {
  flush: () => void;
  apply: (merged: PersistedUserData) => void;
}
const holders = new Set<WorkHolder>();
export function connectWorkHolder(holder: WorkHolder): () => void {
  holders.add(holder);
  return () => {
    holders.delete(holder);
  };
}

/** Where the other copy goes when two devices changed the same work. */
function conflictKey(phone: string): string {
  return `hh_userdata_conflict_${phone}`;
}

function storeMerged(phone: string, before: PersistedUserData | null, merged: PersistedUserData): void {
  localStorage.setItem(userDataKey(phone), JSON.stringify(merged));
  if (before && sameWork(before, merged)) return;
  for (const holder of [...holders]) holder.apply(merged);
}

/**
 * Read this phone's cloud copy and join it with this device's
 * (`domain/cloudMerge.ts`). Resolves to the joined blob, or the local one when
 * Supabase is unavailable. `typedPhone` is the exact text typed at login, so a
 * row saved under an unusual spelling is still found.
 */
export async function syncUserDataFromSupabase(
  phone: string | null | undefined,
  typedPhone?: string,
): Promise<PersistedUserData | null> {
  if (!phone) return null;
  if (!supabase) return loadUserData(phone); // local-only mode — localStorage is source of truth
  try {
    const { data, error } = await supabase
      .from("user_data")
      .select("phone, data, updated_at")
      .in("phone", phoneSpellings(phone, typedPhone));
    if (error) {
      // Table missing / no permission / offline — degrade to localStorage.
      pullFailed.add(phone);
      console.warn("syncUserDataFromSupabase: Supabase unavailable, using localStorage:", error.message);
      return loadUserData(phone);
    }

    // Typing still waiting for its debounced save belongs in the comparison.
    for (const holder of [...holders]) holder.flush();
    const before = loadUserData(phone);
    const rows = ((data ?? []) as { phone: string; data: unknown }[]).filter(
      (row) => row.data && typeof row.data === "object",
    );
    const own = rows.find((row) => row.phone === phone);
    const at = new Date().toISOString();

    let merged = before;
    let cloudWorkAt: string | null = null;
    let cloudPrints: Record<string, string> = {};
    if (own) {
      const remote = migrateBlob(own.data as PersistedUserData);
      cloudWorkAt = workAt(remote);
      cloudPrints = encounterPrints(remote);
      const result = mergeUserData(
        before,
        remote,
        at,
        // First read of this page, nothing failed: anything stamped since the
        // page opened is start-up housekeeping, not hours of newer work.
        !pulled.has(phone) && !pullFailed.has(phone) ? sessionStartWorkAt.get(phone) : undefined,
      );
      if (result.conflict && before) {
        try {
          localStorage.setItem(conflictKey(phone), JSON.stringify(before));
        } catch {
          /* no room for the safety copy — the joined record is still saved */
        }
      }
      merged = result.merged;
    }
    // Rows left by another spelling of the same number, each joined in once.
    for (const row of rows) {
      if (row === own || merged?.mergedSpellings?.includes(row.phone)) continue;
      merged = joinSpelling(merged, migrateBlob(row.data as PersistedUserData), row.phone, at);
    }

    pulled.add(phone);
    if (!merged) return null;
    merged = { ...merged, cloudWorkAt: cloudWorkAt ?? merged.cloudWorkAt, cloudPrints };
    storeMerged(phone, before, merged);
    if (cloudWorkAt !== workAt(merged)) void pushToSupabase(phone);
    return merged;
  } catch (e) {
    pullFailed.add(phone);
    console.warn("syncUserDataFromSupabase: sync failed, using localStorage:", e);
    return loadUserData(phone);
  }
}

/** Join a record saved under another spelling; `into` keeps its own security slice. */
function joinSpelling(
  into: PersistedUserData | null,
  other: PersistedUserData,
  spelling: string,
  at: string,
): PersistedUserData {
  const { cloudWorkAt: _at, cloudPrints: _prints, ...incoming } = other;
  // Compared by work time alone: these two records never agreed on anything.
  const bare = into ? { ...into, cloudWorkAt: "", cloudPrints: undefined } : null;
  const { merged } = mergeUserData(bare, incoming, at);
  return {
    ...merged,
    security: into?.security ?? incoming.security,
    mergedSpellings: [...new Set([...(merged.mergedSpellings ?? []), spelling])],
    workUpdatedAt: at,
  };
}

/** Join a local record saved under another spelling into this phone's record. */
export function mergeSpellingIntoLocal(phone: string, raw: string): void {
  const other = migrateBlob(JSON.parse(raw) as PersistedUserData);
  const into = loadUserData(phone);
  const at = new Date().toISOString();
  const { mergedSpellings: _local, ...joined } = joinSpelling(into, other, phone, at);
  // The cloud row under that spelling may be newer, so it is still to be read.
  const blob: PersistedUserData = {
    ...joined,
    v: BLOB_VERSION,
    workUpdatedAt: into ? at : workAt(other),
    cloudWorkAt: "",
    ...(into?.mergedSpellings ? { mergedSpellings: into.mergedSpellings } : {}),
  };
  localStorage.setItem(userDataKey(phone), JSON.stringify(blob));
}

/**
 * Send this device's copy to the cloud, after the cloud's copy has been read at
 * least once. A push before that read is what let an old laptop erase newer work.
 */
function pushToSupabase(phone: string): Promise<void> {
  const next = (pushes.get(phone) ?? Promise.resolve()).then(() => pushNow(phone));
  pushes.set(phone, next);
  return next;
}

async function pushNow(phone: string): Promise<void> {
  if (!supabase) return; // local-only mode
  if (!pulled.has(phone)) {
    await syncUserDataFromSupabase(phone);
    if (!pulled.has(phone)) return; // offline — the next save tries again
  }
  const blob = loadUserData(phone);
  if (!blob) return;
  const { cloudWorkAt: _at, cloudPrints: _prints, ...row } = blob;
  try {
    const { error } = await supabase
      .from("user_data")
      .upsert({ phone, data: row, updated_at: blob.updatedAt }, { onConflict: "phone" });
    if (error) {
      console.warn("pushToSupabase: upsert failed (table may not exist yet):", error.message);
      return;
    }
    // Device and cloud agree as of what was just sent.
    const latest = loadUserData(phone);
    if (latest) {
      localStorage.setItem(
        userDataKey(phone),
        JSON.stringify({ ...latest, cloudWorkAt: workAt(blob), cloudPrints: encounterPrints(blob) }),
      );
    }
  } catch (e) {
    console.warn("pushToSupabase: sync skipped:", e);
  }
}

/**
 * After Reset deleted the encounters here, clear them in the cloud too —
 * otherwise the next sign-in brings the deleted work straight back.
 */
export async function clearCloudWork(phone: string): Promise<void> {
  if (!supabase) return;
  const at = new Date().toISOString();
  try {
    await (pushes.get(phone) ?? Promise.resolve());
    const { data } = await supabase.from("user_data").select("data").eq("phone", phone).maybeSingle();
    const before = (data?.data ?? {}) as Partial<PersistedUserData>;
    const { error } = await supabase.from("user_data").upsert(
      {
        phone,
        data: {
          v: BLOB_VERSION,
          updatedAt: at,
          workUpdatedAt: at,
          security: before.security,
          // Rows under another spelling must not refill what was just cleared.
          mergedSpellings: phoneSpellings(phone).filter((p) => p !== phone),
        },
        updated_at: at,
      },
      { onConflict: "phone" },
    );
    if (error) console.warn("clearCloudWork: the cloud copy was not cleared:", error.message);
  } catch (e) {
    console.warn("clearCloudWork: the cloud copy was not cleared:", e);
  }
}

/** True when any persisted per-user blob exists on this device. */
export function hasLocalUserData(phone: string | null | undefined): boolean {
  return phone ? loadUserData(phone) !== null : false;
}