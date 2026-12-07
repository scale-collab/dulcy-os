// Content, the resource document (Alex, 2026-11-28: "For creating Gamma: can that not happen on a free plan?
// If not, just make it a Google Doc / a PDF"). Gamma's API needs a paid plan, so HQ turns Sienna's Gamma
// outline into a branded document here: #/content/items/<rec>/resource.
// Look (Alex, 2026-12-07: "look at my connected gamma account, you see the type of slides I used to make
// for videos"): his Gamma video decks use the "velvet-tides" theme: a dark navy background with soft purple
// and blue light sweeps, lavender headings in a geometric sans, light body text, solid pill labels
// ("How It Works"), outline boxes with a side line, numbered process steps, a "Remember:" aside, and a
// closing slide with the white Dulcy logo and his outbound-audit offer. "Download PDF" is the browser's
// print-to-PDF of exactly these slides (13.333 × 7.5 in, one slide per page); "Copy as text" copies the
// plain text. Nothing is saved, sent or posted. HQ's CSP allows only its own fonts and images, so the
// fonts fall back to the closest system ones and the logo is served from public/.
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type ContentResourceDoc } from '../../api';
import { BackLink, Button, Card, ErrorBox, go, PageSkeleton } from '../../ui';
import { copyText } from './shared';

// Sizes are in container units (cqw = 1% of the slide's width), so the screen preview and the printed
// 13.333in page are the same slide at two sizes.
export const CSS = `
.rs-deck{display:flex;flex-direction:column;gap:20px}
@media (max-width:639px){.rs-screen{overflow-x:auto;padding-bottom:8px}.rs-screen .rs-deck{width:720px}}
.rs-slide{position:relative;width:100%;aspect-ratio:16/9;container-type:inline-size;overflow:hidden;border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.2),0 8px 24px rgba(0,0,0,.18);
  font-family:"Mukta","Segoe UI","Helvetica Neue",system-ui,-apple-system,Roboto,"DejaVu Sans",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;color:#e4e2f0;
  background:
    linear-gradient(118deg,transparent 22%,rgba(150,96,210,.13) 31%,transparent 40%),
    linear-gradient(118deg,transparent 58%,rgba(90,96,220,.10) 66%,transparent 74%),
    radial-gradient(55% 75% at 14% 8%,rgba(112,58,160,.34),transparent 62%),
    radial-gradient(48% 65% at 88% 18%,rgba(64,70,180,.26),transparent 62%),
    radial-gradient(60% 55% at 72% 104%,rgba(104,46,134,.26),transparent 64%),
    linear-gradient(160deg,#0d0c22,#0a0919 60%,#0e0b22)}
.rs-in{position:absolute;inset:0;padding:3.4cqw 5cqw 2.6cqw;display:flex;flex-direction:column}
.rs-h,.rs-cover h1,.rs-ct,.rs-cta-h,.rs-n{font-family:"Prompt","Avenir Next","Montserrat","Futura","Century Gothic","Segoe UI",system-ui,sans-serif;color:#cbc4f4}
.rs-cover .rs-in{padding:4.6cqw 5.6cqw 3.6cqw}
.rs-cover-grid{flex:1;min-height:0;display:grid;grid-template-columns:1.45fr 1fr;gap:4.5cqw;align-items:center}
.rs-cover h1{margin:0;font-size:5cqw;line-height:1.1;font-weight:500;letter-spacing:-.005em;overflow-wrap:break-word}
.rs-sub{margin-top:2.6cqw;font-size:1.9cqw;line-height:1.45;color:#d9d6ea;font-weight:300}
.rs-toc{border:1px solid rgba(203,196,244,.22);background:rgba(255,255,255,.035);border-radius:1.4cqw;padding:2.4cqw 2.4cqw 2cqw;min-width:0}
.rs-toc ol{list-style:none;margin:1.4cqw 0 0;padding:0;display:flex;flex-direction:column;gap:1.05cqw}
.rs-toc li{display:flex;gap:1.2cqw;font-size:1.4cqw;line-height:1.3;min-width:0}
.rs-toc li b{flex:none;color:#cbc4f4;font-weight:600;font-variant-numeric:tabular-nums}
.rs-toc li span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.rs-foot-cover{margin-top:2.4cqw;font-size:1.1cqw;line-height:1.5;color:#8f8aae}
.rs-top{display:flex;justify-content:space-between;align-items:center;gap:2cqw}
.rs-pill{display:inline-block;padding:.55cqw 1.25cqw;border-radius:99cqw;background:#cbc4f4;color:#16132f;font-size:1.15cqw;font-weight:700;letter-spacing:.01em;white-space:nowrap}
.rs-brand{font-size:1.05cqw;letter-spacing:.04em;color:#8f8aae;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-h{margin:2.2cqw 0 0;font-size:3.5cqw;line-height:1.14;font-weight:500;overflow-wrap:break-word}
.rs-body{flex:1;min-height:0;margin-top:2.8cqw;display:flex;flex-direction:column}
.rs-boxes{display:grid;gap:1.8cqw}
.rs-box{border:1px solid rgba(203,196,244,.26);border-left:.38cqw solid #cbc4f4;border-radius:.9cqw;background:rgba(255,255,255,.03);padding:1.8cqw 2cqw 2cqw;min-width:0}
.rs-ct{font-size:1.85cqw;line-height:1.22;font-weight:500;overflow-wrap:break-word}
.rs-cb{margin-top:1cqw;font-size:1.55cqw;line-height:1.45;overflow-wrap:break-word}
.rs-cb.solo{margin-top:0;font-size:1.7cqw}
.rs-steps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2cqw 3cqw;align-content:start}
.rs-step{display:flex;gap:1.6cqw;align-items:flex-start;min-width:0}
.rs-n{flex:none;width:3.6cqw;height:3.6cqw;border-radius:50%;border:.18cqw solid #cbc4f4;display:grid;place-items:center;font-size:1.6cqw;font-weight:600}
.rs-step .rs-ct{margin-top:.35cqw;font-size:1.7cqw}
.rs-step .rs-cb{margin-top:.6cqw;font-size:1.42cqw}
.rs-step .rs-cb.solo{margin-top:.55cqw;font-size:1.55cqw}
.rs-list{display:grid;grid-template-columns:1fr 1fr;gap:0 3cqw;align-content:start}
.rs-li{display:flex;gap:1.3cqw;align-items:baseline;border-bottom:1px solid rgba(203,196,244,.16);padding:1.05cqw 0;font-size:1.38cqw;line-height:1.38;min-width:0;overflow-wrap:break-word}
.rs-li .rs-k{flex:none;color:#cbc4f4;font-weight:700;font-variant-numeric:tabular-nums}
.rs-li b{color:#f1effa}
.rs-aside{max-width:70cqw;border-left:.38cqw solid #cbc4f4;background:rgba(203,196,244,.08);border-radius:0 1cqw 1cqw 0;padding:2.2cqw 2.6cqw;font-size:2.2cqw;line-height:1.42}
.rs-aside b{color:#cbc4f4}
.rs-foot{display:flex;justify-content:space-between;gap:2cqw;padding-top:1.4cqw;font-size:1cqw;color:#7f7a9e}
.rs-foot span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-end .rs-in{padding:3.6cqw 5.6cqw 3cqw}
.rs-logo{height:4.2cqw;width:auto;align-self:flex-start}
.rs-cta-h{margin:2.2cqw 0 0;font-size:3.4cqw;line-height:1.15;font-weight:500;max-width:80cqw}
.rs-cta-p{margin-top:1.5cqw;max-width:78cqw;display:flex;flex-direction:column;gap:1cqw;font-size:1.5cqw;line-height:1.45;color:#dcd9ec}
.rs-links{margin-top:auto;display:flex;gap:1.6cqw;flex-wrap:wrap;align-items:center}
.rs-link{border:1px solid rgba(203,196,244,.3);border-radius:99cqw;padding:.8cqw 1.6cqw;font-size:1.3cqw;color:#e4e2f0;overflow-wrap:anywhere;max-width:60cqw}
.rs-link b{color:#cbc4f4;font-weight:700}
.rs-link.solid{background:#cbc4f4;border-color:#cbc4f4;color:#16132f}
.rs-link.solid b{color:#16132f}
#resource-print-root{display:none}
`;
// While the page is open: Letter-free 16:9 pages, and only the deck prints (HQ's menus never do).
export const PRINT_CSS = `
@page{size:13.333in 7.5in;margin:0}
@media print{
  html,body{margin:0!important;padding:0!important;background:#0a0919!important}
  body>*:not(#resource-print-root){display:none!important}
  #resource-print-root{display:block!important}
  #resource-print-root .rs-deck{display:block}
  #resource-print-root .rs-slide{width:13.333in;height:7.5in;aspect-ratio:auto;border-radius:0;box-shadow:none;break-after:page;page-break-after:always;break-inside:avoid}
  #resource-print-root .rs-slide:last-child{break-after:auto;page-break-after:auto}
}
`;

const pad = (n: number) => String(n).padStart(2, '0');
type Point = ContentResourceDoc['sections'][number]['points'][number];

function Top({ d, label }: { d: ContentResourceDoc; label: string }) {
  return <div className="rs-top"><span className="rs-pill">{label}</span><span className="rs-brand">Alex Woung &nbsp;/&nbsp; {d.topic}</span></div>;
}
function Foot({ d, page }: { d: ContentResourceDoc; page: number }) {
  return <div className="rs-foot"><span>{d.cover.footnote}</span><span>{pad(page)}</span></div>;
}
function Text({ p }: { p: Point }) {
  return p.title ? <><div className="rs-ct">{p.title}</div><div className="rs-cb">{p.body}</div></> : <div className="rs-cb solo">{p.body}</div>;
}

/** The slides: cover, one page per outline slide, and Alex's closing slide. */
export function Deck({ d }: { d: ContentResourceDoc }) {
  const total = d.sections.length;
  const channelUrl = d.channel === 'Alex Woung Raw' ? 'youtube.com/@alexwoungraw' : 'youtube.com/@alexwoung';
  return (
    <div className="rs-deck">
      <section className="rs-slide rs-cover" aria-label="Cover">
        <div className="rs-in">
          <span className="rs-brand">Alex Woung &nbsp;/&nbsp; {d.topic}</span>
          <div className="rs-cover-grid">
            <div className="min-w-0">
              <h1>{d.cover.headline}</h1>
              {d.cover.subtitle && <div className="rs-sub">{d.cover.subtitle}</div>}
            </div>
            {total > 0 && (
              <div className="rs-toc">
                <span className="rs-pill">{d.cover.pill}</span>
                <ol>{d.sections.slice(0, 7).map((x) => <li key={x.n}><b>{pad(x.n)}</b><span>{x.headline}</span></li>)}</ol>
              </div>
            )}
          </div>
          <div className="rs-foot-cover">{d.cover.footnote}</div>
        </div>
      </section>
      {d.sections.map((x, i) => (
        <section key={x.n} className="rs-slide" aria-label={`Part ${x.n}`}>
          <div className="rs-in">
            <Top d={d} label={`Part ${pad(x.n)} of ${pad(total)}`} />
            <h2 className="rs-h">{x.headline}</h2>
            <div className="rs-body">
              {x.layout === 'callout' && x.points[0] && (
                <div className="rs-aside"><b>{x.points[0].title || 'Remember'}:</b> {x.points[0].body}</div>
              )}
              {x.layout === 'cards' && (
                <div className="rs-boxes" style={{ gridTemplateColumns: `repeat(${Math.max(1, x.points.length)}, minmax(0,1fr))` }}>
                  {x.points.map((p, k) => <div key={k} className="rs-box"><Text p={p} /></div>)}
                </div>
              )}
              {x.layout === 'grid' && (
                <div className="rs-steps">
                  {x.points.map((p, k) => <div key={k} className="rs-step"><div className="rs-n">{k + 1}</div><div className="min-w-0"><Text p={p} /></div></div>)}
                </div>
              )}
              {x.layout === 'list' && (
                <div className="rs-list">
                  {x.points.map((p, k) => <div key={k} className="rs-li"><span className="rs-k">{pad(k + 1)}</span><div>{p.title ? <><b>{p.title}:</b> {p.body}</> : p.body}</div></div>)}
                </div>
              )}
            </div>
            <Foot d={d} page={i + 2} />
          </div>
        </section>
      ))}
      <section className="rs-slide rs-end" aria-label="Next step">
        <div className="rs-in">
          <img className="rs-logo" src={`${import.meta.env.BASE_URL}dulcy-white.png`} alt="Dulcy" />
          <h2 className="rs-cta-h">{d.cta.label}</h2>
          <div className="rs-cta-p">{d.cta.text.split(/\n{2,}/).map((t, k) => <p key={k} style={{ margin: 0 }}>{t}</p>)}</div>
          <div className="rs-links">
            <span className="rs-link solid"><b>{d.cta.url.replace(/^https:\/\//, '')}</b></span>
            <span className="rs-link"><b>Watch the video:</b> {d.cta.videoUrl.replace(/^https:\/\/(www\.)?/, '') || channelUrl}</span>
          </div>
        </div>
      </section>
    </div>
  );
}

/** #/content/items/<rec>/resource */
export default function ContentResource({ id }: { id: string }) {
  const [d, setD] = useState<ContentResourceDoc | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [root, setRoot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    api<ContentResourceDoc>(`/content/items/${id}/resource`).then(setD).catch((e) => setError((e as Error).message));
  }, [id]);
  // The print copy lives directly under <body> so print CSS can hide everything else.
  useEffect(() => {
    const el = document.createElement('div'); el.id = 'resource-print-root'; document.body.appendChild(el);
    const st = document.createElement('style'); st.textContent = PRINT_CSS; document.head.appendChild(st);
    setRoot(el);
    return () => { el.remove(); st.remove(); };
  }, []);
  const copy = async () => setCopied(d && (await copyText(d.text)) ? 'Copied as text.' : 'Copy did not work here.');
  return (
    <div>
      <style>{CSS}</style>
      <BackLink label="Back to the video" onClick={() => go(`content/items/${id}`)} />
      {error && <ErrorBox error={error} />}
      {!d && !error && <PageSkeleton kind="list" />}
      {d && (
        <>
          <Card className="mb-4 p-4 sm:p-5">
            <h2 className="break-words text-lg font-bold text-fg">{d.title}</h2>
            <p className="mt-1 text-sm text-fg-2">Made from Sienna's slide outline: {d.sections.length + 2} pages. Read it through before you share it. Nothing is saved or sent.</p>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:flex">
              <Button tone="primary" icon="file" onClick={() => window.print()}>Download PDF</Button>
              <Button tone="quiet" icon="layers" onClick={() => void copy()}>Copy as text</Button>
            </div>
            <p className="mt-2 text-xs text-muted">Download PDF opens your browser's print window: choose "Save as PDF". The pages are already 16:9.</p>
            {copied && <p role="status" className="mt-1 text-sm text-good">{copied}</p>}
          </Card>
          <div className="rs-screen"><Deck d={d} /></div>
          {root && createPortal(<Deck d={d} />, root)}
        </>
      )}
    </div>
  );
}
