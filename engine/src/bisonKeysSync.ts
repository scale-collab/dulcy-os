// bison-keys-sync (Alex 2026-12-01): one-time copy of each client's own EmailBison workspace key from Airtable
// (Workspace IDs → "EmailBison API") into the server .env as EMAILBISON_KEY_WS<ID>=<key>.
// Why: the engine used to read EmailBison with ONE shared key switched between workspaces (never since 2026-12-01); n8n and Make move the same
// key mid-read and EmailBison then answers from the wrong workspace without any error (a Twenty West reply saved as
// Human Marketing's; campaign 607 filed under workspaces 34 and 16). A workspace's own key only answers for itself.
// Rules: this command and the one runtime fallback (airtable.ts workspaceBisonKey, Alex 2026-12-01: a workspace with no
// EMAILBISON_KEY_WS<ID> is read with its Airtable key, cached in memory 1 hour) are the only readers; a key value is
// never printed, logged, shown or committed: the dry run lists names and workspace IDs only; --yes writes the .env, or,
// when the .env is not reachable from here (in Docker it is an env_file, not mounted), prints a shell script for the
// host ONLY into a pipe (never onto a terminal), to be run as  ... --yes | sh -s -- .env
import fs from 'node:fs';
import type { AirtableRecord } from './providers/airtable.js';

export const WORKSPACES_TABLE = 'tblcjRBGJEWh5KgOt';
/** Workspace IDs fields (airtable/schema/dulcy-base.schema.json). `key` is the secret: read only by this command. */
export const WSF = { name: 'fld48x6Yg3v6RP30W', id: 'fldO0DrfcpgxtpBw5', status: 'fldSr8KQs90Uk2d26', key: 'fld6bFQolVFg4Ub3N' } as const;
export const DEFAULT_ENV_FILE = '/opt/dulcy-os/engine/deploy/.env';
export const ENV_FILE_VAR = 'BISON_KEYS_ENV_FILE';
export const HEADER = '# EmailBison workspace keys (cli.js bison-keys-sync). Never print, share or commit.';
/** What a key may hold: nothing a shell or the .env reader would change ($, quotes, spaces, #, backslash). */
const KEY_OK = /^[A-Za-z0-9|._~+/=-]{8,512}$/;
const LINE = /^\s*(?:export\s+)?EMAILBISON_KEY_WS(\d+)\s*=(.*)$/;

export interface WsKey { teamId: number; name: string; key: string }
export interface KeyPlan { ready: WsKey[]; missing: { teamId: number | null; name: string; why: string }[] }

const str = (v: unknown): string => (Array.isArray(v) ? str(v[0]) : v === undefined || v === null ? '' : typeof v === 'object' ? String((v as { name?: unknown }).name ?? '') : String(v)).trim();

/** Active Workspace IDs records → which workspaces have a usable key and which do not (and why). Pure. */
export function planKeys(rows: Pick<AirtableRecord, 'id' | 'fields'>[]): KeyPlan {
  const byTeam = new Map<number, { names: string[]; keys: Set<string> }>();
  const missing: KeyPlan['missing'] = [];
  for (const r of rows) {
    if (!/^active$/i.test(str(r.fields[WSF.status]))) continue;
    const name = str(r.fields[WSF.name]) || r.id;
    const teamId = Number(str(r.fields[WSF.id]));
    const key = str(r.fields[WSF.key]);
    if (!(Number.isSafeInteger(teamId) && teamId > 0)) { missing.push({ teamId: null, name, why: 'no workspace ID (the "ID" field is empty)' }); continue; }
    if (!key) { missing.push({ teamId, name, why: 'no key in "EmailBison API"' }); continue; }
    if (!KEY_OK.test(key)) { missing.push({ teamId, name, why: 'the "EmailBison API" value does not look like a key (spaces or other characters a key never has): left out, check it on the client record' }); continue; }
    const g = byTeam.get(teamId) ?? { names: [], keys: new Set<string>() };
    g.names.push(name); g.keys.add(key); byTeam.set(teamId, g);
  }
  const ready: WsKey[] = [];
  for (const [teamId, g] of [...byTeam].sort((a, b) => a[0] - b[0])) {
    if (g.keys.size > 1) { missing.push({ teamId, name: g.names.join(' / '), why: `${g.names.length} Active records have this workspace ID with different keys: left out, fix it on the client records` }); continue; }
    ready.push({ teamId, name: g.names.join(' / '), key: [...g.keys][0] });
  }
  return { ready, missing };
}

/** Compared with what the running engine has (EMAILBISON_KEY_WS<ID>): 'same', 'different' or 'none'. Never the value. */
export function onEngine(engineKeys: Record<string, string>, k: WsKey): 'same' | 'different' | 'none' {
  const have = engineKeys[`ws${k.teamId}`];
  return !have ? 'none' : have === k.key ? 'same' : 'different';
}

/** The .env text with these keys set: an existing EMAILBISON_KEY_WS<ID> line is replaced in place, new ones go at the end under HEADER. Pure. */
export function mergeEnv(text: string, keys: WsKey[]): { text: string; added: number[]; updated: number[]; same: number[] } {
  const want = new Map(keys.map((k) => [k.teamId, k.key]));
  const done = new Set<number>(); const added: number[] = [], updated: number[] = [], same: number[] = [];
  const out: string[] = [];
  const lines = text.length ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
  for (const line of lines) {
    const m = LINE.exec(line);
    const id = m ? Number(m[1]) : 0;
    if (!m || !want.has(id)) { out.push(line); continue; }
    if (done.has(id)) continue; // a second line for the same workspace: dropped (the first one wins in compose anyway)
    done.add(id);
    const v = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    (v === want.get(id) ? same : updated).push(id);
    out.push(`EMAILBISON_KEY_WS${id}=${want.get(id)}`);
  }
  const fresh = keys.filter((k) => !done.has(k.teamId));
  if (fresh.length) {
    if (!out.includes(HEADER)) { if (out.length && out[out.length - 1].trim()) out.push(''); out.push(HEADER); }
    for (const k of fresh) { out.push(`EMAILBISON_KEY_WS${k.teamId}=${k.key}`); added.push(k.teamId); }
  }
  return { text: `${out.join('\n')}\n`, added, updated, same };
}

/**
 * The script for the host, when the .env cannot be written from here. It replaces these workspaces' lines (and the
 * header), appends the new block, and writes the file in place (owner and mode kept). Values sit in a quoted here-doc
 * (no expansion) and were checked to hold no shell or .env special characters. Pure.
 */
export function hostScript(keys: WsKey[], defaultPath = DEFAULT_ENV_FILE): string {
  const ids = keys.map((k) => k.teamId).join('|');
  const dflt = /^[A-Za-z0-9_./-]+$/.test(defaultPath) ? defaultPath : DEFAULT_ENV_FILE;
  return [
    '#!/bin/sh',
    `# bison-keys-sync (Dulcy engine): ${keys.length} EmailBison workspace key${keys.length === 1 ? '' : 's'} into the engine .env.`,
    '# Pipe it straight into sh on the server. Never save, show, share or commit this text: it holds keys.',
    'set -eu',
    `f="\${1:-${dflt}}"`,
    '[ -f "$f" ] || { echo "bison-keys-sync: $f not found (give the .env path: sh -s -- /path/to/.env)" >&2; exit 1; }',
    't="$(mktemp "$f.bison.XXXXXX")"',
    "trap 'rm -f \"$t\"' EXIT",
    "trap 'rm -f \"$t\"; exit 1' HUP INT TERM",
    `awk '!/^[[:space:]]*(export[[:space:]]+)?EMAILBISON_KEY_WS(${ids})[[:space:]]*=/ && $0 != "${HEADER}"' "$f" > "$t"`,
    `cat >> "$t" <<'DULCY_BISON_KEYS_END'`,
    HEADER,
    ...keys.map((k) => `EMAILBISON_KEY_WS${k.teamId}=${k.key}`),
    'DULCY_BISON_KEYS_END',
    '[ -s "$t" ] || exit 1',
    'cat "$t" > "$f"',
    `echo "bison-keys-sync: ${keys.length} workspace key${keys.length === 1 ? '' : 's'} written to $f (values not shown). Next: bash deploy.sh, so the engine reads them." >&2`,
    '',
  ].join('\n');
}

export interface SyncDeps {
  at: { list(table: string, formula: string, fields: string[], max?: number): Promise<Pick<AirtableRecord, 'id' | 'fields'>[]> };
  engineKeys: Record<string, string>;
  out: (s: string) => void;
  err: (s: string) => void;
  stdoutIsTTY: boolean;
  fsImpl?: Pick<typeof fs, 'accessSync' | 'statSync' | 'readFileSync' | 'writeFileSync'>;
}
export interface SyncOpts { yes: boolean; envFile: string; forceScript?: boolean }

const CMD = 'docker compose exec -T engine node dist/src/cli.js bison-keys-sync';

/** Can this process write the .env in place (an existing regular file, writable)? */
function writable(f: NonNullable<SyncDeps['fsImpl']>, file: string): boolean {
  try { if (!f.statSync(file).isFile()) return false; f.accessSync(file, fs.constants.W_OK); return true; } catch { return false; }
}

/** The command. Returns the exit code (0 ok, 2 refused: a key would have reached a terminal). */
export async function bisonKeysSync(d: SyncDeps, o: SyncOpts): Promise<number> {
  const f = d.fsImpl ?? fs;
  const rows = await d.at.list(WORKSPACES_TABLE, `{Status}='Active'`, [WSF.name, WSF.id, WSF.status, WSF.key], 300);
  const plan = planKeys(rows);
  const canWrite = !o.forceScript && writable(f, o.envFile);
  // In script mode stdout carries the script: every word for a person goes to stderr.
  const say = o.yes && !canWrite ? d.err : d.out;
  const word = { same: 'on the engine already (same key)', different: 'on the engine with a DIFFERENT key: will be replaced', none: 'not on the engine yet' } as const;
  say(`EmailBison own keys: ${plan.ready.length} Active workspace${plan.ready.length === 1 ? '' : 's'} with a key, ${plan.missing.length} without (names and IDs only; key values are never shown)`);
  for (const k of plan.ready) say(`  ✓ ${k.name} (workspace ${k.teamId}): ${word[onEngine(d.engineKeys, k)]}`);
  for (const m of plan.missing) say(`  ✗ ${m.name}${m.teamId ? ` (workspace ${m.teamId})` : ''}: ${m.why}. Without a key the engine skips that workspace (it never switches).`);
  if (!o.yes) {
    say(`Dry run: nothing written. To write: ${CMD} --yes | sh -s -- .env   (from the deploy folder; .env is not mounted in the container)`);
    return 0;
  }
  if (!plan.ready.length) { say('Nothing to write: no Active workspace has a usable key.'); return 0; }
  if (canWrite) {
    const r = mergeEnv(String(f.readFileSync(o.envFile, 'utf8')), plan.ready);
    f.writeFileSync(o.envFile, r.text);
    say(`Written to ${o.envFile}: ${r.added.length} added, ${r.updated.length} replaced, ${r.same.length} unchanged (values not shown). Next: bash deploy.sh, so the engine reads them.`);
    return 0;
  }
  if (d.stdoutIsTTY) {
    say(`${o.envFile} cannot be written from here (in Docker the .env is an env_file, not mounted). The keys go out as a script for the host,`);
    say('and a script on a terminal would show them, so nothing was printed. Run it piped from the deploy folder instead:');
    say(`  cd ${o.envFile.replace(/\/[^/]*$/, '') || '.'} && ${CMD} --yes | sh -s -- .env`);
    return 2;
  }
  d.out(hostScript(plan.ready, o.envFile));
  say(`Script for ${plan.ready.length} workspace key${plan.ready.length === 1 ? '' : 's'} sent to the pipe (not shown); sh writes them into the .env on the host.`);
  return 0;
}
