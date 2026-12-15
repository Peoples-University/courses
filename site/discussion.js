// Discussion board: General → Discussion.
//
// Everyone in the course (participants, facilitators and the Course Lead)
// starts topics and replies to any post, so threads branch like a forum.
// Posts use light markup and can carry three kinds of course references:
//
//   {{quote:id}}  a passage selected in a reading ("Quote in Discussion" in the reader)
//   {{time:id}}   a moment in a week's video ("Share This Moment" on the Videos tab)
//   {{slide:id}}  a slide in a week's deck ("Share in Discussion" on the Slides tab)
//
// The post keeps a copy of each reference in post.refs[id], so it still reads
// right if the reading or deck changes. Clicking one opens the reading at the
// passage, plays the video from that second, or opens that slide.
//
// Posts live in the database table discussion_posts (see
// supabase/migrations/20261216000000_discussion.sql), which also decides who
// may edit or remove what. Without a database (the one-person prototype) they
// stay in this browser's localStorage.
//
// Uses app.js's globals at call time (esc, SD, G, S, CUR, VIDS, FAC, ...);
// this file loads before app.js, so nothing here runs app code on load.
(() => {
'use strict';

const TRAY_KEY = 'pup-disc-tray';     // what you saved to put in a post (personal)
const SEEN_KEY = 'pup-disc-seen';     // when you last read each topic (personal)
const LOCAL_KEY = 'pup-disc-local';   // posts, prototype only
const D = {
  posts: new Map(), loaded: false, loading: null, err: null, sub: null,
  drafts: {}, open: null, focus: null, q: '', wk: '', flash: null, seek: null,
};
const app = () => window.pupApp;
// app.js keeps its state inside a block, so reach it through window.pupApp.
const X = () => app().x;
const A = {
  get SD() { return app().SD; }, get G() { return app().G; }, get S() { return app().S; }, get CUR() { return app().CUR; },
  get VIDS() { return X().vids(); }, get SLI() { return X().getSLI(); }, set SLI(v) { X().setSLI(v); }, set vt(v) { X().setVt(v); },
};
const $ = s => document.querySelector(s);
const esc = s => app().esc(s);
const FAC = () => app().FAC(), ME = () => app().ME();
const modal = h => app().modal(h), closeM = () => app().closeM(), when = t => app().when(t), save = () => app().save();
const slidesOf = n => X().slidesOf(n), loadSession = n => X().loadSession(n), wGo = c => X().wGo(c), wFind = t => X().wFind(t);
const wHref = (...a) => X().wHref(...a), wMyQuotes = () => X().wMyQuotes(), wToast = h => X().wToast(h), rTitle = r => X().rTitle(r), tcV = v => X().tcV(v);
const cloud = () => { const c = window.pupCloud; return c && c.sb && c.course && c.me ? c : null; };
const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => new Date().toISOString();
const ms = t => (t ? new Date(t).getTime() : 0);
const jget = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
const fmtT = t => { t = Math.max(0, Math.round(+t || 0)); const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const parseT = s => { const p = String(s || '').trim().split(':').map(x => x.trim()); if (!p.length || p.some(x => !/^\d+$/.test(x))) return null;
  return p.reduce((a, x) => a * 60 + +x, 0); };

// ---------------------------------------------------------------- who am I
function myId() {
  const c = cloud(); if (c) return c.me.user_id;
  return 'local:' + (FAC() ? 'f:' + ME() : 'p');
}
function myRole() { return A.S.role === 'l' ? 'lead' : A.S.role === 'i' ? 'facilitator' : 'participant'; }
const isMine = p => p.user_id === myId();

// ---------------------------------------------------------------- storage
const store = {
  async list() {
    const c = cloud();
    if (!c) return jget(LOCAL_KEY, []);
    const out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await c.sb.from('discussion_posts').select('*').eq('course_id', c.course.id)
        .order('created_at').range(from, from + 999);
      if (error) throw error;
      out.push(...data);
      if (data.length < 1000) return out;
    }
  },
  async add(row) {
    const c = cloud();
    if (c) {
      const { data, error } = await c.sb.from('discussion_posts').insert({ course_id: c.course.id, ...row }).select().single();
      if (error) throw error;
      return data;
    }
    // Prototype: do what the database trigger does.
    const L = jget(LOCAL_KEY, []);
    const par = row.parent_id ? L.find(p => p.id === row.parent_id) : null;
    const p = { id: uid() + uid(), parent_id: null, topic_id: null, week_key: null, title: '', refs: {}, pinned: false, edited_at: null, removed_at: null, removed_by: null,
      ...row, user_id: myId(), author_name: FAC() ? ME() : 'Participant', author_role: myRole(), author_tag: FAC() ? ME() : null, created_at: now() };
    if (par) { p.topic_id = par.topic_id || par.id; p.title = ''; p.week_key = null; p.pinned = false; }
    if (!FAC()) p.pinned = false;
    L.push(p); jset(LOCAL_KEY, L);
    return p;
  },
  async update(id, patch) {
    const c = cloud();
    if (c) {
      const { data, error } = await c.sb.from('discussion_posts').update(patch).eq('id', id).select().single();
      if (error) throw error;
      return data;
    }
    const L = jget(LOCAL_KEY, []), p = L.find(x => x.id === id);
    if (!p) throw new Error('That post is gone.');
    if (patch.removed_at) Object.assign(p, { removed_at: now(), removed_by: isMine(p) ? 'author' : 'staff', body: '', refs: {}, title: p.parent_id ? '' : p.title });
    else if ('pinned' in patch && Object.keys(patch).length === 1) p.pinned = !!patch.pinned;
    else Object.assign(p, patch, { edited_at: now() });
    jset(LOCAL_KEY, L);
    return { ...p };
  },
  subscribe(onRow) {
    const c = cloud(); if (!c || !c.sb.channel) return null;
    try {
      return c.sb.channel('discussion-' + c.course.id)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'discussion_posts', filter: 'course_id=eq.' + c.course.id },
          m => { if (m && m.new && m.new.id) onRow(m.new); })
        .subscribe();
    } catch (e) { console.warn('discussion live updates', e); return null; }
  },
};

function load(force) {
  if (D.loading) return D.loading;
  if (D.loaded && !force) return Promise.resolve();
  D.loading = store.list().then(rows => {
    D.posts = new Map(rows.map(p => [p.id, p])); D.loaded = true; D.err = null;
    if (!D.sub) D.sub = store.subscribe(got);
  }).catch(e => { D.err = (e && e.message) || String(e); console.warn('discussion', e); })
    .finally(() => { D.loading = null; refresh(); });
  return D.loading;
}
function got(p) { D.posts.set(p.id, p); refresh(true); }
// Redraw what shows posts. A live update while you're typing keeps your draft and cursor.
function refresh(live) {
  if (!app()) return;
  if (inView()) {
    const a = document.activeElement, cid = a && a.closest && a.closest('[data-dcomp]') && a.closest('[data-dcomp]').dataset.dcomp;
    const sel = a && 'selectionStart' in a ? [a.name, a.selectionStart, a.selectionEnd] : null;
    page();
    if (live && cid) { const el = document.querySelector(`[data-dcomp="${cid}"] [name="${sel && sel[0]}"]`); if (el) { el.focus(); try { el.setSelectionRange(sel[1], sel[2]); } catch (e) {} } }
  }
  app().tabs();
}
const inView = () => /^#discussion(\/|$)/.test(location.hash);

// ---------------------------------------------------------------- reading the posts
const all = () => [...D.posts.values()];
const topics = () => all().filter(p => !p.parent_id);
const repliesOf = t => all().filter(p => p.topic_id === t.id);
const kids = id => all().filter(p => p.parent_id === id).sort((a, b) => ms(a.created_at) - ms(b.created_at));
const lastAt = t => Math.max(ms(t.created_at), ...repliesOf(t).map(p => ms(p.created_at)));
const liveReplies = t => repliesOf(t).filter(p => !p.removed_at);
const shown = t => !t.removed_at || liveReplies(t).length > 0;
const seen = () => jget(SEEN_KEY, {});
function newIn(t) { const s = seen()[t.id] || 0; return [t, ...repliesOf(t)].filter(p => !isMine(p) && !p.removed_at && ms(p.created_at) > s).length; }
function markSeen(t) { const s = seen(), v = Math.max(lastAt(t), Date.now()); if ((s[t.id] || 0) >= lastAt(t)) return; s[t.id] = v; jset(SEEN_KEY, s); }
function weekName(k) { const i = A.SD.findIndex(d => d.k === k); return i < 0 ? '' : `Week ${i + 1}`; }
const weekOpen = i => FAC() || (A.G.sess[i] === 'open');

// ---------------------------------------------------------------- the tray: things saved to put in a post
const tray = () => jget(TRAY_KEY, []);
function trayAdd(item) {
  const L = tray().filter(x => !(x.kind === item.kind && sameRef(x, item)));
  L.unshift({ id: uid(), at: Date.now(), ...item }); jset(TRAY_KEY, L.slice(0, 60));
}
function sameRef(a, b) {
  if (a.kind === 'quote') return a.w === b.w && a.r === b.r && a.p1 === b.p1 && a.s === b.s && a.p2 === b.p2 && a.e === b.e;
  if (a.kind === 'time') return a.w === b.w && a.vk === b.vk && a.t === b.t;
  if (a.kind === 'slide') return a.w === b.w && a.sid === b.sid;
  return false;
}
function toast(h) { wToast(h); }
const KIND = { quote: 'Reading quotation', time: 'Video moment', slide: 'Slide' };

// ---------------------------------------------------------------- markup
// Blank line = new paragraph. Lines starting "> " = a quotation, "- " = a list.
// **bold**, *italic*, [text](https://link), bare https:// links, [[Wiki term]].
const LINK = /\[([^\]\n]{1,300})\]\(((?:https?:\/\/|mailto:|#)[^\s)]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
function inline(s) {
  let out = '', i = 0;
  for (const m of String(s).matchAll(LINK)) {
    out += plain(s.slice(i, m.index)); i = m.index + m[0].length;
    if (m[1] != null) out += aTag(m[2], plain(m[1]));
    else if (m[3] != null) out += aTag(m[3], esc(m[3]));
    else {
      const name = m[4].trim(), lab = esc((m[5] || m[4]).trim());
      const T = wFind(name);
      out += T ? `<a class="wl" href="${wHref(T.slug)}">${lab}</a>` : `<a class="wl wnew" href="${wHref('new', name)}" title="Not in the wiki yet">${lab}</a>`;
    }
  }
  return out + plain(s.slice(i));
}
function plain(s) {
  return esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>').replace(/\n/g, '<br>');
}
function aTag(href, label) {
  const ext = !href.startsWith('#');
  return `<a href="${esc(href)}"${ext ? ' target="_blank" rel="noopener nofollow ugc"' : ''}>${label}</a>`;
}
const EMBED = /\{\{(quote|time|slide):([a-z0-9]+)\}\}/g;
function renderBody(p) {
  const refs = p.refs || {};
  const blocks = String(p.body || '').replace(/\r/g, '').trim().split(/\n\s*\n/).filter(b => b.trim());
  return blocks.map(b => {
    const lines = b.split('\n');
    if (lines.every(l => /^\s*>/.test(l))) return `<blockquote>${inline(lines.map(l => l.replace(/^\s*>\s?/, '')).join('\n'))}</blockquote>`;
    if (lines.every(l => /^\s*[-*]\s+/.test(l))) return `<ul>${lines.map(l => `<li>${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('')}</ul>`;
    let out = '', i = 0;
    for (const m of b.matchAll(EMBED)) {
      const t = b.slice(i, m.index).trim(); if (t) out += `<p>${inline(t)}</p>`;
      i = m.index + m[0].length;
      out += card(refs[m[2]], p.id, m[2]);
    }
    const t = b.slice(i).trim(); if (t) out += `<p>${inline(t)}</p>`;
    return out;
  }).join('');
}
function card(r, pid, rid) {
  if (!r) return '<p class="muted">[a reference that is no longer attached]</p>';
  const go = `data-dgo="${esc(pid)}|${esc(rid)}"`;
  const wk = r.w != null && A.SD[r.w] ? `Week ${r.w + 1}` : '';
  if (r.kind === 'quote') return `<div class="dcard dq"><div class="dck">Quotation · ${esc([wk, r.rt].filter(Boolean).join(' · '))}</div><q>${esc(r.q)}</q>
    <div class="dcf">${r.au ? `<span class="muted">${esc(r.au)}</span>` : ''}<button class="sm" ${go}>Open in the Reading</button></div></div>`;
  if (r.kind === 'time') return `<div class="dcard dt"><div class="dck">Video moment · ${esc(wk)}</div><div><b>${esc(r.vt || 'Video')}</b> at <b>${fmtT(r.t)}</b></div>
    <div class="dcf"><button class="sm" ${go}>▶ Play from ${fmtT(r.t)}</button>${r.yt ? `<a class="sm" href="https://www.youtube.com/watch?v=${encodeURIComponent(r.yt)}&t=${Math.round(r.t)}s" target="_blank" rel="noopener">On YouTube</a>` : ''}</div></div>`;
  if (r.kind === 'slide') return `<div class="dcard ds"><div class="dck">Slide · ${esc(wk)}${r.deck ? ' · ' + esc(r.deck) : ''}</div><div><b>Slide ${esc(r.n)}${r.st ? ': ' + esc(r.st) : ''}</b></div>${r.sb ? `<div class="muted dsb">${esc(r.sb)}</div>` : ''}
    <div class="dcf"><button class="sm" ${go}>Open the Slide</button></div></div>`;
  return '';
}

// ---------------------------------------------------------------- following a reference
function follow(r) {
  if (!r) return;
  if (r.w == null || !A.SD[r.w]) { modal(`<h2>Not in This Course</h2><p>This points at a week the course no longer has.</p><div class="row"><button class="pri" data-x>Close</button></div>`); return; }
  if (!weekOpen(r.w)) { modal(`<h2>Week ${r.w + 1} Is Not Open</h2><p>This points at a week your facilitator hasn’t opened yet.</p><div class="row"><button class="pri" data-x>Close</button></div>`); return; }
  if (r.kind === 'quote') { wGo(r); return; }
  if (A.CUR !== r.w) loadSession(r.w);
  if (r.kind === 'slide') {
    const L = slidesOf(r.w); let i = L.findIndex(s => s.id === r.sid);
    if (i < 0) i = Math.min(Math.max(0, (+r.n || 1) - 1), Math.max(0, L.length - 1));
    A.SLI = i; go('slides'); return;
  }
  if (r.kind === 'time') {
    let i = A.VIDS.findIndex(v => vKey(v) === r.vk); if (i < 0) i = A.VIDS.findIndex(v => v.title === r.vt);
    if (i < 0) { modal(`<h2>Video Not Found</h2><p>“${esc(r.vt || 'This video')}” is no longer on Week ${r.w + 1}’s Videos tab.</p><div class="row"><button class="pri" data-x>Close</button></div>`); return; }
    A.S.vid = i; save(); D.seek = { vk: vKey(A.VIDS[i]), t: +r.t || 0 };
    if (!A.VIDS[i].yt) { try { A.vt = Math.round(+r.t || 0); } catch (e) {} }
    go('watch');
  }
}
function go(h) { if (location.hash !== '#' + h) location.hash = h; else app().render(); scrollTo(0, 0); }
const vKey = v => v.yt || v.id || v.dr || v.title;
function vidsOf(w) {
  if (w === A.CUR) return A.VIDS;
  const d = A.SD[w]; if (!d) return [];
  return [...((X().extv()[d.base]) || []), ...(d.vids || []).map(tcV)];
}

// ---------------------------------------------------------------- hooks called from app.js
// Reader toolbar → "Quote in Discussion".
function quote(q, R, loc) {
  if (!q || !R) return;
  trayAdd({ kind: 'quote', q: q.trim().slice(0, 4000), w: A.CUR, r: R.id, rt: rTitle(R), au: R.author || '', ...loc });
  toast('Saved for the Discussion. It’s waiting under <b>Saved for Posts</b>, ready to put in a post. <a href="#discussion">Open the Discussion</a>');
}
// Videos tab: a "Share This Moment" button, and playing from a linked second.
function videoHook(V) {
  const row = document.querySelector('#xp') && document.querySelector('#xp').parentElement.querySelector('.row');
  if (row && !row.querySelector('#dshare')) {
    const b = document.createElement('button'); b.className = 'vbtn'; b.id = 'dshare'; b.textContent = 'Share This Moment';
    b.title = 'Save this point in the video to put in a Discussion post';
    b.onclick = () => {
      const el = document.querySelector('#xp video'), t = el ? Math.floor(el.currentTime || 0) : 0;
      modal(`<h2>Share This Moment</h2><p class="muted">“${esc(V.title)}”, Week ${A.CUR + 1}. Choose the time the post should play from.</p>
        <label>Time (minutes:seconds) <input id="dmt" value="${fmtT(t)}" inputmode="numeric" style="max-width:120px"></label>
        <div class="row"><button class="pri" id="dmok">Save for a Post</button><button data-x>Cancel</button><span class="muted" id="dmm" aria-live="polite"></span></div>`);
      $('#dmok').onclick = () => {
        const s = parseT($('#dmt').value); if (s == null || (V.len && s > V.len)) { $('#dmm').textContent = 'Type a time such as 4:32' + (V.len ? `, up to ${fmtT(V.len)}` : '') + '.'; return; }
        trayAdd({ kind: 'time', w: A.CUR, vk: vKey(V), vt: V.title, yt: V.yt || '', t: s }); closeM();
        toast(`Saved ${fmtT(s)} in “${esc(V.title)}” for the Discussion. <a href="#discussion">Open the Discussion</a>`);
      };
    };
    row.appendChild(b);
  }
  const sk = D.seek; if (!sk || sk.vk !== vKey(V)) return;
  const el = document.querySelector('#xp video'), msg = document.querySelector('#xmsg');
  if (!el) { if (msg) msg.textContent = `Press Play. The video will start at ${fmtT(sk.t)}, the moment the post links to.`; return; }
  D.seek = null;
  const set = () => { try { el.currentTime = sk.t; el.play().catch(() => {}); } catch (e) {} };
  if (el.readyState >= 1) set(); else el.addEventListener('loadedmetadata', set, { once: true });
}
// Slides tab: a "Share in Discussion" button beside the slide counter.
function slideHook(s, i) {
  const nav = document.querySelector('.slnav .slnr'); if (!nav || !s || nav.querySelector('#dslide')) return;
  const b = document.createElement('button'); b.id = 'dslide'; b.textContent = 'Share in Discussion';
  b.title = 'Save this slide to put in a Discussion post';
  b.onclick = () => {
    const j = A.SLI, s2 = slidesOf(A.CUR)[j] || s;   // full screen moves between slides without redrawing
    trayAdd(slideRef(s2, s2 === s ? i : j, A.CUR));
    toast(`Saved slide ${(s2 === s ? i : j) + 1} for the Discussion. <a href="#discussion">Open the Discussion</a>`);
  };
  nav.prepend(b);
}
function slideRef(s, i, w) {
  const firstLine = String(s.body || '').split('\n').find(x => x.trim()) || '';
  return { kind: 'slide', w, sid: s.id, n: i + 1, st: String(s.title || '').slice(0, 160), sb: firstLine.slice(0, 160), deck: s.deckName || '' };
}
// The General tab strip.
function tab(v) {
  if (!D.loaded && !D.loading && !D.err) setTimeout(() => load(), 0);
  const n = topics().filter(shown).filter(t => newIn(t) > 0).length;
  return `<a href="#discussion" class="${v === 'discussion' ? 'on' : ''}">Discussion${n ? ` (${n} new)` : ''}</a>`;
}

// ---------------------------------------------------------------- pages
function route() { const h = decodeURIComponent(location.hash.slice(1)).split('/'); return { a: h[1] || '', b: h[2] || '' }; }
function page() {
  css();
  if (!D.loaded) {
    if (!D.loading && !D.err) load();
    $('#main').innerHTML = D.err ? `<div class="qbox"><h2>Discussion</h2><p>The discussion couldn’t load: ${esc(D.err)}</p><div class="row"><button class="pri" id="dretry">Try Again</button></div></div>`
      : '<div class="qbox"><h2>Discussion</h2><p class="muted">Loading the discussion…</p></div>';
    const r = $('#dretry'); if (r) r.onclick = () => { D.err = null; load(true); page(); };
    return;
  }
  const R = route();
  if (R.a === 'new') return shell(newTopic());
  if (R.a) {
    const t = D.posts.get(R.a);
    if (!t || t.parent_id || !shown(t)) return shell(`<div class="qbox"><h2>Topic Not Found</h2><p>This topic was removed, or the link is wrong.</p><p><a href="#discussion">Back to the Discussion</a></p></div>`);
    shell(topicPage(t)); markSeen(t); app().tabs();
    if (R.b && R.b !== D.flash) { D.flash = R.b; const el = document.getElementById('dp-' + R.b); if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('dflash'); setTimeout(() => el.classList.remove('dflash'), 2400); } }
    return;
  }
  shell(listPage());
}
function shell(html) {
  $('#main').innerHTML = `<div class="disc"><div class="dmain">${html}</div><aside class="side">${trayPane()}</aside></div>`;
  bind();
}
function listPage() {
  const q = D.q.trim().toLowerCase();
  let L = topics().filter(shown);
  if (D.wk === '-') L = L.filter(t => !t.week_key); else if (D.wk) L = L.filter(t => t.week_key === D.wk);
  if (q) L = L.filter(t => [t, ...repliesOf(t)].some(p => (p.title + ' ' + p.body + ' ' + p.author_name).toLowerCase().includes(q)));
  L.sort((a, b) => (b.pinned - a.pinned) || lastAt(b) - lastAt(a));
  const wkOpts = A.SD.map((d, i) => ({ d, i })).filter(({ i }) => FAC() || A.G.sess[i] !== 'hidden');
  return `<div class="row dhead"><h2>Discussion</h2><a class="pri btn" href="#discussion/new">New Topic</a></div>
  <p class="muted dlede">Everyone in the course can start a topic and reply to any post. Posts can link to websites and bring in quotations from the readings, moments in the videos and slides.</p>
  <div class="row dfilt"><label><span class="vh">Search the discussion</span><input type="search" id="dq" placeholder="Search the discussion" value="${esc(D.q)}"></label>
   <label><span class="vh">Show topics about</span><select id="dwk"><option value="">All topics</option><option value="-" ${D.wk === '-' ? 'selected' : ''}>The whole course</option>${wkOpts.map(({ d, i }) => `<option value="${esc(d.k)}" ${D.wk === d.k ? 'selected' : ''}>Week ${i + 1} · ${esc(d.t)}</option>`).join('')}</select></label></div>
  ${L.length ? `<div class="dlist">${L.map(topicRow).join('')}</div>` : `<div class="qbox"><p class="muted" style="margin:0">${topics().some(shown) ? 'No topics match.' : 'No topics yet. Start the first one.'}</p></div>`}`;
}
function topicRow(t) {
  const n = liveReplies(t).length, nw = newIn(t);
  return `<a class="dtopic${nw ? ' dnew' : ''}" href="#discussion/${esc(t.id)}"><b>${t.pinned ? '<span class="dpin" title="Pinned by a facilitator">Pinned</span> ' : ''}${esc(t.title || 'Untitled')}</b>
   <small>${who(t)}${t.week_key && weekName(t.week_key) ? ' · ' + esc(weekName(t.week_key)) : ''} · ${n} repl${n === 1 ? 'y' : 'ies'} · last post ${when(lastAt(t))}${nw ? ` · <span class="dnewb">${nw} new</span>` : ''}</small>
   ${t.removed_at ? '' : `<span class="dsnip">${esc(snippet(t.body))}</span>`}</a>`;
}
function snippet(b) {
  const s = String(b || '').replace(EMBED, (_, k) => '[' + (KIND[k] || k).toLowerCase() + ']').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, c) => c || a)
    .replace(/^\s*>\s?/gm, '').replace(/[*]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > 180 ? s.slice(0, 180) + '…' : s;
}
function who(p) {
  const me = isMine(p) ? ' <span class="muted">(you)</span>' : '';
  if (p.author_role === 'lead') return `<b class="dwho">${esc(p.author_name || 'Course Lead')}</b> <span class="drole">Course Lead</span>${me}`;
  if (p.author_role === 'facilitator') return `<b class="dwho">${esc(p.author_name || p.author_tag || 'Facilitator')}</b> <span class="drole">Facilitator${p.author_tag && p.author_tag !== p.author_name ? ' ' + esc(p.author_tag) : ''}</span>${me}`;
  return `<b class="dwho">${esc(p.author_name || 'Participant')}</b>${me}`;
}
function topicPage(t) {
  return `<p class="dback"><a href="#discussion">← All topics</a></p>
   <h2 class="dtitle">${t.pinned ? '<span class="dpin">Pinned</span> ' : ''}${esc(t.title || 'Untitled')}</h2>
   ${t.week_key && weekName(t.week_key) ? `<p class="muted" style="margin-top:-6px">About ${esc(weekName(t.week_key))}: ${esc((A.SD.find(d => d.k === t.week_key) || {}).t || '')}</p>` : ''}
   ${post(t, 0)}
   <div class="dreplyall">${D.open === 'r:' + t.id ? '' : `<button class="pri" data-dreply="${esc(t.id)}">Reply to the Topic</button>`}</div>`;
}
function post(p, depth) {
  const ch = kids(p.id), cid = 'r:' + p.id, eid = 'e:' + p.id, topic = !p.parent_id;
  const parent = p.parent_id && D.posts.get(p.parent_id);
  const replyingTo = depth > 4 && parent ? `<span class="muted"> · replying to ${esc(parent.author_name || 'someone')}</span>` : '';
  const body = p.removed_at ? `<p class="muted dgone">This post was removed${p.removed_by === 'staff' ? ' by a facilitator' : ' by its author'}.</p>`
    : D.open === eid ? composer(eid, { edit: p }) : renderBody(p);
  const acts = p.removed_at ? '' : [
    `<button class="sm" data-dreply="${esc(p.id)}">Reply</button>`,
    isMine(p) ? `<button class="sm" data-dedit="${esc(p.id)}">Edit</button>` : '',
    isMine(p) || FAC() ? `<button class="sm" data-drm="${esc(p.id)}">Remove</button>` : '',
    topic && FAC() ? `<button class="sm" data-dpin="${esc(p.id)}">${p.pinned ? 'Unpin' : 'Pin to the Top'}</button>` : '',
    `<button class="sm" data-dlink="${esc(p.id)}">Copy Link</button>`,
  ].join('');
  return `<article class="dpost${depth ? '' : ' dtop'}" id="dp-${esc(p.id)}" data-depth="${depth}">
   <header>${who(p)} <span class="muted">· ${when(ms(p.created_at))}${p.edited_at ? ' · edited' : ''}</span>${replyingTo}</header>
   <div class="dbody">${body}</div>
   ${D.open === eid ? '' : `<div class="dact">${acts}</div>`}
   ${D.open === cid ? composer(cid, { parent: p }) : ''}
   ${ch.length ? `<div class="dkids${depth >= 4 ? ' dflat' : ''}">${ch.map(c => post(c, depth + 1)).join('')}</div>` : ''}</article>`;
}
function newTopic() {
  return `<p class="dback"><a href="#discussion">← All topics</a></p><h2>New Topic</h2>${composer('new', { topic: true })}`;
}

// ---------------------------------------------------------------- composer
function draft(cid, o) {
  if (!D.drafts[cid]) {
    const e = o && o.edit;
    D.drafts[cid] = e ? { title: e.title || '', week: e.week_key || '', body: e.body || '', refs: { ...(e.refs || {}) } }
      : { title: '', week: '', body: '', refs: {} };
  }
  return D.drafts[cid];
}
function composer(cid, o) {
  const d = draft(cid, o), topic = o.topic || (o.edit && !o.edit.parent_id);
  const wkOpts = A.SD.map((x, i) => ({ x, i })).filter(({ i }) => weekOpen(i));
  return `<div class="dcomp" data-dcomp="${esc(cid)}">
   ${topic ? `<label>Title <input name="title" maxlength="300" value="${esc(d.title)}" placeholder="What do you want to discuss?"></label>
    <label>About <select name="week"><option value="">The whole course</option>${wkOpts.map(({ x, i }) => `<option value="${esc(x.k)}" ${d.week === x.k ? 'selected' : ''}>Week ${i + 1} · ${esc(x.t)}</option>`).join('')}</select></label>` : ''}
   <div class="dtools" role="toolbar" aria-label="Formatting">
    <button type="button" class="sm" data-dfmt="b" title="Bold"><b>B</b></button><button type="button" class="sm" data-dfmt="i" title="Italic"><i>I</i></button>
    <button type="button" class="sm" data-dfmt="link">Link</button><button type="button" class="sm" data-dfmt="q">“ Quote</button>
    <span class="dsep" aria-hidden="true"></span>
    <button type="button" class="sm" data-dpick="quote">From a Reading</button><button type="button" class="sm" data-dpick="time">Video Time</button><button type="button" class="sm" data-dpick="slide">Slide</button>
    <span class="dsep" aria-hidden="true"></span>
    <button type="button" class="sm" data-dprev aria-pressed="${D.prev === cid}">Preview</button></div>
   ${D.prev === cid ? `<div class="dprev dbody">${d.body.trim() ? renderBody({ id: '', body: d.body, refs: d.refs }) : '<p class="muted">Nothing to preview yet.</p>'}</div>`
     : `<textarea name="body" rows="${o.parent ? 4 : 7}" aria-label="${o.parent ? 'Your reply' : 'Your post'}" placeholder="${o.parent ? 'Write a reply' : 'Write your post'}">${esc(d.body)}</textarea>`}
   <p class="muted dhelp">**bold**, *italic*, [text](https://link) or a pasted link, “> ” before a line to quote it, “- ” for a list, [[Term]] for a wiki page. Quotations, video times and slides go in as cards that open the reading, video or slide.</p>
   <div class="row"><button type="button" class="pri" data-dsend>${o.edit ? 'Save' : o.parent ? 'Post Reply' : 'Post Topic'}</button><button type="button" data-dcancel>Cancel</button><span class="muted" data-dmsg aria-live="polite"></span></div></div>`;
}
function insert(cid, text, block) {
  const d = D.drafts[cid]; if (!d) return;
  const ta = document.querySelector(`[data-dcomp="${cid}"] textarea[name="body"]`);
  let a = d.body.length, b = a;
  if (ta) { a = ta.selectionStart; b = ta.selectionEnd; }
  let before = d.body.slice(0, a), after = d.body.slice(b);
  if (block) { if (before && !/\n\n$/.test(before)) before = before.replace(/\n?$/, '\n\n'); if (!/^\n\n/.test(after)) after = '\n\n' + after.replace(/^\n/, ''); }
  d.body = before + text + after;
  const pos = (before + text).length;
  if (ta) { ta.value = d.body; ta.focus(); ta.setSelectionRange(pos, pos); }
}
function addRef(cid, r) {
  const d = D.drafts[cid]; if (!d) return;
  const id = uid(), { id: _x, at: _y, ...ref } = r;
  d.refs[id] = ref; insert(cid, `{{${r.kind}:${id}}}`, true);
}
function wrap(cid, l, r, ph) {
  const d = D.drafts[cid], ta = document.querySelector(`[data-dcomp="${cid}"] textarea[name="body"]`); if (!d || !ta) return;
  const a = ta.selectionStart, b = ta.selectionEnd, sel = d.body.slice(a, b) || ph;
  d.body = d.body.slice(0, a) + l + sel + r + d.body.slice(b); ta.value = d.body; ta.focus(); ta.setSelectionRange(a + l.length, a + l.length + sel.length);
}
function quoteLines(cid) {
  const d = D.drafts[cid], ta = document.querySelector(`[data-dcomp="${cid}"] textarea[name="body"]`); if (!d || !ta) return;
  let a = ta.selectionStart, b = ta.selectionEnd; a = d.body.lastIndexOf('\n', a - 1) + 1;
  const sel = d.body.slice(a, b) || 'Quoted text';
  const q = sel.split('\n').map(l => '> ' + l.replace(/^>\s?/, '')).join('\n');
  d.body = d.body.slice(0, a) + q + d.body.slice(b); ta.value = d.body; ta.focus(); ta.setSelectionRange(a, a + q.length);
}
function linkDialog(cid) {
  const ta = document.querySelector(`[data-dcomp="${cid}"] textarea[name="body"]`), d = D.drafts[cid];
  const sel = ta ? d.body.slice(ta.selectionStart, ta.selectionEnd) : '';
  const pos = ta ? [ta.selectionStart, ta.selectionEnd] : null;
  modal(`<h2>Add a Link</h2><label>Text to show <input id="dlt" value="${esc(sel)}" placeholder="for example: the article"></label>
   <label>Web address <input id="dlu" type="url" placeholder="https://"></label>
   <div class="row"><button class="pri" id="dlok">Add Link</button><button data-x>Cancel</button><span class="muted" id="dlm" aria-live="polite"></span></div>`);
  setTimeout(() => $(sel ? '#dlu' : '#dlt').focus(), 30);
  $('#dlok').onclick = () => {
    let u = $('#dlu').value.trim(); const t = $('#dlt').value.trim().replace(/[\[\]]/g, '');
    if (u && !/^(https?:|mailto:)/i.test(u)) u = 'https://' + u;
    try { if (!u || !/^(https?:\/\/[^\s]+\.[^\s]+|mailto:\S+)$/i.test(u)) throw 0; new URL(u); } catch (e) { $('#dlm').textContent = 'Type a full web address, such as https://www.marxists.org'; return; }
    closeM(); const ta2 = document.querySelector(`[data-dcomp="${cid}"] textarea[name="body"]`); if (ta2 && pos) ta2.setSelectionRange(pos[0], pos[1]);
    insert(cid, t ? `[${t}](${u})` : u, false);
  };
}
// Pickers for the three kinds of course reference.
function pick(cid, kind) {
  const saved = tray().filter(x => x.kind === kind);
  const savedList = saved.length ? `<div class="dpickl">${saved.map(x => `<div class="dpicki"><div>${trayLabel(x)}</div><button class="sm pri" data-dput="${esc(x.id)}">Insert</button></div>`).join('')}</div>` : '';
  const weeks = A.SD.map((x, i) => ({ x, i })).filter(({ i }) => weekOpen(i));
  const wsel = `<label>Week <select id="dpw">${weeks.map(({ x, i }) => `<option value="${i}" ${i === A.CUR ? 'selected' : ''}>Week ${i + 1} · ${esc(x.t)}</option>`).join('')}</select></label>`;
  if (kind === 'quote') {
    const wq = wMyQuotes().filter(c => !saved.some(s => sameRef(s, { kind: 'quote', ...c })));
    modal(`<h2>Quote From a Reading</h2><p class="muted">Select text in a reading, then choose <b>Quote in Discussion</b> in the toolbar that appears. The quotation is saved here, ready to insert. It opens the reading at that passage.</p>
     ${savedList || '<p><i>No quotations saved for the Discussion yet.</i></p>'}
     ${wq.length ? `<h3>Your Wiki Quotations</h3><div class="dpickl">${wq.map(c => `<div class="dpicki"><div>${trayLabel({ kind: 'quote', ...c })}</div><button class="sm" data-dputw="${esc(c.id)}">Insert</button></div>`).join('')}</div>` : ''}
     <div class="row"><button data-x>Close</button>${weekOpen(A.CUR) ? `<button id="dpgo">Go to Week ${A.CUR + 1}’s Readings</button>` : ''}</div>`);
    const g = $('#dpgo'); if (g) g.onclick = () => { closeM(); go('read'); };
    document.querySelectorAll('[data-dputw]').forEach(b => b.onclick = () => { const c = wMyQuotes().find(x => x.id === b.dataset.dputw); if (!c) return; closeM();
      addRef(cid, { kind: 'quote', q: c.q, w: c.w, r: c.r, rt: c.rt, au: c.au, p1: c.p1, s: c.s, p2: c.p2, e: c.e }); });
  } else if (kind === 'time') {
    modal(`<h2>Link a Video Time</h2><p class="muted">The card plays the video from that second. On the Videos tab, <b>Share This Moment</b> saves the point you’re watching.</p>
     ${savedList}${wsel}<label>Video <select id="dpv"></select></label>
     <label>Time (minutes:seconds) <input id="dpt" placeholder="4:32" inputmode="numeric" style="max-width:120px"></label>
     <div class="row"><button class="pri" id="dpok">Insert</button><button data-x>Cancel</button><span class="muted" id="dpm" aria-live="polite"></span></div>`);
    const fill = () => { const w = +$('#dpw').value, L = vidsOf(w); $('#dpv').innerHTML = L.length ? L.map((v, i) => `<option value="${i}">${i + 1}. ${esc(v.title)}${v.len ? ' (' + fmtT(v.len) + ')' : ''}</option>`).join('') : '<option value="">No videos this week</option>'; };
    fill(); $('#dpw').onchange = fill;
    $('#dpok').onclick = () => {
      const w = +$('#dpw').value, V = vidsOf(w)[+$('#dpv').value], t = parseT($('#dpt').value);
      if (!V) { $('#dpm').textContent = 'That week has no videos.'; return; }
      if (t == null || (V.len && t > V.len)) { $('#dpm').textContent = 'Type a time such as 4:32' + (V.len ? `, up to ${fmtT(V.len)}` : '') + '.'; return; }
      closeM(); addRef(cid, { kind: 'time', w, vk: vKey(V), vt: V.title, yt: V.yt || '', t });
    };
  } else {
    modal(`<h2>Link a Slide</h2><p class="muted">The card opens that slide. On the Slides tab, <b>Share in Discussion</b> saves the slide you’re on.</p>
     ${savedList}${wsel}<label>Slide <select id="dps"></select></label>
     <div class="row"><button class="pri" id="dpok">Insert</button><button data-x>Cancel</button><span class="muted" id="dpm" aria-live="polite"></span></div>`);
    const fill = () => { const L = slidesOf(+$('#dpw').value); $('#dps').innerHTML = L.length ? L.map((s, i) => `<option value="${i}">${i + 1}. ${esc(String(s.title || 'Untitled slide').slice(0, 90))}</option>`).join('') : '<option value="">No slides this week</option>'; };
    fill(); $('#dpw').onchange = fill;
    $('#dpok').onclick = () => {
      const w = +$('#dpw').value, i = +$('#dps').value, s = slidesOf(w)[i];
      if (!s) { $('#dpm').textContent = 'That week has no slides.'; return; }
      closeM(); addRef(cid, slideRef(s, i, w));
    };
  }
  document.querySelectorAll('[data-dput]').forEach(b => b.onclick = () => { const x = tray().find(y => y.id === b.dataset.dput); if (!x) return; closeM(); addRef(cid, x); });
}
function trayLabel(x) {
  const wk = x.w != null ? `Week ${x.w + 1}` : '';
  if (x.kind === 'quote') return `<q>${esc(x.q.length > 160 ? x.q.slice(0, 160) + '…' : x.q)}</q><small>${esc([wk, x.rt].filter(Boolean).join(' · '))}</small>`;
  if (x.kind === 'time') return `<b>${esc(x.vt)}</b> at ${fmtT(x.t)}<small>${esc(wk)} · video</small>`;
  return `<b>Slide ${esc(x.n)}${x.st ? ': ' + esc(x.st.length > 80 ? x.st.slice(0, 80) + '…' : x.st) : ''}</b><small>${esc(wk)} · slides</small>`;
}
function trayPane() {
  const L = tray();
  return `<div><h3>Saved for Posts</h3><p class="muted" style="margin:0 0 8px;font-size:13px">Use <b>Quote in Discussion</b> on selected reading text, <b>Share This Moment</b> under a video and <b>Share in Discussion</b> on a slide. They wait here; <b>Insert</b> puts one in the post you’re writing.</p>
   ${L.length ? L.map(x => `<div class="dtray"><span class="dkind">${KIND[x.kind] || ''}</span>${trayLabel(x)}<span class="row" style="gap:4px;margin-top:4px"><button class="sm" data-dtin="${esc(x.id)}">Insert</button><button class="sm" data-dtrm="${esc(x.id)}" aria-label="Remove from Saved for Posts">Remove</button></span></div>`).join('')
     : '<p class="muted" style="margin:0;font-size:13px">Nothing saved yet.</p>'}</div>`;
}

// ---------------------------------------------------------------- events
function cidOf(el) { const c = el.closest('[data-dcomp]'); return c && c.dataset.dcomp; }
function openComposer(cid) {
  if (D.open && D.open !== cid && D.open !== 'new') { const d = D.drafts[D.open]; if (d && !d.body.trim()) delete D.drafts[D.open]; }
  D.open = cid; D.focus = cid; D.prev = null; page();
  const ta = document.querySelector(`[data-dcomp="${cid}"] textarea`); if (ta) { ta.focus(); ta.scrollIntoView({ block: 'center' }); }
}
function bind() {
  const m = $('#main');
  const dq = $('#dq'); if (dq) dq.oninput = () => { D.q = dq.value; const p = dq.selectionStart; page(); const n = $('#dq'); n.focus(); n.setSelectionRange(p, p); };
  const dw = $('#dwk'); if (dw) dw.onchange = () => { D.wk = dw.value; page(); };
  if (route().a === 'new') { D.open = 'new'; D.focus = 'new'; }
  m.querySelectorAll('[data-dcomp]').forEach(c => {
    const cid = c.dataset.dcomp, d = D.drafts[cid];
    c.querySelectorAll('input[name],select[name],textarea[name]').forEach(f => {
      f.addEventListener('input', () => { if (f.name === 'week') d.week = f.value; else d[f.name] = f.value; });
      f.addEventListener('change', () => { if (f.name === 'week') d.week = f.value; });
      f.addEventListener('focus', () => { D.focus = cid; });
      if (f.name === 'body') f.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(cid); } });
    });
  });
  m.onclick = e => {
    const b = e.target.closest('button,a'); if (!b) return;
    const ds = b.dataset;
    if (ds.dgo) { const [pid, rid] = ds.dgo.split('|'); const p = D.posts.get(pid) || (D.drafts[D.prev] && { refs: D.drafts[D.prev].refs }); follow(p && p.refs && p.refs[rid]); return; }
    if (ds.dreply) { openComposer('r:' + ds.dreply); return; }
    if (ds.dedit) { delete D.drafts['e:' + ds.dedit]; openComposer('e:' + ds.dedit); return; }
    if (ds.drm) { remove(ds.drm); return; }
    if (ds.dpin) { const p = D.posts.get(ds.dpin); if (p) store.update(p.id, { pinned: !p.pinned }).then(got).catch(err => toast('Could not pin: ' + esc(err.message || err))); return; }
    if (ds.dlink) { const p = D.posts.get(ds.dlink); const u = location.origin + location.pathname + location.search + '#discussion/' + (p.topic_id || p.id) + (p.parent_id ? '/' + p.id : '');
      const ok = () => toast('Link copied.'); if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(u).then(ok, () => prompt('Copy this link', u)); else prompt('Copy this link', u); return; }
    if (ds.dtin) { const x = tray().find(y => y.id === ds.dtin); if (!x) return;
      let cid = D.focus && document.querySelector(`[data-dcomp="${D.focus}"] textarea`) ? D.focus : null;
      if (!cid) { const R = route(); if (R.a && R.a !== 'new' && D.posts.get(R.a)) { openComposer('r:' + R.a); cid = 'r:' + R.a; } else { draft('new', { topic: true }); location.hash = 'discussion/new'; setTimeout(() => addRef('new', x), 60); return; } }
      addRef(cid, x); return; }
    if (ds.dtrm) { jset(TRAY_KEY, tray().filter(y => y.id !== ds.dtrm)); page(); return; }
    const cid = cidOf(b); if (!cid) return;
    if (ds.dfmt === 'b') wrap(cid, '**', '**', 'bold text');
    else if (ds.dfmt === 'i') wrap(cid, '*', '*', 'italic text');
    else if (ds.dfmt === 'link') linkDialog(cid);
    else if (ds.dfmt === 'q') quoteLines(cid);
    else if (ds.dpick) { if (D.prev === cid) { D.prev = null; page(); } pick(cid, ds.dpick); }
    else if ('dprev' in ds) { D.prev = D.prev === cid ? null : cid; page(); if (!D.prev) { const ta = document.querySelector(`[data-dcomp="${cid}"] textarea`); if (ta) ta.focus(); } }
    else if ('dsend' in ds) send(cid);
    else if ('dcancel' in ds) { delete D.drafts[cid]; D.open = null; D.prev = null; if (cid === 'new') location.hash = 'discussion'; else page(); }
  };
}
async function send(cid) {
  const d = D.drafts[cid], box = document.querySelector(`[data-dcomp="${cid}"]`), msg = box && box.querySelector('[data-dmsg]'), btn = box && box.querySelector('[data-dsend]');
  const say = t => { if (msg) msg.textContent = t; };
  if (!d) return;
  const body = d.body.replace(/\s+$/, '').replace(/^\s*\n/, '');
  if (!body.trim()) { say('Write something first.'); return; }
  if (body.length > 20000) { say(`That’s ${body.length.toLocaleString()} characters; the limit is 20,000.`); return; }
  const used = {}; for (const m of body.matchAll(EMBED)) if (d.refs[m[2]]) used[m[2]] = d.refs[m[2]];
  const isTopic = cid === 'new' || (cid.startsWith('e:') && !(D.posts.get(cid.slice(2)) || {}).parent_id);
  if (isTopic && !d.title.trim()) { say('Give the topic a title.'); return; }
  if (btn) btn.disabled = true; say('Posting…');
  try {
    let p;
    if (cid === 'new') p = await store.add({ title: d.title.trim(), week_key: d.week || null, body, refs: used });
    else if (cid.startsWith('r:')) p = await store.add({ parent_id: cid.slice(2), body, refs: used });
    else { const o = D.posts.get(cid.slice(2)); p = await store.update(o.id, o.parent_id ? { body, refs: used } : { title: d.title.trim(), week_key: d.week || null, body, refs: used }); }
    D.posts.set(p.id, p); delete D.drafts[cid]; D.open = null; D.prev = null;
    const t = p.topic_id || p.id;
    const s = seen(); s[t] = Math.max(s[t] || 0, ms(p.created_at), Date.now()); jset(SEEN_KEY, s);
    if (cid === 'new') location.hash = 'discussion/' + p.id;
    else { D.flash = null; if (location.hash !== '#discussion/' + t + '/' + p.id) location.hash = 'discussion/' + t + '/' + p.id; else page(); }
    app().tabs();
  } catch (e) {
    if (btn) btn.disabled = false; say('Could not post: ' + ((e && e.message) || e) + '. Your text is still here.');
  }
}
function remove(id) {
  const p = D.posts.get(id); if (!p) return;
  const mine = isMine(p), topic = !p.parent_id;
  modal(`<h2>Remove This ${topic ? 'Topic' : 'Post'}?</h2><p>${mine ? 'Your' : `${esc(p.author_name || 'This person')}’s`} ${topic ? 'opening post' : 'post'} will be replaced with “This post was removed${mine ? ' by its author' : ' by a facilitator'}.” Replies to it stay. This can’t be undone.</p>
   <div class="row"><button class="pri" id="drmok">Remove</button><button data-x>Cancel</button><span class="muted" id="drmm" aria-live="polite"></span></div>`);
  $('#drmok').onclick = async () => {
    try { got(await store.update(id, { removed_at: now() })); closeM(); }
    catch (e) { $('#drmm').textContent = 'Could not remove it: ' + ((e && e.message) || e); }
  };
}

// ---------------------------------------------------------------- styles
function css() {
  if (document.getElementById('discCss')) return;
  const s = document.createElement('style'); s.id = 'discCss';
  s.textContent = `
.disc{display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:22px;align-items:start}
@media (max-width:900px){.disc{grid-template-columns:minmax(0,1fr)}}
.disc .dhead{justify-content:space-between;align-items:center}.disc .dhead h2{margin:0}
.disc a.btn{display:inline-block;padding:7px 14px;text-decoration:none;border:1px solid var(--ink);background:var(--ink);color:var(--bg);font-weight:700}
.disc .dlede{margin:6px 0 12px}.disc .dfilt{gap:8px;margin-bottom:12px;flex-wrap:wrap}.disc .dfilt input{min-width:220px}
.dlist{display:flex;flex-direction:column;gap:8px}
.dtopic{display:flex;flex-direction:column;gap:3px;padding:10px 14px;border:1px solid var(--line);background:var(--card);color:var(--ink);text-decoration:none}
.dtopic:hover{border-color:var(--ink)}.dtopic>b{font-size:16px}.dtopic small{color:var(--mute)}.dtopic.dnew{border-left:4px solid var(--red)}
.dsnip{color:var(--mute);font-size:14px}.dnewb{color:var(--red);font-weight:700}
.dpin{font:700 11px "Public Sans",sans-serif;text-transform:uppercase;letter-spacing:.04em;background:var(--ink);color:var(--bg);padding:1px 6px;vertical-align:middle}
.drole{font:700 11px "Public Sans",sans-serif;border:1px solid currentColor;padding:0 5px;margin-left:2px;color:var(--nec);vertical-align:middle}
.dback{margin:0 0 6px}.dtitle{margin:0 0 10px}
.dpost{border:1px solid var(--line);background:var(--card);padding:10px 14px;margin-top:10px;transition:box-shadow .3s}
.dpost.dtop{border-width:2px}.dpost.dflash{box-shadow:0 0 0 3px var(--y)}
.dkids>.dpost{margin-left:0}.dkids{margin-left:18px;border-left:2px solid var(--line);padding-left:12px}.dkids.dflat{margin-left:0;border-left:0;padding-left:0}
.dpost header{font-size:14px}.dbody{margin:6px 0;overflow-wrap:anywhere}.dbody p{margin:0 0 8px}.dbody ul{margin:0 0 8px;padding-left:22px}
.dbody blockquote{margin:0 0 8px;padding:4px 12px;border-left:4px solid var(--line);font-family:"Source Serif 4",serif;font-style:italic}
.dgone{font-style:italic}.dact{display:flex;gap:6px;flex-wrap:wrap}
.dcard{border-left:4px solid var(--c,#2a6db0);background:var(--bg);padding:8px 12px;margin:0 0 8px;font-size:14px;display:flex;flex-direction:column;gap:4px}
.dcard.dq{--c:#2a6db0}.dcard.dt{--c:var(--red)}.dcard.ds{--c:var(--ok)}
.dcard q{font-family:"Source Serif 4",serif;font-style:italic;font-size:15px}.dck{font:700 12px "Public Sans",sans-serif;color:var(--mute);text-transform:uppercase;letter-spacing:.03em}
.dcf{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dcf a.sm{font-size:13px}.dsb{font-size:13px}
.dcomp{display:flex;flex-direction:column;gap:8px;margin-top:10px;padding:10px;border:1px dashed var(--line);background:var(--bg)}
.dcomp label{display:flex;flex-direction:column;gap:3px;font-weight:600;font-size:14px}.dcomp textarea{width:100%;min-height:90px;font:inherit}
.dtools{display:flex;gap:4px;flex-wrap:wrap;align-items:center}.dsep{width:1px;height:20px;background:var(--line);margin:0 4px}
.dtools [aria-pressed="true"]{background:var(--ink);color:var(--bg)}
.dprev{border:1px solid var(--line);background:var(--card);padding:10px;min-height:60px}.dhelp{font-size:12px;margin:0}
.dreplyall{margin-top:14px}
.dtray{border-top:1px dashed var(--line);padding:6px 0;font-size:13px;display:flex;flex-direction:column;gap:2px}.dtray q{font-family:"Source Serif 4",serif;font-style:italic}
.dtray small,.dpicki small{display:block;color:var(--mute)}.dkind{font:700 11px "Public Sans",sans-serif;text-transform:uppercase;color:var(--mute)}
.dpickl{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto;margin-bottom:8px}
.dpicki{display:flex;gap:10px;justify-content:space-between;align-items:center;border-left:4px solid var(--line);padding:4px 8px;background:var(--bg);font-size:14px}`;
  document.head.appendChild(s);
}

window.pupDisc = { page, tab, quote, videoHook, slideHook, load };
})();
