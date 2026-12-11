// The formulas the engine runs on Emails, for `airtable-area check emails`: built by the engine's own code (HQ inbox,
// stats, Echo follow-ups, Sean waiting, client portal, reply review) exactly as it runs them, plus the literal ones.
import '../stages/index.js'; // first, as in the engine: followups.ts is part of an import loop through the stage list
import { waitingFormula } from '../agents/emailsFields.js';
import { dueFormula } from '../agents/followups.js';
import { inboxFormula } from '../hq/inbox.js';
import { statsFormula } from '../hq/inboxStats.js';
import { emailsFormula } from '../hq/portal.js';
import { reviewRowsFormula } from '../hq/replyReview.js';
import type { CheckFormula } from './move.js';

export function emailsCheckFormulas(): CheckFormula[] {
  const ago = (d: number) => `DATEADD(NOW(),-${d},'days')`;
  return [
    { formula: inboxFormula() },
    { formula: statsFormula() },
    { formula: dueFormula() },
    { formula: waitingFormula(14) }, { formula: waitingFormula(14, true) },
    { formula: emailsFormula() },
    { formula: reviewRowsFormula([2, 66], true), sortField: 'fldb1GEPgDTyJPm2v', sortDesc: true },
    { formula: `{Dulcy Reply Agent State}='Needs Approval'` },
    { formula: `{Dulcy Reply Agent Human Action}='Skip'` },
    { formula: `AND({Lead Status}='Bounced',IS_AFTER({Status timestamp},${ago(30)}))`, sortField: 'Status timestamp', sortDesc: true },
    { formula: `OR(IS_AFTER({Latest Reply Time},${ago(7)}),IS_AFTER({Meeting Booked At},${ago(7)}),IS_AFTER({Date of Call Booked},${ago(7)}))` },
    { formula: `OR(IS_AFTER({Meeting Booked At},${ago(2)}),AND({Opportunity Status}='WON',IS_AFTER(LAST_MODIFIED_TIME({Opportunity Status}),${ago(2)})))` },
    { formula: `AND({Workspace ID (Bison)}&''='2',IS_AFTER({Latest Reply Time},${ago(30)}))` },
    { formula: `AND({Workspace ID (Bison)}='66',{Latest Reply}!='')`, sortField: 'Latest Reply Time', sortDesc: true },
    { formula: `IS_AFTER(LAST_MODIFIED_TIME(),${ago(1)})` },
    { formula: `{Pipeline Stage}='Booked Meeting'` },
  ];
}
