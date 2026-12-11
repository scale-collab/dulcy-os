// Server command line, for jobs started by hand (e.g. the side-by-side tests).
// Run on the server:  docker compose exec engine node dist/src/cli.js <command>
//
//   verify <recordId> --sheet <link or id> [--direct] [--generic] [--footprint200] [--write-final]
//          [--mv-job <id>] [--expect good=N,risky=N,bad=N] [--diagnose]
//       Queue a Verify job. Without --direct/--generic, both are included.
//       With --mv-job it only checks/downloads that saved MillionVerifier job (free).
//       --write-final writes the Final Direct / Final Generic tabs into that sheet (what the campaign build reads).
//   topup < topup.json
//       Queue a top-up from a JSON file on stdin: {"recordId": "rec<top-up lead list>", ...input}.
//   cards-refresh [--yes] [--no-site] [--rethesis]  (--rethesis: rewrite the thesis of open plan cards that already have one)
//       Rebuild the text of every OPEN approval 1 / approval 2 Decision card (Issue, Checked, Details, and Agent Scribe →
//       Atlas; never Status or the decided fields) from its plan and Lead List. Without --yes: dry run, prints what would
//       change. --no-site: no client website read when a card searches for proof. Approval 2's goal is recomputed
//       (2026-12-02): an older plan with no inboxes saved reads them live; with --yes the plan's ladder takes that goal.
//       Same day: sizing saved before "THIS campaign's inboxes, 10 business days" is read again (Atlas's inboxes for the
//       campaign, else an even split); with --yes the new sizing is saved on the plan.
//   campaign < build.json
//       Queue a campaign build from a JSON file on stdin: {"recordId": "rec...", ...input}.
//       Use:  docker compose exec -T engine node dist/src/cli.js campaign < build.json
//   sample < sample.json
//       Queue a company sample from a JSON file on stdin: {"recordId": "rec<lead list>", "filters": {...}, "fit": {...}}.
//   expand < expand.json
//       Expand an approved sample: {"recordId": "rec<lead list>", "filters": {...}, "target": N, "sampleApproved": true, ...}.
//   requirements-recheck <plan id> [--yes] [--no-spend]
//       Requirements are filters (2026-12-02): check a built list against its plan's requirements (DiscoLike vendor data,
//       DiscoGen for review counts). Without --yes: checks + the counts it would remove (before / after), nothing changed.
//       --yes: the hard fails leave the Final tabs ("Removed (requirements)"), counts and approval 2 refreshed.
//   leadlist-expand-more <rec> [target] [--yes] [--list-only] [--no-tune]
//       Grow a list an earlier expand ended short (2026-11-30). Without --yes: the plan and its cost only. With --yes:
//       tunes the saved filters (leadlist.tune), presses Expand Companies (Engine Action) and re-opens the campaign
//       plan's ladder (contacts + verify for the new companies only follow by themselves). Target default: the ladder.
//   refit < refit.json
//       Re-check every saved company of a list with the AI fit check. "rebuildProfile": true makes a new profile first.
//   fit-preview --list <Lead List rec> [--limit N|all]
//       Try the AI fit check on a list's saved companies (default first 1,000) and print Tier 1/2/Cut, old vs new tiers,
//       20 sample cuts, time, AI calls/tokens/cost, homepage-text calls. Writes NOTHING to tiers, sheets or Airtable
//       (Airtable is only read: the list's thesis, ICP, filters and the client's onboarding form); fills the fit caches.
//   contacts < contacts.json
//       Find people at the Tier 1/2 companies: {"recordId", "contactFilters", "personaDna", "companies": 100 for the sample}.
//   senders <workspace> [text] [--workspace-id=N]
//       List the workspace's sender inboxes in EmailBison (id, email, status), optionally filtered.
//   bounce <workspace>
//       Run the bounce check for one workspace now (report-only unless bounce.check is live).
//   bison-keys-sync [--yes] [--env-file=<path>] [--script]
//       One-time (2026-12-01): copy each Active client's own EmailBison key (Airtable Workspace IDs → "EmailBison API")
//       into the server .env as EMAILBISON_KEY_WS<ID>, so the engine reads each workspace with its own key (no switch).
//       Without --yes: which workspaces have a key and which do not (names and IDs only; values are never shown).
//       --yes writes the .env (path: --env-file, else BISON_KEYS_ENV_FILE, else /opt/dulcy-os/engine/deploy/.env). In
//       Docker the .env is not mounted, so it prints a script for the host instead, only into a pipe:
//         cd /opt/dulcy-os/engine/deploy && docker compose exec -T engine node dist/src/cli.js bison-keys-sync --yes | sh -s -- .env
//       then bash deploy.sh so the engine reads them.
//   whereis <campaignId> <workspaceId> [workspaceId...] [--key=<workspace>]
//       Which of these EmailBison workspaces holds the campaign (read-only).
//   cleanup-test <campaignId> <workspaceId> [--yes] [--key=<workspace>]
//       Remove an ENGINE TEST draft campaign and only the leads and custom variables the test
//       created. Without --yes it only shows what it would delete.
//   mv-file-peek <millionVerifierFileId> [--raw]
//       Free, read-only: the file's status, then its download (filter=all; no filter when that is not readable): size,
//       the first 3 lines (emails masked unless --raw) and the email / result columns the engine reads, or why not.
//   cancel <jobId>
//       Cancel a job that is waiting to run (queued or retrying). A running job is not touched.
//   job <id>
//       Show a job's status and summary (counts and comparison; no lead rows).
//   job-resume <id>
//       Queue a failed or needs-review job again (one more attempt); steps it finished are skipped.
//   xero-connect ["<address from the browser bar>"]
//       One-time Xero login for Ledger. Without an address: prints the link to open. Click Allow;
//       the browser lands on a localhost page that fails to load (expected). Copy that whole
//       address and run xero-connect again with it in quotes.
//   ledger-report [--post]
//       Ledger's Saturday money report now (printed; --post also sends it to Slack).
//   ledger-prep [--live]
//       Reconciliation prep from Mercury into Xero. Without --live it only shows what it would create
//       (nothing is written). --live creates the entries (only when ledger.prep is in LIVE_STAGES).
//   ppc-billing [--client <name>] [--period YYYY-MM | --week YYYY-MM-DD] [--yes] [--redo] | ppc-billing --send <run id> [--wise <Wise payment link>]
//       Ledger's pay-per-qualified-call billing (2026-12-01; only clients whose current agreement is Pay Per Qualified Call).
//       Without --yes: prints each client's calls, what is not billed and why, and the total (nothing written). --yes (needs
//       PPC_BILLING=on): Xero DRAFT + one card. --redo: replace an unsent run of that period. --send: run the ✅ step again.
//   ledger-ask "<question>"
//       Print the yes/no Ledger would give, e.g. ledger-ask "Should I buy Clay $349/mo?" (posts nothing).
//   atlas-health [--post]
//       Atlas's client health report now (printed; --post also sends it to Slack).
//   agent <ada.brief|atlas.health|cole.review|sienna.ideas|sienna.prep> [--since=YYYY-MM-DD]
//       Run one of the agents now and wait for the result (live only when the stage is in LIVE_STAGES).
//       ada.brief = Ada's brief + Atlas's client report again now (HQ shows the new one; Slack gets each at most once a day).
//   portal-code-test <email>
//       Send ONE test email ("Dulcy portal: test email") the way portal sign-up / forgot-password codes go out
//       (SMTP when SMTP_USER + SMTP_PASS are set, else Close). Prints OK or the exact error (never the password).
//   hq-user <email> [--role=owner|member] [--name=Alex] [--password-stdin] [--google-only]
//       Create or update a Dulcy HQ login. Asks for the password twice (nothing is shown or printed);
//       --password-stdin reads it from stdin instead; --google-only = no password (Google sign-in only).
//       Setting a new password signs that person out everywhere.
//   ask add --agent=Atlas --title="Reply to Pete about Twenty West" [--why="..."] [--steps="1. ...\n2. ..." | --steps-stdin]
//           [--action-label=Open] [--action-url=decisions/Replies | https://...] [--priority=high|normal]
//           [--for=owner|everyone] [--key=<dedupe key>]
//       Ask Alex (or, with --for=everyone, members too) to do one thing; it shows on HQ "Needs you".
//       The same key (default: agent + title) never adds a second one. --priority=high = "Do now".
//   ask list [--all]      Open asks (--all: done and snoozed too).
//   ask done <id>         Mark an ask done.
//   riley-n8n-rollback <System Issue record ID> [--yes] [--force]
//   riley-make-rollback <rollback id> [--yes] [--force]
//       Put a Make scenario back as it was before an engine-applied "Apply Make Change" card (the full previous
//       blueprint is saved in the engine; the id is on the card's result). Without --yes it only says what it would do.
//   n8n-mcp-all [--yes]   switch "Available in MCP" on for every n8n workflow (without --yes: count only)
//       Put an n8n workflow back as it was before Riley's engine-applied fix on that issue (the full
//       previous version is saved in the engine). Without --yes it only says what it would do.
//       Refuses if the workflow was edited again after the fix, unless --force.
//   hooks                      Webhook sources, which jobs are instant, the last 10 events.
//   hooks connect [--yes]
//       Connect EmailBison, Close and n8n to the engine's webhooks (n8n changes become Decision cards).
//       Without --yes it only prints the plan (nothing changes). Run it again any time: it adds only what is missing.
//   hooks secret <slack|fathom|close>
//       Store a provider's webhook secret (asked hidden, or from stdin). Never shown or printed.
//   airtable-plan-requests-setup --print
//       Print the Airtable table "Campaign Plan Requests" and its exact fields (Claude Code starts campaign plans
//       through it; the bridge picks up New rows). Prints only: the table is never created by the engine.
//   portal-files-check [--client <Workspace IDs record id>]
//       One-time, read only (2026-11-30): per client, the files the old Softr portal showed (Documents, Client Tasks
//       and Onboarding attachments in Airtable) vs the files the new portal shows that client, and every file whose
//       client cannot be matched (listed for Alex). Exit code 2 when a client is missing a file.
//   portal-leads-cleanup [--client <name>] [--apply | --unhide]
//       Lists the Emails rows a client's portal Leads should not show (another client's row, duplicates of one lead,
//       the client's own people). --apply marks the first two PORTAL-HIDDEN in Duplicate Cleanup Archive (never deletes).
//   phones-preview <Lead List record id>
//       Free: how many final contacts "Get phone numbers" would look up and the most it can cost (LeadMagic).
//   merge-agent-threads [--apply] [--archive-only] [--agent Cole]
//       One conversation per agent (2026-12-01): moves the chats an agent started for one item (an email, a meeting) into
//       that agent's main chat with the person and archives the emptied ones. Without --apply: a dry run (what would move).
//       --archive-only archives them without moving messages. Chats the person started are never touched.
//   mv-compare <recordId> <millionVerifierJobId>
//       Free: download a MillionVerifier job and compare its verdicts with DiscoLike's own email
//       check on the list's DiscoLike Contacts-run contacts (counts; emails masked).
import { loadConfig } from './config.js';
import { bookSlot, calendarStatus, openTimes } from './agents/calendar.js';
import { createPool, migrate } from './db/pool.js';
import { setUsageSink } from './providers/claude.js';
import { setOpenAiUsageSink } from './providers/openai.js';
import { aiUsageSink } from './hq/aiSpend.js';
import { enqueue, getJob, resume } from './queue.js';
import { STAGES } from './stages/index.js';

/** Ask for a secret on the terminal without echoing it. */
async function askHidden(question: string): Promise<string> {
  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let asking = true;
  (rl as any)._writeToOutput = (s: string) => { if (!asking || s === question) process.stdout.write(s); };
  try {
    return await new Promise<string>((resolve) => rl.question(question, (a) => { asking = false; process.stdout.write('\n'); resolve(a); }));
  } finally { rl.close(); }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const cfg = loadConfig();
  const db = createPool(cfg.databaseUrl);
  try {
    await migrate(db);
    { const usage = aiUsageSink(db); setUsageSink(usage); setOpenAiUsageSink(usage); } // AI spend: CLI-run Claude and OpenAI calls count too
    // Agent area (step 2): CLI commands read and write a moved table in Postgres, like the engine.
    { const { AreaStore, setAgentArea } = await import('./agentArea/store.js'); setAgentArea(new AreaStore(db)); }
    if (cmd === 'portal-code-test') {
      const { sendTestEmail } = await import('./hq/portalVerify.js');
      const r = await sendTestEmail(cfg, String(args[0] ?? ''));
      const how = r.via === 'smtp' ? `SMTP ${cfg.smtpHost}:${cfg.smtpPort} as ${cfg.smtpUser}` : r.via === 'close' ? `Close (lead ${cfg.portalCodeLeadId})` : 'nothing';
      if (r.ok) console.log(`OK: test email sent to ${args[0]} via ${how}, from ${r.from}. Check the inbox (and spam).${r.via === 'close' ? ' Close only accepted it: check in Close that it shows sent, not error.' : ''}`);
      else { console.log(`FAILED via ${how}, from ${r.from}: ${r.error}`); process.exitCode = 1; }
    } else if (cmd === 'airtable-mirror') {
      // Airtable → Postgres copy (2026-12-10). `status`: rows and last read per table, and the secret fields not copied.
      // `run`: one copy run now (read-only on Airtable, paced like the background one).
      const m = await import('./airtable/mirror.js');
      const { createAirtableClient } = await import('./providers/airtable.js');
      if (args[0] === 'run') {
        if (!cfg.airtableApiKey) throw new Error('AIRTABLE_API_KEY is not set on this server');
        const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
        const r = await m.mirrorRun({ db, at, gapMs: cfg.airtableMirrorGapMs, pagesPerRun: Number(flag(args, '--pages')) || cfg.airtableMirrorPagesPerRun });
        if (r.busy) { console.log('Another copy run is going (the engine\'s own, or another CLI run). Try again in a minute.'); return; }
        console.log(`Run: ${r.pages} reads, ${r.rows} rows copied, ${Math.round(r.ms / 1000)} s.${r.stoppedBy429 ? ' Stopped: Airtable said too many requests.' : ''}`);
        for (const t of r.tables) console.log(`  ${t.name}: ${t.rows} rows (${t.mode})`);
        for (const e of r.errors) console.log(`  ERROR ${e}`);
      } else if (args[0] === 'files-run') {
        // One attachment-copy run now (2026-12-10): no Airtable API reads, bounded, stops under 1.5 GB disk free.
        const { mirrorFilesRun } = await import('./airtable/mirrorFiles.js');
        const r = await mirrorFilesRun({ db, dir: cfg.airtableMirrorFilesDir });
        if (r.busy) { console.log('Another file copy run is going. Try again in a minute.'); return; }
        console.log(`Files: ${r.listed} listed, ${r.saved} saved (${Math.round(r.bytes / 1048576)} MB), ${r.removed} removed, ${r.failed} failed.${r.stoppedForDisk ? ' Stopped: disk under 1.5 GB free.' : ''}`);
        for (const e of r.errors.slice(0, 10)) console.log(`  ERROR ${e}`);
      } else {
        const rows = await m.mirrorStatus(db);
        if (!rows.length) console.log('No tables copied yet (the first run starts about 45 s after the engine starts).');
        let total = 0;
        for (const t of rows) {
          total += t.rows;
          console.log(`${t.name.padEnd(36)} ${String(t.rows).padStart(6)} rows  changes ${t.lastSync}  full ${t.lastFull}${t.inProgress ? '  (full read going)' : ''}${t.error ? `  ERROR ${t.error}` : ''}`);
          if (t.skipped.length) console.log(`    not copied (secret): ${t.skipped.join(', ')}`);
        }
        if (rows.length) console.log(`Total: ${rows.length} tables, ${total} rows. Mirror is ${cfg.airtableMirrorOn ? 'on' : 'off (AIRTABLE_MIRROR=off)'}.`);
        const fs = await (await import('./airtable/mirrorFiles.js')).filesStatus(db);
        console.log(`Files: ${fs.saved} of ${fs.total} on the server (${fs.savedMb} MB), ${fs.queued} downloading next (40 every 2 min), ${fs.waiting} waiting for their table's next full read, ${fs.failed} failed${fs.tooBig ? `, ${fs.tooBig} too big` : ''}. Copy is ${cfg.airtableMirrorOn && cfg.airtableMirrorFilesOn ? 'on' : 'off'}.`);
        for (const e of fs.errors) console.log(`    ${e.n} x ${e.error}`);
      }
    } else if (cmd === 'airtable-area') {
      // Airtable → Postgres step 2, "agent area" (Alex 2026-12-11): Decisions, Activity Log, System Issues, Reply Agent
      // Events. status | check <table> (read-only compare) | move <table> | back <table>. Tables: decisions, activity,
      // issues, events, emails (events and emails are bridged: step 3). Nothing moves until `move` is run (src/agentArea/move.ts).
      const mv = await import('./agentArea/move.js');
      const { createAirtableClient } = await import('./providers/airtable.js');
      const raw = () => {
        if (!cfg.airtableApiKey) throw new Error('AIRTABLE_API_KEY is not set on this server');
        // 2 minutes a request: Emails formulas on 42k rows can take Airtable longer than the usual 30 s.
        return createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl, route: false, timeoutMs: 120_000 });
      };
      const sub = args[0] ?? 'status'; const which = String(args[1] ?? '');
      if (sub === 'check') {
        const show = (l: import('./agentArea/move.js').CheckLine) => {
          if (l.error) { console.log(`ERROR Airtable    ?  Postgres ${String(l.postgres).padStart(4)}  ${l.formula}\n      ${l.error}`); return; }
          const same = !l.onlyAirtable.length && !l.onlyPostgres.length && l.orderSame !== false;
          console.log(`${same ? 'SAME' : 'DIFF'}  Airtable ${String(l.airtable).padStart(4)}  Postgres ${String(l.postgres).padStart(4)}  ${l.formula}${l.orderSame === false ? '  (order differs)' : ''}`);
          if (l.onlyAirtable.length) console.log(`      only in Airtable: ${l.onlyAirtable.join(' ')}`);
          if (l.onlyPostgres.length) console.log(`      only in Postgres: ${l.onlyPostgres.join(' ')}`);
        };
        console.log(`Checking ${which}: one line per formula as it finishes (big tables take a few minutes)…`);
        const r = await mv.checkTable(db, raw(), which, new Date(), { log: show });
        console.log(r.message);
        if (!r.ok) process.exitCode = 1;
      } else if (sub === 'move' || sub === 'back') {
        const o = { log: (x: string) => console.log(x) };
        const r = sub === 'move' ? await mv.moveTable(db, raw(), which, o) : await mv.moveBack(db, raw(), which, o);
        console.log(r.message);
        if ('created' in r && r.created?.length) for (const c of r.created) console.log(`  ${c.from} is now ${c.to} in Airtable`);
        if (!r.ok) process.exitCode = 1;
      } else {
        for (const l of await mv.areaStatus(db)) {
          console.log(`${l.name.padEnd(26)} ${l.state === 'postgres' ? `POSTGRES since ${l.movedAt}` : 'Airtable'}  ${l.rows} rows in Postgres${l.madeHere ? ` (${l.madeHere} made there)` : ''}, Airtable copy ${l.airtableCopyRows}${l.late ? `, ${l.late} still written to Airtable after the move (last ${l.lastLate})` : ''}`
            + (l.bridge && l.state === 'postgres' ? `\n${''.padEnd(27)}bridge: writes go to Airtable first; last pull ${l.bridgeAt ?? 'not yet'}, ${l.bridgePulled} rows pulled in${l.bridgeError ? `, LAST PULL FAILED: ${l.bridgeError}` : ''}` : ''));
        }
      }
    } else if (cmd === 'sheets-share-commenter') {
      // Alex 2026-12-04: every engine sheet is "anyone with the link can comment". New sheets get it on
      // create; this sets it on the ones made before (all of lead_list_sheets, or the IDs given).
      const { createSheetsClient } = await import('./providers/google.js');
      const sheets = createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl });
      const given = args.filter((a) => !a.startsWith('--'));
      const ids = given.length ? given : (await db.query(`SELECT DISTINCT sheet_id FROM lead_list_sheets ORDER BY sheet_id`)).rows.map((r) => String(r.sheet_id));
      let ok = 0; const failed: string[] = [];
      for (const id of ids) {
        try { await sheets.shareCommenter!(id); ok++; } catch (e) { failed.push(`${id}: ${(e as Error).message}`); }
      }
      console.log(`Shared as commenter: ${ok} of ${ids.length} sheets.`);
      if (failed.length) { console.log(`Failed ${failed.length}:\n${failed.slice(0, 20).join('\n')}`); process.exitCode = 1; }
    } else if (cmd === 'merge-agent-threads') {
      // One conversation per agent (Alex 2026-12-01): the old per-item agent chats moved into each agent's main chat.
      const { mergeAgentThreads, mergeReport } = await import('./hq/agentThreadsMerge.js');
      const agent = flag(args, '--agent');
      console.log(mergeReport(await mergeAgentThreads(db, { apply: args.includes('--apply'), archiveOnly: args.includes('--archive-only'), agent })));
    } else if (cmd === 'hq-user') {
      const email = args[0] ?? '';
      const opt = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
      const role = (opt('role') ?? 'member').toLowerCase();
      if (!email || email.startsWith('--') || (role !== 'owner' && role !== 'member')) throw new Error('usage: hq-user <email> [--role=owner|member] [--name=Alex] [--password-stdin] [--google-only]');
      let password: string | null = null;
      if (!args.includes('--google-only')) {
        if (args.includes('--password-stdin')) {
          const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);
          password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
        } else {
          if (!process.stdin.isTTY) throw new Error('no terminal to ask for the password: use --password-stdin');
          password = await askHidden('New HQ password (12+ characters): ');
          if (password !== await askHidden('Same password again: ')) throw new Error('the two passwords are different; nothing changed');
        }
      }
      const { upsertUser } = await import('./hq/auth.js');
      const r = await upsertUser(db, email, role as 'owner' | 'member', password, opt('name'));
      console.log(`${r.created ? 'Created' : 'Updated'} HQ login ${email.toLowerCase()} (${role}${password === null ? ', Google sign-in only' : ', password set'}).`);
    } else if (cmd === 'ask') {
      // "Needs you" asks: something an agent or a Claude session needs Alex (or a member) to do.
      const [sub, ...rest] = args;
      const opt = (n: string) => rest.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
      const A = await import('./hq/asks.js');
      if (sub === 'add') {
        let steps = opt('steps')?.replace(/\\n/g, '\n');
        if (rest.includes('--steps-stdin')) { const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer); steps = Buffer.concat(chunks).toString('utf8'); }
        const r = await A.addAsk(db, {
          agent: opt('agent') ?? '', title: opt('title') ?? '', why: opt('why'), steps, actionLabel: opt('action-label'), actionUrl: opt('action-url'),
          priority: (opt('priority') ?? 'normal') as 'high' | 'normal', audience: (opt('for') ?? 'owner') as 'owner' | 'everyone', dedupeKey: opt('key'),
          due: opt('due'), clientFacing: rest.includes('--client-facing'), money: rest.includes('--money'),
        });
        console.log(`${r.created ? 'Added' : 'Already there (same key), unchanged:'} ask ${r.ask.id}: ${r.ask.agent}: ${r.ask.title}${r.ask.done ? ` (done ${r.ask.done.slice(0, 10)})` : ''}`);
      } else if (sub === 'list') {
        const list = await A.listAsks(db, { all: rest.includes('--all') });
        if (!list.length) console.log('No open asks.');
        for (const a of list) console.log(`${a.id}\t${a.done ? 'done' : a.snoozedUntil && Date.parse(a.snoozedUntil) > Date.now() ? 'not now' : a.priority === 'high' ? 'do now' : 'when you can'}\t${a.agent}: ${a.title}${a.audience === 'everyone' ? '\t(everyone)' : ''}`);
      } else if (sub === 'done') {
        const id = Number(rest[0]);
        if (!Number.isInteger(id) || id <= 0) throw new Error('usage: ask done <id>');
        console.log(await A.finishAsk(db, id, 'CLI') ? `Ask ${id} done.` : `Ask ${id} not found or already done.`);
      } else {
        throw new Error('usage: ask add --agent=Atlas --title="Reply to Pete about Twenty West" [--why=...] [--steps=... | --steps-stdin] [--action-label=Open] [--action-url=decisions/Replies|https://...] [--priority=high|normal] [--for=owner|everyone] [--key=...] [--due=YYYY-MM-DD] [--client-facing] [--money]\n       ask list [--all]\n       ask done <id>');
      }
    } else if (cmd === 'riley-n8n-rollback') {
      const issueId = args[0] ?? '';
      if (!/^rec[A-Za-z0-9]{14}$/.test(issueId)) throw new Error('usage: riley-n8n-rollback <System Issue record ID rec...> [--yes] [--force]');
      const { rollbackN8nFix } = await import('./agents/rileyN8n.js');
      console.log(await rollbackN8nFix(db, cfg, issueId, { yes: args.includes('--yes'), force: args.includes('--force') }));
    } else if (cmd === 'riley-make-rollback') {
      const id = Number(args[0]);
      if (!Number.isInteger(id) || id < 1) throw new Error('usage: riley-make-rollback <rollback id from the card result> [--yes] [--force]');
      const { rollbackMakeChange } = await import('./agents/rileyMake.js');
      console.log(await rollbackMakeChange(db, cfg, id, { yes: args.includes('--yes'), force: args.includes('--force') }));
    } else if (cmd === 'n8n-mcp-all') {
      // Every n8n workflow readable by the n8n connector ("Available in MCP" on). Without --yes it only counts.
      const { n8nMcpAll } = await import('./agents/rileyN8n.js');
      console.log(await n8nMcpAll(cfg, { yes: args.includes('--yes') }));
    } else if (cmd === 'task-waits') {
      // "Waiting on you" means a real card (2026-11-30): check every agent's tasks against the facts. Without --apply it
      // only reports what would change; with --apply it moves the tasks, makes the cards and starts the routines.
      const { syncTaskWaits, taskWaitReport } = await import('./hq/taskWaits.js');
      const { createAirtableClient } = await import('./providers/airtable.js');
      const at = cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
      if (!at) console.log('No AIRTABLE_API_KEY: Decisions are not read and no card is made.');
      const r = await syncTaskWaits({ db, cfg, at, apply: args.includes('--apply') });
      if (r.apply) { const { settleFires } = await import('./agents/fire.js'); await settleFires(); }
      console.log(taskWaitReport(r));
    } else if (cmd === 'pm-alerts-cleanup') {
      // The Airtable Tasks alerts (n8n / Airtable automations) that are copies of another open alert, or for a client
      // that is no longer active (2026-11-30). Report only; --apply sets Status Done with a note on each (never deletes).
      const { createAirtableClient } = await import('./providers/airtable.js');
      if (!cfg.airtableApiKey) throw new Error('AIRTABLE_API_KEY is needed');
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const { alertCleanup, openTaskRows } = await import('./hq/myTasks.js');
      const { TASKS, TF, nyDate } = await import('./hq/tasks.js');
      const { workspaceNames } = await import('./hq/inbox.js');
      const names = await workspaceNames(at);
      const { clientKey } = await import('./hq/clients.js');
      // Tasks link the client by name (the Workspace's Name): the active ones by HQ's client key.
      const activeNames = new Set([...names.rec.values()].filter((n) => names.active?.has(clientKey(n))));
      const lines = alertCleanup(await openTaskRows(at), names.active ? activeNames : undefined);
      const apply = args.includes('--apply');
      for (const l of lines) {
        console.log(`  ${l.id} ${l.name.slice(0, 80)} → ${l.why}`);
        if (apply) {
          const r = await at.get(TASKS, l.id, [TF.notes]);
          const note = `[${nyDate(new Date())}] Closed by HQ cleanup (Alex 2026-11-30: close duplicates and done ones): ${l.why}.`;
          await at.update(TASKS, l.id, { [TF.status]: 'Done', [TF.stage]: 'Completed', [TF.notes]: [note, String(r?.fields[TF.notes] ?? '').trim()].filter(Boolean).join('\n\n').slice(0, 5000) });
        }
      }
      console.log(`${apply ? 'Closed' : 'Would close'} ${lines.length} alert task${lines.length === 1 ? '' : 's'}.${apply ? '' : ' Nothing was changed. Run again with --apply to close them.'}`);
    } else if (cmd === 'agent-tasks-cleanup') {
      // Why an agent has many open tasks, and the duplicates / ended-campaign tasks to close (2026-11-30). --apply closes.
      const { applyCleanup, cleanupPlan, cleanupReport, openTasks } = await import('./hq/taskCleanup.js');
      const { createAirtableClient } = await import('./providers/airtable.js');
      const at = cfg.airtableApiKey ? createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
      let live: Set<string> | null = null;
      if (at) {
        const { CP } = await import('./agents/campaignPlan.js');
        const rows = await at.list('tblAVAA6uBPaMj28P', `{Campaign Status}='Active'`, [CP.status, CP.progress], 1000);
        const prog = (x: unknown) => { const n = Number(Array.isArray(x) ? x[0] : x); return !Number.isFinite(n) ? 0 : n > 1 ? n / 100 : n; };
        live = new Set(rows.filter((r) => prog(r.fields[CP.progress]) < 1).map((r) => r.id));
      } else console.log('No AIRTABLE_API_KEY: the ended-campaign rule is skipped (duplicates only).');
      const open = await openTasks(db);
      // One-time steps (Alex 2026-11-30): Atlas's sales tasks → Cole; the per-inbox rest tasks close into ONE task.
      const { applyReassign, reassignPlan, restRollupPlan } = await import('./hq/taskCleanup.js');
      const moved = reassignPlan(open);
      const lines = [...cleanupPlan(open, live), ...restRollupPlan(open)].filter((l, i, a) => a.findIndex((x) => x.id === l.id) === i);
      const apply = args.includes('--apply');
      if (apply) {
        await applyCleanup(db, lines);
        await applyReassign(db, moved);
        if (at) { const { syncRestSummary } = await import('./stages/accountHealth.js'); console.log(`Inboxes resting now (one task): ${await syncRestSummary(db, at)}`); }
      }
      console.log(cleanupReport(open, lines, apply, moved));
    } else if (cmd === 'agent-task') {
      // An agent's own task list in HQ (for Claude sessions such as Riley's runbook): open/update, list, close.
      const [sub, ...rest] = args;
      const opt = (n: string) => rest.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
      const T = await import('./hq/agentTasks.js');
      if (sub === 'upsert') {
        const r = await T.upsertAgentTask(db, {
          agent: opt('agent') ?? '', key: opt('key') ?? '', title: opt('title') ?? '', note: opt('note'), due: opt('due'), link: opt('link'), client: opt('client'),
          status: opt('status') as never, priority: opt('priority') as never,
          ...(rest.includes('--no-steps') ? { progress: null } : opt('step') !== undefined || opt('total') !== undefined ? { progress: { step: Number(opt('step')), total: Number(opt('total')), label: opt('step-label') } } : {}),
        });
        if ('error' in r) throw new Error(r.error);
        console.log(`${r.created ? 'Opened' : r.changed ? 'Updated' : 'Unchanged'}: task ${r.id} (${r.status})`);
      } else if (sub === 'done') {
        console.log(await T.closeAgentTask(db, opt('key') ?? '', opt('note') ?? 'Done') ? 'Closed.' : 'No open task with that key.');
      } else if (sub === 'list') {
        const a = opt('agent');
        const { agentByName } = await import('./hq/agents.js');
        const list = await T.listAgentTasks(db, { agent: a ? agentByName(a) ?? undefined : undefined });
        if (!list.length) console.log('No open agent tasks.');
        for (const t of list) console.log(`${t.id}\t${t.agent}\t${t.status}${t.overdue ? ' (overdue)' : ''}${t.stalled ? ' (stalled)' : ''}\t${t.due ?? "-"}\t${t.title}\t${t.note}\t${t.progress.text}\t${t.eta.text}`);
      } else {
        throw new Error('usage: agent-task upsert --agent=Riley --key=<key> --title="..." [--status=open|in_progress|waiting_alex|done] [--note="..."] [--due=YYYY-MM-DD] [--link=decisions/Fixes] [--client=...] [--priority=high|normal|low] [--step=N --total=M [--step-label="..."] | --no-steps]\n       agent-task done --key=<key> [--note="..."]\n       agent-task list [--agent=Riley]');
      }
    } else if (cmd === 'verify') {
      const recordId = args[0];
      const sheet = flag(args, '--sheet');
      if (!recordId || !/^rec[A-Za-z0-9]{14}$/.test(recordId) || !sheet) throw new Error('usage: verify <recordId> --sheet <link or id> [--direct] [--generic] [--footprint200] [--mv-job <id>] [--expect good=N,risky=N,bad=N]');
      const direct = args.includes('--direct');
      const generic = args.includes('--generic');
      const expected: Record<string, number> = {};
      for (const part of (flag(args, '--expect') ?? '').split(',').filter(Boolean)) {
        const [k, v] = part.split('=');
        if (k && Number.isFinite(Number(v))) expected[k.trim()] = Number(v);
      }
      const def = STAGES['leadlist.verify'];
      const r = await enqueue(db, {
        kind: 'leadlist.verify', recordId, dryRun: cfg.dryRun && !cfg.liveStages.includes('leadlist.verify'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs,
        input: {
          source: { sheetId: sheet },
          includeDirect: direct || !generic, includeGeneric: generic || !direct,
          genericFootprintMax200: args.includes('--footprint200'),
          existingJobId: flag(args, '--mv-job'),
          expected: Object.keys(expected).length ? expected : undefined,
          diagnose: args.includes('--diagnose'),
          writeFinalTabs: args.includes('--write-final'),
        },
      });
      console.log(JSON.stringify({ status: r.status, jobId: r.job.id, dryRun: r.job.dry_run }));
      console.log(`Check it with:  docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
    } else if (cmd === 'fit-preview') {
      const listId = flag(args, '--list') ?? '';
      if (!/^rec[A-Za-z0-9]{14}$/.test(listId)) throw new Error('usage: fit-preview --list <Lead List record ID rec...> [--limit N|all]');
      const lim = flag(args, '--limit');
      const limit = lim === 'all' ? null : lim ? Math.max(1, Math.floor(Number(lim))) : undefined;
      if (limit !== undefined && limit !== null && !Number.isFinite(limit)) throw new Error('--limit must be a number or "all"');
      const { fitPreview, previewCtx, previewReport } = await import('./leadlist/fitPreview.js');
      let input: Record<string, unknown> = {};
      if (cfg.airtableApiKey) {
        const { createAirtableClient } = await import('./providers/airtable.js');
        const { buildInput, F, LEAD_LISTS } = await import('./airtable/bridge.js');
        const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
        const rec = await at.get(LEAD_LISTS, listId, Object.values(F).filter((v) => /^fld/.test(String(v))) as string[]);
        if (!rec) throw new Error(`lead list ${listId} was not found in Airtable`);
        try { input = await buildInput(db, at, rec, 'leadlist.refit'); } // read only
        catch (e) { console.log(`Could not read the list's inputs (${(e as Error).message}); the AI judges on the company data alone.`); }
      } else console.log('No AIRTABLE_API_KEY: no thesis, ICP or client context; the AI judges on the company data alone.');
      const r = await fitPreview(previewCtx(db, cfg, listId), listId, input as any, limit);
      console.log(previewReport(r, listId));
    } else if (cmd === 'campaign' || cmd === 'topup' || cmd === 'sample' || cmd === 'expand' || cmd === 'refit' || cmd === 'contacts') {
      const kind = cmd === 'campaign' ? 'campaign.build' : cmd === 'topup' ? 'campaign.topup' : cmd === 'sample' ? 'leadlist.sample' : cmd === 'expand' ? 'leadlist.expand' : cmd === 'refit' ? 'leadlist.refit' : 'leadlist.contacts';
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      const { recordId, _about: _ignored, ...input } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> & { recordId?: string };
      if (!recordId || !/^rec[A-Za-z0-9]{14}$/.test(recordId)) throw new Error('the JSON needs "recordId": the Airtable record (campaign for a build, lead list for a top-up or sample)');
      const def = STAGES[kind];
      const r = await enqueue(db, { kind, recordId, input, dryRun: cfg.dryRun && !cfg.liveStages.includes(kind), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      console.log(JSON.stringify({ status: r.status, jobId: r.job.id, dryRun: r.job.dry_run }));
      console.log(`Check it with:  docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
    } else if (cmd === 'senders') {
      const ws = String(args[0] ?? '').toLowerCase();
      const { bisonFor } = await import('./providers/emailbison.js');
      const bison = bisonFor(cfg, ws, Number(args.find((a) => /^--workspace-id=\d+$/.test(a))?.split('=')[1]) || undefined);
      const filter = String(args.slice(1).find((a) => !a.startsWith('--')) ?? '').toLowerCase();
      const all = await bison.workspaceSenders();
      const list = all.filter((x) => !filter || (x.email ?? '').includes(filter));
      for (const x of list) console.log(`${x.id}\t${x.status}\t${x.email ?? ''}`);
      console.log(`${list.length} shown of ${all.length} sender inboxes (${all.filter((x) => x.status === 'connected').length} connected)`);
    } else if (cmd === 'bounce') {
      const ws = String(args[0] ?? '').toLowerCase();
      if (!ws) throw new Error('usage: bounce <workspace>');
      const def = STAGES['bounce.check'];
      const { bounceSkipList } = await import('./scheduler.js');
      const r = await enqueue(db, { kind: 'bounce.check', recordId: `bounce:${ws}`, input: { workspace: ws, skipPauseCampaignIds: await bounceSkipList(cfg) }, dryRun: cfg.dryRun && !cfg.liveStages.includes('bounce.check'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      console.log(JSON.stringify({ status: r.status, jobId: r.job.id, dryRun: r.job.dry_run }));
      console.log(`Check it with:  docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
    } else if (cmd === 'bounce-check-campaign') {
      // Re-run the bounce agent on one campaign to see its diagnosis; posts nothing unless --post.
      const teamId = Number(args[0]), campaignId = Number(args[1]);
      if (!(teamId > 0) || !(campaignId > 0)) throw new Error('usage: bounce-check-campaign <workspaceId> <campaignId> [--post]');
      const def = STAGES['bounce.investigate'];
      const r = await enqueue(db, { kind: 'bounce.investigate', recordId: `bounce-investigate:${campaignId}`, input: { teamId, campaignId, post: args.includes('--post') }, dryRun: cfg.dryRun && !cfg.liveStages.includes('bounce.investigate'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      // Wait for the worker (up to 3 minutes) and print the diagnosis.
      for (let t = 0; t < 90; t++) {
        const j = (await db.query(`SELECT status, result, error FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
        if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) {
          console.log(j.status === 'succeeded' ? `\n== ${campaignId}: ${j.result.message}\n${(j.result.facts ?? []).map((f: string) => `   ${f}`).join('\n')}` : `\n== ${campaignId}: ${j.status}: ${j.error}`);
          break;
        }
        await new Promise((ok) => setTimeout(ok, 2_000));
      }
    } else if (cmd === 'bison-keys-sync') {
      if (!cfg.airtableApiKey) throw new Error('no AIRTABLE_API_KEY on the server');
      const { createAirtableClient } = await import('./providers/airtable.js');
      const { bisonKeysSync, DEFAULT_ENV_FILE, ENV_FILE_VAR } = await import('./bisonKeysSync.js');
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const envFile = args.find((a) => a.startsWith('--env-file='))?.slice('--env-file='.length) || process.env[ENV_FILE_VAR] || DEFAULT_ENV_FILE;
      process.exitCode = await bisonKeysSync(
        { at: { list: (_t, f, fields, max) => at.bisonKeysForSync(f, fields, max) }, engineKeys: cfg.emailBisonKeys, out: (l) => process.stdout.write(`${l}\n`), err: (l) => process.stderr.write(`${l}\n`), stdoutIsTTY: !!process.stdout.isTTY },
        { yes: args.includes('--yes'), envFile, forceScript: args.includes('--script') },
      );
    } else if (cmd === 'whereis') {
      const campaignId = Number(args[0]);
      const teams = args.slice(1).filter((a) => /^\d+$/.test(a)).map(Number);
      const keyName = (args.find((a) => a.startsWith('--key='))?.split('=')[1] ?? 'dulcy').toLowerCase();
      if (!campaignId || teams.length === 0) throw new Error('usage: whereis <campaignId> <workspaceId> [workspaceId...]');
      const { findCampaignWorkspace } = await import('./providers/emailbison.js');
      const found = await findCampaignWorkspace(cfg, keyName, campaignId, teams);
      console.log(found.length ? found.map((f) => `campaign ${campaignId} is in workspace ${f.teamId}: "${f.name}" (${f.status})`).join('\n') : `campaign ${campaignId} is in none of workspaces ${teams.join(', ')}`);
    } else if (cmd === 'cleanup-test') {
      const campaignId = Number(args[0]);
      const teamId = Number(args[1]);
      const keyName = (args.find((a) => a.startsWith('--key='))?.split('=')[1] ?? 'dulcy').toLowerCase();
      if (!campaignId || !teamId) throw new Error('usage: cleanup-test <campaignId> <workspaceId> [--yes]');
      const { bisonForTeam } = await import('./providers/emailbison.js');
      const { readCleanupPlan, runCleanup } = await import('./campaign/cleanup.js');
      const bison = bisonForTeam(cfg, keyName, teamId);
      // Custom variables our test builds created, from the engine's own step records.
      const rows = await db.query(
        `SELECT s.output FROM steps s JOIN jobs j ON j.id = s.job_id
          WHERE j.kind IN ('campaign.build','campaign.topup') AND s.step_key = 'custom-variables' AND j.record_id LIKE 'recEngineTest%'`);
      const names = new Set<string>(['Verification Provider', 'Email Type', 'Verification Path']);
      for (const r of rows.rows) for (const n of (r.output?.created ?? []) as string[]) names.add(n);
      const plan = await readCleanupPlan(bison, campaignId, [...names]);
      console.log(`workspace ${teamId}, campaign ${plan.campaign.id} "${plan.campaign.name}" (${plan.campaign.status}, created ${plan.campaign.createdAt})`);
      console.log(`leads: delete ${plan.deleteLeadIds.length}; keep ${plan.keptLeads.notOurs} that existed before the test, ${plan.keptLeads.contacted} already emailed`);
      console.log(`custom variables: delete ${plan.deleteVariables.map((v) => v.name).join(', ') || 'none'}${plan.keptVariables.length ? `; keep (older than the test) ${plan.keptVariables.join(', ')}` : ''}`);
      if (!args.includes('--yes')) {
        console.log('Preview only. Nothing deleted. Add --yes to delete.');
      } else {
        await runCleanup(bison, plan, (s) => console.log(s));
      }
      if (plan.leadLists.length) console.log(`EmailBison has no API to delete lead lists. Delete these in the EmailBison screen (workspace ${teamId}):\n${plan.leadLists.map((l) => `  ${l.id}  ${l.name}`).join('\n')}`);
    } else if (cmd === 'cancel') {
      const r = await db.query(`UPDATE jobs SET status='cancelled', lease_owner=NULL, lease_until=NULL, updated_at=now() WHERE id=$1 AND status='queued' RETURNING id`, [Number(args[0])]);
      console.log(r.rowCount ? `job ${args[0]} cancelled` : `job ${args[0]} was not waiting to run (running or already finished); nothing changed`);
    } else if (cmd === 'job-resume') {
      // The same job runs again from its saved steps (finished steps are skipped). Only failed or needs-review jobs.
      const id = Number(args[0]); if (!(id > 0)) throw new Error('usage: job-resume <job id>');
      const j = await resume(db, id);
      if (j) console.log(`job ${id} queued again (${j.kind} ${j.record_id}); finished steps will be skipped`);
      else {
        const cur = await getJob(db, id);
        console.log(!cur ? `job ${id} not found; nothing changed`
          : !['failed', 'needs_review'].includes(cur.job.status) ? `job ${id} is ${cur.job.status}, not failed or needs review; nothing changed`
          : `job ${id} not resumed: another ${cur.job.kind} job for ${cur.job.record_id} is queued or running; nothing changed`);
      }
    } else if (cmd === 'job') {
      const j = await getJob(db, Number(args[0]));
      if (!j) throw new Error('job not found');
      const res = (j.job.result ?? {}) as Record<string, unknown>;
      const keep = ['profile', 'contacts', 'topCutReasons', 'changes', 'matching', 'sample', 'topDropReasons', 'dropped', 'target', 'have', 'list', 'added', 'batches', 'stoppedBecause', 'shortfall', 'sheet', 'checked', 'paused', 'wouldPause', 'watch', 'skippedPause', 'alreadyLive', 'wouldLaunch', 'checks', 'notRunning', 'warnings', 'campaigns', 'readiness', 'kpiException', 'launched', 'campaignId', 'campaignName', 'leads', 'imports', 'senders', 'variants', 'note', 'dryRun', 'millionVerifierJobId', 'plan', 'counts', 'finalDirectCount', 'finalGenericCount', 'pendingRemainder', 'message', 'comparison', 'diagnosis', 'wouldSpendCredits'];
      console.log(JSON.stringify({
        id: j.job.id, kind: j.job.kind, record: j.job.record_id, status: j.job.status, progress: j.job.progress, error: j.job.error,
        result: Object.fromEntries(keep.filter((k) => k in res).map((k) => [k, res[k]])),
        steps: j.steps.map((s: { step_key: string; status: string }) => `${s.step_key}: ${s.status}`),
        // What the job said while it ran (2026-12-06: job 18430 kept 2 of 6 ideas and the reasons were only in the events table).
        log: (await db.query(`SELECT level, message, data FROM events WHERE job_id=$1 ORDER BY id LIMIT 60`, [j.job.id])).rows
          .map((e: { level: string; message: string; data: Record<string, unknown> | null }) => `${e.level === 'info' ? '' : `${e.level}: `}${e.message}${e.data && Object.keys(e.data).length ? ` ${JSON.stringify(e.data).slice(0, 200)}` : ''}`),
      }, null, 2));
    } else if (cmd === 'mv-file-peek') {
      // Free and read-only: shows what MillionVerifier's download of one file looks like (e.g. after a stall stop).
      const fileId = String(args.find((a) => !a.startsWith('--')) ?? '').trim();
      if (!fileId) throw new Error('usage: mv-file-peek <millionVerifierFileId> [--raw]');
      const raw = args.includes('--raw');
      const { createMvClient } = await import('./providers/millionverifier.js');
      const { readMvFile } = await import('./verify/mvFile.js');
      const { maskEmail } = await import('./verify/rules.js');
      const mask = (line: string) => raw ? line : line.replace(/[^\s@,;"\t]+@[^\s@,;"\t]+\.[^\s@,;"\t]+/g, (e) => maskEmail(e));
      const mv = createMvClient({ apiKey: cfg.millionVerifierApiKey, baseUrl: cfg.millionVerifierBaseUrl });
      try {
        const info = await mv.fileInfo(fileId);
        console.log(`MillionVerifier file ${fileId}: status ${info.status || 'unknown'}, ${info.percent}% done`);
      } catch (e) { console.log(`fileinfo failed: ${String((e as Error).message ?? e)}`); }
      const w = (await db.query(`SELECT percent, stopped_at, stop_note, unreadable, retry_file_id, retry_of FROM mv_progress WHERE file_id=$1`, [fileId])).rows[0];
      if (w) console.log(`engine: ${w.stopped_at ? `stopped ${new Date(w.stopped_at).toISOString()} (${w.stop_note || 'no note'})` : 'not stopped'}${w.unreadable ? `; unreadable: ${w.unreadable}` : ''}${w.retry_file_id ? `; uploaded again once as ${w.retry_file_id}` : ''}${w.retry_of ? `; this is the one re-upload of ${w.retry_of}` : ''}`);
      for (const filter of ['all', '']) {
        let body: string;
        try { body = await mv.download(fileId, filter); } catch (e) { console.log(`\ndownload (${filter ? `filter=${filter}` : 'no filter'}) failed: ${String((e as Error).message ?? e)}`); continue; }
        const lines = body.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).filter((l) => l.trim() !== '');
        console.log(`\ndownload (${filter ? `filter=${filter}` : 'no filter'}): ${body.length.toLocaleString('en-US')} characters, ${lines.length.toLocaleString('en-US')} lines${body.startsWith('\uFEFF') ? ', starts with a BOM' : ''}`);
        console.log('first 3 lines' + (raw ? '' : ' (emails masked; --raw shows them)') + ':');
        for (const l of lines.slice(0, 3)) console.log(`  ${JSON.stringify(mask(l).slice(0, 300))}`);
        const r = readMvFile(body);
        if (!r.ok) { console.log(`not readable: ${r.reason}`); continue; }
        const t = r.table;
        const counts: Record<string, number> = {};
        for (const row of t.rows) { const v = String(row[t.resultCol] ?? '').trim().toLowerCase() || '(empty: not checked)'; counts[v] = (counts[v] ?? 0) + 1; }
        console.log(`readable: delimiter ${JSON.stringify(t.delimiter)}${t.headerless ? ', no header row' : ''}; columns ${JSON.stringify(t.header)}`);
        console.log(`  email column: ${JSON.stringify(t.header[t.emailCol])} (found by ${t.found.email}); result column: ${JSON.stringify(t.header[t.resultCol])} (found by ${t.found.result})`);
        console.log(`  ${t.rows.length.toLocaleString('en-US')} rows; results: ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')}`);
        break;
      }
    } else if (cmd === 'mv-compare') {
      const [recordId, mvJob] = args;
      if (!recordId || !/^rec[A-Za-z0-9]{14}$/.test(recordId) || !mvJob) throw new Error('usage: mv-compare <recordId> <millionVerifierJobId>');
      const { createMvClient } = await import('./providers/millionverifier.js');
      const { parseResultsLoose, maskEmail } = await import('./verify/rules.js');
      const rows = (await db.query(`SELECT email, data->>'email_status' AS status FROM lead_contacts WHERE list_id=$1 AND data->>'source'='DiscoLike Contacts run'`, [recordId])).rows as { email: string; status: string | null }[];
      const status = new Map(rows.map((r) => [r.email, r.status || 'unknown']));
      const mv = createMvClient({ apiKey: cfg.millionVerifierApiKey, baseUrl: cfg.millionVerifierBaseUrl });
      const info = await mv.fileInfo(mvJob);
      if (!['finished', 'completed', 'complete', 'done'].includes(info.status)) { console.log(`MillionVerifier job ${mvJob} is not finished yet (${info.status || 'unknown'}, ${info.percent}% done). Run this again when it is.`); return; }
      const { results, diff } = parseResultsLoose(await mv.download(mvJob), rows.map((r) => r.email));
      const table: Record<string, Record<string, number>> = {};
      const detail: Record<string, number> = {};
      for (const r of results) {
        const s = status.get(r.email) ?? 'unknown';
        (table[s] ??= {})[r.verdict] = (table[s][r.verdict] ?? 0) + 1;
        detail[`${r.verdict}: ${r.detail}`] = (detail[`${r.verdict}: ${r.detail}`] ?? 0) + 1;
      }
      console.log(JSON.stringify({
        contactsRunContacts: rows.length, inThisMillionVerifierJob: results.length, notInJob: diff.inListNotInFile.length,
        byDiscoLikeStatus: table, millionVerifierDetail: detail,
        notGood: results.filter((r) => r.verdict !== 'Good').map((r) => `${maskEmail(r.email)} | DiscoLike: ${status.get(r.email)} | MillionVerifier: ${r.verdict} (${r.detail})`),
      }, null, 2));
    } else if (cmd === 'xero-connect') {
      const x = await import('./providers/xero.js');
      if (!args[0]) {
        console.log(`1. Open this link and click Allow (pick the ${cfg.xeroTenantName} organisation):\n\n${await x.xeroAuthorizeUrl(db, cfg)}\n`);
        console.log('2. The browser then shows a page that does not load (localhost). That is expected.');
        console.log('3. Copy the whole address from the browser bar and run:\n   docker compose exec engine node dist/src/cli.js xero-connect "<that address>"');
      } else {
        const r = await x.xeroFinishLogin(db, cfg, args.join(' '));
        console.log(`Connected to Xero: ${r.tenant}${r.others.length ? ` (also allowed, not used: ${r.others.join(', ')})` : ''}. Ledger can read the books now.`);
      }
    } else if (cmd === 'ppc-billing') {
      // Ledger's pay-per-qualified-call billing (Alex 2026-12-01). Dry run by default; --yes = Xero DRAFT + one card.
      const P = await import('./agents/ppcBilling.js');
      const { clientFileFor } = await import('./agents/knowledge.js');
      const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
      const d = await P.realDeps(db, cfg);
      const sendRun = flag('--send');
      if (sendRun) {
        const def = STAGES['ledger.ppc_send'];
        const live = !(cfg.dryRun && !cfg.liveStages.includes('ledger.ppc_send'));
        const r = await enqueue(db, { kind: 'ledger.ppc_send', recordId: `ppc-run-${sendRun}`, input: { runId: Number(sendRun), by: 'Alex (CLI)', ...(flag('--wise') ? { wiseLink: flag('--wise') } : {}) }, dryRun: !live, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
        console.log(`Job ${r.job.id}: ${live ? 'sending' : 'dry run (ledger.ppc_send is not in LIVE_STAGES)'} for billing run #${sendRun}…`);
        for (let t = 0; t < 150; t++) {
          const j = (await db.query(`SELECT status, result, error FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
          if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) { console.log(j.status === 'succeeded' ? j.result?.message : `${j.status}: ${j.error}`); break; }
          await new Promise((ok) => setTimeout(ok, 2_000));
        }
      } else {
        const yes = args.includes('--yes'); const redo = args.includes('--redo');
        const want = (flag('--client') ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
        await P.syncRejected(db, d.at).catch(() => 0);
        const all = await P.readClients(d.at);
        const names = (c: (typeof all)[number]) => [c.name, c.brand, c.wsId !== null ? clientFileFor(cfg.knowledgeDir, c.wsId)?.name ?? '' : ''].map((x) => x.toLowerCase().replace(/[^a-z0-9]/g, ''));
        const chosen = want ? all.filter((c) => names(c).some((x) => x && x.includes(want))) : all;
        if (!chosen.length) console.log(want ? `No client matches "${flag('--client')}".` : 'No clients with billing terms.');
        for (const c of chosen) {
          const e = P.engagementOf(c);
          if (e.kind !== 'ppc') { console.log(`${c.name}: skipped: ${e.why}.`); continue; }
          const cad = P.cadenceOf(c);
          const p = flag('--period') || flag('--week') ? P.namedPeriod(cad.cadence, { period: flag('--period'), week: flag('--week') }) : (P.lastClosed(cad.cadence, new Date(), c) ?? { error: cad.source });
          if ('error' in p) { console.log(`${c.name}: ${p.error}. Nothing done.`); continue; }
          const plan = await P.planRun(d, c, p);
          console.log(`\n${P.dryRunText(plan.view)}\n`);
          if (!yes) { console.log('(Dry run: nothing drafted, nothing posted. Add --yes to make the Xero draft and the card.)'); continue; }
          if (!cfg.ppcBillingOn) { console.log('PPC_BILLING is off: nothing drafted. Set PPC_BILLING=on in .env and deploy, then run this again with --yes.'); continue; }
          if (redo) { const note = await P.setAsideForRedo(db, d.at, c.rec, p); if (note) console.log(`Redo: ${note}.`); }
          const r = await P.makeRun(d, plan);
          console.log(r.message);
        }
      }
    } else if (cmd === 'ledger-prep') {
      const def = STAGES['ledger.prep'];
      const liveRun = args.includes('--live') && !(cfg.dryRun && !cfg.liveStages.includes('ledger.prep'));
      const r = await enqueue(db, { kind: 'ledger.prep', recordId: 'ledger-prep', input: { post: liveRun }, dryRun: !liveRun, maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      console.log(`Job ${r.job.id}: ${cfg.ledgerPrepWrite ? (liveRun ? 'creating entries in Xero…' : 'preview only (nothing is written)…') : 'checking Mercury against Xero (Ledger never writes in checker mode)…'}`);
      for (let t = 0; t < 150; t++) {
        const j = (await db.query(`SELECT status, result, error FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
        if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) {
          if (j.status !== 'succeeded') { console.log(`${j.status}: ${j.error}`); break; }
          const res = j.result;
          console.log(res.message);
          if (res.made?.length) console.log(`\n${liveRun ? 'Created' : 'Would create'}:\n${res.made.map((x: string) => `  ${x}`).join('\n')}`);
          if (res.asks?.length) console.log(`\n${res.mode === 'check' ? 'Not in Xero after 3+ days' : 'HQ To-do'}:\n${res.asks.join('\n')}`);
          if (res.failed?.length) console.log(`\nXero refused:\n${res.failed.join('\n')}`);
          break;
        }
        await new Promise((ok) => setTimeout(ok, 2_000));
        if (t === 149) console.log(`Still running. Check later with: docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
      }
    } else if (cmd === 'atlas-health') {
      const { createAirtableClient } = await import('./providers/airtable.js');
      const A = await import('./agents/atlas.js');
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const text = A.writeHealth(await A.gatherHealth(at, new Date()));
      console.log(text);
      if (args.includes('--post')) {
        const { createSlackClient } = await import('./providers/slack.js');
        await createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl }).post(cfg.atlasChannel, text);
        console.log(`\n(posted to ${cfg.atlasChannel})`);
      }
    } else if (cmd === 'calendar-test') {
      // Check a client's calendar connection and, with --book <email>, book ONE real test meeting
      // on the first open slot (Alex, 2026-11-27: test booking end to end on Dulcy's own calendar).
      const ws = args[0] ?? '';
      if (!/^rec[A-Za-z0-9]{14}$/.test(ws)) throw new Error('usage: calendar-test <workspace record id> [--book <prospect email>] [--name "Test Prospect"] [--phone +15551234567]');
      const st = await calendarStatus(cfg, ws);
      console.log('Status:', st ? `${st.status} · provider ${st.provider ?? '?'} · can book: ${st.canBook ? 'yes' : 'NO (reconnect)'} · tz ${st.timezone ?? '?'}` : 'no calendar connected (or CALENDAR_READER_TOKEN missing)');
      const open = await openTimes(cfg, ws);
      console.log('Open times:', open?.slots.length ? open.slots.slice(0, 4).join(' | ') : 'none found');
      if (open && !open.timezone) console.log('The calendar gives no time zone: Echo writes times in the replier office time zone (else America/New_York).');
      const email = flag(args, '--book');
      if (email) {
        if (!st?.canBook) throw new Error('this calendar cannot book yet: reconnect it from HQ (AI replier → Get calendar link)');
        if (!cfg.calendarBookerToken) throw new Error('CALENDAR_BOOKER_TOKEN is not set in the engine .env');
        const start = open?.slots[0];
        if (!start) throw new Error('no open slot to book');
        const r = await bookSlot(cfg, { workspace: ws, start, tz: open!.timezone || 'America/New_York', prospect: { name: flag(args, '--name') ?? 'Test Prospect', email, phone: flag(args, '--phone') }, title: 'Dulcy booking test', description: 'Test booking made from the engine (calendar-test).', idempotencyKey: `test:${ws}:${start.slice(0, 16)}` });
        console.log('Booking:', JSON.stringify(r, null, 2));
      }
    } else if (cmd === 'discord-check') {
      // Read-only: can Sienna's bot see Agency Ignition? Per channel: messages in 30 days, empty ones, questions. No Claude, no posting.
      if (!cfg.discordBotToken) throw new Error('no DISCORD_BOT_TOKEN in the server .env');
      const D = await import('./providers/discord.js');
      const dc = D.createDiscordClient({ token: cfg.discordBotToken, baseUrl: cfg.discordBaseUrl });
      const listed = await dc.channelList(100);
      const chans = cfg.siennaDiscordChannels.length ? listed.filter((c) => cfg.siennaDiscordChannels.includes(c.id)) : listed;
      console.log(`Servers: ${[...new Set(listed.map((c) => c.server))].join(', ') || 'none'}. Text channels the bot can see: ${chans.length}.`);
      const since = Date.now() - 30 * 86_400_000; let total = 0, empty = 0, questions = 0, anyText = 0, fetched = 0;
      for (const c of chans) {
        const msgs = await dc.recent(c.id);
        const week = msgs.filter((m) => !m.author?.bot && Date.parse(m.timestamp) >= since);
        const blank = week.filter((m) => !String(m.content ?? '').trim()).length;
        const q = D.communityQuestions(msgs, new Date(), 30).length;
        total += week.length; empty += blank; questions += q; fetched += msgs.length; anyText += msgs.filter((m) => String(m.content ?? '').trim()).length;
        if (msgs.length) console.log(`- #${c.name}: ${week.length} messages in 30 days (${blank} with no text), ${q} questions`);
      }
      if (fetched >= 20 && !anyText) console.log(`Message text is hidden (0 of ${fetched} recent messages have text): turn on MESSAGE CONTENT INTENT (Developer Portal → Bot → Privileged Gateway Intents → Save), then run this again.`);
      else if (fetched) console.log(`Message text is readable (${anyText} of ${fetched} recent messages have text).`);
      console.log(total ? `${total} messages in the last 30 days; ${questions} questions for Sienna.` : 'No messages in the last 30 days in the channels it can see.');
      if (chans.length <= 1) console.log('Only 1 channel visible: give the bot (or its role) View Channel + Read Message History on the other channels, or on the whole server.');
    } else if (cmd === 'campaign-copy') {
      // Rewrite a plan's copy with your notes (after ❌ on approval 2, or any time before the client sees it).
      const id = Number(args[0]); const notes = args.slice(1).filter((a) => !a.startsWith('--')).join(' ').trim();
      if (!id || !notes) throw new Error('usage: campaign-copy <plan id> "<what to change>"');
      // 2026-12-06 (Alex: a terminal rewrite started while the HQ one was still writing → two copy cards): same rule as HQ.
      const busy = (await db.query(`SELECT p.copy_round FROM campaign_plans p WHERE p.id=$1 AND p.copy_state='queued' AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.request_id = 'scribe-copy:' || p.id || ':' || p.copy_round AND j.status IN ('needs_review','failed','cancelled'))`, [id])).rows[0];
      if (busy) { console.log(`Plan ${id}: Scribe is already writing round ${busy.copy_round}. Wait for that card, then ❌ it with your notes.`); return; }
      const r = (await db.query(`UPDATE campaign_plans SET copy_state='queued', copy_round=copy_round+1, copy_feedback=right(concat_ws(E'\n\n', NULLIF(copy_feedback, ''), 'Round ' || (copy_round + 1) || ': ' || $2), 8000), state=CASE WHEN state IN ('copy_rejected','approval2') OR (state = 'stuck' AND decision2_rec IS NOT NULL) THEN 'approval2_wait' ELSE state END, plan_error=CASE WHEN state = 'stuck' THEN NULL ELSE plan_error END, updated_at=now() WHERE id=$1 AND NOT list_only RETURNING state, copy_round`, [id, notes])).rows[0];
      if (r) await (await import('./instant/afterJob.js')).planWork(db, cfg); // Scribe starts now
      console.log(r ? `Plan ${id}: Scribe rewrites (round ${r.copy_round}) now; approval 2 comes back to Slack.` : `No plan ${id} with copy (a list-only plan has none)`);
    } else if (cmd === 'jobs') {
      // What the engine is doing: running jobs, the queue, and the last 15 that finished.
      const age = (t: string) => { const m = Math.round((Date.now() - new Date(t).getTime()) / 60_000); return m < 60 ? `${m}m` : `${Math.round(m / 60)}h`; };
      const run = (await db.query(`SELECT id, kind, updated_at, progress FROM jobs WHERE status='running' ORDER BY id`)).rows;
      console.log(`Running (${run.length}):`); for (const j of run) console.log(`  ${j.id} ${j.kind} · ${age(j.updated_at)} · ${String(j.progress ?? '').slice(0, 80)}`);
      const q = (await db.query(`SELECT kind, count(*)::int AS n, min(run_after) AS next FROM jobs WHERE status='queued' GROUP BY kind ORDER BY n DESC`)).rows;
      console.log(`Queued (${q.reduce((a, x) => a + x.n, 0)}): ${q.map((x) => `${x.kind} ${x.n}`).join(', ') || 'none'}`);
      for (const j of (await db.query(`SELECT id, kind, status, updated_at, left(coalesce(error, result->>'message', ''), 90) AS msg FROM jobs WHERE status NOT IN ('queued','running') ORDER BY updated_at DESC LIMIT 15`)).rows)
        console.log(`  ${j.id} ${j.kind} ${j.status} · ${age(j.updated_at)} ago · ${j.msg}`);
    } else if (cmd === 'campaign-plan-retry') {
      // Run a set-aside (stuck) plan's planning again; it reuses the Campaign record and the Claude answer it already has.
      const id = Number(args[0]); if (!id) throw new Error('usage: campaign-plan-retry <plan id>');
      const r = (await db.query(`UPDATE campaign_plans SET state='planning', plan_round=plan_round+1, plan_error=NULL, updated_at=now() WHERE id=$1 AND state IN ('stuck','planning') RETURNING plan_round`, [id])).rows[0];
      if (r) await (await import('./instant/afterJob.js')).planWork(db, cfg); // Atlas starts now
      console.log(r ? `Plan ${id}: planning again (round ${r.plan_round}) now.` : `Plan ${id} is not stuck.`);
    } else if (cmd === 'campaign-plan-stop') {
      // Stop plans that should not run (Alex 2026-12-02: stale plans 20-23 started ahead of plan 25). Sets them to
      // 'rejected' with a reason; nothing is deleted (their Airtable lists and cards stay). A plan mid-planning stays stopped.
      const ids = args.filter((a) => /^\d+$/.test(a)).map(Number);
      if (!ids.length) throw new Error('usage: campaign-plan-stop <plan id> [more ids]');
      const r = await db.query(`UPDATE campaign_plans SET state='rejected', plan_error='Stopped by Alex (campaign-plan-stop)', updated_at=now() WHERE id = ANY($1) AND state NOT IN ('rejected','launched','done') RETURNING id, client`, [ids]);
      for (const x of r.rows) console.log(`Plan ${x.id} (${x.client}): stopped.`);
      const left = ids.filter((i) => !r.rows.some((x) => Number(x.id) === i));
      if (left.length) console.log(`Not changed (not found, or already stopped / finished): ${left.join(', ')}`);
      if (r.rowCount) await (await import('./instant/afterJob.js')).planWork(db, cfg); // the next plan starts now
    } else if (cmd === 'campaign-plan-continue') {
      // A plan stuck at a lead list step (a step needed review, then was fixed and pressed again) carries on from the list's
      // last finished step; a copy job that ended without copy (needs review / failed) is written again in a new round
      // (two Claude calls). 2026-11-30: plan 5 (Dulcy manufacturers test).
      const id = Number(args[0]); if (!id) throw new Error('usage: campaign-plan-continue <plan id>');
      const p = (await db.query(`SELECT id, state, lead_list_rec, copy_state, copy_round FROM campaign_plans WHERE id=$1`, [id])).rows[0];
      if (!p) throw new Error(`plan ${id} not found`);
      const said: string[] = [];
      // A past-replies plan stuck before approval 1 (2026-12-11): the import runs again (never DiscoLike).
      const imported = await (await import('./agents/campaignPlan.js')).continueImport(db, cfg, id);
      if (imported) said.push(imported);
      else if (p.state === 'stuck' && p.lead_list_rec) {
        const last = (await db.query(`SELECT j.kind, j.status FROM airtable_jobs a JOIN jobs j ON j.id=a.job_id WHERE a.record_id=$1 ORDER BY j.id DESC LIMIT 1`, [p.lead_list_rec])).rows[0];
        const { planStateAfter, continueFailedQa } = await import('./agents/campaignPlan.js');
        // A plan stuck on a failed QA (2026-11-30): Run Automated QA is pressed again on the Lead List (Engine Action).
        const at = last?.kind === 'leadlist.qa' && cfg.airtableApiKey ? (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
        const qaAgain = at && last ? await continueFailedQa(db, at, id, p.lead_list_rec, { kind: String(last.kind), status: String(last.status) }) : undefined;
        const st = last && last.status === 'succeeded' ? planStateAfter(String(last.kind)) : undefined;
        if (qaAgain) said.push(qaAgain);
        else if (st) { await db.query(`UPDATE campaign_plans SET state=$2, plan_error=NULL, updated_at=now() WHERE id=$1 AND state='stuck'`, [id, st]); said.push(`back at "${st}" (the list's last step ${last.kind} finished)`); }
        else said.push(`left stuck: the list's last step is ${last ? `${last.kind} ${last.status}` : 'unknown'}; press it again on the Lead List first`);
      }
      const cj = (await db.query(`SELECT status FROM jobs WHERE request_id=$1`, [`scribe-copy:${id}:${p.copy_round}`])).rows[0];
      if (p.copy_state === 'queued' && cj && ['needs_review', 'failed', 'cancelled'].includes(cj.status)) {
        await db.query(`UPDATE campaign_plans SET copy_round=copy_round+1, updated_at=now() WHERE id=$1`, [id]);
        said.push(`copy written again (round ${Number(p.copy_round) + 1}; the last copy job was ${cj.status})`);
      }
      await (await import('./instant/afterJob.js')).planWork(db, cfg);
      await (await import('./instant/trigger.js')).trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: `plan ${id} continued` });
      console.log(`Plan ${id}: ${said.join('; ') || 'nothing to change'}.`);
    } else if (cmd === 'portal-leads-cleanup') {
      // 2026-11-30 (Alex's portal review): the Emails rows a client's Leads pipeline should not show (another client's
      // row, duplicates of one lead, the client's own people). Lists only; --apply marks them PORTAL-HIDDEN (never deletes).
      if (!cfg.airtableApiKey) throw new Error('no AIRTABLE_API_KEY on the server');
      const at = (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const C = await import('./hq/portalCleanup.js');
      if (args.includes('--unhide')) { const ids = await C.portalLeadsUnhide(at); console.log(`Unhid ${ids.length} rows (PORTAL-HIDDEN lines removed). Run again without flags to see the new list.`); return; }
      const apply = args.includes('--apply');
      const r = await C.portalLeadsCleanup(at, { client: flag(args, '--client'), apply });
      for (const l of C.cleanupText(r, apply)) console.log(l);
    } else if (cmd === 'portal-files-check') {
      // One-time (2026-11-30): every file the old Softr portal showed (Documents, Client Tasks, Onboarding attachments)
      // vs what the new portal shows that client. Read only.
      const one = flag(args, '--client');
      if (one !== undefined && !/^rec[A-Za-z0-9]{14}$/.test(one)) throw new Error('usage: portal-files-check [--client <Workspace IDs record id>]');
      if (!cfg.airtableApiKey) throw new Error('no AIRTABLE_API_KEY on the server');
      const at = (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const F = await import('./hq/portalFiles.js');
      const r = await F.portalFilesCheck(at, one);
      for (const l of F.filesCheckText(r)) console.log(l);
      if (r.clients.some((c) => c.missing.length)) process.exitCode = 2;
    } else if (cmd === 'phones-preview') {
      // Free (2026-11-30): what "Get phone numbers" would look up for a list and the most it can cost.
      const rec = String(args[0] ?? '');
      if (!/^rec[A-Za-z0-9]{14}$/.test(rec)) throw new Error('usage: phones-preview <Lead List record id>');
      const { phonePreview } = await import('./leadlist/phones.js');
      const { createSheetsClient } = await import('./providers/google.js');
      const r = await phonePreview(db, createSheetsClient({ keyFile: cfg.googleKeyFile, impersonate: cfg.googleImpersonateUser, scope: cfg.googleScope, sheetsBaseUrl: cfg.googleSheetsBaseUrl }), rec, cfg.leadMagicMobileCredits, { on: !!cfg.serperApiKey, costPerSearch: cfg.serperCostPerSearch });
      console.log('error' in r ? r.error : r.text);
    } else if (cmd === 'requirements-recheck') {
      // Requirements are filters (Alex 2026-12-02): an already-built list checked against its plan's requirements.
      // Without --yes: the checks run (prepaid DiscoLike / DiscoGen credits, each company once, receipts) and the counts it
      // would remove are printed with the before / after numbers; nothing on the list, the sheet or the card changes.
      // --yes: the hard requirement's fails leave Final Direct / Final Generic (moved to "Removed (requirements)"), the
      // list counts are updated and approval 2 is refreshed. Soft signals (Meta ads, reviews) are only counted, never cut.
      // --no-spend: no new checks, only what is already stored is counted.
      const planId = Number(args[0]);
      if (!planId) throw new Error('usage: requirements-recheck <plan id> [--yes] [--no-spend]');
      const p = (await db.query(`SELECT id, lead_list_rec, client, COALESCE(NULLIF(list_name,''), plan->>'campaign_name') AS name FROM campaign_plans WHERE id=$1`, [planId])).rows[0];
      if (!p?.lead_list_rec) throw new Error(`plan ${planId} not found or has no lead list`);
      const { planRequirements } = await import('./leadlist/requirements.js');
      const full = (await db.query(`SELECT brief, plan_feedback, plan FROM campaign_plans WHERE id=$1`, [planId])).rows[0];
      const reqs = planRequirements(full);
      console.log(`Plan ${planId} · ${p.client} · ${p.name ?? ''} · Lead List ${p.lead_list_rec}`);
      console.log(reqs.length ? `Requirements: ${reqs.map((r) => `${r.label} (${r.hard ? `hard${r.filterable ? ', filterable' : ', checked per company'}` : 'soft: counted only'})`).join(' · ')}` : 'Requirements: none found in the plan.');
      if (!reqs.length) return;
      const yes = args.includes('--yes');
      const def = STAGES['leadlist.requirements'];
      const r = await enqueue(db, { kind: 'leadlist.requirements', recordId: p.lead_list_rec, input: { planId, mode: 'recheck', apply: yes, spend: !args.includes('--no-spend') },
        requestId: `requirements-recheck:${planId}:${yes ? 'apply' : 'dry'}:${Date.now()}`, dryRun: cfg.dryRun && !cfg.liveStages.includes('leadlist.requirements'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      console.log(`Job ${r.job.id} (${r.job.dry_run ? 'dry run: nothing paid, stored checks only' : yes ? 'live: checks, then the list is changed' : 'checks only (prepaid credits); the list is not changed'})…`);
      for (let t = 0; t < 1800; t++) {
        const j = (await db.query(`SELECT status, result, error, progress FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
        if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) { console.log(j.status === 'succeeded' ? String(j.result?.message ?? '') : `${j.status}: ${j.error}`); break; }
        await new Promise((ok) => setTimeout(ok, 2_000));
        if (t === 1799) console.log(`Still running (DiscoGen research can take a while). Check later with: docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
      }
      if (!yes) console.log('Nothing changed on the list. Run again with --yes to remove the companies that fail a hard requirement.');
    } else if (cmd === 'leadlist-expand-more') {
      // Grow a list an earlier expand ended short (2026-11-30, GMG Apps recrDyCWeW4DvP2tu): tune the filters, press
      // Expand Companies (Engine Action), re-open the campaign plan's ladder. Without --yes: plan and cost only.
      const rec = String(args[0] ?? '');
      const target = Number(args.find((a, i) => i > 0 && /^\d+$/.test(a)) ?? 0) || undefined;
      if (!/^rec[A-Za-z0-9]{14}$/.test(rec)) throw new Error('usage: leadlist-expand-more <Lead List record id> [target] [--yes] [--list-only] [--no-tune]');
      if (!cfg.airtableApiKey) throw new Error('no AIRTABLE_API_KEY on the server');
      const at = (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const M = await import('./leadlist/expandMore.js');
      const tune = !args.includes('--no-tune') && cfg.filterTune;
      const opts = { target, listOnly: args.includes('--list-only'), tuneSamples: tune ? cfg.tuneMaxSampled * cfg.tuneSampleSize : 0 };
      const info = await M.expandMoreInfo(db, at, rec, opts);
      for (const l of M.expandMoreText(info)) console.log(l);
      if (info.blocked) { process.exitCode = 1; return; }
      if (!args.includes('--yes')) { console.log('Nothing changed. Run again with --yes to tune the filters and press Expand Companies.'); return; }
      if (tune) {
        const def = STAGES['leadlist.tune'];
        const r = await enqueue(db, { kind: 'leadlist.tune', recordId: rec, input: { target: info.target }, requestId: `expand-more-tune:${rec}:${info.target}:${Date.now()}`, dryRun: cfg.dryRun && !cfg.liveStages.includes('leadlist.tune'), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
        console.log(`Tuning the filters (job ${r.job.id}, ${r.job.dry_run ? 'dry run: nothing counted or changed' : 'live'})…`);
        for (let t = 0; t < 450; t++) {
          const j = (await db.query(`SELECT status, result, error FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
          if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) { console.log(j.status === 'succeeded' ? String(j.result?.message ?? '') : `Tune ${j.status}: ${j.error} (the saved filters are used as they are)`); break; }
          await new Promise((ok) => setTimeout(ok, 2_000));
          if (t === 449) { console.log(`The tune is still running (job ${r.job.id}); nothing pressed yet. Run this command again once it is done.`); return; }
        }
      }
      console.log(await M.pressExpandMore(db, at, await M.expandMoreInfo(db, at, rec, opts)));
      await (await import('./instant/trigger.js')).trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: `expand-more ${rec}` }).catch(() => undefined);
    } else if (cmd === 'campaign-plan-resume') {
      // A plan stuck AFTER client approval (e.g. "build failed: 105 senders…") goes back to the inbox step: the engine picks
      // the inboxes again (inboxTarget, the old Campaign Center's cap) and presses Build Campaign. No re-planning, no new copy.
      const id = Number(args[0]); if (!id) throw new Error('usage: campaign-plan-resume <plan id>');
      const r = (await db.query(`UPDATE campaign_plans SET state='spintax', plan_error=NULL, updated_at=now() WHERE id=$1 AND state='stuck' AND campaign_rec IS NOT NULL AND copy IS NOT NULL RETURNING id`, [id])).rows[0];
      if (r) await (await import('./instant/trigger.js')).trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: `plan ${id} resumed` });
      console.log(r ? `Plan ${id}: back at the inbox step; Atlas picks the inboxes and presses Build Campaign now.` : `Plan ${id} is not stuck after client approval (nothing changed).`);
    } else if (cmd === 'hand-launch-resume') {
      // The same for a hand-built campaign (Alex 2026-11-29): stuck in its launch steps (spintax QA, build failed, a launch
      // check failed) → back at the spintax step once fixed; the engine checks the spintax, picks the inboxes, builds, launches.
      const rec = String(args[0] ?? ''); if (!/^rec[A-Za-z0-9]{14}$/.test(rec)) throw new Error('usage: hand-launch-resume <Campaign record id>');
      const r = (await db.query(`UPDATE hq_auto_launch SET state='spintax', error='', launch_tries=0, updated_at=now() WHERE campaign_rec=$1 AND state='stuck' RETURNING campaign_rec`, [rec])).rows[0];
      if (r) await (await import('./instant/trigger.js')).trigger(db, cfg, { kind: 'campaign.pipeline', recordId: 'campaign-pipeline', reason: `hand-built ${rec} resumed` });
      console.log(r ? `${rec}: back at the spintax step; the engine picks the inboxes and presses Build Campaign once the spintax is done.` : `${rec} is not stuck in its launch steps (nothing changed).`);
    } else if (cmd === 'hooks' && args[0] === 'connect') {
      // Connect every service to the engine's webhooks (2026-11-28). Dry run unless --yes. Never prints a secret.
      const { hooksConnect } = await import('./instant/connect.js');
      const at = cfg.airtableApiKey ? (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl }) : null;
      const r = await hooksConnect(db, cfg, { yes: args.includes('--yes'), airtable: at });
      console.log(r.text);
    } else if (cmd === 'hooks' && args[0] === 'secret') {
      // Store a provider-issued webhook secret (Slack signing secret, Fathom whsec_, Close signature key). Hidden input.
      const source = String(args[1] ?? '').toLowerCase();
      const S = await import('./instant/secrets.js');
      if (!(S.PROVIDER_SOURCES as readonly string[]).includes(source)) throw new Error('usage: hooks secret <slack|fathom|close>   (the engine makes the EmailBison, n8n, Make and Airtable secrets itself)');
      let value: string;
      if (process.stdin.isTTY) value = await askHidden(`Paste the ${source} secret (nothing is shown): `);
      else { const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer); value = Buffer.concat(chunks).toString('utf8'); }
      value = value.trim();
      if (!value) throw new Error('nothing pasted; nothing changed');
      if (cfg.hookSecretsEnv?.[source as 'slack']) console.log(`Note: HOOK_SECRET_${source.toUpperCase()} in the server .env still wins over this one; delete that line and restart to use it.`);
      await S.storeProviderSecret(db, cfg, source as 'slack', value); // refuses a value of the wrong shape (the value is never repeated)
      console.log(`Saved the ${source} secret (sealed; never shown). The engine accepts ${source} webhooks within 30 seconds.`);
    } else if (cmd === 'hooks') {
      // Instant webhooks (2026-11-28): which sources are set up, what each job runs on, and the last events received.
      const { HOOK_SOURCES } = await import('./config.js');
      const { INSTANT_JOBS, isInstant, sweepEveryMin } = await import('./instant/jobs.js');
      const S = await import('./instant/secrets.js');
      await S.refreshHookSecrets(db, cfg);
      const last = new Map((await db.query(`SELECT source, count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS n, max(received_at) AS at FROM hook_events GROUP BY source`)).rows.map((r) => [r.source, r]));
      console.log(`Webhook sources (URL ${cfg.enginePublicUrl}/hooks/<source>):`);
      for (const s of HOOK_SOURCES) { const l = last.get(s); console.log(`  ${s.padEnd(10)} ${cfg.hookSecrets[s] ? 'connected' : cfg.hookPending?.[s] ? 'secret made, waiting for the provider' : 'no secret (404)'} · ${l ? `${l.n} in 24 h, last ${new Date(l.at).toISOString().slice(0, 16)}` : 'nothing received yet'}`); }
      console.log('Jobs:');
      for (const j of INSTANT_JOBS) { const every = sweepEveryMin(cfg, j.key); console.log(`  ${j.key.padEnd(18)} ${isInstant(cfg, j.key) ? `INSTANT · backup sweep ${every ? `every ${every} min` : 'off'}` : `old timer ${every ? `every ${Math.round(every * 10) / 10} min` : 'off'} (waits for ${j.sources.join(j.all ? ' + ' : ' or ')}: hooks connect)`}`); }
      for (const e of (await db.query(`SELECT source, event, jobs, received_at FROM hook_events ORDER BY id DESC LIMIT 10`)).rows) console.log(`  ${new Date(e.received_at).toISOString().slice(0, 19)} ${e.source} ${e.event} → ${(e.jobs ?? []).join(', ') || 'nothing'}`);
    } else if (cmd === 'airtable-plan-requests-setup') {
      // Prints the Airtable table Claude Code uses to start a campaign plan (Alex 2026-11-30). Never creates it.
      if (!args.includes('--print')) throw new Error('usage: airtable-plan-requests-setup --print   (prints the table and fields to create; nothing is created)');
      const { planRequestsSetupText } = await import('./airtable/planRequests.js');
      console.log(planRequestsSetupText());
    } else if (cmd === 'cards-refresh') {
      // One-time (Alex 2026-11-30 evening): open approval 1 / approval 2 cards show the new format now. Rewrites only
      // Issue, Checked and Details; never Status or the decided fields. Without --yes: what it would change only.
      if (!cfg.airtableApiKey) throw new Error('no AIRTABLE_API_KEY');
      const { refreshCards } = await import('./agents/campaignPlan.js');
      const at = (await import('./providers/airtable.js')).createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const write = args.includes('--yes');
      // Round 3 (2026-11-30): the new format too (Atlas's take, market, signals, Email 1 with its variants, "what we
      // learned", the offer and proof searched for, Agent Scribe → Atlas). --no-site: do not read client websites for proof.
      const rows = await refreshCards(db, at, cfg, { write, site: !args.includes('--no-site'), rethesis: args.includes('--rethesis') });
      for (const x of rows) {
        console.log(`plan ${x.plan} · ${x.kind} · ${x.rec} · ${x.result}${x.why ? ` (${x.why})` : ''} · ${x.title.slice(0, 90)}`);
        if (x.after && !write) console.log(`    new Issue:\n${x.after.issue.split('\n').map((l) => `      ${l}`).join('\n')}`);
      }
      const n = rows.filter((x) => x.result === 'updated' || x.result === 'would update').length;
      console.log(write ? `${n} open card(s) updated (Issue, Checked, Details only).` : `${n} open card(s) would change. Dry run: nothing written. Run again with --yes to write.`);
    } else if (cmd === 'replace-card') {
      // Alex 2026-12-06: merge the one-per-inbox "Replace <domain>?" cards into ONE card in Money (worst first).
      // replace-card [N] = only the N worst; --dry-run = just count.
      const { createAirtableClient } = await import('./providers/airtable.js');
      const at = createAirtableClient({ apiKey: cfg.airtableApiKey, baseId: cfg.airtableBaseId, baseUrl: cfg.airtableBaseUrl });
      const k = Number(args.find((a) => /^\d+$/.test(a))) || undefined;
      // Atlas first marks inboxes on cancelled domains inactive (Alex 2026-12-06), then rebuilds the one card.
      const inactive = await (await import('./stages/accountHealth.js')).syncCancelledInboxes(at, { dryRun: args.includes('--dry-run') });
      if (inactive.queueClosed.length) console.log(`Closed ${inactive.queueClosed.length} replace-domain rows (their domain is cancelled).`);
      if (inactive.marked.length) console.log(`Marked ${inactive.marked.length} inboxes inactive (Status Cancelled: their domain is cancelled).${inactive.inCampaigns.length ? ` ${inactive.inCampaigns.length} are still attached to a campaign.` : ''}`);
      // Atlas takes them off every campaign that still has them (Alex 2026-12-06).
      if (inactive.workspaces.length && !args.includes('--dry-run')) {
        const q = await (await import('./stages/offCampaigns.js')).queueOffCampaigns(db, cfg, inactive.workspaces);
        console.log(`Taking them off campaigns: ${q.map((r) => `job ${r.job.id}${r.job.dry_run ? ' (dry run)' : ''}`).join(', ')}.`);
      }
      const x = await (await import('./stages/replaceBatch.js')).syncReplaceCard(at, db, { count: k, dryRun: args.includes('--dry-run'), cfg });
      const own = x.notOwned ? ` ${x.notOwned} domain${x.notOwned === 1 ? ' was' : 's were'} left off: already cancelled (we don't own them).` : '';
      if (x.held.length) console.log(`In a workspace not sending now (marked on the card, listed last; ❌ or a number keeps them resting): ${x.held.map((h) => `${h.domain} (${h.workspace})`).join(', ')}.`);
      console.log((x.domains ? `One card: replace ${x.take} of ${x.domains} domains (worst first)${x.decision ? ` (${x.decision})` : ''}. Merged ${x.merged} old one-per-inbox cards.` : `Nothing to buy. Closed ${x.merged} old cards.`) + own);
    } else if (cmd === 'off-campaigns') {
      // off-campaigns <workspaceId…>: take inboxes on cancelled domains off that workspace's campaigns (Atlas, 2026-12-06).
      const ws = args.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0);
      if (!ws.length) throw new Error('usage: off-campaigns <workspaceId> [workspaceId…]  (Dulcy = 2)');
      for (const r of await (await import('./stages/offCampaigns.js')).queueOffCampaigns(db, cfg, ws)) console.log(`Job ${r.job.id} (${r.job.dry_run ? 'dry run' : 'live'}, ${r.status}). Check with: docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
    } else if (cmd === 'campaign-plans') {
      for (const p of (await db.query(`SELECT id, client, state, copy_state, copy_round, COALESCE(NULLIF(list_name,''), plan->>'campaign_name') AS name, plan_error, updated_at, list_only, list_cap FROM campaign_plans ORDER BY id DESC LIMIT 20`)).rows) console.log(`${p.id} · ${p.client} · ${p.state}${p.list_only ? ` [list only, cap ${p.list_cap ?? '?'}]` : ''}${p.copy_state ? ` · copy ${p.copy_state} (round ${p.copy_round})` : ''} · ${p.name ?? ''} · ${new Date(p.updated_at).toISOString().slice(0, 16)}${p.plan_error ? `\n    ${String(p.plan_error).slice(0, 200)}` : ''}`);
    } else if (cmd === 'agent') {
      const kind = String(args[0] ?? '');
      if (!['ada.brief', 'atlas.health', 'cole.review', 'sienna.ideas', 'sienna.prep'].includes(kind)) throw new Error('usage: agent <ada.brief|atlas.health|cole.review|sienna.ideas|sienna.prep> [--since=YYYY-MM-DD] [--count=N]');
      const def = STAGES[kind];
      const since = args.find((a) => a.startsWith('--since='))?.split('=')[1];
      // --count=N (sienna.ideas): a one-off bigger run, each channel scaled to about N ideas in total.
      const count = Number(args.find((a) => a.startsWith('--count='))?.split('=')[1]) || 0;
      const r = await enqueue(db, { kind, recordId: kind.replace('.', '-'), input: { ...(since ? { since: new Date(since).toISOString() } : {}), ...(count > 0 ? { count } : {}) }, dryRun: cfg.dryRun && !cfg.liveStages.includes(kind), maxAttempts: def.maxAttempts, deadlineMs: def.deadlineMs });
      console.log(`Job ${r.job.id} (${r.job.dry_run ? 'dry run' : 'live'})…`);
      for (let t = 0; t < 450; t++) {
        const j = (await db.query(`SELECT status, result, error FROM jobs WHERE id=$1`, [r.job.id])).rows[0];
        if (['succeeded', 'failed', 'needs_review'].includes(j?.status)) { console.log(j.status === 'succeeded' ? JSON.stringify(j.result, null, 2) : `${j.status}: ${j.error}`); break; }
        await new Promise((ok) => setTimeout(ok, 2_000));
        if (t === 449) console.log(`Still running. Check later with: docker compose exec engine node dist/src/cli.js job ${r.job.id}`);
      }
    } else if (cmd === 'ledger-report' || cmd === 'ledger-ask') {
      const { createXeroClient } = await import('./providers/xero.js');
      const L = await import('./agents/ledger.js');
      const xero = createXeroClient(db, cfg);
      const now = new Date();
      if (cmd === 'ledger-report') {
        const { createMercuryClient } = await import('./providers/mercury.js');
        const merc = cfg.mercuryToken ? createMercuryClient({ token: cfg.mercuryToken, baseUrl: cfg.mercuryBaseUrl }) : undefined;
        const text = L.writeLedgerReport(await L.gatherLedger(xero, now, merc, db));
        console.log(text);
        if (args.includes('--post')) {
          const { createSlackClient } = await import('./providers/slack.js');
          await createSlackClient({ token: cfg.slackBotToken, baseUrl: cfg.slackBaseUrl }).post(cfg.ledgerChannel, text);
          console.log(`\n(posted to ${cfg.ledgerChannel})`);
        }
      } else {
        const q = args.join(' ');
        if (!q) throw new Error('usage: ledger-ask "Should I buy Clay $349/mo?"');
        const d = await L.gatherLedger(xero, now);
        console.log(L.verdict(L.parseAsk(q), L.opex(d), []));
        for (const e of d.errors) console.log(`(couldn't read ${e})`);
      }
    } else {
      throw new Error('commands: requirements-recheck, hq-user, portal-files-check, portal-leads-cleanup [--client <name>] [--apply | --unhide], phones-preview, cards-refresh, portal-code-test, ask, hooks [connect [--yes] | secret <slack|fathom|close>], riley-n8n-rollback, riley-make-rollback, n8n-mcp-all, calendar-test, discord-check, jobs, job, job-resume <id>, campaign-plans, campaign-plan-retry, campaign-plan-stop, campaign-plan-resume, hand-launch-resume, campaign-copy, atlas-health, agent, xero-connect, ledger-report, ledger-prep, ledger-ask, ppc-billing, verify, mv-compare, mv-file-peek, campaign, topup, senders, bounce, bison-keys-sync [--yes], whereis, cleanup-test, cancel');
    }
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(String(e.message ?? e)); process.exit(1); });
