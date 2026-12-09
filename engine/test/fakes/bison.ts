// Fake EmailBison: the endpoints the campaign build uses, with switches to simulate failures.
import http from 'node:http';

export interface FakeBison {
  url: string;
  key: string;
  campaigns: { id: number; name: string; leads: Set<string>; senders: string[]; steps: any[]; status?: string; team?: number }[];
  leadLists: { id: number; name: string; emails: string[]; status: string; checks: number; failRows: number; skipRows?: number }[];
  customVariables: Set<string>;
  calls: string[];
  /** Create the campaign, then answer 500 (outcome unknown to the caller). */
  createThen500: boolean;
  /** Upload the list, then answer 500. */
  uploadThen500: boolean;
  /** How many status checks a new import stays "Unprocessed". */
  processAfterChecks: number;
  failRowsOnImport: number;
  /** Rows a finished import leaves out with no error and no failed count (seen live). */
  skipRowsOnImport: number;
  /** The import REPORT under-counts by this many, but every row still attaches (seen live). */
  underReportOnImport: number;
  /** Seen live 2026-11-20 (campaign 651): EmailBison set max emails/new leads to 2,500 after the build. */
  resetLimitsOnSenderAttach: boolean;
  senderStatus: (id: string) => string;
  senderEmail: (id: string) => string;
  /** Sender IDs that exist in the workspace. */
  workspaceSenders: string[];
  /** Accept pause calls but don't actually pause (to test the after-check). */
  pauseIgnored: boolean;
  /** Resume (= launch for a draft): accepted but the status stays for this many status reads, then "active". */
  resumeDelayReads: number;
  /** Seen live 2026-12-09 (campaign 669): a remove is processed in the background; the sender list shows the old set for this many reads. */
  removeDelayReads: number;
  /** Accept resume calls but never change the status. */
  resumeIgnored: boolean;
  /** Resume takes effect, then the answer is a 500 (outcome unknown to the caller). */
  resumeThen500: boolean;
  /** The workspace the key currently points at (EmailBison keeps this per key). */
  currentTeam: number;
  /** Simulate n8n: after every call, another tool switches the key to workspace 9. */
  otherToolSwitches: boolean;
  switches: number;
  /** Lead emails "In Sequence" in another campaign: attach skips them unless forced. */
  inSequenceElsewhere: Set<string>;
  /** Set when an attach asked to force parallel sending (the engine never should). */
  forcedParallel: boolean;
  /** Workspaces' own keys (2026-12-01): key → workspace. Such a key always answers for its own workspace and cannot switch. */
  ownKeys: Record<string, number>;
  /** Every call: "own:<team>" or "shared:<team>" + method + path (switch calls too). */
  keyed: string[];
  /** GET /api/leads/<email> (Echo reads the lead's custom variables for its time zone, 2026-11-30). */
  leads: Record<string, Record<string, unknown>>;
  close(): void;
}

/** A workspace's own key the fake always accepts for that workspace (EMAILBISON_KEY_WS<ID> in tests). */
export const fakeOwnKey = (team: number) => `fake-own-key-ws${team}`;
const FAKE_OWN = /^fake-own-key-ws(\d+)$/;
/** cfg.emailBisonKeys entries (ws<ID> → own key) for the workspaces tests use. */
export const fakeOwnKeys = (teams: number[] = [2, 7, 9, 16, 34, 41, 66, 72, 78]) => Object.fromEntries(teams.map((t) => [`ws${t}`, fakeOwnKey(t)]));

export async function startFakeBison(): Promise<FakeBison> {
  const s: FakeBison = {
    url: '', key: 'bison-key', campaigns: [], leadLists: [], customVariables: new Set(['domain']), calls: [],
    createThen500: false, uploadThen500: false, processAfterChecks: 0, failRowsOnImport: 0, skipRowsOnImport: 0, underReportOnImport: 0, resetLimitsOnSenderAttach: false,
    senderStatus: () => 'connected', senderEmail: (id) => `sender${id}@dulcy-mail.com`, workspaceSenders: ['11', '12', '13'], pauseIgnored: false, removeDelayReads: 0, resumeDelayReads: 0, resumeIgnored: false, resumeThen500: false, currentTeam: 2, otherToolSwitches: false, switches: 0, inSequenceElsewhere: new Set(), forcedParallel: false, leads: {}, ownKeys: {}, keyed: [], close: () => undefined,
  };
  const json = (res: http.ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const page = (list: unknown[], u: URL) => ({ data: list, meta: { current_page: Number(u.searchParams.get('page') ?? 1), last_page: 1, total: list.length } });
  const server = http.createServer(async (req, res) => {
    const token = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const ownTeam = Object.prototype.hasOwnProperty.call(s.ownKeys, token) ? s.ownKeys[token] : FAKE_OWN.test(token) ? Number(FAKE_OWN.exec(token)![1]) : undefined;
    if (token !== s.key && ownTeam === undefined) return json(res, 401, { message: 'Unauthenticated.' });
    const u = new URL(req.url ?? '/', 'http://x');
    s.keyed.push(`${ownTeam !== undefined ? `own:${ownTeam}` : `shared:${s.currentTeam}`} ${req.method} ${u.pathname}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const body = () => JSON.parse(raw.toString() || '{}');
    const m = (re: RegExp) => u.pathname.match(re);
    // The engine must NEVER switch workspaces (Alex 2026-12-01: a switch moved Alex out of the workspace he was viewing).
    // Any switch call fails here, loudly, and is counted (tests assert switches === 0).
    if (u.pathname.includes('switch-workspace')) { s.switches++; return json(res, 500, { message: 'TEST FAKE: switch-workspace must never be called by the engine' }); }
    s.calls.push(`${req.method} ${u.pathname}`);
    const team = ownTeam ?? s.currentTeam;
    const lm = req.method === 'GET' ? decodeURIComponent(u.pathname).match(/^\/api\/leads\/([^/]+@[^/]+)$/) : null;
    if (lm) { const lead = s.leads[lm[1].toLowerCase()]; return lead ? json(res, 200, { data: lead }) : json(res, 404, { message: 'Lead not found.' }); }
    if (s.otherToolSwitches) s.currentTeam = 9; // the next call finds the key moved, unless the engine switches back
    const cm = u.pathname.match(/^\/api\/campaigns\/(?:v1\.1\/)?(\d+)\//);
    if (cm) { const c: any = s.campaigns.find((y) => y.id === Number(cm[1])); if (c && (c.team ?? 2) !== team) return json(res, 403, { data: { success: false, message: 'This action is unauthorized. Consider using api-user keys or switch to the workspace this record is on.' } }); }
    let x;
    if ((x = m(/^\/api\/replies\/(\d+)\/conversation-thread$/)) && req.method === 'GET') { const t = ((s as any).threads ?? {})[x[1]]; return t ? json(res, 200, { data: t }) : json(res, 404, { message: 'not found' }); }
    if (u.pathname === '/api/sender-emails/daily-limits/bulk' && req.method === 'PATCH') {
      const bd = body(); if ((s as any).rejectZeroLimit && Number(bd.daily_limit) === 0) return json(res, 422, { message: 'The daily limit must be at least 1.' });
      for (const id of bd.sender_email_ids ?? []) ((s as any).dailyLimits ??= {})[String(id)] = Number(bd.daily_limit);
      return json(res, 200, { data: { success: true } });
    }
    if (u.pathname === '/api/warmup/sender-emails/update-daily-warmup-limits' && req.method === 'PATCH') {
      const bd = body(); if ((s as any).rejectWarmup) return json(res, 422, { message: 'The daily limit field is invalid.' });
      for (const id of bd.sender_email_ids ?? []) ((s as any).warmupLimits ??= {})[String(id)] = Number(bd.daily_limit);
      ((s as any).limitTeams ??= []).push(team);
      return json(res, 200, { data: { success: true } });
    }
    if ((x = m(/^\/api\/sender-emails\/(\d+)$/)) && req.method === 'GET') return json(res, 200, { data: { id: Number(x[1]), email: `inbox${x[1]}@dulcy-mail.com` } });
    if ((x = m(/^\/api\/replies\/(\d+)\/reply$/)) && req.method === 'POST') { ((s as any).repliesSent ??= []).push({ replyId: Number(x[1]), team, ...body() }); return json(res, 200, { data: { success: true, reply: { id: 9000 + ((s as any).repliesSent.length) } } }); }
    if (req.method === 'GET' && u.pathname === '/api/workspaces') return json(res, 200, { data: (s as any).workspaces ?? [{ id: 2, name: 'Dulcy' }] });
    // listRace: { [team]: otherTeam } = the next list of `team` comes back from `otherTeam` (another tool moved the key mid-call), once.
    const raced = ownTeam === undefined ? (s as any).listRace?.[team] : undefined;
    if (req.method === 'GET' && u.pathname === '/api/campaigns' && raced) { delete (s as any).listRace[team]; return json(res, 200, page(s.campaigns.filter((c: any) => (c.team ?? 2) === raced).map((c: any) => ({ id: c.id, name: c.name, status: c.status ?? 'draft', bounced: c.bounced ?? 0, total_leads_contacted: c.contacted ?? 0, completion_percentage: c.progress ?? 0 })), u)); }
    if (req.method === 'GET' && u.pathname === '/api/campaigns') return json(res, 200, page(s.campaigns.filter((c: any) => (c.team ?? 2) === team).map((c: any) => ({ id: c.id, name: c.name, status: c.status ?? 'draft', bounced: c.bounced ?? 0, total_leads_contacted: c.contacted ?? 0, completion_percentage: c.progress ?? 0 })), u));
    if ((x = m(/^\/api\/campaigns\/(\d+)\/resume$/)) && req.method === 'PATCH') {
      const c: any = s.campaigns.find((y) => y.id === Number(x![1]));
      if (c && !s.resumeIgnored) { if (s.resumeDelayReads > 0) c.resumeIn = s.resumeDelayReads; else c.status = 'active'; }
      if (s.resumeThen500) { s.resumeThen500 = false; return json(res, 500, { message: 'Server Error' }); }
      return json(res, 200, { data: { success: true } });
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/pause$/)) && req.method === 'PATCH') { const c: any = s.campaigns.find((y) => y.id === Number(x![1])); if (c && !s.pauseIgnored) c.status = 'paused'; return json(res, 200, { data: { success: true } }); }
    if (req.method === 'POST' && u.pathname === '/api/campaigns') {
      const c = { id: 500 + s.campaigns.length, name: body().name, leads: new Set<string>(), senders: [] as string[], steps: [] as any[], team };
      s.campaigns.push(c);
      if (s.createThen500) { s.createThen500 = false; return json(res, 500, { message: 'Server Error' }); }
      return json(res, 200, { data: { id: c.id, name: c.name } });
    }
    const camp = (id: string) => s.campaigns.find((c) => c.id === Number(id))!;
    if ((x = m(/^\/api\/campaigns\/(\d+)\/schedule$/)) && req.method === 'POST') return json(res, 200, { data: {} });
    if ((x = m(/^\/api\/campaigns\/(\d+)\/update$/)) && req.method === 'PATCH') { const c: any = camp(x[1]); c.settings = { ...(c.settings ?? {}), ...body() }; return json(res, 200, { data: { id: c.id, ...c.settings } }); }
    if ((x = m(/^\/api\/campaigns\/(\d+)$/)) && req.method === 'GET') { const c: any = camp(x[1]); if (c.resumeIn !== undefined && --c.resumeIn <= 0) { c.status = 'active'; delete c.resumeIn; } return json(res, 200, { data: { id: c.id, name: c.name, status: c.status ?? 'draft', ...(c.settings ?? {}) } }); }
    if ((x = m(/^\/api\/campaigns\/v1\.1\/(\d+)\/sequence-steps$/))) {
      const c = camp(x[1]);
      if (req.method === 'GET') return json(res, 200, { data: { sequence_steps: c.steps } });
      const missing = body().sequence_steps.findIndex((st: any) => !String(st.email_subject ?? '').trim());
      if (missing >= 0) return json(res, 422, { data: { success: false, message: `The sequence_steps.${missing}.email_subject field is required.` } });
      // Like the real EmailBison, thread replies don't keep the subject as sent.
      for (const st of body().sequence_steps) c.steps.push({ ...st, id: 9000 + c.steps.length, email_subject: st.thread_reply ? null : st.email_subject, sent_subject: st.email_subject });
      return json(res, 200, { data: { ok: true } });
    }
    if (u.pathname === '/api/custom-variables') {
      if (req.method === 'GET') return json(res, 200, page([...s.customVariables].map((name) => ({ name })), u));
      s.customVariables.add(String(body().name).toLowerCase());
      return json(res, 200, { data: { name: body().name } });
    }
    if (u.pathname === '/api/leads/bulk/csv' && req.method === 'POST') {
      const form = await new Response(raw, { headers: { 'content-type': String(req.headers['content-type']) } }).formData();
      const csv = await (form.get('csv') as Blob).text();
      if (form.get('columnsToMap[email]') !== 'email') return json(res, 422, { message: 'The columns to map.email field is required. lead@example.com' });
      const lines = csv.trim().split('\n').slice(1);
      const emails = lines.map((l) => csvCells(l)[2]);
      const list = { id: 700 + s.leadLists.length, name: String(form.get('name')), emails, status: 'Unprocessed', checks: 0, failRows: s.failRowsOnImport, skipRows: s.skipRowsOnImport };
      s.leadLists.push(list);
      if (s.uploadThen500) { s.uploadThen500 = false; return json(res, 500, { message: 'Server Error' }); }
      return json(res, 200, { data: { id: list.id } });
    }
    if (u.pathname === '/api/lead-lists' && req.method === 'GET') return json(res, 200, page(s.leadLists.map((l) => ({ id: l.id, name: l.name })), u));
    if ((x = m(/^\/api\/lead-lists\/(\d+)$/))) {
      const l = s.leadLists.find((y) => y.id === Number(x![1]))!;
      l.checks++;
      if (l.checks > s.processAfterChecks) l.status = 'Processed';
      const done = l.status === 'Processed';
      return json(res, 200, { data: { id: l.id, name: l.name, status: l.status, leads_processed: done ? l.emails.length - (l.skipRows ?? 0) - s.underReportOnImport : null, leads_succeeded: done ? l.emails.length - l.failRows - (l.skipRows ?? 0) - s.underReportOnImport : null, leads_failed: done ? l.failRows : null, error_messages: l.failRows ? { 'First name is a required field': l.failRows } : {} } });
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/leads\/attach-lead-list$/))) {
      const l = s.leadLists.find((y) => y.id === Number(body().lead_list_id))!;
      const force = body().allow_parallel_sending === true;
      if (force) s.forcedParallel = true;
      for (const e of l.emails.slice(0, l.emails.length - l.failRows - (l.skipRows ?? 0))) if (force || !s.inSequenceElsewhere.has(e.toLowerCase())) camp(x[1]).leads.add(e);
      return json(res, 200, { data: { success: true } });
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/leads$/))) return json(res, 200, { data: [], meta: { total: camp(x[1]).leads.size } });
    if (u.pathname === '/api/sender-emails') return json(res, 200, page(s.workspaceSenders.map((id) => ({ id: Number(id), status: s.senderStatus(id), email: s.senderEmail(id) })), u));
    // Like EmailBison: senders change only while the campaign is a draft or paused.
    const sendingNow = (c: any) => ['active', 'queued', 'launching'].includes(String(c?.status ?? 'draft'));
    if ((x = m(/^\/api\/campaigns\/(\d+)\/remove-sender-emails$/)) && req.method === 'DELETE') {
      const c: any = camp(x[1]);
      if (sendingNow(c)) return json(res, 422, { data: { success: false, message: 'Senders can only be changed on draft or paused campaigns.' } });
      const drop = body().sender_email_ids.map(String);
      if (s.removeDelayReads > 0) c.pendingRemove = { drop, reads: s.removeDelayReads };
      else c.senders = c.senders.filter((id: string) => !drop.includes(id));
      return json(res, 200, { data: { success: true } });
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/attach-sender-emails$/))) {
      if (sendingNow(camp(x[1]))) return json(res, 422, { data: { success: false, message: 'Senders can only be changed on draft or paused campaigns.' } });
      const bad = body().sender_email_ids.findIndex((id: string) => !s.workspaceSenders.includes(String(id)));
      if (bad >= 0) return json(res, 422, { data: { success: false, message: `The selected sender_email_ids.${bad} is invalid.` } });
      const c: any = camp(x[1]); for (const id of body().sender_email_ids) if (!c.senders.includes(String(id))) c.senders.push(String(id));
      if (s.resetLimitsOnSenderAttach) c.settings = { ...(c.settings ?? {}), max_emails_per_day: 2500, max_new_leads_per_day: 2500 };
      return json(res, 200, { data: { success: true } });
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/sender-emails$/))) {
      const c: any = camp(x[1]);
      if (c.pendingRemove && c.pendingRemove.reads-- <= 0) { const drop = c.pendingRemove.drop; c.senders = c.senders.filter((id: string) => !drop.includes(id)); c.pendingRemove = undefined; }
    }
    if ((x = m(/^\/api\/campaigns\/(\d+)\/sender-emails$/))) return json(res, 200, page(camp(x[1]).senders.map((id) => ({ id: Number(id), status: s.senderStatus(id), email: s.senderEmail(id), ...(((s as any).senderStats ?? {})[id] ?? {}) })), u));
    if (req.method === 'GET' && u.pathname === '/api/replies' && u.searchParams.get('folder') === 'bounced') return json(res, 200, page((((s as any).bounces ?? {})[u.searchParams.get('campaign_id') ?? ''] ?? []), u));
    return json(res, 404, { message: 'not found' });
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  s.url = `http://localhost:${(server.address() as { port: number }).port}`;
  s.close = () => server.close();
  return s;
}

function csvCells(line: string): string[] {
  const out: string[] = []; let v = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && q && line[i + 1] === '"') { v += '"'; i++; }
    else if (c === '"') q = !q;
    else if (c === ',' && !q) { out.push(v); v = ''; }
    else v += c;
  }
  out.push(v);
  return out;
}
