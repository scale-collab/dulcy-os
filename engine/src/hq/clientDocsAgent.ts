// The agents' read of a client's documents: Atlas's campaign plan and Scribe's copy (and so their proof search) get
// them as client facts. Two sources, both THIS client's only:
//   - uploads from the new portal (clientDocs.ts), kept under the group's main record;
//   - the Documents table rows the old Softr portal showed (2026-11-30, portalFiles.ts): case studies, proof, scripts
//     (title, the description with the case study's summary, the file names).
// Any record of the client's Workspace IDs group finds both. Never throws: no documents = ''.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { clientDocsText, DOCS_AGENT_CHARS } from './clientDocs.js';

export async function clientDocsFor(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, at: Pick<HqAirtable, 'list'>, wsRec: string): Promise<string> {
  try {
    // Loaded here, not at the top: portal.ts pulls in modules that import the agents (an import cycle at start-up).
    const { resolvePortalClient, cachedWs, groupOf } = await import('./portal.js');
    const main = (await resolvePortalClient(at, wsRec).catch(() => null))?.id;
    const uploads = await clientDocsText(db, cfg, [...new Set([wsRec, main].filter((x): x is string => Boolean(x)))]).catch(() => '');
    let table = '';
    try {
      const { groupDocuments, documentsText } = await import('./portalFiles.js');
      const g = groupOf(await cachedWs(at), wsRec);
      if (g) table = documentsText(await groupDocuments(at, g), Math.max(2_000, DOCS_AGENT_CHARS - uploads.length));
    } catch { table = ''; }
    return [uploads, table].filter(Boolean).join('\n\n');
  } catch { return ''; }
}
