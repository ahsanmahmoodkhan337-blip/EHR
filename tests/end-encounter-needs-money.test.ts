import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { whyEncounterCannotEnd } from "../src/domain/endEncounter";
import type { LedgerEntry } from "../src/domain/ledger";

const entry = (type: LedgerEntry["type"], amountCents: number) =>
  ({ id: `${type}${amountCents}`, type, amountCents, eraId: "ERA-1" }) as LedgerEntry;
const paid = [entry("charge", 10000), entry("insurance_payment", -7000), entry("adjustment", -3000)];
const done = { claimSubmitted: true, remittancePosted: true, ledger: paid, openArItems: 0 };

describe("a visit ends as paid only when the money says so", () => {
  test("nothing left to do lets it end", () => {
    expect(whyEncounterCannotEnd(done)).toBeNull();
  });

  test("each unfinished step names itself", () => {
    expect(whyEncounterCannotEnd({ ...done, claimSubmitted: false })).toContain("not been sent");
    expect(whyEncounterCannotEnd({ ...done, remittancePosted: false })).toContain("Post the 835");
    expect(whyEncounterCannotEnd({ ...done, ledger: paid.slice(0, 2) })).toContain("patient still owes $30.00");
    expect(whyEncounterCannotEnd({ ...done, openArItems: 1 })).toContain("Denials & AR");
  });
});

describe("no random answers are shown to a student", () => {
  test("insurance verification and call history read the record", () => {
    const read = (p: string) => readFileSync(join(import.meta.dir, "..", "src", "components", p), "utf8");
    expect(read("PriorAuthPortal/PriorAuthPortal.tsx")).not.toContain("results[Math.floor");
    expect(read("ARVoiceSimulator/ARVoiceSimulator.tsx")).not.toContain("Math.random");
  });
});
