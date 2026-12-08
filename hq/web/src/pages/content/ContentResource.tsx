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
.rs-deck{display:flex;flex-direction:column;gap:20px;--acc:#cbc4f4;--acc-rgb:203,196,244;--g1:112,58,160;--g2:64,70,180;--g3:104,46,134;--bg1:#0d0c22;--bg2:#0a0919;--gx1:14%;--gx2:88%}
.rs-t1{--acc:#9fe3dc;--acc-rgb:159,227,220;--g1:20,120,140;--g2:40,90,170;--g3:16,96,110;--bg1:#071a22;--bg2:#06121a}
.rs-t2{--acc:#f5b8d0;--acc-rgb:245,184,208;--g1:160,48,110;--g2:110,52,170;--g3:140,40,90;--bg1:#1c0a1a;--bg2:#120712;--gx1:86%;--gx2:12%}
.rs-t3{--acc:#f3d08b;--acc-rgb:243,208,139;--g1:170,110,30;--g2:150,60,40;--g3:120,80,20;--bg1:#1a130a;--bg2:#110c06}
.rs-t4{--acc:#a9c4ff;--acc-rgb:169,196,255;--g1:40,80,190;--g2:90,60,200;--g3:30,60,150;--bg1:#0a1024;--bg2:#070b19;--gx1:84%;--gx2:16%}
.rs-flip .rs-cover-grid{grid-template-columns:1fr 1.45fr}
.rs-flip .rs-cover-grid>.rs-toc{order:-1}
.rs-cmp{display:grid;grid-template-columns:1fr 1fr;gap:1.8cqw;flex:1;min-height:0}
.rs-mail{border:1px solid rgba(var(--acc-rgb),.26);border-radius:1cqw;background:rgba(255,255,255,.035);padding:1.4cqw 1.8cqw;min-width:0;overflow:hidden}
.rs-mail.good{border-color:var(--acc);background:rgba(var(--acc-rgb),.08)}
.rs-mail-k{font-family:"Prompt","Avenir Next","Montserrat","Futura","Century Gothic","Segoe UI",system-ui,sans-serif;color:var(--acc);font-size:1.35cqw;font-weight:600;letter-spacing:.03em;text-transform:uppercase}
.rs-mail-b{margin-top:.8cqw;font-size:1.22cqw;line-height:1.42;overflow-wrap:break-word}
.rs-ln{margin:0 0 .5cqw}.rs-ln:last-child{margin-bottom:0}
.rs-mail-b.sm{font-size:1.06cqw;line-height:1.36}.rs-mail-b.sm .rs-ln{margin-bottom:.35cqw}
.rs-mail-b.xs{font-size:1cqw;line-height:1.32}.rs-mail-b.xs .rs-ln{margin-bottom:.22cqw}
.rs-feat.wide{grid-template-columns:1.9fr 1fr}
.rs-meta{display:flex;flex-wrap:wrap;gap:.4cqw 2.4cqw;margin-bottom:1.2cqw;font-size:1.25cqw;line-height:1.35}
.rs-meta b{color:var(--acc)}
.rs-notes{display:flex;flex-direction:column;gap:.7cqw;margin-top:1.3cqw;font-size:1.3cqw;line-height:1.38}
.rs-notes b{color:var(--acc)}
.rs-feat{display:grid;grid-template-columns:1.25fr 1fr;gap:2.2cqw;flex:1;min-height:0}
.rs-side{display:flex;flex-direction:column;gap:1cqw;min-width:0}
.rs-side>div{border-left:.32cqw solid var(--acc);background:rgba(255,255,255,.03);border-radius:.6cqw;padding:.8cqw 1.3cqw;font-size:1.3cqw;line-height:1.38}
.rs-side b{display:block;color:var(--acc);font-family:"Prompt","Avenir Next","Montserrat","Futura","Century Gothic","Segoe UI",system-ui,sans-serif;font-weight:500;font-size:1.45cqw;margin-bottom:.2cqw}
.rs-plans{display:grid;grid-template-columns:1fr 1fr;gap:2cqw;margin-top:2cqw}
.rs-plan{border:1px solid rgba(var(--acc-rgb),.26);border-radius:1.2cqw;background:rgba(255,255,255,.035);padding:1.8cqw 2.2cqw;min-width:0}
.rs-plan.hi{border-color:var(--acc);background:rgba(var(--acc-rgb),.08)}
.rs-plan-h{display:flex;justify-content:space-between;align-items:center;gap:1cqw;font-family:"Prompt","Avenir Next","Montserrat","Futura","Century Gothic","Segoe UI",system-ui,sans-serif;color:var(--acc);font-size:2cqw;font-weight:500}
.rs-plan ul{margin:1.1cqw 0 0;padding-left:1.6cqw;display:flex;flex-direction:column;gap:.55cqw;font-size:1.3cqw;line-height:1.35}
@media (max-width:639px){.rs-screen{overflow-x:auto;padding-bottom:8px}.rs-screen .rs-deck{width:720px}}
.rs-slide{position:relative;width:100%;aspect-ratio:16/9;container-type:inline-size;overflow:hidden;border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.2),0 8px 24px rgba(0,0,0,.18);
  font-family:"Mukta","Segoe UI","Helvetica Neue",system-ui,-apple-system,Roboto,"DejaVu Sans",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact;color:#e4e2f0;
  background:
    linear-gradient(118deg,transparent 22%,rgba(var(--g1),.13) 31%,transparent 40%),
    linear-gradient(118deg,transparent 58%,rgba(var(--g2),.10) 66%,transparent 74%),
    radial-gradient(55% 75% at var(--gx1) 8%,rgba(var(--g1),.34),transparent 62%),
    radial-gradient(48% 65% at var(--gx2) 18%,rgba(var(--g2),.26),transparent 62%),
    radial-gradient(60% 55% at 72% 104%,rgba(var(--g3),.26),transparent 64%),
    linear-gradient(160deg,var(--bg1),var(--bg2) 60%,var(--bg1))}
.rs-in{position:absolute;inset:0;padding:3.4cqw 5cqw 2.6cqw;display:flex;flex-direction:column}
.rs-h,.rs-cover h1,.rs-ct,.rs-cta-h,.rs-n{font-family:"Prompt","Avenir Next","Montserrat","Futura","Century Gothic","Segoe UI",system-ui,sans-serif;color:var(--acc)}
.rs-cover .rs-in{padding:4.6cqw 5.6cqw 3.6cqw}
.rs-cover-grid{flex:1;min-height:0;display:grid;grid-template-columns:1.45fr 1fr;gap:4.5cqw;align-items:center}
.rs-cover h1{margin:0;font-size:5cqw;line-height:1.1;font-weight:500;letter-spacing:-.005em;overflow-wrap:break-word}
.rs-sub{margin-top:2.6cqw;font-size:1.9cqw;line-height:1.45;color:#d9d6ea;font-weight:300}
.rs-toc{border:1px solid rgba(var(--acc-rgb),.22);background:rgba(255,255,255,.035);border-radius:1.4cqw;padding:2.4cqw 2.4cqw 2cqw;min-width:0}
.rs-toc ol{list-style:none;margin:1.4cqw 0 0;padding:0;display:flex;flex-direction:column;gap:1.05cqw}
.rs-toc li{display:flex;gap:1.2cqw;font-size:1.4cqw;line-height:1.3;min-width:0}
.rs-toc li b{flex:none;color:var(--acc);font-weight:600;font-variant-numeric:tabular-nums}
.rs-toc li span{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.rs-foot-cover{margin-top:2.4cqw;font-size:1.1cqw;line-height:1.5;color:#8f8aae}
.rs-top{display:flex;justify-content:space-between;align-items:center;gap:2cqw}
.rs-pill{display:inline-block;padding:.55cqw 1.25cqw;border-radius:99cqw;background:var(--acc);color:#16132f;font-size:1.15cqw;font-weight:700;letter-spacing:.01em;white-space:nowrap}
.rs-brand{font-size:1.05cqw;letter-spacing:.04em;color:#8f8aae;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-h{margin:2.2cqw 0 0;font-size:3.5cqw;line-height:1.14;font-weight:500;overflow-wrap:break-word}
.rs-body{flex:1;min-height:0;margin-top:2.8cqw;display:flex;flex-direction:column}
.rs-boxes{display:grid;gap:1.8cqw}
.rs-box{border:1px solid rgba(var(--acc-rgb),.26);border-left:.38cqw solid var(--acc);border-radius:.9cqw;background:rgba(255,255,255,.03);padding:1.8cqw 2cqw 2cqw;min-width:0}
.rs-ct{font-size:1.85cqw;line-height:1.22;font-weight:500;overflow-wrap:break-word}
.rs-cb{margin-top:1cqw;font-size:1.55cqw;line-height:1.45;overflow-wrap:break-word}
.rs-cb.solo{margin-top:0;font-size:1.7cqw}
.rs-steps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2cqw 3cqw;align-content:start}
.rs-step{display:flex;gap:1.6cqw;align-items:flex-start;min-width:0}
.rs-n{flex:none;width:3.6cqw;height:3.6cqw;border-radius:50%;border:.18cqw solid var(--acc);display:grid;place-items:center;font-size:1.6cqw;font-weight:600}
.rs-step .rs-ct{margin-top:.35cqw;font-size:1.7cqw}
.rs-step .rs-cb{margin-top:.6cqw;font-size:1.42cqw}
.rs-step .rs-cb.solo{margin-top:.55cqw;font-size:1.55cqw}
.rs-list{display:grid;grid-template-columns:1fr 1fr;gap:0 3cqw;align-content:start}
.rs-li{display:flex;gap:1.3cqw;align-items:baseline;border-bottom:1px solid rgba(var(--acc-rgb),.16);padding:1.05cqw 0;font-size:1.38cqw;line-height:1.38;min-width:0;overflow-wrap:break-word}
.rs-li .rs-k{flex:none;color:var(--acc);font-weight:700;font-variant-numeric:tabular-nums}
.rs-li b{color:#f1effa}
.rs-aside{max-width:70cqw;border-left:.38cqw solid var(--acc);background:rgba(var(--acc-rgb),.08);border-radius:0 1cqw 1cqw 0;padding:2.2cqw 2.6cqw;font-size:2.2cqw;line-height:1.42}
.rs-aside b{color:var(--acc)}
.rs-foot{display:flex;justify-content:space-between;gap:2cqw;padding-top:1.4cqw;font-size:1cqw;color:#7f7a9e}
.rs-foot span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-end .rs-in{padding:3.6cqw 5.6cqw 3cqw}
.rs-logo{height:4.2cqw;width:auto;align-self:flex-start}
.rs-cta-h{margin:2.2cqw 0 0;font-size:3.4cqw;line-height:1.15;font-weight:500;max-width:80cqw}
.rs-cta-p{margin-top:1.5cqw;max-width:78cqw;display:flex;flex-direction:column;gap:1cqw;font-size:1.5cqw;line-height:1.45;color:#dcd9ec}
.rs-links{margin-top:auto;display:flex;gap:1.6cqw;flex-wrap:wrap;align-items:center}
.rs-link{border:1px solid rgba(var(--acc-rgb),.3);border-radius:99cqw;padding:.8cqw 1.6cqw;font-size:1.3cqw;color:#e4e2f0;overflow-wrap:anywhere;max-width:60cqw}
.rs-link b{color:var(--acc);font-weight:700}
.rs-link.solid{background:var(--acc);border-color:var(--acc);color:#16132f}
.rs-link.solid b{color:#16132f}
#resource-print-root{position:fixed;left:-20000px;top:0;width:1600px;pointer-events:none}
#resource-print-root .rs-slide{border-radius:0;box-shadow:none}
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

/**
 * One-click PDF (Alex 2026-12-08: "easier to have it on a chrome version so i dont have to go through the print step").
 * Each slide of the hidden 1600px copy becomes a 16:9 page image; the link pills stay clickable.
 */
export async function downloadPdf(title: string, onPage: (n: number, of: number) => void): Promise<void> {
  const [{ toJpeg }, { jsPDF }] = await Promise.all([import('html-to-image'), import('jspdf')]);
  const slides = Array.from(document.querySelectorAll<HTMLElement>('#resource-print-root .rs-slide'));
  if (!slides.length) throw new Error('The slides are not ready yet. Try again in a moment.');
  const W = 960, H = 540;
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'pt', format: [W, H], compress: true });
  for (let i = 0; i < slides.length; i++) {
    onPage(i + 1, slides.length);
    const el = slides[i];
    const box = el.getBoundingClientRect();
    const img = await toJpeg(el, { quality: 0.92, pixelRatio: 2, skipFonts: true, backgroundColor: '#0a0919' });
    if (i) pdf.addPage([W, H], 'landscape');
    pdf.addImage(img, 'JPEG', 0, 0, W, H);
    const k = W / box.width;
    el.querySelectorAll<HTMLElement>('[data-href]').forEach((a) => {
      const r = a.getBoundingClientRect();
      pdf.link((r.left - box.left) * k, (r.top - box.top) * k, r.width * k, r.height * k, { url: a.dataset.href! });
    });
  }
  const name = title.replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 80) || 'guide';
  pdf.save(`${name}.pdf`);
}
type Point = ContentResourceDoc['sections'][number]['points'][number];

function Top({ d, label }: { d: ContentResourceDoc; label: string }) {
  return <div className="rs-top"><span className="rs-pill">{label}</span><span className="rs-brand">Alex Woung &nbsp;/&nbsp; {d.topic}</span></div>;
}
function Foot({ d, page }: { d: ContentResourceDoc; page: number }) {
  return <div className="rs-foot"><span>{d.cover.footnote}</span><span>{pad(page)}</span></div>;
}
/** Long emails get smaller text so a whole real email fits its box (Alex 2026-12-08). */
function fit(t: string): string {
  const rows = t.split('\n').reduce((n, x) => n + Math.max(1, Math.ceil(x.length / 80)), 0);
  return rows > 20 ? ' xs' : rows > 13 ? ' sm' : '';
}
/** A body with line breaks (" // " in the outline) shows as separate lines, e.g. a real email's paragraphs. */
function Lines({ t }: { t: string }) {
  const ls = t.split('\n');
  return ls.length < 2 ? <>{t}</> : <>{ls.map((x, i) => <p key={i} className="rs-ln">{x}</p>)}</>;
}
function Text({ p }: { p: Point }) {
  return p.title ? <><div className="rs-ct">{p.title}</div><div className="rs-cb"><Lines t={p.body} /></div></> : <div className="rs-cb solo"><Lines t={p.body} /></div>;
}

/** The slides: cover, one page per outline slide, and Alex's closing slide. */
export function Deck({ d }: { d: ContentResourceDoc }) {
  const total = d.sections.length;
  const channelUrl = d.channel === 'Alex Woung Raw' ? 'youtube.com/@alexwoungraw' : 'youtube.com/@alexwoung';
  const theme = d.theme ?? 0;
  const flip = theme % 2 === 1;
  return (
    <div className={`rs-deck${theme ? ` rs-t${theme}` : ''}${flip ? ' rs-flip' : ''}`}>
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
              {x.layout === 'compare' && (() => {
                const key = (t: string) => x.points.find((p) => p.title.toLowerCase() === t);
                const before = key('before')!, after = key('after')!;
                const top = x.points.filter((p) => p !== before && p !== after && /^(subject|from|to)$/i.test(p.title));
                const rest = x.points.filter((p) => p !== before && p !== after && !top.includes(p));
                return (
                  <>
                    {top.length > 0 && <div className="rs-meta">{top.map((p, k) => <span key={k}><b>{p.title}:</b> {p.body}</span>)}</div>}
                    <div className="rs-cmp">
                      <div className="rs-mail"><div className="rs-mail-k">Before</div><div className={`rs-mail-b${fit(before.body)}`}><Lines t={before.body} /></div></div>
                      <div className="rs-mail good"><div className="rs-mail-k">After</div><div className={`rs-mail-b${fit(after.body)}`}><Lines t={after.body} /></div></div>
                    </div>
                    {rest.length > 0 && <div className="rs-notes">{rest.map((p, k) => <div key={k}>{p.title ? <><b>{p.title}:</b> {p.body}</> : p.body}</div>)}</div>}
                  </>
                );
              })()}
              {x.layout === 'feature' && (() => {
                const long = x.points.reduce((a, b) => (b.body.length > a.body.length ? b : a));
                const top = x.points.filter((p) => p !== long && /^(subject|from|to)$/i.test(p.title));
                const rest = x.points.filter((p) => p !== long && !top.includes(p));
                return (
                  <>
                    {top.length > 0 && <div className="rs-meta">{top.map((p, k) => <span key={k}><b>{p.title}:</b> {p.body}</span>)}</div>}
                    <div className={`rs-feat${fit(long.body) === ' xs' ? ' wide' : ''}`}>
                      <div className="rs-mail good">{long.title && <div className="rs-mail-k">{long.title}</div>}<div className={`rs-mail-b${fit(long.body)}`}><Lines t={long.body} /></div></div>
                      <div className="rs-side">{rest.map((p, k) => <div key={k}>{p.title && <b>{p.title}</b>}{p.body}</div>)}</div>
                    </div>
                  </>
                );
              })()}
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
      {d.join && (
        <section className="rs-slide rs-join" aria-label="Agency Ignition">
          <div className="rs-in">
            <Top d={d} label="Agency Ignition" />
            <h2 className="rs-h">{d.join.label}</h2>
            <div className="rs-sub" style={{ marginTop: '1.2cqw', fontSize: '1.6cqw' }}>{d.join.intro}</div>
            <div className="rs-plans">
              {d.join.plans.map((p, k) => (
                <div key={k} className={`rs-plan${k === 0 ? ' hi' : ''}`}>
                  <div className="rs-plan-h"><span>{p.name}</span>{p.price && <span className="rs-pill">{p.price}</span>}</div>
                  <ul>{p.points.map((x, j) => <li key={j}>{x}</li>)}</ul>
                </div>
              ))}
            </div>
            <div className="rs-links" style={{ paddingTop: '1.6cqw' }}>
              <span className="rs-link solid" data-href={d.join.url}><b>Join free: {d.join.url.replace(/^https:\/\//, '')}</b></span>
            </div>
          </div>
        </section>
      )}
      <section className="rs-slide rs-end" aria-label="Next step">
        <div className="rs-in">
          <img className="rs-logo" src={`${import.meta.env.BASE_URL}dulcy-white.png`} alt="Dulcy" />
          <h2 className="rs-cta-h">{d.cta.label}</h2>
          <div className="rs-cta-p">{d.cta.text.split(/\n{2,}/).map((t, k) => <p key={k} style={{ margin: 0 }}>{t}</p>)}</div>
          <div className="rs-links">
            <span className="rs-link solid" data-href={d.cta.url}><b>{d.cta.url.replace(/^https:\/\//, '')}</b></span>
            <span className="rs-link" data-href={d.cta.videoUrl || undefined}><b>Watch the video:</b> {d.cta.videoUrl.replace(/^https:\/\/(www\.)?/, '') || channelUrl}</span>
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
  const [saving, setSaving] = useState('');
  const save = async () => {
    if (!d || saving) return;
    try { await downloadPdf(d.title, (n, of) => setSaving(`Making page ${n} of ${of}…`)); setSaving(''); setCopied('PDF saved to your Downloads.'); }
    catch (e) { setSaving(''); setCopied(`The PDF did not save: ${(e as Error).message}`); }
  };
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
            <p className="mt-1 text-sm text-fg-2">Made from Sienna's slide outline: {d.sections.length + (d.join ? 3 : 2)} pages. Read it through before you share it. Nothing is saved or sent.</p>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:flex">
              <Button tone="primary" icon="file" onClick={() => void save()} disabled={!!saving}>{saving || 'Download PDF'}</Button>
              <Button tone="quiet" icon="layers" onClick={() => void copy()}>Copy as text</Button>
            </div>
            <p className="mt-2 text-xs text-muted">Download PDF saves a 16:9 PDF straight to your Downloads. The links on the last slides stay clickable.</p>
            {copied && <p role="status" className="mt-1 text-sm text-good">{copied}</p>}
          </Card>
          <div className="rs-screen"><Deck d={d} /></div>
          {root && createPortal(<Deck d={d} />, root)}
        </>
      )}
    </div>
  );
}
