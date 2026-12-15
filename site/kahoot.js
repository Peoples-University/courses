// Kahoot module for the weekly pages.
//
// Lets participants play kahoots without leaving the course tab:
//   - Live in class: join a game by its PIN. kahoot.it runs inside the page.
//   - Assigned kahoots: facilitators add challenge links (self-paced
//     assignments) or public kahoot links, with an optional due date.
//     Participants play them in the page and mark them done.
//
// Kahoot itself keeps the scores: facilitators see results in their Kahoot
// reports. Kahoot has no public API for results, so this module records only
// what the participant marks here (done, and an optional score they note).
//
// Registered with the shared module system in modules.js.
(() => {
'use strict';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9);

// ---------------------------------------------------------------- links
// Accepts a game PIN, a kahoot.it link (challenge, join), a create.kahoot.it
// link to a public or unlisted kahoot, or Kahoot's embed code.
function parseKahoot(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  const src = s.match(/<iframe[^>]*\ssrc=["']([^"']+)["']/i);
  if (src) s = src[1];
  const digits = s.replace(/\s+/g, '');
  if (/^\d{5,10}$/.test(digits)) return { kind: 'pin', pin: digits, url: pinUrl(digits) };
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch (e) { return null; }
  const host = u.hostname.toLowerCase();
  if (!/(^|\.)kahoot\.(it|com)$/.test(host)) return null;
  u.protocol = 'https:';
  if (host === 'embed.kahoot.it') return { kind: 'preview', url: u.href };
  if (host === 'kahoot.it' || host === 'www.kahoot.it') {
    if (/^\/challenge/i.test(u.pathname)) return { kind: 'challenge', url: u.href };
    const pin = u.searchParams.get('pin');
    if (pin) return { kind: 'pin', pin, url: pinUrl(pin) };
    return { kind: 'link', url: u.href };
  }
  // create.kahoot.it/details/<slug>/<uuid>, /share/<slug>/<uuid>, ?quizId=<uuid>
  const id = (u.pathname + ' ' + u.search).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (id) return { kind: 'preview', id: id[0], url: 'https://embed.kahoot.it/' + id[0], page: u.href };
  return { kind: 'link', url: u.href };
}
const pinUrl = pin => 'https://kahoot.it/?pin=' + encodeURIComponent(pin) + '&refer_method=link';
const fmtPin = p => String(p).replace(/^(\d{3})(\d+)$/, '$1 $2');
const KIND = { challenge: 'Self-paced challenge', preview: 'Kahoot preview', pin: 'Live game', link: 'Kahoot link' };

// ---------------------------------------------------------------- styles
function styles() {
  if (document.getElementById('kh-css')) return;
  const st = document.createElement('style');
  st.id = 'kh-css';
  st.textContent = `
.kh{display:flex;flex-direction:column;gap:16px}
.kh h2{margin:0}
.kh .kh-live{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}
.kh .kh-live label{display:grid;gap:4px;font-weight:600}
.kh .kh-pin{font:600 22px/1.2 inherit;letter-spacing:.08em;width:10ch;padding:6px 10px}
.kh .kh-now{border-left:5px solid var(--ok,#2a8a4a);padding:8px 12px;background:var(--card)}
.kh .kh-now b{font-size:20px;letter-spacing:.06em}
.kh .kh-list{display:grid;gap:10px}
.kh .kh-item{display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:center}
.kh .kh-item h3{margin:0;font-size:17px}
.kh .kh-item .kh-btns{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.kh .kh-done{color:var(--ok,#2a8a4a);font-weight:600}
.kh .kh-due{font-weight:600}
.kh .kh-late{color:var(--red)}
.kh .kh-player{scroll-margin-top:64px;border:1px solid var(--line);background:#2b1155;display:flex;flex-direction:column}
.kh .kh-bar{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:6px 8px;background:var(--card);border-bottom:1px solid var(--line);flex-wrap:wrap}
.kh .kh-frame{width:100%;height:min(78vh,760px);border:0;display:block;background:#46178f}
.kh .kh-player:fullscreen .kh-frame{height:calc(100vh - 48px)}
.kh .kh-staff{border-top:1px dashed var(--line);padding-top:10px}
.kh .kh-form{display:grid;gap:8px}
.kh .kh-form label{display:grid;gap:4px}
.kh .kh-err{color:var(--red);font-weight:600}
`;
  document.head.appendChild(st);
}

// ---------------------------------------------------------------- state
// mod.cfg (shared course data, staff edit): { live: {pin, at, by} | null, items: [...] }
// personal: { done: {itemId: time}, score: {itemId: text}, last: pin }
const cfgOf = mod => { mod.cfg = mod.cfg || {}; mod.cfg.items = mod.cfg.items || []; return mod.cfg; };
// Personal state lives in the week's own saved work (S, user_state in the
// database), so only the participant sees it.
function bag(mod) {
  const A = window.pupApp, S = A && A.S;
  if (!S) return null;
  S.kahoot = S.kahoot || {};
  return S.kahoot[mod.id] = S.kahoot[mod.id] || {};
}
function mine(mod) { return bag(mod) || {}; }
function saveMine(mod, api, m) {
  const A = window.pupApp; if (!A || !A.S) return;
  A.S.kahoot = A.S.kahoot || {}; A.S.kahoot[mod.id] = m; A.save();
}
const dueTxt = d => { if (!d) return ''; const t = new Date(d); return isNaN(t) ? d : t.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };

// ---------------------------------------------------------------- page
const OPEN = new Map();   // module id -> { url, title } now playing

function render(mod, el, api) {
  styles();
  const c = cfgOf(mod), m = mine(mod, api), staff = !!api.staff;
  m.done = m.done || {}; m.score = m.score || {};
  const playing = OPEN.get(mod.id);
  const items = c.items.filter(x => staff || !x.hidden);
  const live = c.live && c.live.pin ? c.live : null;

  el.innerHTML = `<div class="kh">
  <section class="qbox" aria-labelledby="kh-l-${mod.id}">
    <h2 id="kh-l-${mod.id}">Live in class</h2>
    ${live ? `<div class="kh-now">Live now · Game PIN <b>${esc(fmtPin(live.pin))}</b> <button class="pri" data-kh-join="${esc(live.pin)}">Join this game</button></div>` : ''}
    <p class="muted" style="margin:0">When your facilitator starts a kahoot, enter the game PIN shown on the screen. The game opens here, so you never leave the course.</p>
    <form class="kh-live" data-kh-pinform>
      <label>Game PIN <input class="kh-pin" inputmode="numeric" autocomplete="off" pattern="[0-9 ]{5,12}" placeholder="123 4567" value="${esc(m.last ? fmtPin(m.last) : '')}" aria-describedby="kh-pe-${mod.id}"></label>
      <button class="pri" type="submit">Join</button>
      <span class="kh-err" id="kh-pe-${mod.id}" role="alert"></span>
    </form>
    ${staff ? `<div class="kh-staff row">
      <span class="muted">Facilitators: post the PIN of the game you are hosting so it shows at the top of this page.</span>
      <input class="kh-pin" data-kh-livepin inputmode="numeric" placeholder="PIN" value="${esc(live ? live.pin : '')}" aria-label="Live game PIN to post">
      <button data-kh-postlive>${live ? 'Update' : 'Post'} live PIN</button>
      ${live ? `<button data-kh-endlive>End live game</button>` : ''}
      <a href="https://create.kahoot.it/" target="_blank" rel="noopener">Host a game on Kahoot ↗</a>
    </div>` : ''}
  </section>

  ${playing ? `<section class="kh-player" id="kh-p-${mod.id}" aria-label="Kahoot player">
    <div class="kh-bar"><strong>${esc(playing.title)}</strong>
      <span class="row"><button data-kh-fs>Full screen</button><a href="${esc(playing.url)}" target="_blank" rel="noopener">Open in new tab ↗</a><button data-kh-close>Close</button></span></div>
    <iframe class="kh-frame" src="${esc(playing.url)}" title="${esc(playing.title)}" allow="autoplay; fullscreen; clipboard-write; encrypted-media" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>
  </section>` : ''}

  <section class="qbox" aria-labelledby="kh-a-${mod.id}">
    <h2 id="kh-a-${mod.id}">Assigned kahoots</h2>
    ${items.length ? `<div class="kh-list">${items.map(x => {
      const done = m.done[x.id], late = x.due && !done && new Date(x.due) < new Date();
      return `<div class="card kh-item">
        <div><h3>${esc(x.title || 'Kahoot')}${x.hidden ? ' <span class="muted">(hidden from participants)</span>' : ''}</h3>
          <div class="meta">${esc(KIND[x.kind] || 'Kahoot')}${x.due ? ` · <span class="kh-due ${late ? 'kh-late' : ''}">Due ${esc(dueTxt(x.due))}</span>` : ''}${done ? ` · <span class="kh-done">✓ Done</span>${m.score[x.id] ? ` (${esc(m.score[x.id])})` : ''}` : ''}</div>
          ${x.note ? `<div class="meta">${esc(x.note)}</div>` : ''}</div>
        <div class="kh-btns">
          <button class="pri" data-kh-play="${x.id}">${done ? 'Play again' : 'Play'}</button>
          <button data-kh-done="${x.id}" aria-pressed="${!!done}">${done ? 'Mark not done' : 'Mark done'}</button>
          ${staff ? `<button data-kh-edit="${x.id}">Edit</button><button data-kh-del="${x.id}">Remove</button>` : ''}
        </div></div>`;
    }).join('')}</div>` : `<p class="muted" style="margin:0">${staff ? 'No kahoots assigned yet.' : 'Nothing assigned this week yet.'}</p>`}
    ${staff ? `<div class="kh-staff"><button data-kh-add>Assign a kahoot</button>
      <p class="muted">Paste a challenge link (in Kahoot: Assign → Create → Copy link), a public or unlisted kahoot's link, or Kahoot's embed code. Results stay in your Kahoot reports.</p></div>` : ''}
  </section>
  </div>`;

  const q = s => el.querySelector(s), qa = s => el.querySelectorAll(s);
  const rerender = () => render(mod, el, api);
  const play = (url, title) => { OPEN.set(mod.id, { url, title }); rerender(); const p = q('#kh-p-' + mod.id); if (p) p.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  q('[data-kh-pinform]').onsubmit = e => {
    e.preventDefault();
    const v = q('.kh-pin').value.replace(/\s+/g, '');
    if (!/^\d{5,10}$/.test(v)) { q('#kh-pe-' + mod.id).textContent = 'Enter the game PIN, numbers only.'; return; }
    m.last = v; saveMine(mod, api, m); play(pinUrl(v), 'Live game ' + fmtPin(v));
  };
  qa('[data-kh-join]').forEach(b => b.onclick = () => { const v = b.dataset.khJoin; m.last = v; saveMine(mod, api, m); play(pinUrl(v), 'Live game ' + fmtPin(v)); });
  qa('[data-kh-play]').forEach(b => b.onclick = () => { const x = c.items.find(i => i.id === b.dataset.khPlay); if (x) play(x.url, x.title || 'Kahoot'); });
  qa('[data-kh-done]').forEach(b => b.onclick = () => {
    const id = b.dataset.khDone;
    if (m.done[id]) { delete m.done[id]; delete m.score[id]; saveMine(mod, api, m); rerender(); return; }
    api.modal(`<h3>Mark done</h3><label style="display:grid;gap:4px">Your score or rank, if you'd like to note it (optional)<input id="kh-sc" maxlength="60" placeholder="e.g. 7,450 points, 3rd place"></label><div class="row"><button class="pri" id="kh-scok">Mark done</button><button data-x>Cancel</button></div>`);
    const ok = document.getElementById('kh-scok');
    ok.onclick = () => { const sc = document.getElementById('kh-sc').value.trim(); m.done[id] = Date.now(); if (sc) m.score[id] = sc; saveMine(mod, api, m); closeModal(); rerender(); };
  });
  if (playing) {
    q('[data-kh-close]').onclick = () => { OPEN.delete(mod.id); rerender(); };
    q('[data-kh-fs]').onclick = () => { const p = q('#kh-p-' + mod.id); if (document.fullscreenElement) document.exitFullscreen(); else if (p.requestFullscreen) p.requestFullscreen().catch(() => {}); };
  }
  if (!staff) return;
  const saveCfg = () => { api.saveMod(mod); rerender(); };
  q('[data-kh-postlive]').onclick = () => {
    const v = q('[data-kh-livepin]').value.replace(/\s+/g, '');
    if (!/^\d{5,10}$/.test(v)) { q('[data-kh-livepin]').focus(); return; }
    c.live = { pin: v, at: Date.now(), by: api.me || '' }; saveCfg();
  };
  if (q('[data-kh-endlive]')) q('[data-kh-endlive]').onclick = () => { c.live = null; saveCfg(); };
  q('[data-kh-add]').onclick = () => editItem(null);
  qa('[data-kh-edit]').forEach(b => b.onclick = () => editItem(c.items.find(i => i.id === b.dataset.khEdit)));
  qa('[data-kh-del]').forEach(b => b.onclick = () => {
    const x = c.items.find(i => i.id === b.dataset.khDel); if (!x) return;
    api.modal(`<h3>Remove “${esc(x.title)}”?</h3><p>Participants will no longer see it here. The kahoot and its report stay in your Kahoot account.</p><div class="row"><button class="pri" id="kh-delok">Remove</button><button data-x>Cancel</button></div>`);
    document.getElementById('kh-delok').onclick = () => { c.items = c.items.filter(i => i !== x); closeModal(); saveCfg(); };
  });

  function editItem(x) {
    const local = (d => { if (!d) return ''; const t = new Date(d); if (isNaN(t)) return ''; const p = n => String(n).padStart(2, '0'); return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}T${p(t.getHours())}:${p(t.getMinutes())}`; })(x && x.due);
    api.modal(`<h3>${x ? 'Edit kahoot' : 'Assign a kahoot'}</h3><div class="kh-form">
      <label>Link or embed code<input id="kh-url" value="${esc(x ? (x.src || x.url) : '')}" placeholder="https://kahoot.it/challenge/..."></label>
      <label>Title<input id="kh-ti" maxlength="120" value="${esc(x ? x.title : '')}" placeholder="Week review"></label>
      <label>Due (optional)<input id="kh-du" type="datetime-local" value="${esc(local)}"></label>
      <label>Note for participants (optional)<input id="kh-no" maxlength="240" value="${esc(x ? x.note || '' : '')}"></label>
      <label style="display:flex;gap:6px;align-items:center"><input id="kh-hi" type="checkbox" ${x && x.hidden ? 'checked' : ''}> Hide from participants for now</label>
      <span class="kh-err" id="kh-fe" role="alert"></span>
      <div class="row"><button class="pri" id="kh-fok">${x ? 'Save' : 'Assign'}</button><button data-x>Cancel</button></div></div>`);
    const g = id => document.getElementById(id);
    g('kh-fok').onclick = () => {
      const raw = g('kh-url').value, k = parseKahoot(raw);
      if (!k) { g('kh-fe').textContent = 'That doesn’t look like a Kahoot link, PIN or embed code.'; return; }
      const due = g('kh-du').value ? new Date(g('kh-du').value).toISOString() : '';
      const rec = { id: x ? x.id : 'k' + uid(), kind: k.kind, url: k.url, src: raw.trim(), title: g('kh-ti').value.trim() || KIND[k.kind], due, note: g('kh-no').value.trim(), hidden: g('kh-hi').checked };
      if (x) Object.assign(x, rec); else c.items.push(rec);
      closeModal(); saveCfg();
    };
  }
}
function closeModal() { if (typeof window.closeM === 'function') return window.closeM(); const m = document.getElementById('modal'); if (m) m.classList.remove('on'); }

// ---------------------------------------------------------------- register
const def = {
  name: 'Kahoot',
  about: 'Play assigned kahoots or join a live game in class, without leaving the page.',
  overview(mod, api) {
    const c = cfgOf(mod), items = c.items.filter(x => !x.hidden);
    const m = api ? mine(mod, api) : {}, done = items.filter(x => (m.done || {})[x.id]).length;
    return (c.live && c.live.pin ? `Live now: PIN ${fmtPin(c.live.pin)} · ` : 'Join live games in class · ') +
      (items.length ? `${done} of ${items.length} assigned kahoot${items.length === 1 ? '' : 's'} done` : 'no kahoots assigned yet');
  },
  render,
  seed: { courses: ['political-economy-101'], week: 'last' },
};
window.KAHOOT = { parseKahoot, def };
function reg() { if (window.pupModules && window.pupModules.register) { window.pupModules.register('kahoot', def); return true; } return false; }
if (!reg()) { const t = setInterval(() => { if (reg()) clearInterval(t); }, 50); setTimeout(() => clearInterval(t), 20000); }
})();
