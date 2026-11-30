// The agents' read of a client's portal documents (clientDocs.ts): Atlas's campaign plan and Scribe's copy
// get them as client facts. Any record of the client's Workspace IDs group finds the documents (they are kept
// under the group's main record). Never throws: no documents = ''.
import type { Db } from '../db/pool.js';
import type { Config } from '../config.js';
import type { HqAirtable } from './decisions.js';
import { clientDocsText } from './clientDocs.js';

export async function clientDocsFor(db: Db, cfg: Pick<Config, 'hqChatFilesDir'>, at: Pick<HqAirtable, 'list'>, wsRec: string): Promise<string> {
  try {
    // Loaded here, not at the top: portal.ts pulls in modules that import the agents (an import cycle at start-up).
    const { resolvePortalClient } = await import('./portal.js');
    const main = (await resolvePortalClient(at, wsRec).catch(() => null))?.id;
    return await clientDocsText(db, cfg, [...new Set([wsRec, main].filter((x): x is string => Boolean(x)))]);
  } catch { return ''; }
}
