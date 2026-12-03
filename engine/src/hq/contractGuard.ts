// Who may write the Contracts fields that move a Dulcy Sign contract (Alex, 2026-12-03: "if something expires and I ask
// him to resend it he should, and make changes or take one out").
//
// Until 2026-12-03 HQ never wrote Action, Status, Contract Review Status, Contract ID or the PDF (it could only draft).
// Now a narrow allow-list:
//   • Status, Contract ID, Original PDF: NEVER written by HQ (Dulcy Sign and its Airtable automation own them).
//   • Action and Contract Review Status: written ONLY by the approved contract card handlers (hq/contractActions.ts:
//     "Resend Contract", "Void Contract", "Change and Resend Contract"), after Alex's ✅ on that exact card. Everything
//     else in HQ (the draft form, Run Change cards, safe writes) still cannot write them.
// No imports: Run Change (agents/runChange.ts) and the draft form (hq/contracts.ts) both use this check.

/** Airtable Contracts (Dulcy Sign). Same id as hq/sales.ts CONTRACTS_T. */
export const CONTRACTS_TABLE = 'tblFhsgZ970B44r1s';
export const ACTION_F = 'fldzJbyf1i20Riex9';
export const STATUS_F = 'fldjdDX4PbGCnnJfB';
export const REVIEW_F = 'fldKQmds0Wm99VKcr';
export const CONTRACT_ID_F = 'fldFPubC1K8GXQ27N';
export const PDF_F = 'fldZhcTDLvo1RBhXg';

/** Never written by HQ, by anyone, ever. */
export const NEVER_WRITE = [STATUS_F /* Status */, CONTRACT_ID_F /* Contract ID */, PDF_F /* Original PDF */] as const;
/** Written only by an approved contract card's handler (hq/contractActions.ts). */
export const CARD_ONLY_WRITE = [ACTION_F /* Action */, REVIEW_F /* Contract Review Status */] as const;
/** Everything the draft form and every other HQ writer leaves out. */
export const HQ_NEVER_WRITE = [...CARD_ONLY_WRITE, ...NEVER_WRITE] as const;

/** The Action values the Dulcy Sign automation runs (airtable/SCHEMA.md → Contracts → Action). */
export const ACTION_VALUES = ['Create draft', 'Issue invitation', 'Resend invitation', 'Void'] as const;
export type ContractActionValue = typeof ACTION_VALUES[number];
/** The Decisions Action of each contract card (hq/contractActions.ts). Owner only everywhere: HQ Decisions, the chat
 *  card, Slack (Alex's own ✅), never auto-approved. Here (no imports) so decisions.ts and the loop can use it. */
export const CONTRACT_CARD_ACTIONS = { resend: 'Resend Contract', void: 'Void Contract', change: 'Change and Resend Contract' } as const;
export const CONTRACT_CARD_ACTION_NAMES: readonly string[] = Object.values(CONTRACT_CARD_ACTIONS);
/** The only Review Status HQ ever writes (and only with an approved card). */
export const APPROVED_TO_SEND = 'Approved to send';

const NAMES: Record<string, string> = { [ACTION_F]: 'Action', [STATUS_F]: 'Status', [REVIEW_F]: 'Contract Review Status', [CONTRACT_ID_F]: 'Contract ID', [PDF_F]: 'Original PDF' };
const valueOf = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? String((v as any).name ?? '') : String(v ?? '')).trim();

/**
 * Why this write to a Contracts row is refused, or null. `allow` is what an approved contract card may write (only
 * hq/contractActions.ts passes it); every other caller passes nothing, so Action and Review Status are refused. Pure.
 */
export function contractWriteProblem(fields: Record<string, unknown>, allow: { action?: readonly string[]; review?: boolean } = {}): string | null {
  for (const k of NEVER_WRITE) if (k in fields) return `${NAMES[k]} is never written by HQ (Dulcy Sign writes it)`;
  if (ACTION_F in fields) {
    const v = valueOf(fields[ACTION_F]);
    if (!allow.action?.includes(v)) return `Action is written only by an approved contract card (resend, void, or change and resend: ask Cole), never by ${allow.action ? `this card ("${v}")` : 'any other change'}`;
  }
  if (REVIEW_F in fields) {
    const v = valueOf(fields[REVIEW_F]);
    if (!allow.review || v !== APPROVED_TO_SEND) return `Contract Review Status is written only by an approved contract card (resend, or change and resend: ask Cole)${allow.review ? `, and only as "${APPROVED_TO_SEND}"` : ''}`;
  }
  return null;
}
