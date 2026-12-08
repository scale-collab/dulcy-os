// Sienna changes a video idea from chat (Alex 2026-12-07: "there should be a way inside the content center to talk to
// Sienna even on specific idea so like if i like the idea of a video but want to tweak it a bit then i should be able to
// do that same way you can talk to Ledger in the finances area").
//
// Two tools, Sienna only, in the owner's own chat (never an asked agent, a phone call or a member):
//   video_idea          read one video: title, angle, hook, level, pillar, script, title/hook options, stage
//   update_video_idea   change the title, angle, hook, level, the script or the notes (title options, hooks, thumbnail, …)
// A safe write like the others (chatWrites.ts): internal, logged in hq_agent_writes with the value before, undoable.
// Never on a video that is already on YouTube (its title and script are public there) and never the approval itself:
// approving, rejecting, scheduling and posting stay on HQ's own buttons.
import type { WriteCtx } from './chatWrites.js';
import { logWrite } from './chatWrites.js';
import { CONTENT, CF } from '../agents/sienna.js';
import { XF } from './content.js';
import { publishWrite } from './live.js';

const REC = /^rec[A-Za-z0-9]{14}$/;
const LIMITS = { title: 120, part: 2000, script: 60_000, notes: 20_000 } as const;
const txt = (v: unknown): string => (v === undefined || v === null ? '' : Array.isArray(v) ? txt(v[0]) : typeof v === 'object' ? String((v as any).name ?? '') : String(v)).trim();

export const CONTENT_TOOLS = [
  {
    name: 'video_idea',
    description: 'Read one video idea from the Content Center: title, angle, hook, level, pillar, channel, stage, script and notes (title options, hook options, thumbnail, Gamma outline, description). Give video_id (rec…) or search words in the title.',
    input_schema: { type: 'object', properties: { video_id: { type: 'string' }, search: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'update_video_idea',
    description: 'Change a video idea yourself when Alex asks for a small tweak: the title, angle, hook, level, or a short fix to the script or notes (title options, hook options, thumbnail). Read it first with video_idea; send only what changes, each field complete (the script and notes replace the old text). To rewrite the script, outline or description, use script_note instead (the script writer does it). Not for a video already on YouTube. Logged and undoable.',
    input_schema: {
      type: 'object',
      properties: {
        video_id: { type: 'string' },
        title: { type: 'string' },
        angle: { type: 'string' },
        hook: { type: 'string' },
        level: { type: 'string', enum: ['Beginner', 'Intermediate', 'Expert'] },
        script: { type: 'string', description: 'The whole new script' },
        notes: { type: 'string', description: 'The whole new notes text (title options, hook options, thumbnail, Gamma outline, description, check before recording)' },
      },
      required: ['video_id'], additionalProperties: false,
    },
  },
] as const;
export const CONTENT_TOOL_NAMES: string[] = CONTENT_TOOLS.map((t) => t.name);

export const contentGuide = (): string => ['Video ideas (Content Center):',
  '- When Alex wants to tweak a video idea (title, angle, hook, level, title options, thumbnail), read it with video_idea, make the change with update_video_idea, then say in one line what changed. No card: it is internal and undoable.',
  '- Any change to what the script or its outline and YouTube description say (which examples, what to add or remove, the format): call script_note with his words as the note. The script writer rewrites the script, outline and description in about a minute. Never write the whole script or notes yourself: it is too long for one chat answer and gets cut off with nothing saved (Alex 2026-12-08).',
  '- A message that starts "About the video …" is about that video: use its id.',
  '- Approving, rejecting, scheduling and posting stay on HQ\'s buttons; a video already on YouTube is not changed here.'].join('\n');

/** The parts of the Description field ("**Angle:** … **Hook:** … **Level:** … **Pillar:** …"). Pure. */
export function descParts(d: string): Record<'angle' | 'hook' | 'level' | 'pillar', string> {
  const get = (k: string) => (d.match(new RegExp(`\\*\\*${k}:\\*\\*\\s*([\\s\\S]*?)(?=\\n\\s*\\*\\*[A-Z][a-z]+:\\*\\*|$)`)) ?.[1] ?? '').trim();
  return { angle: get('Angle'), hook: get('Hook'), level: get('Level'), pillar: get('Pillar') };
}
/** The Description field from its parts, in Sienna's format. Pure. */
export const descText = (p: Record<'angle' | 'hook' | 'level' | 'pillar', string>): string =>
  [p.angle && `**Angle:** ${p.angle}`, p.hook && `**Hook:** ${p.hook}`, p.level && `**Level:** ${p.level}`, p.pillar && `**Pillar:** ${p.pillar}`].filter(Boolean).join('\n\n') + '\n';

const FIELDS = [CF.title, CF.description, CF.script, CF.notes, CF.stage, CF.channel, CF.ideaDecision, XF.youtubeUrl];
const needAt = (c: WriteCtx) => { if (!c.at) throw new Error('The database is not connected on this server (no API key)'); return c.at; };

async function findVideo(c: WriteCtx, input: any) {
  const at = needAt(c);
  const id = String(input?.video_id ?? '').trim();
  if (id) {
    if (!REC.test(id)) throw new Error(`"${id.slice(0, 30)}" is not a video id (rec…)`);
    const r = await at.get(CONTENT, id, FIELDS);
    if (!r) throw new Error(`video ${id} not found`);
    return r;
  }
  const words = String(input?.search ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 6);
  if (!words.length) throw new Error('give video_id or search words');
  const q = (w: string) => w.replace(/'/g, "\\'");
  const rows = await at.list(CONTENT, `AND(${words.map((w) => `FIND('${q(w)}',LOWER({Title}))`).join(',')})`, FIELDS, 5);
  if (!rows.length) throw new Error(`no video title has all of: ${words.join(' ')}`);
  if (rows.length > 1) throw new Error(`${rows.length} videos match: ${rows.map((r) => `${txt(r.fields[CF.title])} (${r.id})`).join('; ')}. Say which one.`);
  return rows[0];
}

const view = (r: { id: string; fields: Record<string, unknown> }) => ({
  id: r.id, title: txt(r.fields[CF.title]), channel: txt(r.fields[CF.channel]), stage: txt(r.fields[CF.stage]), decision: txt(r.fields[CF.ideaDecision]),
  on_youtube: !!txt(r.fields[XF.youtubeUrl]), ...descParts(txt(r.fields[CF.description])),
  script: txt(r.fields[CF.script]), notes: txt(r.fields[CF.notes]),
});

export async function runContentTool(c: WriteCtx, name: string, input: any): Promise<{ source: string; data: unknown; note: string }> {
  if (c.agent !== 'Sienna') throw new Error('video ideas are Sienna\'s');
  if (c.user.role !== 'owner') throw new Error('only the owner changes video ideas');
  const r = await findVideo(c, input);
  if (name === 'video_idea') return { source: 'Content Center', data: view(r), note: `read ${txt(r.fields[CF.title])}` };
  if (name !== 'update_video_idea') throw new Error(`unknown content tool ${name}`);
  if (txt(r.fields[XF.youtubeUrl])) throw new Error('this video is already on YouTube; change it there');
  const cur = view(r);
  const fields: Record<string, unknown> = {}; const before: Record<string, unknown> = {}; const changed: string[] = [];
  const set = (f: string, v: string, label: string, old: string) => { if (v.trim() !== old) { fields[f] = v; before[f] = r.fields[f] ?? null; changed.push(label); } };
  if (typeof input.title === 'string') {
    const t = input.title.replace(/\s+/g, ' ').trim();
    if (!t || t.length > LIMITS.title) throw new Error(`the title must be 1-${LIMITS.title} characters`);
    set(CF.title, t, 'title', cur.title);
  }
  const parts = { angle: cur.angle, hook: cur.hook, level: cur.level, pillar: cur.pillar };
  for (const k of ['angle', 'hook', 'level'] as const) {
    if (typeof input[k] !== 'string') continue;
    const v = input[k].trim();
    if (!v || v.length > LIMITS.part) throw new Error(`the ${k} must be 1-${LIMITS.part} characters`);
    parts[k] = v;
  }
  const desc = descText(parts);
  if (['angle', 'hook', 'level'].some((k) => typeof input[k] === 'string')) set(CF.description, desc, 'angle/hook/level', txt(r.fields[CF.description]));
  if (typeof input.script === 'string') {
    const s = input.script.trim();
    if (!s || s.length > LIMITS.script) throw new Error(`the script must be 1-${LIMITS.script} characters`);
    set(CF.script, s, 'script', cur.script);
  }
  if (typeof input.notes === 'string') {
    const s = input.notes.trim();
    if (!s || s.length > LIMITS.notes) throw new Error(`the notes must be 1-${LIMITS.notes} characters`);
    set(CF.notes, s, 'notes', cur.notes);
  }
  if (!changed.length) return { source: 'Content Center', data: { unchanged: r.id }, note: 'nothing to change' };
  await needAt(c).update(CONTENT, r.id, fields);
  const write = await logWrite(c, { action: 'video_idea_updated', target: `airtable:${CONTENT}/${r.id}`, label: `${cur.title}: ${changed.join(', ')}`, before, after: fields, undo: { kind: 'airtable', table: CONTENT, record: r.id, fields: before } });
  publishWrite(`/hq/api/content/${r.id}`);
  return { source: 'Content Center (written)', data: { write, video: r.id, changed }, note: `${changed.join(', ')} changed` };
}
