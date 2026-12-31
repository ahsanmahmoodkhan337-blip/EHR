import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { fingerprint, mergeUserData } from "../src/domain/cloudMerge";
import { adoptOtherSpellings, canonicalPhone, phoneSpellings } from "../src/store/phoneKey";

/**
 * Two devices, one student: the older copy never replaces the newer work, and
 * the same number typed another way opens the same record.
 */

if (typeof globalThis.localStorage === "undefined") {
  (globalThis as { localStorage?: unknown }).localStorage = new Window().localStorage;
}

type Row = { phone: string; data: any; updated_at: string };
let cloud: Row[] = [];
let offline = false;
let readDelay = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const copy = <T,>(v: T): T => JSON.parse(JSON.stringify(v));

const client = {
  from: () => ({
    select: () => ({
      in: async (_c: string, phones: string[]) => {
        await sleep(readDelay);
        if (offline) return { data: null, error: { message: "offline" } };
        return { data: copy(cloud.filter((r) => phones.includes(r.phone))), error: null };
      },
      eq: (_c: string, phone: string) => ({
        maybeSingle: async () => ({ data: copy(cloud.find((r) => r.phone === phone) ?? null), error: null }),
      }),
    }),
    upsert: async (row: Row) => {
      if (offline) return { error: { message: "offline" } };
      cloud = [...cloud.filter((r) => r.phone !== row.phone), copy(row)];
      return { error: null };
    },
  }),
};
mock.module("../src/store/supabase", () => ({ supabase: client, isSupabaseConfigured: () => true }));
const P = await import("../src/store/persistence");
const { createEncounter } = await import("../src/store/pipelineEncounter");

const OLD = "2026-12-01T00:00:00.000Z";
const NEW = "2026-12-30T00:00:00.000Z";
const enc = (id: string, note: string) => ({ ...createEncounter(id), scribeNote: note });
const blob = (notes: Record<string, string>, at: string, extra: object = {}): any => ({
  v: 8,
  updatedAt: at,
  currentRole: "scribe",
  pipeline: {
    activePatientId: Object.keys(notes)[0] ?? null,
    encounters: Object.fromEntries(Object.entries(notes).map(([id, n]) => [id, enc(id, n)])),
    demoFillMissingBoxes: false,
    currentRole: "scribe",
  },
  ...extra,
});
const note = (b: any, id: string) => b?.pipeline?.encounters?.[id]?.scribeNote;
const cloudRow = (phone: string) => cloud.find((r) => r.phone === phone)?.data;

// The module remembers which phones it has read, so each test is its own student.
let n = 0;
let phone = "";
beforeEach(() => {
  phone = `0300${String(1000000 + n++)}`;
  cloud = [];
  offline = false;
  readDelay = 0;
});
const onDevice = (b: any, key = phone) => localStorage.setItem(`hh_userdata_${key}`, JSON.stringify(b));
const inCloud = (b: any, at: string, key = phone) => cloud.push({ phone: key, data: b, updated_at: at });
const security = { deviceIds: ["d"], loginLog: [], activeSession: null } as any;

describe("signing in on a second device", () => {
  test("an old laptop copy does not replace newer work from the phone", async () => {
    onDevice(blob({ P1: "old" }, OLD));
    inCloud(blob({ P1: "new" }, NEW), NEW);
    expect(note(await P.syncUserDataFromSupabase(phone), "P1")).toBe("new");
    P.saveUserData(phone, { security });
    await sleep(20);
    expect(note(cloudRow(phone), "P1")).toBe("new");
  });

  test("a page that saves itself while the cloud read is slow does not make old work look new", async () => {
    onDevice(blob({ P1: "old" }, OLD));
    inCloud(blob({ P1: "new" }, NEW), NEW);
    readDelay = 40;
    const reading = P.syncUserDataFromSupabase(phone);
    P.saveUserData(phone, { currentRole: "coder" });
    expect(note(await reading, "P1")).toBe("new");
    await sleep(120);
    expect(note(cloudRow(phone), "P1")).toBe("new");
  });

  test("a patient that exists on one device only is kept", async () => {
    onDevice(blob({ P1: "old", LAPTOP: "only here" }, OLD));
    inCloud(blob({ P1: "new", PHONE: "only there" }, NEW), NEW);
    const merged = await P.syncUserDataFromSupabase(phone);
    expect([note(merged, "P1"), note(merged, "LAPTOP"), note(merged, "PHONE")]).toEqual(["new", "only here", "only there"]);
    await sleep(20);
    expect(note(cloudRow(phone), "LAPTOP")).toBe("only here");
  });

  test("when both devices changed work, the copy not chosen is kept on this device", async () => {
    onDevice(blob({ P1: "old" }, OLD));
    inCloud(blob({ P1: "new" }, NEW), NEW);
    await P.syncUserDataFromSupabase(phone);
    expect(note(JSON.parse(localStorage.getItem(`hh_userdata_conflict_${phone}`)!), "P1")).toBe("old");
  });

  test("work done offline reaches the cloud once the connection is back", async () => {
    onDevice(blob({ P1: "start" }, OLD));
    inCloud(blob({ P1: "start" }, OLD), OLD);
    offline = true;
    await P.syncUserDataFromSupabase(phone);
    P.saveUserData(phone, blob({ P1: "written offline" }, OLD));
    await sleep(20);
    expect(note(cloudRow(phone), "P1")).toBe("start");
    offline = false;
    await P.syncUserDataFromSupabase(phone);
    await sleep(20);
    expect(note(cloudRow(phone), "P1")).toBe("written offline");
  });

  test("cleared encounters stay cleared at the next sign-in", async () => {
    inCloud(blob({ P1: "work" }, OLD), OLD);
    await P.syncUserDataFromSupabase(phone);
    localStorage.removeItem(`hh_userdata_${phone}`);
    await P.clearCloudWork(phone);
    expect(note(await P.syncUserDataFromSupabase(phone), "P1")).toBeUndefined();
  });

  test("the sync bookkeeping stays on the device", async () => {
    P.saveUserData(phone, blob({ P1: "x" }, OLD));
    await sleep(20);
    expect(cloudRow(phone).cloudPrints).toBeUndefined();
    expect(cloudRow(phone).cloudWorkAt).toBeUndefined();
  });
});

describe("the merge rule", () => {
  test("each patient is judged alone: the side that changed since the last sync is kept", () => {
    const synced = { A: "a", B: "b" };
    const local = blob({ A: "a2", B: "b" }, OLD, {
      workUpdatedAt: "2026-12-10",
      cloudWorkAt: "2026-12-05",
      cloudPrints: { A: fingerprint(enc("A", synced.A)), B: fingerprint(enc("B", synced.B)) },
    });
    // Same encounter objects on both sides, so only the note text differs.
    const remote = blob({ A: "a", B: "b2" }, NEW, { workUpdatedAt: "2026-12-20" });
    local.cloudPrints = { A: fingerprint(remote.pipeline.encounters.A), B: fingerprint(local.pipeline.encounters.B) };
    const { merged } = mergeUserData(local, remote, NEW);
    expect([note(merged, "A"), note(merged, "B")]).toEqual(["a2", "b2"]);
  });

  test("the cloud returning keys in another order is not a change", () => {
    expect(fingerprint({ a: 1, b: { c: 2, d: 3 } })).toBe(fingerprint({ b: { d: 3, c: 2 }, a: 1 }));
  });
});

describe("one number, however it is typed", () => {
  test("every common spelling has the same key", () => {
    for (const typed of ["03001234567", "+923001234567", "00923001234567", "3001234567", "0300-1234567", "+92 300 1234567"]) {
      expect(canonicalPhone(typed)).toBe("03001234567");
      expect(phoneSpellings("03001234567")).toContain(typed);
    }
    expect(canonicalPhone("+966559091460")).toBe(canonicalPhone("0559091460"));
    expect(canonicalPhone("+923001234567")).not.toBe(canonicalPhone("+923001234568"));
  });

  test("work saved in the cloud under +92 opens when the student types 0300", async () => {
    inCloud(blob({ P1: "from +92" }, OLD), OLD, `+92${phone.slice(1)}`);
    expect(note(await P.syncUserDataFromSupabase(phone), "P1")).toBe("from +92");
    await sleep(20);
    expect(note(cloudRow(phone), "P1")).toBe("from +92");
    expect(cloudRow(phone).mergedSpellings).toContain(`+92${phone.slice(1)}`);
    expect(cloud).toHaveLength(2); // the old row is not deleted
  });

  test("work on this device under another spelling is adopted once and never deleted", () => {
    const typed = `+92${phone.slice(1)}`;
    onDevice(blob({ P1: "typed another way" }, OLD), typed);
    localStorage.setItem(`hh_dental_track_${typed}`, "dental");
    adoptOtherSpellings(typed, P.mergeSpellingIntoLocal);
    expect(note(P.loadUserData(phone), "P1")).toBe("typed another way");
    expect(localStorage.getItem(`hh_dental_track_${phone}`)).toBe("dental");
    expect(localStorage.getItem(`hh_dental_track_${typed}`)).toBe("dental");
    // A later reset is not undone.
    localStorage.removeItem(`hh_dental_track_${phone}`);
    adoptOtherSpellings(typed, P.mergeSpellingIntoLocal);
    expect(localStorage.getItem(`hh_dental_track_${phone}`)).toBeNull();
  });

  test("another student's work on the same machine is never adopted", () => {
    onDevice(blob({ P1: "someone else" }, OLD), "+923219999999");
    adoptOtherSpellings(phone, P.mergeSpellingIntoLocal);
    expect(P.loadUserData(phone)).toBeNull();
  });
});
