/**
 * endEncounter — may this visit be ended as paid?
 *
 * "End encounter" used to mark any visit paid, even one whose claim was never
 * sent. A visit ends when the money says so: the 835 is posted and neither the
 * payer nor the patient owes anything. Otherwise this names what is left.
 */
import { ledgerBalance, type LedgerEntry } from "./ledger";

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** What still stops the visit from closing, in the student's words; null when it can end. */
export function whyEncounterCannotEnd(input: {
  claimSubmitted: boolean;
  remittancePosted: boolean;
  ledger: LedgerEntry[];
  openArItems: number;
}): string | null {
  if (!input.claimSubmitted) return "The claim has not been sent. Submit it on Billing / Claim first.";
  if (!input.remittancePosted) {
    return "No payment is posted yet. Post the 835 (the payer's remittance) on Payments first.";
  }
  const { insuranceBalanceCents, patientBalanceCents } = ledgerBalance(input.ledger);
  if (insuranceBalanceCents > 0) {
    return `The payer still owes ${usd(insuranceBalanceCents)}. Work the denied or resubmitted claim first.`;
  }
  if (patientBalanceCents > 0) {
    return `The patient still owes ${usd(patientBalanceCents)}. Bill and post it in Denials & AR first.`;
  }
  if (input.openArItems > 0) return "An item is still open in Denials & AR. Resolve it first.";
  return null;
}
