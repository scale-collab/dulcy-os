// A fake Google (token + Gmail API) for the "send from Alex's Gmail" tests (2026-12-07). Swapped in with _setGmailFetch.
// Messages are plain objects; a search with "in:sent" returns Alex's sent mail, any other search the prospect threads.
// Every send is kept (raw decoded) so a test can count sends and read the headers. Fake data only.
import type { Db } from '../../src/db/pool.js';
import { sealSecret } from '../../src/instant/secrets.js';

export interface FakeMsg { id: string; threadId: string; from: string; to: string; subject: string; messageId: string; text: string; labels?: string[]; references?: string }
export interface SentRaw { raw: string; threadId?: string; headers: Record<string, string>; body: string }

export function gmailFake(mailbox = 'alex@example.com') {
  const st = { msgs: new Map<string, FakeMsg>(), sentSearch: [] as string[], threadSearch: [] as string[], sends: [] as SentRaw[], calls: [] as string[], failSend: false, sendAs: [{ sendAsEmail: mailbox, isPrimary: true, isDefault: true, displayName: 'Alex Woung' }] as any[] };
  const asApi = (m: FakeMsg) => ({
    id: m.id, threadId: m.threadId, labelIds: m.labels ?? [], internalDate: '0',
    payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: m.from }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject }, { name: 'Message-ID', value: m.messageId }, ...(m.references ? [{ name: 'References', value: m.references }] : [])], body: { data: Buffer.from(m.text).toString('base64url') } },
  });
  const fetchImpl = (async (u: string, init: any) => {
    const x = new URL(u); const method = init?.method ?? 'GET';
    st.calls.push(`${method} ${x.pathname}${x.search}`);
    const ok = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (x.host === 'oauth2.googleapis.com') return ok({ access_token: 'ya29.fake', expires_in: 3600 });
    if (x.host === 'gmail.googleapis.com') {
      const p = x.pathname.replace('/gmail/v1/users/me', '');
      if (p === '/messages' && method === 'GET') {
        const q = x.searchParams.get('q') ?? '';
        const ids = /in:sent/.test(q) ? st.sentSearch : st.threadSearch;
        return ok({ messages: ids.map((id) => ({ id, threadId: st.msgs.get(id)?.threadId ?? '' })) });
      }
      let m = /^\/messages\/([^/]+)$/.exec(p);
      if (m && method === 'GET') { const msg = st.msgs.get(decodeURIComponent(m[1])); return msg ? ok(asApi(msg)) : new Response('{}', { status: 404 }); }
      m = /^\/threads\/([^/]+)$/.exec(p);
      if (m) return ok({ messages: [...st.msgs.values()].filter((v) => v.threadId === m![1]).map(asApi) });
      if (p === '/settings/sendAs') return ok({ sendAs: st.sendAs });
      if (p === '/messages/send' && method === 'POST') {
        if (st.failSend) return new Response('{}', { status: 500 });
        const b = JSON.parse(String(init.body));
        const text = Buffer.from(String(b.raw), 'base64url').toString('utf8');
        const [head, b64] = text.split('\r\n\r\n');
        const headers: Record<string, string> = {};
        for (const line of head.split('\r\n')) { const i = line.indexOf(':'); headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
        st.sends.push({ raw: text, threadId: b.threadId, headers, body: Buffer.from(b64, 'base64').toString('utf8').replace(/\r\n/g, '\n') });
        return ok({ id: `gm-sent-${st.sends.length}`, threadId: b.threadId ?? `t-new-${st.sends.length}` });
      }
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { st, fetchImpl, add: (m: FakeMsg) => { st.msgs.set(m.id, m); return m; } };
}

/** Alex's Gmail "connected" (a sealed fake refresh token), as HQ's Connect Gmail leaves it. */
export async function connectGmail(db: Db, engineSecret: string, email = 'alex@example.com'): Promise<void> {
  await db.query(`INSERT INTO hq_gmail (id, email, sealed_token, scopes, connected_by) VALUES (1,$1,$2,'gmail.readonly gmail.send','Alex')
    ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, sealed_token=EXCLUDED.sealed_token`, [email, sealSecret(engineSecret, 'gmail', '1//fake-refresh')]);
}
