// Lab: a week module holding a Jupyter notebook (a Colab in the course Drive).
//
// - "Lab": the course's notebook, read-only, drawn as HTML in the site's style.
// - "My copy": each person's own copy, edited and run live in the browser
//   (Python via Pyodide in a Web Worker). It is kept in their saved course
//   work (user_state key "pup-lab-<module id>") and, once they allow it, as a
//   Colab in their own Google Drive (Drive scope drive.file: the site can see
//   only files it made). "Open in Colab" opens that same file.
// - Submit: the server function copies the notebook into the course Drive's
//   "Submissions/<Lab title>" folder and records it in lab_submissions, which
//   staff grade from the Grading tab.
// - "Solution" (staff only): a worked notebook kept in a "Staff Only" Drive
//   folder. Its file id is staff data (staff_content key "pup-proto-labsol"),
//   and the server function won't give participants anything in a Staff Only folder.
(() => {
'use strict';
const CDN = Object.assign({
  marked: 'https://cdn.jsdelivr.net/npm/marked@18.4.1/lib/marked.umd.js',
  purify: 'https://cdn.jsdelivr.net/npm/dompurify@3.5.1/dist/purify.min.js',
  katex: 'https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.js',
  katexAuto: 'https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/contrib/auto-render.min.js',
  katexCss: 'https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css',
  pyodide: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/',
}, window.PUP_LAB_CDN || {});
const COLAB = 'application/vnd.google.colaboratory';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const MY_FOLDER = "People's University Labs";

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const cloud = () => window.pupCloud || null;
const gapi = () => window.pupGoogle || null;
const app = () => window.pupApp;
const ago = t => t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';

// ---------------------------------------------------------------- loading helpers
const LOADED = new Map();
function script(src) {
  if (!LOADED.has(src)) LOADED.set(src, new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok;
    s.onerror = () => { LOADED.delete(src); no(new Error('Could not load ' + src)); };
    document.head.appendChild(s);
  }));
  return LOADED.get(src);
}
function css(href) {
  if (!LOADED.has(href)) {
    const l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l);
    LOADED.set(href, Promise.resolve());
  }
}
let LIBS = null;
const libs = () => LIBS || (LIBS = Promise.all([script(CDN.marked), script(CDN.purify)])
  .then(() => { css(CDN.katexCss); return script(CDN.katex).then(() => script(CDN.katexAuto)).catch(() => {}); })
  .catch(e => { LIBS = null; throw e; }));

// ---------------------------------------------------------------- notebook model
const src = v => Array.isArray(v) ? v.join('') : String(v ?? '');
function norm(nb) {
  if (!nb || !Array.isArray(nb.cells)) throw new Error('This file isn’t a Jupyter notebook.');
  return {
    nbformat: 4, nbformat_minor: nb.nbformat_minor ?? 5,
    metadata: { ...(nb.metadata || {}), kernelspec: { name: 'python3', display_name: 'Python 3', language: 'python' } },
    cells: nb.cells.map(c => ({
      cell_type: c.cell_type === 'code' ? 'code' : c.cell_type === 'raw' ? 'raw' : 'markdown',
      id: c.id || Math.random().toString(36).slice(2, 10),
      metadata: c.metadata || {},
      source: src(c.source),
      ...(c.attachments ? { attachments: c.attachments } : {}),
      ...(c.cell_type === 'code' ? { outputs: (c.outputs || []).map(o => ({ ...o, ...(o.text != null ? { text: src(o.text) } : {}) })), execution_count: c.execution_count ?? null } : {}),
    })),
  };
}
const blankCell = type => type === 'code'
  ? { cell_type: 'code', id: Math.random().toString(36).slice(2, 10), metadata: {}, source: '', outputs: [], execution_count: null }
  : { cell_type: 'markdown', id: Math.random().toString(36).slice(2, 10), metadata: {}, source: '' };
const clone = o => JSON.parse(JSON.stringify(o));

// ---------------------------------------------------------------- drawing
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const PYK = new Set('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case'.split(' '));
const PYB = new Set('print len range int float str list dict set tuple sum min max abs round sorted enumerate zip map filter open type isinstance super input any all'.split(' '));
// Highlighted code as numbered lines. Spans never nest, so one left open at a line end is closed and reopened on the next line.
function numbered(code, errAt) {
  const out = []; let open = '';
  for (const seg of hiPy(code).split('\n')) {
    let s = open + seg; const lo = s.lastIndexOf('<span'), lc = s.lastIndexOf('</span>');
    open = lo > lc ? s.slice(lo, s.indexOf('>', lo) + 1) : '';
    if (open) s += '</span>';
    out.push(s);
  }
  return out.map((l, i) => `<span class="ln${i + 1 === errAt ? ' err' : ''}" data-n="${i + 1}">${l || ' '}</span>`).join('');
}
// The cell line a run's error points at: the last "<cell>", line N in its traceback.
function errLine(c) {
  const e = (c.outputs || []).find(o => o.output_type === 'error'); if (!e) return 0;
  const m = [...(e.traceback || []).join('\n').matchAll(/"<cell>", line (\d+)/g)].pop();
  return m ? +m[1] : 0;
}
function hiPy(code) {
  const re = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|[rbfuRBFU]{0,2}"(?:\\.|[^"\\\n])*"|[rbfuRBFU]{0,2}'(?:\\.|[^'\\\n])*')|(\b\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?j?\b)|(@\w+)|([A-Za-z_]\w*)/g;
  let out = '', i = 0, m, prev = '';
  while ((m = re.exec(code))) {
    out += esc(code.slice(i, m.index)); i = re.lastIndex;
    const [t, com, str, num, dec, id] = m;
    if (com) out += `<span class="lk-c">${esc(com)}</span>`;
    else if (str) out += `<span class="lk-s">${esc(str)}</span>`;
    else if (num) out += `<span class="lk-n">${esc(num)}</span>`;
    else if (dec) out += `<span class="lk-d">${esc(dec)}</span>`;
    else if (prev === 'def' || prev === 'class') out += `<span class="lk-f">${esc(id)}</span>`;
    else if (id === 'self' || id === 'cls') out += `<span class="lk-v">${esc(id)}</span>`;
    else if (PYK.has(id)) out += `<span class="lk-k">${esc(id)}</span>`;
    else if (PYB.has(id)) out += `<span class="lk-b">${esc(id)}</span>`;
    else out += esc(t);
    prev = id || '';
  }
  return out + esc(code.slice(i));
}
const clean = html => window.DOMPurify ? DOMPurify.sanitize(html, { USE_PROFILES: { html: true, svg: true, mathMl: true }, ADD_ATTR: ['target'] }) : esc(html);
function mdHtml(text, cell) {
  // Keep maths away from the Markdown parser, then let KaTeX draw it.
  const keep = [];
  let t = text.replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|(?<![\\$\w])\$(?!\s)[^$\n]+?(?<!\s)\$(?!\w)/g, m => { keep.push(m); return `\uE000${keep.length - 1}\uE001`; });
  const att = cell && cell.attachments || {};
  t = t.replace(/\(attachment:([^)\s]+)\)/g, (m, name) => {
    const a = att[name]; if (!a) return m;
    const type = Object.keys(a)[0]; return `(data:${type};base64,${src(a[type]).replace(/\s/g, '')})`;
  });
  let html = window.marked ? marked.parse(t, { gfm: true, breaks: false }) : `<p>${esc(t)}</p>`;
  html = clean(html);
  return html.replace(/\uE000(\d+)\uE001/g, (m, i) => esc(keep[+i]));
}
function maths(el) {
  if (window.renderMathInElement) try {
    renderMathInElement(el, { delimiters: [
      { left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true },
      { left: '$', right: '$', display: false }, { left: '\\(', right: '\\)', display: false }], throwOnError: false,
      ignoredClasses: ['lab-src', 'lab-out', 'lab-ed'] });
  } catch (e) { /* leave the TeX as text */ }
}
function outHtml(o) {
  if (o.output_type === 'stream') return `<pre class="lab-out ${o.name === 'stderr' ? 'err' : ''}">${esc(src(o.text).replace(ANSI, ''))}</pre>`;
  if (o.output_type === 'error') return `<pre class="lab-out err">${esc((o.traceback && o.traceback.length ? o.traceback.join('\n') : `${o.ename}: ${o.evalue}`).replace(ANSI, ''))}</pre>`;
  const d = o.data || {};
  if (d['image/png']) return `<div class="lab-out img"><img alt="Figure" src="data:image/png;base64,${esc(src(d['image/png']).replace(/\s/g, ''))}"></div>`;
  if (d['image/jpeg']) return `<div class="lab-out img"><img alt="Figure" src="data:image/jpeg;base64,${esc(src(d['image/jpeg']).replace(/\s/g, ''))}"></div>`;
  if (d['image/svg+xml']) return `<div class="lab-out img">${clean(src(d['image/svg+xml']))}</div>`;
  if (d['text/html']) return `<div class="lab-out html">${clean(src(d['text/html']))}</div>`;
  if (d['text/markdown']) return `<div class="lab-out md">${mdHtml(src(d['text/markdown']))}</div>`;
  if (d['text/latex']) return `<div class="lab-out md">${esc(src(d['text/latex']))}</div>`;
  if (d['text/plain'] != null) return `<pre class="lab-out">${esc(src(d['text/plain']).replace(ANSI, ''))}</pre>`;
  return '';
}
const outsHtml = c => (c.outputs || []).map(outHtml).join('');
function cellView(c) {
  if (c.cell_type === 'code') return `<div class="lab-cell code"><div class="lab-gut">[${c.execution_count ?? ' '}]</div><div class="lab-body"><pre class="lab-src">${numbered(c.source, errLine(c))}</pre><div class="lab-outs">${outsHtml(c)}</div></div></div>`;
  if (c.cell_type === 'raw') return `<div class="lab-cell raw"><div class="lab-gut"></div><div class="lab-body"><pre class="lab-src">${esc(c.source)}</pre></div></div>`;
  return `<div class="lab-cell md"><div class="lab-gut"></div><div class="lab-body lab-md">${mdHtml(c.source, c)}</div></div>`;
}
function nbView(nb) { return `<div class="lab-nb">${nb.cells.map(cellView).join('')}</div>`; }

// ---------------------------------------------------------------- styles
function styles() {
  if ($('#labStyles')) return;
  const s = document.createElement('style'); s.id = 'labStyles';
  s.textContent = `
.lab-top{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:12px}
.lab-bar{display:flex;gap:6px;flex-wrap:wrap;align-items:center;position:sticky;top:0;z-index:5;background:var(--bg);padding:8px 0;border-bottom:1px solid var(--line);margin-bottom:12px}
.lab-bar button{min-height:34px;padding:6px 10px;font-size:14px}
.lab-py{font-size:13px;color:var(--mute);margin-left:auto}
.lab-py.ok::before{content:"● ";color:var(--ok)}.lab-py.busy::before{content:"● ";color:var(--y)}.lab-py.bad::before{content:"● ";color:var(--red)}
.lab-note{border:1px solid var(--line);border-left:4px solid var(--y);background:var(--card);padding:10px 14px;margin:0 0 12px;border-radius:8px}
.lab-nb{display:flex;flex-direction:column;gap:4px;max-width:980px}
.lab-cell{display:grid;grid-template-columns:52px minmax(0,1fr);gap:8px;padding:4px 0;border-radius:8px;position:relative}
.lab-gut{font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;color:var(--mute);text-align:right;padding-top:12px}
.lab-nb{
  /* Code colours from the course's dark slide theme ("Programming Language Workshop for Beginners by Slidesgo"). Lab pages are always dark. */
  --lc-bg:#16191f;--lc-line:#2e323b;--lc-edge:#707070;--lc-text:#e7e7e7;--lc-ink:#ffffff;--lc-mute:#707070;--lc-out:#1f232b;
  --lc-red:#ff5858;--lc-orange:#fcc642;--lc-yellow:#fcc642;--lc-green:#a5cf27;--lc-blue:#72d9f0;--lc-purple:#dba0db;--lc-pink:#dba0db;--lc-errbg:#ff585826}
.lab-src,.lab-ed,.lab-hl{margin:0;font:14px/1.55 "IBM Plex Mono",ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace;background:var(--lc-bg);color:var(--lc-text);border:1px solid var(--lc-line);border-left:4px solid var(--lc-blue);border-radius:8px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}
.lab-src,.lab-hl,.lab-md pre{max-height:none}
.lab-cell.code .lab-src,.lab-hl,.lab-cell.code .lab-ed{padding-left:54px;background-image:linear-gradient(to right,var(--lc-out) 0 42px,var(--lc-line) 42px 43px,transparent 43px)}
.lab-cell.code .lab-ed{background-image:none}
.ln{display:block;position:relative}
.ln::before{content:attr(data-n);position:absolute;left:-54px;width:34px;text-align:right;color:var(--lc-blue);font-size:12px;user-select:none;-webkit-user-select:none}
.ln.err{background:var(--lc-errbg)}.ln.err::before{color:var(--lc-red);font-weight:600}
.lab-edw{position:relative}
.lab-hl{position:absolute;inset:0;pointer-events:none;overflow:hidden}
.lab-ed{position:relative;cursor:text;width:100%;min-height:44px;resize:none;overflow:hidden;display:block;background:transparent;color:transparent;caret-color:var(--lc-ink)}
.lab-ed::selection{background:#119bfe40;color:transparent}
.lab-ed:focus{outline:none}
.lab-edw:focus-within .lab-hl{border-color:var(--lc-edge);border-left-color:var(--lc-yellow);box-shadow:0 0 0 2px color-mix(in srgb,var(--lc-yellow) 45%,transparent)}
.lab-cell.md .lab-ed{color:var(--ink);caret-color:var(--ink);background:var(--card);border:1px solid var(--line);border-left:4px solid var(--lc-green);font-family:inherit}
.lab-md{font-size:16px;line-height:1.65;padding:2px 4px;max-width:75ch}
.lab-md h1,.lab-md h2,.lab-md h3{margin:.7em 0 .3em;line-height:1.2}.lab-md h1{font-size:28px}.lab-md h2{font-size:22px}.lab-md h3{font-size:18px}
.lab-md p{margin:.4em 0 .7em}.lab-md img{max-width:100%}.lab-md code{font:.92em ui-monospace,Menlo,monospace;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:0 4px}
.lab-md pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto}.lab-md pre code{border:0;padding:0}
.lab-md table,.lab-out table{border-collapse:collapse;font-size:14px;margin:6px 0}.lab-md th,.lab-md td,.lab-out th,.lab-out td{border:1px solid var(--line);padding:4px 8px;text-align:right}
.lab-md blockquote{margin:.5em 0;padding-left:12px;border-left:3px solid var(--line);color:var(--mute)}
.lab-md{color:var(--lc-text);--lm-g:var(--lc-green);--lm-k:var(--lc-bg);--lm-gr:var(--lc-line);--lm-gr2:var(--lc-edge)}
.lab-md h1{color:var(--lc-ink);border-bottom:3px solid var(--lm-g);padding-bottom:6px}
.lab-md h2{display:inline-block;color:var(--lm-k);background:var(--lm-g);padding:2px 10px;border-radius:4px}
.lab-md h3{color:var(--lm-g)}
.lab-md h4,.lab-md h5,.lab-md h6{color:var(--lc-text);border-left:3px solid var(--lm-gr2);padding-left:8px}
.lab-md strong,.lab-md b{color:var(--lc-ink);background:var(--lm-gr);padding:0 3px;border-radius:3px}
.lab-md em,.lab-md i{color:var(--lm-g)}
.lab-md mark{color:var(--lm-k);background:var(--lm-g);padding:0 3px;border-radius:3px}
.lab-md a{color:var(--lm-g);text-decoration-color:var(--lm-gr2)}.lab-md a:hover{color:var(--lm-k);background:var(--lm-g)}
.lab-md ul li::marker{color:var(--lm-g)}.lab-md ol li::marker{color:var(--lm-g);font-weight:600}
.lab-md code{color:var(--lc-ink);background:var(--lm-k);border-color:var(--lm-gr)}
.lab-md pre{background:var(--lm-k);border-color:var(--lm-gr);border-left:4px solid var(--lm-gr2)}.lab-md pre code{color:var(--lc-text);background:none}
.lab-md blockquote{border-left:4px solid var(--lm-g);color:var(--lc-text);background:var(--lm-gr);padding:6px 12px;border-radius:0 6px 6px 0}
.lab-md th{background:var(--lm-g);color:var(--lm-k)}.lab-md td,.lab-md th{border-color:var(--lm-gr)}
.lab-md tr:nth-child(even) td{background:color-mix(in srgb,var(--lm-gr) 55%,transparent)}
.lab-md th,.lab-md td{text-align:left}
.lab-md hr{border:0;border-top:2px dashed var(--lm-g)}
.lab-md .katex{color:var(--lc-ink)}
.lab-md.empty{color:var(--lc-mute)}
.lab-outs{display:flex;flex-direction:column;gap:2px;margin-top:4px}
.lab-out{margin:0;font:13.5px/1.5 "IBM Plex Mono",ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;padding:6px 12px;max-height:480px;overflow:auto;background:var(--lc-out);color:var(--lc-text);border-radius:6px;border-left:4px solid var(--lc-line)}
.lab-out.err{background:var(--lc-errbg);border-left-color:var(--lc-red)}
.lab-out.html,.lab-out.md{font-family:inherit;white-space:normal}
.lab-out.img img{max-width:100%;height:auto;background:#fff;border-radius:6px}
.lk-k{color:var(--lc-purple);font-weight:600}.lk-b{color:var(--lc-blue)}.lk-f{color:var(--lc-red);font-weight:600}.lk-v{color:var(--lc-blue);font-style:italic}.lk-s{color:var(--lc-yellow)}.lk-c{color:var(--lc-mute);font-style:italic}.lk-n{color:var(--lc-red)}.lk-d{color:var(--lc-purple)}
.lab-out.html,.lab-out.md,.lab-out.img{background:transparent;border-left-color:transparent}
.lab-gut{color:var(--lc-mute)}.lab-run .lab-gut{color:var(--lc-red)}
.lab-edit .lab-cell:focus-within{background:color-mix(in srgb,var(--card) 60%,transparent);outline:1px solid var(--line)}
.lab-ctl{display:flex;gap:4px;flex-wrap:wrap;margin-top:4px;opacity:.35}.lab-cell:focus-within .lab-ctl,.lab-cell:hover .lab-ctl{opacity:1}
.lab-ctl button{min-height:28px;padding:2px 8px;font-size:12.5px}
.lab-md.empty{color:var(--mute);font-style:italic}
.lab-run .lab-gut{color:var(--red)}
.lab-add{display:flex;gap:6px;justify-content:center;margin:2px 0 8px 60px;opacity:.5}.lab-add:hover,.lab-add:focus-within{opacity:1}.lab-add button{min-height:28px;padding:2px 10px;font-size:12.5px}
.lab-sub{margin-top:18px}
.lab-ov{position:fixed;inset:0;z-index:9990;background:var(--bg);overflow:auto;padding:16px max(3vw,14px)}
.lab-ov .lab-ovh{display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;position:sticky;top:-16px;background:var(--bg);padding:10px 0;border-bottom:1px solid var(--line);margin-bottom:12px}
.lab-grade{border-top:1px solid var(--line);padding-top:10px;margin-top:10px}
.lab-cm{border-left:3px solid var(--line);padding:2px 10px;margin:6px 0}
`;
  document.head.appendChild(s);
}

// ---------------------------------------------------------------- the course's notebook
const REF = new Map();   // file id -> Promise<notebook>
const reference = mod => notebookAt(mod.file);
function notebookAt(id) {
  if (!id) return Promise.reject(Object.assign(new Error('No notebook linked yet.'), { code: 'no_file' }));
  if (!REF.has(id)) {
    const p = (async () => {
      if (!gapi()) throw Object.assign(new Error('The course’s Google Drive isn’t available here.'), { code: 'no_drive' });
      const f = await gapi().file(id);
      const text = await f.blob.text();
      let j; try { j = JSON.parse(text); } catch { throw new Error('That Drive file isn’t a notebook (.ipynb or Colab).'); }
      return norm(j);
    })();
    REF.set(id, p); p.catch(() => REF.delete(id));
  }
  return REF.get(id);
}
const driveErr = e => (gapi() && e && e.code && gapi().explain(e)) || (e && e.message) || String(e);

// ---------------------------------------------------------------- staff: solutions
const SOLKEY = 'pup-proto-labsol';
// The sample Lab's worked solution (in the PE101 folder's "Staff Only" folder).
const SEED_SOL = { 'lab-seed': { file: '1pQUqNmannnp4eHGATcLs8SZ0moHrqm15', name: 'Sample Lab – Descriptive Statistics – Solution.ipynb' } };
const sols = () => { try { return JSON.parse(localStorage.getItem(SOLKEY) || '{}') || {}; } catch { return {}; } };
function solOf(mod) {
  const all = sols();
  if (Object.prototype.hasOwnProperty.call(all, mod.id)) return all[mod.id] || null;
  const c = cloud(), slug = c && c.course && c.course.slug;
  return (!slug || slug === 'political-economy-101') ? SEED_SOL[mod.id] || null : null;
}
function setSol(mod, v) { const all = sols(); all[mod.id] = v; localStorage.setItem(SOLKEY, JSON.stringify(all)); }

// ---------------------------------------------------------------- each person's copy
const keyOf = mod => 'pup-lab-' + mod.id;
function mine(mod) { try { return JSON.parse(localStorage.getItem(keyOf(mod)) || 'null'); } catch { return null; } }
const SAVE_T = new Map();
function keep(mod, rec, now) {
  rec.edited = Date.now();
  const write = () => {
    // Keep saved work small: drop pictures from outputs if the notebook is big
    // (they come back when the cells are run again, and stay in the Drive copy).
    let s = JSON.stringify(rec);
    if (s.length > 1_500_000) {
      const r = clone(rec);
      for (const c of r.nb.cells) if (c.outputs) c.outputs = c.outputs.filter(o => !(o.data && (o.data['image/png'] || o.data['image/jpeg'])));
      s = JSON.stringify(r);
    }
    try { localStorage.setItem(keyOf(mod), s); } catch (e) { console.warn('lab save', e); }
  };
  clearTimeout(SAVE_T.get(mod.id));
  if (now) write(); else SAVE_T.set(mod.id, setTimeout(write, 1500));
}

// ---------------------------------------------------------------- the person's own Google Drive
const MyDrive = {
  token: null, exp: 0, client: null, cid: null,
  async prepare() {
    try {
      if (!gapi()) return;
      const st = await gapi().status(); this.cid = st.client_id;
      await script('https://accounts.google.com/gsi/client');
    } catch (e) { /* shown when used */ }
  },
  ok() { return this.token && this.exp > Date.now() + 60_000; },
  // Must run from a click (Google opens a pop-up).
  auth() {
    if (this.ok()) return Promise.resolve(this.token);
    if (!this.cid || !window.google || !google.accounts || !google.accounts.oauth2)
      return Promise.reject(new Error('Google sign-in isn’t ready yet. Try again in a moment.'));
    return new Promise((ok, no) => {
      const email = cloud() && cloud().me && cloud().me.email;
      const client = google.accounts.oauth2.initTokenClient({
        client_id: this.cid, scope: DRIVE_SCOPE, ...(email ? { login_hint: email } : {}),
        callback: r => {
          if (r.error) return no(new Error(r.error === 'access_denied' ? 'Google Drive access wasn’t given.' : (r.error_description || r.error)));
          if (!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE)) return no(new Error('Google Drive access wasn’t given.'));
          this.token = r.access_token; this.exp = Date.now() + (r.expires_in || 3600) * 1000; ok(this.token);
        },
        error_callback: e => no(new Error(e && e.type === 'popup_closed' ? 'The Google window was closed before it finished.' : 'Google sign-in didn’t open. Allow pop-ups for this site and try again.')),
      });
      client.requestAccessToken({ prompt: '' });
    });
  },
  async req(url, init = {}) {
    const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + this.token } });
    if (r.status === 401) { this.token = null; throw Object.assign(new Error('Your Google Drive sign-in ran out.'), { code: 'expired' }); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error((j.error && j.error.message) || 'Google Drive said ' + r.status), { status: r.status }); }
    return r;
  },
  async folder() {
    const q = encodeURIComponent(`name = '${MY_FOLDER.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    const j = await (await this.req(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)`)).json();
    if (j.files && j.files.length) return j.files[0].id;
    const m = await (await this.req('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: MY_FOLDER, mimeType: 'application/vnd.google-apps.folder' }),
    })).json();
    return m.id;
  },
  async create(name, nb) {
    const parent = await this.folder();
    const b = 'lab' + Math.random().toString(36).slice(2);
    const body = `--${b}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, mimeType: COLAB, parents: [parent] })}\r\n--${b}\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(nb)}\r\n--${b}--`;
    const j = await (await this.req('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime', {
      method: 'POST', headers: { 'content-type': `multipart/related; boundary=${b}` }, body,
    })).json();
    return j;
  },
  async update(id, nb) {
    return (await this.req(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=id,modifiedTime`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(nb),
    })).json();
  },
  async meta(id) { return (await this.req(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,modifiedTime,trashed`)).json(); },
  async get(id) { return norm(JSON.parse(await (await this.req(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`)).text())); },
};
const colabUrl = id => 'https://colab.research.google.com/drive/' + encodeURIComponent(id);
const forDrive = nb => ({ ...nb, metadata: { ...nb.metadata, colab: { ...(nb.metadata.colab || {}), provenance: [] } } });

// ---------------------------------------------------------------- Python (Pyodide in a worker)
const WORKER = `
let py = null, cur = null;
const post = m => self.postMessage(m);
self.pupEmit = s => post({ type: 'out', id: cur, out: JSON.parse(s) });
const dec = { stdout: new TextDecoder(), stderr: new TextDecoder() };
const SETUP = String.raw\`
import sys, os, io, json, base64, builtins, warnings
os.environ['MPLBACKEND'] = 'AGG'
warnings.filterwarnings('ignore', message='.*non-interactive.*')
warnings.filterwarnings('ignore', message='.*FigureCanvasAgg.*')
from js import pupEmit
def _pup_bundle(v):
    d = {}
    for m, k in (('_repr_html_', 'text/html'), ('_repr_markdown_', 'text/markdown'), ('_repr_svg_', 'image/svg+xml'), ('_repr_png_', 'image/png'), ('_repr_latex_', 'text/latex')):
        f = getattr(v, m, None)
        if callable(f):
            try:
                r = f()
                if isinstance(r, tuple): r = r[0]
                if r is not None:
                    if isinstance(r, bytes): r = base64.b64encode(r).decode()
                    d[k] = r
            except Exception:
                pass
    d['text/plain'] = repr(v)
    return d
def _pup_emit(kind, v):
    pupEmit(json.dumps({'output_type': kind, 'data': _pup_bundle(v), 'metadata': {}}))
def display(*objs, **kw):
    for o in objs: _pup_emit('display_data', o)
builtins.display = display
import types
class HTML:
    def __init__(self, data=''): self.data = data
    def _repr_html_(self): return self.data
class Markdown:
    def __init__(self, data=''): self.data = data
    def _repr_markdown_(self): return self.data
class Math:
    def __init__(self, data=''): self.data = data
    def _repr_latex_(self): return '$$' + self.data.strip('$') + '$$'
class Latex(Math):
    def _repr_latex_(self): return self.data
def clear_output(wait=False): pass
_ipy = types.ModuleType('IPython'); _ipyd = types.ModuleType('IPython.display')
for _n, _v in dict(display=display, HTML=HTML, Markdown=Markdown, Math=Math, Latex=Latex, clear_output=clear_output).items(): setattr(_ipyd, _n, _v)
_ipy.display = _ipyd
sys.modules.setdefault('IPython', _ipy); sys.modules.setdefault('IPython.display', _ipyd)
def _pup_input(prompt=''):
    raise RuntimeError("input() can't ask for typing here. Set the value in the code instead.")
builtins.input = _pup_input
def _pup_figs():
    plt = sys.modules.get('matplotlib.pyplot')
    if plt is None: return
    if getattr(plt.show, '_pup', None) is None:
        def show(*a, **k): _pup_figs()
        show._pup = True
        plt.show = show
    for n in plt.get_fignums():
        b = io.BytesIO()
        plt.figure(n).savefig(b, format='png', bbox_inches='tight', dpi=110)
        pupEmit(json.dumps({'output_type': 'display_data', 'data': {'image/png': base64.b64encode(b.getvalue()).decode(), 'text/plain': '<Figure>'}, 'metadata': {}}))
    plt.close('all')
async def _pup_pip(names):
    import micropip
    for n in names:
        print('Installing', n, '…')
        await micropip.install(n)
\`;
function prep(code) {
  return code.split('\\n').map(l => {
    const t = l.trim(), ind = l.slice(0, l.length - l.trimStart().length);
    let m = t.match(/^[!%]pip\\s+install\\s+(.+)$/);
    if (m) return ind + 'await _pup_pip(' + JSON.stringify(m[1].split(/\\s+/).filter(x => x && !x.startsWith('-'))) + ')';
    if (t.startsWith('%%')) return ind + '# ' + t;
    if (t.startsWith('%')) return ind + 'pass  # ' + t;
    if (t.startsWith('!')) return ind + 'print(' + JSON.stringify('Shell commands like ' + t + ' don\\'t run in the browser.') + ')';
    return l;
  }).join('\\n');
}
self.onmessage = async e => {
  const m = e.data;
  if (m.type === 'init') {
    try {
      const { loadPyodide } = await import(m.index + 'pyodide.mjs');
      py = await loadPyodide({ indexURL: m.index });
      for (const name of ['stdout', 'stderr']) py['set' + name[0].toUpperCase() + name.slice(1)]({ write: buf => { const text = dec[name].decode(buf, { stream: true }); if (text) post({ type: 'out', id: cur, out: { output_type: 'stream', name, text } }); return buf.length; } });
      await py.runPythonAsync(SETUP);
      post({ type: 'ready', version: py.version });
    } catch (err) { post({ type: 'fatal', error: String(err && err.message || err) }); }
    return;
  }
  if (m.type === 'run') {
    cur = m.id;
    const code = prep(m.code);
    try {
      try { await py.loadPackagesFromImports(code, { messageCallback: () => {}, errorCallback: () => {} }); } catch (x) { /* the import will say what's missing */ }
      const v = await py.runPythonAsync(code, { filename: '<cell>' });
      if (v !== undefined && v !== null) {
        const bundle = py.globals.get('_pup_bundle');
        let d;
        try { d = bundle(v).toJs({ dict_converter: Object.fromEntries }); } finally { bundle.destroy(); if (v && v.destroy) v.destroy(); }
        post({ type: 'out', id: cur, out: { output_type: 'execute_result', data: d, metadata: {} } });
      }
      await py.runPythonAsync('_pup_figs()');
      post({ type: 'done', id: cur, ok: true });
    } catch (err) {
      try { await py.runPythonAsync('_pup_figs()'); } catch (x) {}
      const msg = String(err && err.message || err);
      const lines = msg.split('\\n');
      const at = lines.findIndex(l => l.includes('File "<cell>"'));
      const tb = (at > 0 ? ['Traceback (most recent call last):', ...lines.slice(at)] : lines).join('\\n').trim();
      const last = tb.split('\\n').filter(Boolean).pop() || 'Error';
      const k = last.indexOf(':');
      post({ type: 'out', id: cur, out: { output_type: 'error', ename: k > 0 ? last.slice(0, k) : 'Error', evalue: k > 0 ? last.slice(k + 1).trim() : last, traceback: [tb] } });
      post({ type: 'done', id: cur, ok: false });
    }
  }
};`;
const Py = {
  w: null, state: 'off', ready: null, jobs: new Map(), n: 0, onstate: null, err: '',
  set(s, err) { this.state = s; this.err = err || ''; if (this.onstate) this.onstate(s); },
  start() {
    if (this.ready) return this.ready;
    this.set('loading');
    const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
    this.w = new Worker(url, { type: 'module' });
    this.ready = new Promise((ok, no) => {
      this.w.onmessage = e => {
        const m = e.data;
        if (m.type === 'ready') { this.set('ready'); ok(); }
        else if (m.type === 'fatal') { this.set('failed', m.error); this.ready = null; no(new Error(m.error)); }
        else if (m.type === 'out') { const j = this.jobs.get(m.id); if (j) j.out(m.out); }
        else if (m.type === 'done') { const j = this.jobs.get(m.id); this.jobs.delete(m.id); if (j) j.done(m.ok); if (!this.jobs.size && this.state === 'busy') this.set('ready'); }
      };
      this.w.onerror = e => { this.set('failed', e.message); this.ready = null; no(new Error(e.message || 'Python stopped.')); };
    });
    this.w.postMessage({ type: 'init', index: CDN.pyodide });
    return this.ready;
  },
  stop() {
    if (this.w) this.w.terminate();
    for (const j of this.jobs.values()) j.done(false, true);
    this.w = null; this.ready = null; this.jobs.clear(); this.set('off');
  },
  async run(code, out) {
    await this.start();
    const id = ++this.n;
    this.set('busy');
    return new Promise(done => {
      this.jobs.set(id, { out, done: (ok, stopped) => done({ ok, stopped }) });
      this.w.postMessage({ type: 'run', id, code });
    });
  },
};
const pyLabel = () => ({ off: 'Python starts when you run a cell', loading: 'Starting Python… (the first time takes a little while)', ready: 'Python ready', busy: 'Running…', failed: 'Python didn’t start: ' + Py.err }[Py.state]);
const pyClass = () => ({ ready: 'ok', busy: 'busy', loading: 'busy', failed: 'bad' }[Py.state] || '');

// ---------------------------------------------------------------- submissions (cloud)
let SUBS = null, SUBS_AT = 0, SUBS_P = null;
async function loadSubs(force) {
  const c = cloud();
  if (!c || !c.sb || !c.course) return [];
  if (!force && SUBS && Date.now() - SUBS_AT < 20_000) return SUBS;
  if (!SUBS_P) SUBS_P = (async () => {
    const staff = c.me && (c.me.role === 'facilitator' || c.me.role === 'lead');
    let q = c.sb.from('lab_submissions').select('module_id,user_id,week_key,lab_title,user_name,drive_file_id,submitted_at,status,points,max_points,graded_by,comments,updated_at').eq('course_id', c.course.id);
    if (!staff) q = q.eq('user_id', c.me.user_id);
    const { data, error } = await q.order('submitted_at', { ascending: false });
    if (error) throw error;
    SUBS = data || []; SUBS_AT = Date.now();
    return SUBS;
  })().finally(() => { SUBS_P = null; });
  return SUBS_P;
}
async function subNotebook(row) {
  const { data, error } = await cloud().sb.from('lab_submissions').select('notebook').eq('course_id', cloud().course.id)
    .eq('module_id', row.module_id).eq('user_id', row.user_id).maybeSingle();
  if (error) throw error;
  return norm(data.notebook);
}
const mySub = mod => (SUBS || []).find(r => r.module_id === mod.id && cloud() && cloud().me && r.user_id === cloud().me.user_id);

// ---------------------------------------------------------------- the page
const UI = new Map();   // module id -> { tab }
function render(mod, el, api) {
  styles();
  const ui = UI.get(mod.id) || { tab: mine(mod) ? 'mine' : 'lab' };
  if (ui.tab === 'sol' && !api.staff) ui.tab = 'lab';
  UI.set(mod.id, ui);
  const title = mod.title || 'Lab';
  const rec = mine(mod);
  el.innerHTML = `<div class="lab-top"><div><h2 style="margin:0">${esc(title)}</h2>${mod.about ? `<p class="muted" style="margin:4px 0 0">${esc(mod.about)}</p>` : ''}</div>
    <div class="seg" role="tablist"><button role="tab" aria-pressed="${ui.tab === 'lab'}" data-lt="lab">Lab</button><button role="tab" aria-pressed="${ui.tab === 'mine'}" data-lt="mine">My copy</button>${api.staff ? `<button role="tab" aria-pressed="${ui.tab === 'sol'}" data-lt="sol">Solution</button><button data-lt="subs">Submissions</button>` : ''}</div></div>
    <div id="labBody"></div>`;
  $$('[data-lt]', el).forEach(b => b.onclick = () => { if (b.dataset.lt === 'subs') { location.hash = 'grading'; return; } ui.tab = b.dataset.lt; render(mod, el, api); });
  MyDrive.prepare();
  libs().catch(() => {});
  const body = $('#labBody', el);
  if (ui.tab === 'lab') return showLab(mod, body, api, rec);
  if (ui.tab === 'sol') return showSolution(mod, body, api);
  return showMine(mod, body, api, rec);
}

async function showLab(mod, body, api, rec) {
  if (!mod.file) {
    body.innerHTML = `<div class="qbox"><h3>No notebook yet</h3>${api.staff
      ? `<p>Link the Lab’s Colab notebook from the course Drive folder.</p><div class="row"><button class="pri" id="labSet">Link the notebook</button></div>`
      : '<p>Your facilitators haven’t added this Lab’s notebook yet.</p>'}</div>`;
    const b = $('#labSet', body); if (b) b.onclick = () => settingsDialog(mod, api);
    return;
  }
  body.innerHTML = '<p class="muted">Loading the Lab…</p>';
  try {
    const [nb] = await Promise.all([reference(mod), libs().catch(() => {})]);
    body.innerHTML = `<div class="lab-note">This is the Lab as the course wrote it, and it stays as it is. ${rec ? 'Your own copy, where you edit and run the code, is under <b>My copy</b>.' : 'To edit and run the code, make your own copy (or just click a code cell). It runs in your browser and is kept in your Google Drive.'}</div>
      <div class="row" style="margin-bottom:12px">${rec ? `<button class="pri" id="labGo">Go to my copy</button>` : `<button class="pri" id="labMake">Make my copy</button>`}${api.staff ? `<button id="labSet">Change the notebook</button>` : ''}</div>${nbView(nb)}`;
    maths(body);
    $$('.lab-nb .lab-cell.code', body).forEach((w, k) => {
      w.title = 'Click to edit this cell in your copy'; w.style.cursor = 'text';
      const idx = nb.cells.indexOf(nb.cells.filter(c => c.cell_type === 'code')[k]);
      w.onclick = () => { if (mine(mod)) { UI.get(mod.id).tab = 'mine'; UI.get(mod.id).focus = idx; api.render(); } else makeCopy(mod, api, nb, idx); };
    });
    const go = $('#labGo', body); if (go) go.onclick = () => { UI.get(mod.id).tab = 'mine'; api.render(); };
    const mk = $('#labMake', body); if (mk) mk.onclick = () => makeCopy(mod, api, nb);
    const st = $('#labSet', body); if (st) st.onclick = () => settingsDialog(mod, api);
  } catch (e) {
    body.innerHTML = `<div class="qbox"><h3>The Lab couldn’t be opened</h3><p>${esc(driveErr(e))}</p>${api.staff ? '<div class="row"><button id="labSet">Change the notebook</button></div>' : ''}</div>`;
    const st = $('#labSet', body); if (st) st.onclick = () => settingsDialog(mod, api);
  }
}

async function showSolution(mod, body, api) {
  const sol = solOf(mod);
  if (!sol) {
    body.innerHTML = `<div class="qbox"><h3>No solution yet</h3><p>Put the worked notebook in a Drive folder named <b>Staff Only</b> inside the course folder, then link it here. Only facilitators and the Course Lead see this tab, and the site won’t open anything in a Staff Only folder for participants.</p><div class="row"><button class="pri" id="labSet">Link the solution</button></div></div>`;
    $('#labSet', body).onclick = () => settingsDialog(mod, api);
    return;
  }
  body.innerHTML = '<p class="muted">Loading the solution…</p>';
  try {
    const [nb] = await Promise.all([notebookAt(sol.file), libs().catch(() => {})]);
    body.innerHTML = `<div class="lab-note"><b>Staff only.</b> Participants don’t see this tab, and the file is in a Staff Only Drive folder that the site won’t open for them.${sol.name ? ` File: ${esc(sol.name)}.` : ''}</div>
      <div class="row" style="margin-bottom:12px"><button id="labSolColab">Open in Colab</button><button id="labSet">Change the solution</button></div>${nbView(nb)}`;
    maths(body);
    $('#labSolColab', body).onclick = () => window.open('https://colab.research.google.com/drive/' + encodeURIComponent(sol.file), '_blank', 'noopener');
  } catch (e) {
    body.innerHTML = `<div class="qbox"><h3>The solution couldn’t be opened</h3><p>${esc(driveErr(e))}</p><div class="row"><button id="labSet">Change the solution</button></div></div>`;
  }
  const st = $('#labSet', body); if (st) st.onclick = () => settingsDialog(mod, api);
}

function makeCopy(mod, api, nb, focus) {
  const rec = { nb: clone(nb), from: mod.file, made: Date.now(), drive: null };
  keep(mod, rec, true);
  const ui = UI.get(mod.id);
  ui.tab = 'mine'; ui.focus = focus;
  ui.flash = 'This is your copy: click into any code cell to change it, and Shift+Enter to run it.';
  // Ask for Drive from this click (Google's window needs it), but don't wait for it to start editing.
  const auth = MyDrive.auth();
  api.render();
  auth.then(async () => {
    const f = await MyDrive.create(driveName(mod, api), forDrive(rec.nb));
    const cur = mine(mod) || rec;
    cur.drive = { id: f.id, saved: Date.now(), mod: f.modifiedTime };
    keep(mod, cur, true);
    const note = document.getElementById('labDriveNote');
    if (note) note.innerHTML = `<div class="lab-note" role="status">Saved to your Google Drive in the folder “${esc(MY_FOLDER)}”. <a href="${colabUrl(f.id)}" target="_blank" rel="noopener">Open in Colab ↗</a></div>`;
    const b = document.getElementById('labDrive'); if (b) b.textContent = 'Saved in Drive ✓';
  }).catch(e => {
    const note = document.getElementById('labDriveNote');
    if (note) note.innerHTML = `<div class="lab-note" role="status">Your copy isn’t in your Google Drive yet (${esc(e.message)}). Use “Save to my Drive” when you’re ready.</div>`;
  });
}
const driveName = (mod, api) => `${mod.title || 'Lab'} – ${(cloud() && cloud().course && cloud().course.title) || 'Course'}.ipynb`;

// ---------------------------------------------------------------- my copy (editor)
async function showMine(mod, body, api, rec) {
  if (!rec) {
    body.innerHTML = `<div class="qbox"><h3>You don’t have a copy yet</h3><p>Open <b>Lab</b> and choose <b>Make my copy</b>. Your copy runs in your browser and is kept in your Google Drive as a Colab notebook.</p><div class="row"><button class="pri" id="labToLab">Open the Lab</button></div></div>`;
    $('#labToLab', body).onclick = () => { UI.get(mod.id).tab = 'lab'; api.render(); };
    return;
  }
  await libs().catch(() => {});
  const ui = UI.get(mod.id);
  const nb = rec.nb;
  let dirtyDrive = !rec.drive || (rec.edited || 0) > (rec.drive.saved || 0);
  const sub = mySub(mod);
  body.innerHTML = `${ui.flash ? `<div class="lab-note" role="status">${esc(ui.flash)}</div>` : ''}<div id="labDriveNote"></div>
  <div class="lab-bar" role="toolbar" aria-label="Notebook">
    <button class="pri" id="labRunAll">▶ Run all</button><button id="labStop">Restart Python</button>
    <button id="labDrive"></button>${rec.drive ? `<a href="${colabUrl(rec.drive.id)}" target="_blank" rel="noopener"><button tabindex="-1">Open in Colab ↗</button></a>` : ''}
    <button id="labSubmit">${sub ? 'Submit again' : 'Submit'}</button><button id="labMore" aria-haspopup="dialog">More…</button>
    <span class="lab-py ${pyClass()}" id="labPy" aria-live="polite">${esc(pyLabel())}</span></div>
  <div class="lab-nb lab-edit" id="labCells"></div><div id="labSubBox" class="lab-sub"></div>`;
  ui.flash = '';
  const cellsEl = $('#labCells', body);
  Py.onstate = () => { const p = $('#labPy'); if (p) { p.textContent = pyLabel(); p.className = 'lab-py ' + pyClass(); } };

  const touched = () => { keep(mod, rec); dirtyDrive = true; driveBtn(); autoDrive(); };
  const driveBtn = () => {
    const b = $('#labDrive', body); if (!b) return;
    b.textContent = !rec.drive ? 'Save to my Drive' : dirtyDrive ? 'Save to my Drive' : 'Saved in Drive ✓';
    b.title = rec.drive && rec.drive.saved ? 'Last saved to Drive ' + ago(rec.drive.saved) : '';
  };
  let driveT = 0;
  const autoDrive = () => { clearTimeout(driveT); if (rec.drive && MyDrive.ok()) driveT = setTimeout(() => toDrive(false), 6000); };
  async function toDrive(click) {
    const b = $('#labDrive', body);
    try {
      if (click) await MyDrive.auth(); else if (!MyDrive.ok()) return;
      if (b) b.textContent = 'Saving…';
      const out = forDrive(nb);
      let f;
      if (rec.drive) {
        try { f = await MyDrive.update(rec.drive.id, out); } catch (e) { if (e.status === 404) f = null; else throw e; }
      }
      if (!f) f = await MyDrive.create(driveName(mod, api), out);
      const wasNew = !rec.drive || rec.drive.id !== f.id;
      rec.drive = { id: f.id, saved: Date.now(), mod: f.modifiedTime };
      dirtyDrive = false; keep(mod, rec, true);
      if (wasNew) { ui.flash = 'Saved to your Google Drive in the folder “' + MY_FOLDER + '”.'; api.render(); return; }
      driveBtn();
    } catch (e) {
      driveBtn();
      if (click) api.modal(`<h2>Not saved to Drive</h2><p>${esc(e.message)}</p><p class="muted">Your copy is still saved with your course work.</p><div class="row"><button class="pri" data-x>Close</button></div>`);
    }
  }
  driveBtn();
  $('#labDrive', body).onclick = () => toDrive(true);

  // Was the Drive copy changed elsewhere (for example in Colab)?
  if (rec.drive && MyDrive.ok()) MyDrive.meta(rec.drive.id).then(m => {
    if (m.trashed) { $('#labDriveNote', body).innerHTML = `<div class="lab-note">Your Drive copy is in the Drive trash. “Save to my Drive” makes a new one.</div>`; rec.drive = null; keep(mod, rec, true); dirtyDrive = true; driveBtn(); return; }
    if (rec.drive.mod && m.modifiedTime && new Date(m.modifiedTime) - new Date(rec.drive.mod) > 5000) {
      $('#labDriveNote', body).innerHTML = `<div class="lab-note">Your Drive copy was changed ${esc(ago(m.modifiedTime))}, perhaps in Colab. <button id="labPull">Use the Drive version here</button></div>`;
      $('#labPull', body).onclick = () => pull(mod, rec, api);
    }
  }).catch(() => {});

  // --- cells
  const runCell = async (i, wrap) => {
    const c = nb.cells[i];
    if (!c || c.cell_type !== 'code') return true;
    const outEl = $('.lab-outs', wrap), gut = $('.lab-gut', wrap);
    const hl = $('.lab-hl', wrap), mark = () => { if (hl) hl.innerHTML = numbered(c.source, errLine(c)); };
    c.outputs = []; outEl.innerHTML = ''; mark(); gut.textContent = '[*]'; wrap.classList.add('lab-run');
    const r = await Py.run(c.source, o => {
      const last = c.outputs[c.outputs.length - 1];
      if (o.output_type === 'stream' && last && last.output_type === 'stream' && last.name === o.name) last.text += o.text;
      else c.outputs.push(o);
      outEl.innerHTML = outsHtml(c); maths(outEl);
    }).catch(e => ({ ok: false, fail: e }));
    wrap.classList.remove('lab-run');
    if (r.fail) { gut.textContent = '[ ]'; c.outputs.push({ output_type: 'error', ename: 'Python', evalue: r.fail.message, traceback: ['Python didn’t start: ' + r.fail.message] }); outEl.innerHTML = outsHtml(c); touched(); return false; }
    mark();
    c.execution_count = r.stopped ? null : (rec.count = (rec.count || 0) + 1);
    gut.textContent = `[${c.execution_count ?? ' '}]`;
    touched();
    return r.ok;
  };
  const autosize = t => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 2 + 'px'; };
  const draw = focusIdx => {
    cellsEl.innerHTML = nb.cells.map((c, i) => cellEdit(c, i, nb.cells.length)).join('') + addRow(nb.cells.length);
    maths(cellsEl);
    const fit = () => $$('textarea.lab-ed', cellsEl).forEach(autosize);
    fit(); requestAnimationFrame(fit);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);
    if (!cellsEl._ro && window.ResizeObserver) { let w0 = 0; cellsEl._ro = new ResizeObserver(es => { const w = Math.round(es[0].contentRect.width); if (w && w !== w0) { w0 = w; fit(); } }); cellsEl._ro.observe(cellsEl); }
    bindCells();
    if (focusIdx != null) { const w = cellsEl.children[focusIdx * 2 + 1]; const t = w && $('textarea', w); if (t) t.focus(); else if (w) { const e = $('[data-c="edit"]', w); if (e) e.click(); } }
  };
  const addRow = i => `<div class="lab-add" data-at="${i}"><button data-add="code">+ Code</button><button data-add="markdown">+ Text</button></div>`;
  function cellEdit(c, i, n) {
    const ctl = `<div class="lab-ctl">${c.cell_type === 'code' ? `<button data-c="run" title="Shift+Enter">▶ Run</button>` : c.editing ? `<button data-c="done" title="Shift+Enter">Done</button>` : `<button data-c="edit">Edit</button>`}
      <button data-c="up" ${i ? '' : 'disabled'} aria-label="Move cell up">↑</button><button data-c="down" ${i < n - 1 ? '' : 'disabled'} aria-label="Move cell down">↓</button>
      <button data-c="type">${c.cell_type === 'code' ? 'Make text' : 'Make code'}</button>${c.cell_type === 'code' && (c.outputs || []).length ? '<button data-c="clear">Clear output</button>' : ''}<button data-c="del" aria-label="Delete cell">Delete</button></div>`;
    const inner = c.cell_type === 'code'
      ? `<div class="lab-edw"><pre class="lab-hl" aria-hidden="true">${numbered(c.source, errLine(c))}</pre><textarea class="lab-ed" spellcheck="false" autocapitalize="off" aria-label="Code cell ${i + 1}">${esc(c.source)}</textarea></div><div class="lab-outs">${outsHtml(c)}</div>`
      : c.editing ? `<textarea class="lab-ed" spellcheck="true" aria-label="Text cell ${i + 1} (Markdown)">${esc(c.source)}</textarea>`
        : `<div class="lab-md ${c.source.trim() ? '' : 'empty'}">${c.source.trim() ? mdHtml(c.source, c) : 'Empty text cell. Double-click to write.'}</div>`;
    return `${i ? addRow(i) : addRow(0)}<div class="lab-cell ${c.cell_type === 'code' ? 'code' : 'md'}" data-i="${i}"><div class="lab-gut">${c.cell_type === 'code' ? `[${c.execution_count ?? ' '}]` : ''}</div><div class="lab-body">${inner}${ctl}</div></div>`;
  }
  function bindCells() {
    $$('.lab-add [data-add]', cellsEl).forEach(b => b.onclick = () => { const at = +b.parentNode.dataset.at; const c = blankCell(b.dataset.add); if (c.cell_type === 'markdown') c.editing = true; nb.cells.splice(at, 0, c); touched(); draw(at); });
    $$('.lab-cell', cellsEl).forEach(w => {
      const i = +w.dataset.i, c = nb.cells[i];
      const ta = $('textarea', w);
      if (ta) {
        const hl = $('.lab-hl', w);
        ta.oninput = () => { c.source = ta.value; if (hl) hl.innerHTML = numbered(ta.value, errLine(c)); autosize(ta); touched(); };
        ta.onkeydown = async e => {
          if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); ta.setRangeText('    ', ta.selectionStart, ta.selectionEnd, 'end'); ta.oninput(); return; }
          if (e.key === 'Escape') { ta.blur(); return; }
          if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (c.cell_type === 'code') {
              await runCell(i, w);
              if (e.shiftKey) { if (i === nb.cells.length - 1) { nb.cells.push(blankCell('code')); touched(); draw(i + 1); } else focusCell(i + 1); }
            } else { c.editing = false; touched(); draw(); if (e.shiftKey) focusCell(i + 1); }
          }
        };
      }
      const md = $('.lab-md', w); if (md) md.ondblclick = () => { c.editing = true; draw(i); };
      $$('[data-c]', w).forEach(b => b.onclick = async () => {
        const a = b.dataset.c;
        if (a === 'run') return runCell(i, w);
        if (a === 'edit') { c.editing = true; return draw(i); }
        if (a === 'done') { c.editing = false; touched(); return draw(); }
        if (a === 'up' || a === 'down') { const j = a === 'up' ? i - 1 : i + 1; [nb.cells[i], nb.cells[j]] = [nb.cells[j], nb.cells[i]]; touched(); return draw(j); }
        if (a === 'type') { const n = blankCell(c.cell_type === 'code' ? 'markdown' : 'code'); n.source = c.source; n.editing = n.cell_type === 'markdown'; nb.cells[i] = n; touched(); return draw(i); }
        if (a === 'clear') { c.outputs = []; c.execution_count = null; touched(); return draw(); }
        if (a === 'del') { const gone = nb.cells.splice(i, 1)[0]; touched(); draw(); undoNote(gone, i); }
      });
    });
  }
  const focusCell = i => { const w = cellsEl.querySelector(`.lab-cell[data-i="${i}"]`); if (!w) return; const t = $('textarea', w); if (t) t.focus(); else w.scrollIntoView({ block: 'nearest' }); };
  const undoNote = (gone, i) => {
    const n = $('#labDriveNote', body);
    n.innerHTML = `<div class="lab-note" role="status">Cell deleted. <button id="labUndo">Undo</button></div>`;
    $('#labUndo', body).onclick = () => { nb.cells.splice(i, 0, gone); touched(); n.innerHTML = ''; draw(i); };
  };
  draw();
  if (ui.focus != null) { const f = ui.focus; ui.focus = null; setTimeout(() => { const w = cellsEl.querySelector(`.lab-cell[data-i="${f}"]`); if (w) { w.scrollIntoView({ block: 'center' }); const t = $('textarea', w); if (t) t.focus(); } }, 0); }

  // --- toolbar
  $('#labRunAll', body).onclick = async () => {
    const b = $('#labRunAll', body); b.disabled = true;
    for (let i = 0; i < nb.cells.length; i++) {
      if (nb.cells[i].cell_type !== 'code') continue;
      const w = cellsEl.querySelector(`.lab-cell[data-i="${i}"]`);
      w.scrollIntoView({ block: 'nearest' });
      const ok = await runCell(i, w);
      if (!ok) break;
    }
    b.disabled = false;
  };
  $('#labStop', body).onclick = () => {
    Py.stop();
    for (const c of nb.cells) if (c.cell_type === 'code' && c.execution_count == null) c.execution_count = null;
    rec.count = 0; keep(mod, rec);
    const n = $('#labDriveNote', body); n.innerHTML = `<div class="lab-note" role="status">Python was restarted. Variables are gone; run the cells again from the top.</div>`;
    draw();
  };
  $('#labSubmit', body).onclick = () => submitDialog(mod, api, rec, () => toDrive(false));
  $('#labMore', body).onclick = () => {
    api.modal(`<h2>${esc(mod.title || 'Lab')}: more</h2><div style="display:grid;gap:8px">
      <button id="lmDl">Download as .ipynb</button>
      ${rec.drive ? '<button id="lmPull">Use the version in my Google Drive (for example after editing in Colab)</button>' : ''}
      <button id="lmClear">Clear all outputs</button>
      <button id="lmReset">Start over from the Lab</button></div><div class="row" style="margin-top:12px"><button data-x>Close</button></div>`);
    $('#lmDl').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(forDrive(nb), null, 1)], { type: 'application/x-ipynb+json' })); a.download = driveName(mod, api); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); api.closeM(); };
    const lp = $('#lmPull'); if (lp) lp.onclick = () => { api.closeM(); pull(mod, rec, api); };
    $('#lmClear').onclick = () => { for (const c of nb.cells) if (c.cell_type === 'code') { c.outputs = []; c.execution_count = null; } touched(); api.closeM(); draw(); };
    $('#lmReset').onclick = () => {
      api.modal(`<h2>Start over from the Lab?</h2><p>Your copy here goes back to the course’s Lab, without your changes. ${rec.drive ? 'Your Google Drive copy keeps your current version until this one is saved over it.' : ''}</p><div class="row"><button class="pri" id="lmResetOk">Start over</button><button data-x>Cancel</button></div>`);
      $('#lmResetOk').onclick = async () => {
        try { const ref = await reference(mod); rec.nb = clone(ref); rec.count = 0; rec.from = mod.file; keep(mod, rec, true); api.closeM(); UI.get(mod.id).flash = 'Your copy now matches the Lab again.'; api.render(); }
        catch (e) { api.modal(`<h2>Couldn’t start over</h2><p>${esc(driveErr(e))}</p><div class="row"><button data-x>Close</button></div>`); }
      };
    };
  };

  // --- submission status and feedback
  const box = $('#labSubBox', body);
  const showSub = s => {
    if (!s) { box.innerHTML = ''; return; }
    const cms = Array.isArray(s.comments) ? s.comments : [];
    box.innerHTML = `<div class="qbox"><h3 style="margin:0">Your submission</h3><p style="margin:0">${s.status === 'returned' ? 'Returned with feedback' : 'Submitted, waiting for a facilitator'} · sent ${esc(ago(s.submitted_at))}</p>
      ${s.points != null ? `<p style="margin:0"><b>${esc(s.points)}${s.max_points != null ? ' / ' + esc(s.max_points) : ''} points</b> ${api.itag(s.graded_by || '')}</p>` : ''}
      ${cms.map(c => `<div class="lab-cm">${api.itag(c.by)} <span class="muted">${esc(ago(c.at))}</span><div>${esc(c.text)}</div></div>`).join('')}
      <p class="muted" style="margin:0">You can keep working and submit again; the newest submission replaces the last.</p></div>`;
  };
  showSub(sub);
  loadSubs().then(() => { const s = mySub(mod); showSub(s); const b = $('#labSubmit', body); if (b && s) b.textContent = 'Submit again'; }).catch(() => {});
}

async function pull(mod, rec, api) {
  try {
    await MyDrive.auth();
    const nb = await MyDrive.get(rec.drive.id);
    const m = await MyDrive.meta(rec.drive.id);
    rec.nb = nb; rec.drive = { ...rec.drive, saved: Date.now(), mod: m.modifiedTime }; keep(mod, rec, true);
    UI.get(mod.id).flash = 'Loaded your Google Drive version.'; api.render();
  } catch (e) {
    api.modal(`<h2>Couldn’t load from Drive</h2><p>${esc(e.message)}</p><div class="row"><button data-x>Close</button></div>`);
  }
}

function submitDialog(mod, api, rec, saveDrive) {
  if (!gapi() || !cloud()) {
    api.modal(`<h2>Submitting needs the course site</h2><p>Sign in to the course site to submit your Lab.</p><div class="row"><button data-x>Close</button></div>`);
    return;
  }
  const ran = rec.nb.cells.filter(c => c.cell_type === 'code' && c.execution_count != null).length;
  const code = rec.nb.cells.filter(c => c.cell_type === 'code').length;
  api.modal(`<h2>Submit your Lab?</h2><p>A copy of your notebook as it is now goes to the course’s <b>Submissions</b> folder in Google Drive, and to your facilitators for grading. You can keep working and submit again; the newest submission replaces the last.</p>
    ${code && ran < code ? `<p class="muted">${code - ran} of ${code} code cells haven’t been run in this session, so their results may be missing. “Run all” first if you want them included.</p>` : ''}
    <div class="row"><button class="pri" id="labSubOk">Submit</button><button data-x>Cancel</button><span class="muted" id="labSubMsg" aria-live="polite"></span></div>`);
  $('#labSubOk').onclick = async () => {
    const b = $('#labSubOk'); b.disabled = true; $('#labSubMsg').textContent = 'Sending…';
    try {
      saveDrive();
      const r = await gapi().call('lab_submit', { module: mod.id, week: api.weekKey, title: mod.title || 'Lab', notebook: forDrive(rec.nb) });
      rec.submitted = r.submitted_at; keep(mod, rec, true);
      await loadSubs(true).catch(() => {});
      api.closeM(); UI.get(mod.id).flash = 'Submitted. Your facilitators can see it now, and a copy is in the course’s Submissions folder.'; api.render(); api.tabs();
    } catch (e) {
      b.disabled = false;
      $('#labSubMsg').textContent = e.code === 'no_drive_folder' ? 'The course has no Drive folder set yet. Ask the Course Lead.' : driveErr(e);
    }
  };
}

// ---------------------------------------------------------------- staff: settings
const driveId = v => { const s = String(v || '').trim(); const m = s.match(/\/(?:d|drive|folders)\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/); return m ? m[1] : /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : ''; };
function settingsForm(mod) {
  return `<label style="display:block;margin-bottom:10px">Colab notebook in the course Drive (link or ID)<input name="file" style="width:100%" value="${esc(mod.file ? 'https://colab.research.google.com/drive/' + mod.file : '')}" placeholder="https://colab.research.google.com/drive/…"></label>
  <label style="display:block;margin-bottom:10px">One line about this Lab (shown on the week’s Overview)<input name="about" style="width:100%" value="${esc(mod.about || '')}"></label>
  <label style="display:block;margin-bottom:10px">Solution notebook, staff only (link or ID; optional)<input name="sol" style="width:100%" value="${esc((solOf(mod) || {}).file ? 'https://colab.research.google.com/drive/' + solOf(mod).file : '')}" placeholder="In a Drive folder named “Staff Only”"></label>
  <label style="display:block">Points for grading <input name="points" type="number" min="0" step="0.5" style="width:7em" value="${esc(mod.points ?? 10)}"></label>
  <p class="muted">The notebook must be inside the course’s Drive folders. In Colab, use File → Locate in Drive to find it, or copy the link from the address bar.</p>`;
}
async function readSettings(mod, form) {
  const raw = form.file.value.trim();
  const id = driveId(raw);
  if (raw && !id) throw new Error('That doesn’t look like a Drive or Colab link.');
  if (id && id !== mod.file && gapi()) {
    let m;
    try { m = await gapi().call('meta', { id }); } catch (e) { throw new Error(driveErr(e)); }
    if (m.mimeType !== COLAB && !/\.ipynb$/i.test(m.name || '')) throw new Error(`“${m.name}” isn’t a Colab or .ipynb notebook.`);
    mod.fileName = m.name;
    REF.delete(id);
  }
  // The solution's id is staff data: it's kept apart from the module (which participants can read).
  const sraw = form.sol ? form.sol.value.trim() : '', sid = driveId(sraw), cur = solOf(mod);
  if (sraw && !sid) throw new Error('The solution link doesn’t look like a Drive or Colab link.');
  if (sid && sid === id) throw new Error('The solution must be a different file from the Lab notebook.');
  let solNext = sid ? cur && cur.file === sid ? cur : { file: sid } : null;
  if (sid && (!cur || cur.file !== sid) && gapi()) {
    let m;
    try { m = await gapi().call('meta', { id: sid }); } catch (e) { throw new Error('Solution: ' + driveErr(e)); }
    if (m.mimeType !== COLAB && !/\.ipynb$/i.test(m.name || '')) throw new Error(`Solution: “${m.name}” isn’t a Colab or .ipynb notebook.`);
    if (m.staffOnly === false) throw new Error(`Move “${m.name}” into a Drive folder named “Staff Only” first, so participants can’t open it.`);
    solNext = { file: sid, name: m.name };
    REF.delete(sid);
  }
  if (form.sol && (solNext ? JSON.stringify(solNext) : null) !== (cur ? JSON.stringify(cur) : null)) setSol(mod, solNext);
  mod.file = id || undefined;
  mod.about = form.about.value.trim() || undefined;
  const p = parseFloat(form.points.value);
  mod.points = isFinite(p) && p >= 0 ? p : 10;
}
function settingsDialog(mod, api) {
  api.modal(`<h2>${esc(mod.title || 'Lab')} settings</h2><form id="labSetF">${settingsForm(mod)}</form><div class="row" style="margin-top:12px"><button class="pri" id="labSetOk">Save</button><button data-x>Cancel</button><span class="muted" id="labSetMsg" aria-live="polite"></span></div>`);
  $('#labSetOk').onclick = async () => {
    const x = { ...mod };
    $('#labSetMsg').textContent = 'Checking…';
    try { await readSettings(x, $('#labSetF')); } catch (e) { $('#labSetMsg').textContent = e.message; return; }
    api.saveMod(x); api.closeM(); api.render();
  };
}

// ---------------------------------------------------------------- staff: grading
function viewer(title, nb, extra) {
  const ov = document.createElement('div'); ov.className = 'lab-ov'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-label', title);
  ov.innerHTML = `<div class="lab-ovh"><h2 style="margin:0">${esc(title)}</h2><div class="row">${extra || ''}<button class="pri" id="labOvX">Close</button></div></div>${nbView(nb)}`;
  document.body.appendChild(ov); maths(ov);
  if (app() && app().forceTheme) app().forceTheme('dark');
  const close = () => { ov.remove(); removeEventListener('keydown', k); if (app() && app().forceTheme) app().forceTheme(null); };
  const k = e => { if (e.key === 'Escape') close(); };
  addEventListener('keydown', k);
  $('#labOvX', ov).onclick = close; $('#labOvX', ov).focus();
}
async function grading(el, api) {
  styles();
  el.innerHTML = '<h2>Lab submissions</h2><p class="muted">Loading…</p>';
  if (!cloud() || !cloud().sb) { el.innerHTML = '<h2>Lab submissions</h2><p class="muted">Lab submissions appear here on the course site.</p>'; return; }
  let rows;
  try { rows = await loadSubs(true); } catch (e) { el.innerHTML = `<h2>Lab submissions</h2><p class="muted">Couldn’t load them: ${esc(e.message)}</p>`; return; }
  api.tabs();
  const mods = new Map();
  const A = app();
  if (A) A.SD.forEach((d, i) => A.modsOf(i).forEach(m => { if (m.type === 'lab') mods.set(m.id, { m, week: i }); }));
  const me = api.me;
  el.innerHTML = `<h2>Lab submissions</h2><p class="muted" style="margin-top:0">Each submission is also in the course Drive under Submissions. Give points and comments, then return it to the participant. You are grading as ${api.itag(me)}.</p>` +
    (rows.length ? rows.map((r, k) => {
      const info = mods.get(r.module_id), max = r.max_points ?? (info && info.m.points) ?? 10;
      const cms = Array.isArray(r.comments) ? r.comments : [];
      return `<div class="qbox" style="margin-bottom:14px" data-k="${k}"><div class="row" style="justify-content:space-between"><div><b>${esc(r.user_name || 'Participant')}</b> · ${esc(r.lab_title)}${info ? ` <span class="muted">· Session ${info.week + 1}</span>` : ''}</div><span class="muted">${r.status === 'returned' ? 'Returned' : 'Waiting for grading'} · sent ${esc(ago(r.submitted_at))}</span></div>
      <div class="row"><button data-g="view">View notebook</button>${r.drive_file_id ? `<a href="${colabUrl(r.drive_file_id)}" target="_blank" rel="noopener"><button tabindex="-1">Open in Colab ↗</button></a>` : ''}</div>
      <div class="lab-grade">${r.points != null ? `<p style="margin:0 0 6px"><b>${esc(r.points)} / ${esc(max)} points</b> ${api.itag(r.graded_by || '')}</p>` : ''}
      ${cms.map(c => `<div class="lab-cm">${api.itag(c.by)} <span class="muted">${esc(ago(c.at))}</span> <button data-g="rmc" data-c="${esc(c.id)}" style="min-height:26px;padding:0 8px;font-size:12px">Remove</button><div>${esc(c.text)}</div></div>`).join('')}
      <div class="row" style="margin-top:8px"><label>Points <input type="number" min="0" step="0.5" data-g="pts" value="${esc(r.points ?? '')}" style="width:6em"> / ${esc(max)}</label></div>
      <textarea data-g="cm" placeholder="${cms.length ? 'Add another comment' : 'Comment for the participant'}" style="min-height:70px"></textarea>
      <div class="row"><button class="pri" data-g="ret">${r.status === 'returned' ? 'Save' : 'Return with grade'}</button><span class="muted" data-g="msg" aria-live="polite"></span></div></div></div>`;
    }).join('') : '<p class="muted">No Labs submitted yet.</p>');
  $$('[data-k]', el).forEach(box => {
    const r = rows[+box.dataset.k], info = mods.get(r.module_id), max = r.max_points ?? (info && info.m.points) ?? 10;
    const msg = $('[data-g="msg"]', box);
    $('[data-g="view"]', box).onclick = async () => {
      try { viewer(`${r.user_name} · ${r.lab_title}`, await subNotebook(r), r.drive_file_id ? `<a href="${colabUrl(r.drive_file_id)}" target="_blank" rel="noopener"><button tabindex="-1">Open in Colab ↗</button></a>` : ''); }
      catch (e) { msg.textContent = 'Couldn’t open it: ' + e.message; }
    };
    const upd = async patch => {
      const { error } = await cloud().sb.from('lab_submissions').update(patch).eq('course_id', cloud().course.id).eq('module_id', r.module_id).eq('user_id', r.user_id);
      if (error) throw error;
    };
    $$('[data-g="rmc"]', box).forEach(b => b.onclick = async () => {
      try { await upd({ comments: (r.comments || []).filter(c => c.id !== b.dataset.c) }); grading(el, api); } catch (e) { msg.textContent = e.message; }
    });
    $('[data-g="ret"]', box).onclick = async () => {
      const ptsRaw = $('[data-g="pts"]', box).value.trim(), text = $('[data-g="cm"]', box).value.trim();
      const pts = ptsRaw === '' ? null : Number(ptsRaw);
      if (pts != null && !(pts >= 0)) { msg.textContent = 'Points must be a number.'; return; }
      const patch = { status: 'returned', max_points: max };
      if (pts !== r.points) { patch.points = pts; patch.graded_by = me; }
      if (text) patch.comments = [...(r.comments || []), { id: Math.random().toString(36).slice(2, 10), by: me, text, at: new Date().toISOString() }];
      if (pts == null && !text && r.status === 'returned') { msg.textContent = 'Add points or a comment first.'; return; }
      msg.textContent = 'Saving…';
      try { await upd(patch); grading(el, api); } catch (e) { msg.textContent = 'Not saved: ' + e.message; }
    };
  });
}

// ---------------------------------------------------------------- register
window.pupModules.register('lab', {
  name: 'Lab',
  theme: 'dark',   // Lab pages are always dark; the theme buttons come back on other pages
  about: 'A Jupyter notebook from the course Drive (a Colab). Participants read it, run and edit their own copy in the browser, keep it in their Google Drive and submit it for grading.',
  // The sample Lab (a copy of a descriptive-statistics problem set) in the course Drive folder.
  seed: { courses: ['political-economy-101'], week: 'last', with: { file: '16k2mps48XdXxfNB7MOOytW30QWMM2kJM', points: 10 } },
  overview(mod) {
    const s = mySub(mod), rec = mine(mod);
    const base = mod.about || 'Jupyter notebook: read the Lab, then run and edit your own copy in the browser';
    return base + (s ? (s.status === 'returned' ? ` · returned${s.points != null ? ` (${s.points}/${s.max_points ?? mod.points ?? 10})` : ''}` : ' · submitted') : rec ? ' · copy started' : '');
  },
  settings: settingsForm,
  readSettings,
  render,
  pending() { const c = cloud(); if (!c || !c.me || !(c.me.role === 'facilitator' || c.me.role === 'lead')) return 0; return (SUBS || []).filter(r => r.status === 'submitted').length; },
  grading,
});
// Load the submission list once, so the Grading tab count and Overview lines are right.
setTimeout(() => loadSubs().then(() => { try { app() && app().tabs && app().tabs(); } catch (e) { /* app not ready */ } }).catch(() => {}), 1500);
})();
