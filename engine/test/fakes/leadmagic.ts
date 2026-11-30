// Fake LeadMagic with a time model (no real credits): bulk jobs whose rows finish over (scaled) time, single calls,
// 429 answers, a lost submit answer, the job list. Wire shapes follow LeadMagic's SDK (bulk/types.ts, 2026-11-29).
import http from 'node:http';

export type Product = 'email_finder' | 'email_validation';
export interface SimOpts {
  /** Real milliseconds per simulated minute. */
  msPerMin: number;
  /** Rows a minute: per job (each job its own queue), or for the whole workspace when `shared`. */
  rate: Record<Product, number>;
  shared?: boolean;
  /** Old LeadMagic: a slow row holds up every row after it in its job. New: it waits on its own. */
  slowBlocks?: boolean;
  /** Extra simulated minutes for one row (0 = normal, Infinity = never finishes). */
  slow?: (product: Product, row: any, i: number) => number;
  answer?: (product: Product, row: any) => any;
  /** The first N submit calls answer 429 (Retry-After: 0). */
  rateLimitSubmits?: number;
  /** This submit call (1-based) makes its job but the answer is lost (HTTP 500). */
  loseSubmitAnswer?: number;
  /** Results only once the whole job is done (an API that does not page while running). */
  resultsOnlyWhenDone?: boolean;
  submitLatencyMs?: number;
}
export interface SimJob { id: string; product: Product; rows: any[]; fileName: string; idem: string; finishAt: number[] }
export interface LmSim {
  url: string;
  opts: SimOpts;
  jobs: Map<string, SimJob>;
  submitCalls: number;
  rateLimited: number;
  statusCalls: number;
  resultCalls: number;
  inFlight: number;
  inFlightMax: number;
  singles: any[];
  validations: any[];
  close(): void;
  reset(o: SimOpts): void;
  /** Make every row of every job finish now. */
  finishAll(): void;
}

const defaultAnswer = (product: Product, r: any) => product === 'email_validation'
  ? { email: r.email, email_status: r.email.includes('unk') ? 'unknown' : 'valid', credits_consumed: 0.25 }
  : { email: `${String(r.first_name).toLowerCase()}@${r.domain}`, status: 'valid', email_status: 'valid', first_name: r.first_name, last_name: r.last_name, domain: r.domain, credits_consumed: 1 };

export async function startLmSim(o: SimOpts): Promise<LmSim> {
  let queueTail = 0;
  const sim: LmSim = {
    url: '', opts: o, jobs: new Map(), submitCalls: 0, rateLimited: 0, statusCalls: 0, resultCalls: 0, inFlight: 0, inFlightMax: 0, singles: [], validations: [],
    close: () => server.close(),
    reset(n) { Object.assign(sim, { opts: n, jobs: new Map(), submitCalls: 0, rateLimited: 0, statusCalls: 0, resultCalls: 0, inFlight: 0, inFlightMax: 0, singles: [], validations: [] }); queueTail = 0; },
    finishAll() { for (const j of sim.jobs.values()) j.finishAt = j.finishAt.map(() => 0); },
  };
  const min = () => sim.opts.msPerMin;
  const answer = (p: Product, r: any) => (sim.opts.answer ?? defaultAnswer)(p, r);
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    res.setHeader('content-type', 'application/json');
    const now = Date.now();
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/email-finder') { sim.singles.push(body); return res.end(JSON.stringify(answer('email_finder', body))); }
    if (u.pathname === '/v1/people/email-validation') { sim.validations.push(body); return res.end(JSON.stringify(answer('email_validation', body))); }
    if (u.pathname === '/bulk/submit' && req.method === 'POST') {
      sim.submitCalls++;
      sim.inFlight++; sim.inFlightMax = Math.max(sim.inFlightMax, sim.inFlight);
      await new Promise((r) => setTimeout(r, sim.opts.submitLatencyMs ?? 2));
      sim.inFlight--;
      if (sim.submitCalls <= (sim.opts.rateLimitSubmits ?? 0)) { sim.rateLimited++; res.statusCode = 429; res.setHeader('retry-after', '0'); return res.end('{"code":"rate_limit_exceeded"}'); }
      const idem = String(req.headers['idempotency-key'] ?? '');
      const same = [...sim.jobs.values()].find((j) => j.idem && j.idem === idem);
      if (same) { res.statusCode = 409; return res.end(JSON.stringify({ code: 'idempotency_in_progress', jobId: same.id })); }
      const id = `job-${sim.jobs.size + 1}`;
      const p = body.product as Product;
      const start = now + 0.2 * min();
      const finishAt: number[] = [];
      let t = sim.opts.shared ? Math.max(queueTail, start) : start;
      body.rows.forEach((r: any, i: number) => {
        t += min() / sim.opts.rate[p];
        const extra = (sim.opts.slow?.(p, r, i) ?? 0) * min();
        if (sim.opts.slowBlocks) { t += extra; finishAt.push(t); } else finishAt.push(t + extra);
      });
      if (sim.opts.shared) queueTail = t;
      sim.jobs.set(id, { id, product: p, rows: body.rows, fileName: String(body.fileName ?? ''), idem, finishAt });
      if (sim.submitCalls === sim.opts.loseSubmitAnswer) { res.statusCode = 500; return res.end('{"error":"lost"}'); }
      res.statusCode = 202;
      return res.end(JSON.stringify({ jobId: id, product: p, totalRows: body.rows.length, status: 'queued' }));
    }
    if (u.pathname === '/bulk/jobs' && req.method === 'GET') {
      const jobs = [...sim.jobs.values()].filter((j) => j.product === u.searchParams.get('product')).reverse()
        .map((j) => ({ job_id: j.id, file_name: j.fileName, status: 'running', total_rows: j.rows.length }));
      return res.end(JSON.stringify({ jobs, limit: 100, offset: 0 }));
    }
    const m = u.pathname.match(/^\/bulk\/jobs\/([^/]+)(\/results)?$/);
    const job = m ? sim.jobs.get(m[1]) : undefined;
    if (job) {
      const doneN = job.finishAt.filter((t) => t <= now).length;
      const complete = doneN === job.rows.length;
      if (!m![2]) {
        sim.statusCalls++;
        return res.end(JSON.stringify({ job_id: job.id, status: complete ? 'completed' : doneN ? 'running' : 'queued', total_rows: job.rows.length, processed_items: doneN, succeeded_items: doneN, failed_items: 0 }));
      }
      sim.resultCalls++;
      const limit = Number(u.searchParams.get('limit') ?? 200), offset = Number(u.searchParams.get('offset') ?? 0);
      const rows = sim.opts.resultsOnlyWhenDone && !complete ? [] : job.rows.slice(offset, offset + limit).map((r, k) => {
        const i = offset + k;
        return job.finishAt[i] <= now
          ? { id: `${job.id}-${i}`, row_index: i, status: 'success', http_status_code: 200, lm_input: r, lm_output: answer(job.product, r) }
          : { id: `${job.id}-${i}`, row_index: i, status: 'pending', lm_input: r, lm_output: null };
      });
      return res.end(JSON.stringify({ rows, limit, offset }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, () => r()));
  sim.url = `http://127.0.0.1:${(server.address() as any).port}`;
  return sim;
}
