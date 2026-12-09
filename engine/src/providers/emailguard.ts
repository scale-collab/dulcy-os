// EmailGuard content spam check (Spintax QA, Alex 2026-12-09). One call = one subject + body checked.
// POST /api/v1/content-spam-check {content}. Answer: is_spam, spam_score, spam_words (under data.message, or data).
import { PermanentError, RetryableError } from '../errors.js';
import type { SpamResult } from '../campaign/spintaxQa.js';

export interface EmailGuardOptions { apiKey?: string; baseUrl?: string; timeoutMs?: number; fetchImpl?: typeof fetch }

/** EmailGuard's answer → { ok, isSpam, score, words }. Tolerant of where the fields sit. Pure. */
export function parseSpamAnswer(j: any): SpamResult {
  const m = j?.data?.message ?? j?.message ?? j?.data ?? j ?? {};
  const isSpam = m.is_spam ?? m.isSpam;
  const score = Number(m.spam_score ?? m.spamScore ?? m.score);
  const raw = m.spam_words ?? m.spamWords ?? m.words ?? (typeof m.comma_separated_spam_words === 'string' ? m.comma_separated_spam_words.split(',') : []);
  const words = (Array.isArray(raw) ? raw : []).map((w: unknown) => String(typeof w === 'object' && w ? ((w as any).word ?? (w as any).name ?? '') : w).trim()).filter(Boolean);
  if (typeof isSpam !== 'boolean' && !Number.isFinite(score)) return { ok: false, isSpam: true, score: NaN, words };
  return { ok: true, isSpam: typeof isSpam === 'boolean' ? isSpam : score > 2, score: Number.isFinite(score) ? score : 0, words };
}

export function createEmailGuard(o: EmailGuardOptions) {
  const f = o.fetchImpl ?? fetch;
  const base = (o.baseUrl ?? 'https://app.emailguard.io').replace(/\/+$/, '');
  return {
    async spamCheck(subject: string, body: string): Promise<SpamResult> {
      if (!o.apiKey) throw new PermanentError('EmailGuard is not connected on this server (no EMAILGUARD_API_KEY)');
      let res: Response;
      try {
        res = await f(`${base}/api/v1/content-spam-check`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ content: `Subject: ${subject}\n\n${body}` }),
          signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
        });
      } catch { throw new RetryableError('EmailGuard: network error or timeout'); }
      const text = await res.text();
      if (res.status === 429) throw new RetryableError('EmailGuard: HTTP 429 (too many requests)', 30_000);
      if (res.status >= 500) throw new RetryableError(`EmailGuard: HTTP ${res.status}`);
      if (res.status === 401 || res.status === 403) throw new PermanentError(`EmailGuard refused the key (HTTP ${res.status})`);
      if (!res.ok) throw new PermanentError(`EmailGuard refused the check: HTTP ${res.status} ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
      try { return parseSpamAnswer(JSON.parse(text)); } catch { throw new RetryableError('EmailGuard: answer was not JSON'); }
    },
  };
}
