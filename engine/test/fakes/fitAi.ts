// A fake AI fit check for stage tests (2026-12-09): reads each company line like the real one would and answers
// by meaning-like rules on the description (no network). Cut: directories, marketing agencies, industrial-only,
// outdoor furniture; Tier 1: roofers; else Tier 2.
import { setFitAskerForTests, setTextFetcherForTests } from '../../src/leadlist/aiFit.js';

export const fitAi = { calls: 0, companies: 0, textCalls: 0, extraCuts: [] as RegExp[] };
export function installFakeFitAi(): void {
  setTextFetcherForTests(async () => { fitAi.textCalls++; return ''; }); // no homepage text in stage tests
  setFitAskerForTests({
    model: 'claude-haiku-5-5',
    ask: async (user, onUsage) => {
      fitAi.calls++;
      const lines = user.split('\n').filter((l) => /^\d+\. domain: /.test(l));
      fitAi.companies += lines.length;
      onUsage({ input: 50 * lines.length, output: 10 * lines.length, cacheRead: 0, cacheWrite: 0 });
      return {
        results: lines.map((l) => {
          const domain = l.match(/domain: ([^ |]+)/)![1];
          const d = (l.match(/description: ([^|]*)/)?.[1] ?? '').toLowerCase();
          if (/directory/.test(d)) return { domain, tier: 'cut', reason: 'a directory, not a roofer' };
          if (/marketing agency/.test(d)) return { domain, tier: 'cut', reason: 'a marketing agency (competitor)' };
          if (/industrial/.test(d)) return { domain, tier: 'cut', reason: 'commercial / industrial only' };
          if (fitAi.extraCuts.some((re) => re.test(d))) return { domain, tier: 'cut', reason: 'not the target business' };
          return { domain, tier: /roof/.test(d) ? '1' : '2', reason: 'fits the thesis' };
        }),
      };
    },
  });
}
export function removeFakeFitAi(): void { setFitAskerForTests(undefined); setTextFetcherForTests(undefined); }
