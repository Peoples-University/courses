// Sign-in and saved data for the course app.
//
// The app (app.js) was first written as a one-person prototype that kept all
// its data in the browser's localStorage. This file signs the person in with
// Supabase, loads their data and the shared course data from the database,
// serves it to app.js through localStorage, and saves changes back to the
// right place:
//
//   course_content  shared course data everyone in the course reads; staff write
//   staff_content   staff-only data (facilitators and the Course Lead)
//   user_state      each person's own work and settings (only they can see it)
//   reading_texts   checked text of each reading (staff write)
//   wiki_pages      one row per Wiki term; participants request terms and edit
//                   approved pages, staff approve and manage them
//   week_submissions practice and quiz answers sent for grading; their author
//                   and staff read them, staff add grades and comments
//   shared_items    annotation sets (with questions for the facilitators) and
//                   shared slide notes, readable by whoever they're shared with
//
// Privacy is enforced by the database's row-level security, not by this file.
(() => {
'use strict';

const CFG = {
  url: 'https://eubjcsknvlzgyyyvwwks.supabase.co',
  key: 'sb_publishable_wROWBG-8bgGgkhJBuU7F5g_Vd5GOb_s',   // public by design
};
// Which course this page shows: ?course=<link name>. Without one, the page
// lists your courses (or opens your only one). The choice survives the trip
// through Google or the email sign-in link.
const NEXT_KEY = 'pup-course-next';
const SITE_NAME = "People's University Courses";
const urlCourse = () => (new URLSearchParams(location.search).get('course') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
const courseUrl = slug => location.origin + location.pathname + (slug ? '?course=' + encodeURIComponent(slug) : '');
// Week module types, loaded before app.js. Keep modules.js first; add one line per type.
// Changes with each release so browsers fetch the new scripts instead of old cached copies.
const BUILD = '?v=' + (document.currentScript && new URL(document.currentScript.src).searchParams.get('v') || '1');
const MODULE_SCRIPTS = [
  'modules.js',
  'lab.js',
  'kahoot.js',
  'discussion.js',   // General → Discussion (not a week module, but loads the same way)
];
const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.min.js';
const ROLE_LETTER = { participant: 'p', facilitator: 'i', lead: 'l' };
const ROLE_NAME = { participant: 'Participant', facilitator: 'Facilitator', lead: 'Course Lead' };

// Per-week fields that are course settings rather than personal work.
const WEEK_SHARED = ['states', 'unlock', 'tpls', 'prompts', 'qd', 'qwin'];
const FAC_SET = 'inst';   // the "Facilitator notes" set, visible to everyone

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = s => document.querySelector(s);

let sb, me, course, members = [];
const STORE = new Map();          // key -> string, what app.js sees
const BASE = new Map();           // last saved shared value, to skip unchanged writes

// ---------------------------------------------------------------- key routing
const SHARED_KEYS = new Set(['pup-proto-global', 'pup-proto-deckedits', 'pup-proto-decklock',
  'pup-proto-layers', 'pup-proto-layerreqs']);
// The Wiki: its pages live in wiki_pages (one row each, so everyone's requests
// and edits are saved), and each person's quotations in their own user_state.
const WIKI_KEY = 'pup-proto-wiki';
const WIKI_QUOTES = 'pup-wiki-quotes';
const STAFF_KEYS = new Set(['pup-proto-people']);
// Lab solutions: { <module id>: { file, name } }, staff only (the file ids too).
const LABSOL = 'pup-proto-labsol';
// pup-disc-tray: what you saved to put in a Discussion post; pup-disc-seen: which posts you've read.
const PERSONAL_KEYS = new Set(['pup-moved-anns', 'pup-theme', 'pup-tts-voice', 'pup-disc-tray', 'pup-disc-seen']);
const isWeekKey = k => k === 'pup-s3-proto-v1' ||
  (k.startsWith('pup-proto-') && !SHARED_KEYS.has(k) && !STAFF_KEYS.has(k) && k !== LABSOL && k !== WIKI_KEY);
const isTextKey = k => k.startsWith('pup-text-');
// Each person's copy of a Lab notebook (site/lab.js): their own work, saved in user_state.
const isLabKey = k => k.startsWith('pup-lab-');
const managed = k => typeof k === 'string' &&
  (SHARED_KEYS.has(k) || STAFF_KEYS.has(k) || k === LABSOL || k === WIKI_KEY || PERSONAL_KEYS.has(k) || isWeekKey(k) || isTextKey(k) || isLabKey(k));

const isStaff = () => me && (me.role === 'facilitator' || me.role === 'lead');
const isLead = () => me && me.role === 'lead';

// ---------------------------------------------------------------- UI helpers
function screen(html) {
  let el = $('#cloudScreen');
  if (!el) {
    el = document.createElement('div');
    el.id = 'cloudScreen';
    document.body.appendChild(el);
  }
  el.innerHTML = `<div class="cs-box">${html}</div>`;
  return el;
}
function addStyles() {
  const st = document.createElement('style');
  st.textContent = `
  #cloudScreen{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;
    background:var(--bg,#f4f3f1);padding:20px}
  #cloudScreen .cs-box{max-width:440px;width:100%;background:var(--card,#fff);border:1px solid var(--line,#8a8f85);
    padding:28px;font-family:Lexend,system-ui,sans-serif;color:var(--ink,#20211f)}
  #cloudScreen h1{font-size:1.4rem;margin:0 0 8px}
  #cloudScreen p{line-height:1.5}
  #cloudScreen input{width:100%;box-sizing:border-box;padding:10px;margin:6px 0 10px;font:inherit}
  #cloudScreen button,#peopleBox button{font:inherit;padding:9px 14px;cursor:pointer;border:1px solid #8a8f85;background:#fffdf4;color:#20211f}
  #cloudScreen .cs-or{text-align:center;margin:14px 0;color:#666}
  #cloudScreen .cs-wide{width:100%}
  #cloudScreen .cs-msg{min-height:1.4em;color:#235e92}
  #cloudScreen .cs-box{max-height:calc(100vh - 40px);overflow:auto}
  #cloudScreen .cs-h2{font-size:1.05rem;margin:18px 0 6px}
  #cloudScreen .cs-list{list-style:none;padding:0;margin:0 0 12px;display:grid;gap:6px}
  #cloudScreen .cs-list li{display:flex;justify-content:space-between;gap:10px;align-items:baseline;border-bottom:1px solid #ddd;padding:6px 0}
  #cloudScreen .cs-list small,#cloudScreen label small,#cloudScreen .cs-note{color:#5e5a55;font-size:.88rem}
  #cloudScreen label{display:block;font-weight:600;margin-top:6px}
  #cloudScreen select,#cloudScreen textarea{width:100%;box-sizing:border-box;padding:9px;margin:6px 0 10px;font:inherit}
  .proto,[aria-label="View as"],#instBox{display:none!important}
  #acct{display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:.9rem}
  #acct button{font:inherit;padding:4px 10px;cursor:pointer}
  #peopleBox{position:fixed;inset:0;z-index:9998;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;overflow:auto;padding:30px 12px}
  #peopleBox .pb{background:var(--card,#fff);color:var(--ink,#20211f);max-width:760px;width:100%;padding:22px;border:1px solid #8a8f85}
  #peopleBox table{width:100%;border-collapse:collapse;margin:8px 0 18px}
  #peopleBox td,#peopleBox th{border-bottom:1px solid #ddd;padding:6px 4px;text-align:left;vertical-align:top}
  #peopleBox input,#peopleBox select{font:inherit;padding:6px}
  #acctPic{width:38px;height:38px;border-radius:50%;padding:0!important;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;
    background:var(--nec,#2f4a6d);color:#fff;font-weight:700;font-size:.95rem;letter-spacing:.02em;border:2px solid var(--card,#fff);
    box-shadow:0 0 0 1px var(--line,#dcd8d2);cursor:pointer}
  #acctPic img{width:100%;height:100%;object-fit:cover;display:block}
  #acctPic:focus-visible{outline:3px solid var(--y,#f6d64a);outline-offset:2px}
  #acctWrap{position:relative;display:inline-flex}
  #acctMenu{position:absolute;right:0;top:calc(100% + 8px);z-index:70;min-width:230px;background:var(--card,#fff);color:var(--ink,#20211f);
    border:1px solid var(--line,#dcd8d2);border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:6px;display:grid;gap:2px}
  #acctMenu[hidden]{display:none}
  .ispup #acctMenu{border-radius:0;background:#fff}
  #acctMenu .am-who{display:grid;padding:8px 10px 10px;border-bottom:1px solid var(--line,#dcd8d2);margin-bottom:4px}
  #acctMenu .am-who small{color:var(--mute,#5e5a55)}
  #acctMenu .am-item{text-align:left;border:0;background:transparent;color:inherit;padding:9px 10px!important;border-radius:6px;font:inherit}
  #acctMenu .am-item:hover,#acctMenu .am-item:focus-visible{background:var(--bg,#f4f3f1)}
  #acctMenu .am-sec{display:grid;gap:6px;padding:8px 10px;border-top:1px solid var(--line,#dcd8d2);border-bottom:1px solid var(--line,#dcd8d2);margin:4px 0}
  #acctMenu .am-lbl{font-size:.8rem;color:var(--mute,#5e5a55)}
  #acctMenu .seg{display:flex}
  #acctMenu .seg button{flex:1}
  #profileBox{position:fixed;inset:0;z-index:9998;background:var(--bg,#f4f3f1);overflow:auto;padding:30px 16px;font-family:Lexend,system-ui,sans-serif;color:var(--ink,#20211f)}
  #profileBox .pf{max-width:620px;margin:0 auto;background:var(--card,#fff);border:1px solid var(--line,#dcd8d2);padding:26px}
  #profileBox .pf-top{display:flex;gap:16px;align-items:center;margin-bottom:6px}
  #profileBox .pf-top .pic{width:72px;height:72px;border-radius:50%;overflow:hidden;flex:none;display:flex;align-items:center;justify-content:center;
    background:var(--nec,#2f4a6d);color:#fff;font-size:1.6rem;font-weight:700}
  #profileBox .pf-top .pic img{width:100%;height:100%;object-fit:cover}
  #profileBox h1{margin:0;font-size:1.5rem}
  #profileBox h2{font-size:1.05rem;margin:22px 0 4px}
  #profileBox label{display:grid;gap:4px;margin-top:12px;font-weight:600}
  #profileBox label small{font-weight:400;color:var(--mute,#5e5a55)}
  #profileBox input,#profileBox textarea{font:inherit;font-weight:400;padding:8px 10px;width:100%;box-sizing:border-box;
    border:1px solid var(--line,#8a8f85);background:var(--card,#fff);color:var(--ink,#20211f)}
  #profileBox input[readonly]{background:transparent;border-style:dashed;color:var(--mute,#5e5a55)}
  #profileBox textarea{min-height:64px;resize:vertical}
  #profileBox button{font:inherit;padding:9px 14px;cursor:pointer;border:1px solid #8a8f85;background:#fffdf4;color:#20211f}
  #profileBox button.pri{background:var(--nec,#2f4a6d);color:#fff;border-color:var(--nec,#2f4a6d)}
  #profileBox .pf-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:20px}
  #profileBox .pf-note{color:var(--mute,#5e5a55);font-size:.92rem;line-height:1.5}
  #profileBox .pf-msg{min-height:1.4em;color:var(--nec,#235e92)}
  `;
  document.head.appendChild(st);
}

function loadScript(src) {
  return new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => no(new Error('Could not load ' + src));
    document.head.appendChild(s);
  });
}

// ---------------------------------------------------------------- sign-in
const here = () => location.origin + location.pathname;

function showSignIn(msg) {
  screen(`
    <h1>${esc(SITE_NAME)}</h1>
    <p>Sign in to read, annotate and save your work.</p>
    <button class="cs-wide" id="csGoogle">Sign in with Google</button>
    <div class="cs-or">or</div>
    <label for="csEmail">Email me a sign-in link</label>
    <input id="csEmail" type="email" autocomplete="email" placeholder="you@example.org">
    <button class="cs-wide" id="csSend">Send link</button>
    <p class="cs-msg" id="csMsg">${esc(msg || '')}</p>`);
  const remember = () => { try { const c = urlCourse(); if (c) localStorage.setItem(NEXT_KEY, c); } catch (e) { /* private mode */ } };
  $('#csGoogle').onclick = () => remember() || sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: here() } });
  $('#csSend').onclick = async () => {
    const email = $('#csEmail').value.trim();
    if (!email) return;
    $('#csMsg').textContent = 'Sending…';
    remember();
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: here() } });
    $('#csMsg').textContent = error ? 'Could not send the link: ' + error.message : 'Check your email for the sign-in link.';
  };
}

function showWaiting(status, email, title) {
  const text = status === 'declined'
    ? 'Your request to join was declined. If you think this is a mistake, contact People\'s University.'
    : 'Thanks for signing in. The Course Lead will approve your place in the course, and then this page will open. You can close it and come back later.';
  screen(`<h1>${esc(title || SITE_NAME)}</h1><p>${esc(text)}</p>
    <p class="cs-msg">Signed in as ${esc(email)}</p>
    <button id="csCheck">Check again</button> <button id="csAll">All courses</button> <button id="csOut">Sign out</button>`);
  $('#csAll').onclick = () => { location.href = courseUrl(''); };
  $('#csCheck').onclick = () => location.reload();
  $('#csOut').onclick = signOut;
}

async function signOut() {
  await sb.auth.signOut();
  location.href = courseUrl(urlCourse());
}

// ---------------------------------------------------------------- loading
async function loadAll(uid) {
  const [content, mine, staff, texts, wiki, subs, shared] = await Promise.all([
    sb.from('course_content').select('key,data').eq('course_id', course.id),
    sb.from('user_state').select('key,data').eq('course_id', course.id).eq('user_id', uid),
    isStaff() ? sb.from('staff_content').select('key,data').eq('course_id', course.id) : { data: [] },
    sb.from('reading_texts').select('reading_key,body').eq('course_id', course.id),
    sb.from('wiki_pages').select(WIKI_COLS).eq('course_id', course.id),
    sb.from('week_submissions').select(SUB_COLS).eq('course_id', course.id),
    sb.from('shared_items').select(SHARED_COLS).eq('course_id', course.id),
  ]);
  for (const r of [content, mine, staff, texts, wiki, subs, shared]) if (r.error) throw r.error;
  SUB_ROWS = subs.data;
  SHARED_ROWS = shared.data;
  // app.js calls this each time it opens a week (also a week first opened
  // now, which has no saved copy to add the submissions to).
  window.pupWeekLoaded = (k, S) => { if (isWeekKey(k)) { addSubmissions(k, S); addSharedItems(k, S); } };
  const C = Object.fromEntries(content.data.map(r => [r.key, r.data]));
  const U = Object.fromEntries(mine.data.map(r => [r.key, r.data]));
  const T = Object.fromEntries((staff.data || []).map(r => [r.key, r.data]));

  // Global course data, plus which week this person last had open.
  if (C['pup-proto-global'] || U['cur'] != null) {
    const g = { ...(C['pup-proto-global'] || {}) };
    // The shared copy has no current week; use this person's, or Week 3 (the
    // app's default) if they haven't opened one yet.
    g.cur = Number.isInteger(U['cur']) ? U['cur'] : (g.blank ? 0 : 2);
    if (g.weeks && g.cur >= g.weeks.length) g.cur = 0;
    if (C['pup-proto-global']) STORE.set('pup-proto-global', JSON.stringify(g));
  }
  for (const k of ['pup-proto-deckedits', 'pup-proto-decklock'])
    if (C[k] != null) STORE.set(k, JSON.stringify(C[k]));
  WIKI_QUOTES_BASE = JSON.stringify(Array.isArray(U[WIKI_QUOTES]) ? U[WIKI_QUOTES] : []);
  setWiki(wiki.data, JSON.parse(WIKI_QUOTES_BASE));

  // People: facilitator tags come from the real course members, and the
  // Class List from its own table (each person can edit their own row there).
  const people = { ...(T['pup-proto-people'] || {}) };
  Object.assign(people, peopleFromMembers());
  if (isStaff()) people.roster = await loadClassList(people.roster);
  // Participants pick classmates to share slide notes with (names only).
  else people.roster = members.filter(m => m.role === 'participant' && m.user_id !== me.user_id)
    .map(m => ({ id: m.user_id, uid: m.user_id, name: m.display_name || 'A participant' }));
  NAME_UID.clear();
  for (const m of members) if (m.display_name) NAME_UID.set(m.display_name, m.user_id);
  for (const r of people.roster || []) if (r.name && r.uid) NAME_UID.set(r.name, r.uid);
  STORE.set('pup-proto-people', JSON.stringify(people));
  if (T[LABSOL]) STORE.set(LABSOL, JSON.stringify(T[LABSOL]));

  // Weeks: personal work merged with the shared course settings for that week.
  const weekKeys = new Set([
    ...Object.keys(U).filter(isWeekKey),
    ...Object.keys(C).filter(k => k.startsWith('week:')).map(k => k.slice(5)),
  ]);
  for (const k of weekKeys) {
    const S = { ...(U[k] || {}) };
    const shared = C['week:' + k];
    if (shared) {
      for (const f of WEEK_SHARED) if (f in shared) S[f] = shared[f];
      const facSet = (shared.sets || []).find(s => s.id === FAC_SET);
      if (facSet) S.sets = [...(S.sets || []).filter(s => s.id !== FAC_SET), facSet];
      S.anns = [...(S.anns || []).filter(a => a.set !== FAC_SET), ...(shared.anns || [])];
      BASE.set('week:' + k, JSON.stringify(sharedOfWeek(S)));
    }
    addSubmissions(k, S);
    addSharedItems(k, S);
    // A copy saved without the week's settings (by the first version of this
    // file) can't be opened; let the app start that week afresh.
    if (Object.keys(S).length && S.states) STORE.set(k, JSON.stringify(S));
  }

  for (const [k, v] of Object.entries(U)) if (isLabKey(k)) STORE.set(k, JSON.stringify(v));
  for (const k of PERSONAL_KEYS) if (U[k] != null) STORE.set(k, typeof U[k] === 'string' ? U[k] : JSON.stringify(U[k]));
  for (const r of texts.data) STORE.set('pup-text-' + r.reading_key, JSON.stringify(r.body));
  for (const [k, v] of Object.entries(C)) if (SHARED_KEYS.has(k)) BASE.set(k, JSON.stringify(v));
}

const tagOf = m => m.tag || (m.display_name || 'Staff').replace(/\s+/g, '');
function peopleFromMembers() {
  const inst = members.filter(m => m.role === 'facilitator' || m.role === 'lead').map(tagOf);
  const lead = members.find(m => m.role === 'lead');
  return { inst, lead: lead ? tagOf(lead) : (inst[0] || '') };
}

function sharedOfWeek(S) {
  const out = {};
  for (const f of WEEK_SHARED) if (f in S) out[f] = S[f];
  out.sets = (S.sets || []).filter(s => s.id === FAC_SET);
  out.anns = (S.anns || []).filter(a => a.set === FAC_SET);
  return out;
}

// ---------------------------------------------------------------- Class List
// app.js keeps the Class List as P.roster, rows of {id, name, pronouns, email,
// phone, access, diet}. Here those rows live in public.class_list: staff see
// and edit every row; each person also sees and edits their own row (linked by
// user_id) from the profile page.
const isUuid = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));
const LIST_COLS = 'id,user_id,name,pronouns,email,phone,access_needs,dietary';
const ROSTER_BASE = new Map();    // database id -> last saved row (JSON)
const LOCAL_IDS = new Map();      // the app's temporary id for a new row -> database id
const fromDb = r => ({ id: r.id, uid: r.user_id || null, name: r.name || '', pronouns: r.pronouns || '',
  email: r.email || '', phone: r.phone || '', access: r.access_needs || '', diet: r.dietary || '' });
const toDb = r => ({ course_id: course.id, name: r.name || '', pronouns: r.pronouns || null, email: r.email || null,
  phone: r.phone || null, access_needs: r.access || null, dietary: r.diet || null });

async function loadClassList(oldRoster) {
  // Rows typed into the first version's Class List move into the table once.
  const legacy = (oldRoster || []).filter(r => r && !isUuid(r.id) && (r.name || r.email));
  if (legacy.length) {
    const { error } = await sb.from('class_list').insert(legacy.map(toDb));
    if (error) warn('Could not move the old Class List: ' + error.message);
    else {
      // Drop them from the old place so they aren't moved twice.
      const old = (await sb.from('staff_content').select('data').eq('course_id', course.id).eq('key', 'pup-proto-people').maybeSingle()).data;
      const { roster, ...rest } = (old && old.data) || {};
      await upsert('staff_content', { course_id: course.id, key: 'pup-proto-people', data: rest }, 'course_id,key');
    }
  }
  const { data, error } = await sb.from('class_list').select(LIST_COLS).eq('course_id', course.id).order('name');
  if (error) throw error;
  const rows = data.map(fromDb);
  for (const r of rows) ROSTER_BASE.set(r.id, JSON.stringify(toDb(r)));
  return rows;
}

async function saveClassList(roster) {
  const seen = new Set();
  for (const r of roster) {
    let id = isUuid(r.id) ? r.id : LOCAL_IDS.get(r.id);
    const row = toDb(r);
    const json = JSON.stringify(row);
    if (!id) {
      id = crypto.randomUUID();
      const { error } = await sb.from('class_list').insert({ id, ...row });
      if (error) throw error;
      LOCAL_IDS.set(r.id, id);
    } else if (ROSTER_BASE.get(id) !== json) {
      const { error } = await sb.from('class_list').update(row).eq('id', id);
      if (error) throw error;
    }
    ROSTER_BASE.set(id, json);
    seen.add(id);
  }
  for (const id of [...ROSTER_BASE.keys()]) {
    if (seen.has(id)) continue;
    const { error } = await sb.from('class_list').delete().eq('id', id);
    if (error) throw error;
    ROSTER_BASE.delete(id);
  }
}

// ---------------------------------------------------------------- saving
// ---------------------------------------------------------------- Wiki
// app.js keeps the Wiki as {terms, quotes}. Each term (with its whole edit
// history) is a row in wiki_pages; the database decides what each person may
// change (participants request terms and add versions to approved pages; staff
// approve, rename, delete and restore) and stamps who saved each version.
// Quotations are personal ("Your Quotations") and live in user_state.
//
// Participants' work shows as "participant" in app.js. Another participant's
// shows as "participant:other", so the page says "A participant", not "You".
const WIKI_COLS = 'id,data,created_by';
const WIKI_BASE = new Map();      // term id -> last saved term (JSON, as the app sees it)
let WIKI_QUOTES_BASE = '[]';
let wikiLoadedAt = 0;
const OTHER = 'participant:other';

function wikiForApp(row) {
  const t = { ...row.data };
  const mine = row.created_by === me.user_id;
  if (t.by === 'participant' && !mine) t.by = OTHER;
  t.revs = (Array.isArray(t.revs) ? t.revs : []).map(r => {
    if (!r || r.uid === me.user_id) return r;
    const o = { ...r };
    if (o.by === 'participant') o.by = OTHER;
    // Quotes a version cites: credited to whoever saved that version.
    if (o.cites && typeof o.cites === 'object') o.cites = mapBy(o.cites, 'participant', OTHER);
    return o;
  });
  return t;
}
function mapBy(cites, from, to) {
  const out = {};
  for (const [k, c] of Object.entries(cites)) out[k] = c && c.by === from ? { ...c, by: to } : c;
  return out;
}
function wikiForDb(t) {
  const d = { ...t };
  if (d.by === OTHER) d.by = 'participant';
  d.revs = (Array.isArray(d.revs) ? d.revs : []).map(r => {
    if (!r) return r;
    const o = { ...r };
    if (o.by === OTHER) o.by = 'participant';
    if (o.cites && typeof o.cites === 'object') o.cites = mapBy(o.cites, OTHER, 'participant');
    return o;
  });
  return d;
}
function setWiki(rows, quotes) {
  WIKI_BASE.clear();
  const terms = rows.map(wikiForApp).sort((a, b) => (a.at || 0) - (b.at || 0));
  for (const t of terms) WIKI_BASE.set(t.id, JSON.stringify(t));
  const v = JSON.stringify({ terms, quotes });
  wikiLoadedAt = Date.now();
  if (STORE.get(WIKI_KEY) === v) return false;
  STORE.set(WIKI_KEY, v);
  return true;
}

async function saveWiki(val) {
  const terms = Array.isArray(val && val.terms) ? val.terms : [];
  const quotes = Array.isArray(val && val.quotes) ? val.quotes : [];
  const qs = JSON.stringify(quotes);
  if (qs !== WIKI_QUOTES_BASE) {
    await upsert('user_state', userRow(WIKI_QUOTES, quotes), 'course_id,user_id,key');
    WIKI_QUOTES_BASE = qs;
  }
  const seen = new Set();
  let refused = 0;
  for (const t of terms) {
    if (!t || typeof t.id !== 'string' || !Array.isArray(t.revs)) continue;
    seen.add(t.id);
    const s = JSON.stringify(t);
    if (WIKI_BASE.get(t.id) === s) continue;
    const data = wikiForDb(t);
    const q = WIKI_BASE.has(t.id)
      ? sb.from('wiki_pages').update({ data }).eq('course_id', course.id).eq('id', t.id).select('id')
      : sb.from('wiki_pages').insert({ course_id: course.id, id: t.id, data }).select('id');
    const { data: done, error } = await q;
    if (error) throw error;
    if (!done.length) { refused++; continue; }
    WIKI_BASE.set(t.id, s);
  }
  // Pages taken out of the list were deleted for good (the Course Lead only).
  for (const id of [...WIKI_BASE.keys()]) {
    if (seen.has(id)) continue;
    if (isLead()) {
      const { error } = await sb.from('wiki_pages').delete().eq('course_id', course.id).eq('id', id);
      if (error) throw error;
    }
    WIKI_BASE.delete(id);
  }
  if (refused) warn('A wiki page changed while you were working on it, so your change wasn’t saved. Reload the page to see the latest version.', 0);
}

// Others' requests and edits appear when you come back to the page.
async function refreshWiki() {
  if (timers.has(WIKI_KEY) || Date.now() - wikiLoadedAt < 30000) return;
  const { data, error } = await sb.from('wiki_pages').select(WIKI_COLS).eq('course_id', course.id);
  if (error || timers.has(WIKI_KEY)) return;
  let quotes = [];
  try { quotes = JSON.parse(STORE.get(WIKI_KEY) || '{}').quotes || []; } catch (e) { /* keep none */ }
  if (setWiki(data, quotes))
    dispatchEvent(new StorageEvent('storage', { key: WIKI_KEY, newValue: STORE.get(WIKI_KEY), storageArea: localStorage }));
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && me && course) refreshWiki().catch(() => {});
});

// ---------------------------------------------------------------- answers for grading
// A week's S.subs (practice discussion answers) and S.qsubs (quiz written
// answers) are sent to week_submissions, where staff can grade them. When the
// week loads, your own submissions come back from there with their grades and
// comments; staff also get everyone else's, marked _from (their author) so
// they stay out of staff's own saved copy. The database lets staff change only
// the grading fields.
const SUB_COLS = 'user_id,user_name,week_key,kind,item_id,data';
const SUB_LISTS = [['practice', 'subs'], ['quiz', 'qsubs']];
const SUB_BASE = new Map();       // user|week|kind|item -> last saved submission (JSON)
const subKey = (uid, week, kind, item) => [uid, week, kind, item].join('|');

let SUB_ROWS = [];
function addSubmissions(week, S, rows = SUB_ROWS) {
  for (const [kind, f] of SUB_LISTS) {
    const list = (Array.isArray(S[f]) ? S[f] : []).filter(x => x && !x._from);
    for (const r of rows) {
      if (r.week_key !== week || r.kind !== kind) continue;
      if (r.user_id === me.user_id) {
        const x = { ...r.data, who: 'You' };
        const i = list.findIndex(y => y && y.id === r.item_id && !y._from);
        if (i >= 0) list[i] = x; else list.push(x);
        SUB_BASE.set(subKey(me.user_id, week, kind, r.item_id), JSON.stringify(x));
      } else if (isStaff()) {
        const x = { ...r.data, who: r.user_name || 'A participant', id: r.item_id + '_' + r.user_id.slice(0, 8), _from: r.user_id, _id: r.item_id };
        list.push(x);
        SUB_BASE.set(subKey(r.user_id, week, kind, r.item_id), JSON.stringify(x));
      }
    }
    if (list.length || S[f]) S[f] = list;
  }
}

async function saveSubmissions(week, S) {
  for (const [kind, f] of SUB_LISTS) {
    for (const x of Array.isArray(S[f]) ? S[f] : []) {
      if (!x || !x.id) continue;
      if (x._from) {
        // Staff grading someone's answers.
        if (!isStaff()) continue;
        const key = subKey(x._from, week, kind, x._id), s = JSON.stringify(x);
        if (SUB_BASE.get(key) === s) continue;
        const { _from, _id, ...data } = x;
        const { error } = await sb.from('week_submissions').update({ data: { ...data, id: _id } })
          .eq('course_id', course.id).eq('user_id', _from).eq('week_key', week).eq('kind', kind).eq('item_id', _id);
        if (error) throw error;
        SUB_BASE.set(key, s);
      } else {
        // Your own: sent once (a submission isn't changed after it's sent).
        const key = subKey(me.user_id, week, kind, x.id);
        if (SUB_BASE.has(key)) continue;
        const { error } = await sb.from('week_submissions').upsert(
          { course_id: course.id, user_id: me.user_id, week_key: week, kind, item_id: String(x.id), data: x },
          { onConflict: 'course_id,user_id,week_key,kind,item_id', ignoreDuplicates: true });
        if (error) throw error;
        SUB_BASE.set(key, JSON.stringify(x));
      }
    }
  }
}

// Answers submitted before they were saved for grading are sent now.
async function sendEarlierSubmissions() {
  for (const [k, v] of STORE) {
    if (!isWeekKey(k)) continue;
    let S;
    try { S = JSON.parse(v); } catch (e) { continue; }
    if ((S.subs || []).some(x => x && !x._from) || (S.qsubs || []).some(x => x && !x._from)) await saveSubmissions(k, S);
    // Sets and notes saved before they were shared for real.
    await saveSharedItems(k, S);
  }
}

// ---------------------------------------------------------------- shared sets and notes
// Each annotation set you own (with its annotations) and each slide note you
// share is a row in shared_items, readable by whoever it's shared with (and the
// Course Lead). When a week loads, what others shared with you is added to it,
// marked _from (its owner) so it stays out of your own saved copy. Your part of
// others' items goes back to their row: your notes in a set shared as
// editable, and (staff) replies to questions. Other people's annotations in
// your own sets come back to you the same way.
const SHARED_COLS = 'owner_id,owner_name,week_key,kind,item_id,audience,recipients,editable,data';
let SHARED_ROWS = [];
const SHARED_BASE = new Map();    // owner|week|kind|item -> last sent part (JSON)
const NAME_UID = new Map();       // a person's name in the app -> their user id
const shKey = (owner, week, kind, item) => [owner, week, kind, item].join('|');
const fidOf = (owner, id) => 'x' + String(owner).replace(/-/g, '') + '_' + id;
const isForeignSet = (S, id) => (S.sets || []).some(x => x._from && x.id === id);
const strip = a => { const { _from, _oid, _by, _mine, ...o } = a; return o; };
const audienceOf = st => {
  const sh = st.shares || [];
  if (st.ask) return 'staff';
  if (sh.some(x => /cohort/i.test(x.to || ''))) return 'cohort';
  if (sh.some(x => /facilitator/i.test(x.to || ''))) return 'staff';
  return 'private';
};
const allFrozen = st => (st.shares || []).length > 0 && st.shares.every(x => /frozen/i.test(x.mode || ''));

function addSharedItems(week, S) {
  if (!Array.isArray(S.sets)) return;
  S.sets = S.sets.filter(x => !x._from);
  S.anns = (S.anns || []).filter(a => !a._from && !/^x[0-9a-f]{32}_/.test(String(a.set || '')));
  S.sshare = (S.sshare || []).filter(x => !x._from);
  for (const r of SHARED_ROWS) {
    if (r.week_key !== week) continue;
    const anns = Array.isArray(r.data.anns) ? r.data.anns : [];
    if (r.owner_id === me.user_id) {
      if (r.kind === 'note') {
        if (!S.sshare.some(x => String(x.id) === r.item_id)) S.sshare.push(r.data);
        SHARED_BASE.set(shKey(me.user_id, week, 'note', r.item_id), JSON.stringify(noteRow(r.data)));
        continue;
      }
      let st = S.sets.find(x => x.id === r.item_id);
      if (!st) { st = { ...r.data.set, vis: true }; S.sets.push(st); }
      for (const a of anns) {
        if (a.uid && a.uid !== me.user_id) { S.anns.push({ ...a, id: fidOf(a.uid, a.id), set: st.id, _from: a.uid, _oid: a.id, _by: a.uid }); continue; }
        const mine = S.anns.find(x => x.id === a.id && x.set === st.id);
        if (!mine) S.anns.push(strip({ ...a }));
        else if (a.ask) mine.ask = a.ask;          // replies from the facilitators
      }
      SHARED_BASE.set(shKey(me.user_id, week, 'set', r.item_id), JSON.stringify(setRow(S, st)));
      continue;
    }
    if (r.kind === 'note') {
      const n = r.data;
      const who = String(n.who || '').startsWith('f:') ? n.who : 'p:' + (r.owner_name || 'A participant');
      const to = (r.recipients || []).includes(me.user_id) ? [...(n.to || []), 'You'] : (n.to || []);
      S.sshare.push({ ...n, id: fidOf(r.owner_id, r.item_id), who, to, _from: r.owner_id, _id: r.item_id });
      continue;
    }
    const fid = fidOf(r.owner_id, r.item_id);
    S.sets.push({ ...r.data.set, id: fid, owner: r.owner_name || 'A participant', perm: r.editable ? 'edit' : 'view',
      vis: true, _from: r.owner_id, _id: r.item_id });
    const shown = !isLead() && allFrozen(r.data.set || {}) && Array.isArray(r.data.snap) ? r.data.snap : anns;
    for (const a of shown) S.anns.push({ ...a, id: fidOf(r.owner_id, a.id), set: fid, _from: r.owner_id, _oid: a.id, _by: a.uid,
      _mine: a.uid === me.user_id });
    SHARED_BASE.set(shKey(r.owner_id, week, 'set', r.item_id), JSON.stringify(foreignPart(S, fid)));
  }
}

// What you own of a set, as stored.
function setRow(S, st) {
  const { vis, ...set } = strip(st);
  return { set, anns: (S.anns || []).filter(a => a.set === st.id && !a._from).map(strip) };
}
// Your part of someone else's set: your notes, or (staff) the questions with your replies.
function foreignPart(S, fid) {
  const st = (S.sets || []).find(x => x.id === fid);
  const anns = (S.anns || []).filter(a => a.set === fid);
  const mine = st && st.ask ? anns : anns.filter(a => a._mine || !a._from);
  return { anns: mine.map(a => ({ ...strip(a), id: a._oid || a.id, set: st && st._id })) };
}
const noteRow = n => strip(n);

async function saveSharedItems(week, S) {
  const sent = new Set();
  for (const st of S.sets || []) {
    if (st.id === FAC_SET) continue;
    if (st._from) {
      if (!(st.perm === 'edit' || (st.ask && isStaff()))) continue;
      const key = shKey(st._from, week, 'set', st._id), part = foreignPart(S, st.id), s = JSON.stringify(part);
      if (SHARED_BASE.get(key) === s) continue;
      const cur = SHARED_ROWS.find(r => r.owner_id === st._from && r.week_key === week && r.kind === 'set' && r.item_id === st._id);
      const { error } = await sb.from('shared_items').update({ data: { ...(cur ? cur.data : {}), anns: part.anns } })
        .eq('course_id', course.id).eq('owner_id', st._from).eq('week_key', week).eq('kind', 'set').eq('item_id', st._id);
      if (error) throw error;
      SHARED_BASE.set(key, s);
      continue;
    }
    if (st.owner !== 'You') continue;
    const key = shKey(me.user_id, week, 'set', st.id);
    const row = setRow(S, st), s = JSON.stringify(row);
    const audience = audienceOf(st);
    if (audience === 'private' && !row.anns.length) continue;   // nothing in it to keep
    sent.add(key);
    if (SHARED_BASE.get(key) === s) continue;
    // A set shared only as frozen copies: others see it as it was when shared.
    let snap;
    if (audience !== 'private' && allFrozen(st)) {
      let prev = null;
      try { prev = JSON.parse(SHARED_BASE.get(key) || 'null'); } catch (e) { /* none */ }
      const old = SHARED_ROWS.find(r => r.owner_id === me.user_id && r.week_key === week && r.kind === 'set' && r.item_id === st.id);
      snap = prev && old && Array.isArray(old.data.snap) && JSON.stringify(prev.set.shares) === JSON.stringify(row.set.shares)
        ? old.data.snap : row.anns;
    }
    const data = snap ? { ...row, snap } : row;
    await upsert('shared_items', { course_id: course.id, owner_id: me.user_id, week_key: week, kind: 'set', item_id: st.id,
      audience, editable: (st.shares || []).some(x => /edit/i.test(x.mode || '')), recipients: [], data },
      'course_id,owner_id,week_key,kind,item_id');
    rememberRow(week, 'set', st.id, data);
    SHARED_BASE.set(key, s);
  }
  for (const n of S.sshare || []) {
    if (n._from || !n.id) continue;
    const key = shKey(me.user_id, week, 'note', n.id);
    sent.add(key);
    const data = noteRow(n), s = JSON.stringify(data);
    if (SHARED_BASE.get(key) === s) continue;
    const recipients = n.aud === 'people' ? [...new Set((n.to || []).map(x => NAME_UID.get(x)).filter(Boolean))] : [];
    await upsert('shared_items', { course_id: course.id, owner_id: me.user_id, week_key: week, kind: 'note', item_id: String(n.id),
      audience: n.aud === 'people' ? 'people' : 'staff', editable: false, recipients, data }, 'course_id,owner_id,week_key,kind,item_id');
    SHARED_BASE.set(key, s);
  }
  // Sets you removed and notes you stopped sharing.
  for (const key of [...SHARED_BASE.keys()]) {
    const [owner, wk, kind, item] = key.split('|');
    if (owner !== me.user_id || wk !== week || sent.has(key)) continue;
    const { error } = await sb.from('shared_items').delete().eq('course_id', course.id).eq('owner_id', me.user_id)
      .eq('week_key', week).eq('kind', kind).eq('item_id', item);
    if (error) throw error;
    SHARED_BASE.delete(key);
    SHARED_ROWS = SHARED_ROWS.filter(r => !(r.owner_id === me.user_id && r.week_key === week && r.kind === kind && r.item_id === item));
  }
}
function rememberRow(week, kind, item, data) {
  const r = SHARED_ROWS.find(x => x.owner_id === me.user_id && x.week_key === week && x.kind === kind && x.item_id === item);
  if (r) r.data = data; else SHARED_ROWS.push({ owner_id: me.user_id, week_key: week, kind, item_id: item, data });
}

const timers = new Map();
function queueSave(k) {
  clearTimeout(timers.get(k));
  timers.set(k, setTimeout(() => save(k).catch(err => warn('Could not save your changes: ' + err.message)), 700));
}

async function upsert(table, row, conflict) {
  const { error } = await sb.from(table).upsert(row, { onConflict: conflict });
  if (error) throw error;
}
const userRow = (key, data) => ({ course_id: course.id, user_id: me.user_id, key, data });

async function save(k) {
  const raw = STORE.get(k);
  if (raw == null) {
    if (isTextKey(k) && isStaff())
      await sb.from('reading_texts').delete().eq('course_id', course.id).eq('reading_key', k.slice(9));
    else if (PERSONAL_KEYS.has(k) || isWeekKey(k) || isLabKey(k))
      await sb.from('user_state').delete().eq('course_id', course.id).eq('user_id', me.user_id).eq('key', k);
    return;
  }
  let val;
  try { val = JSON.parse(raw); } catch { val = raw; }

  if (k === 'pup-proto-global') {
    const { cur, ...rest } = val;
    if (cur != null) await upsert('user_state', userRow('cur', cur), 'course_id,user_id,key');
    if (isStaff()) await saveShared(k, rest);
    // A renamed course shows its new name in everyone's course list too.
    const t = String(rest.title || '').trim();
    if (isLead() && t && t !== course.title) {
      const { error } = await sb.from('courses').update({ title: t }).eq('id', course.id);
      if (!error) { course.title = t; document.title = t; }
    }
  } else if (k === WIKI_KEY) {
    await saveWiki(val);
  } else if (k === 'pup-proto-layers') {
    // Text layers in force: only the course lead writes them (a database trigger checks too).
    if (isLead()) await saveShared(k, val);
  } else if (SHARED_KEYS.has(k)) {
    if (isStaff()) await saveShared(k, val);
  } else if (k === LABSOL) {
    if (isStaff()) await upsert('staff_content', { course_id: course.id, key: k, data: val }, 'course_id,key');
  } else if (STAFF_KEYS.has(k)) {
    if (isStaff()) {
      const { inst, lead, roster, ...rest } = val;
      await saveClassList(roster || []);
      await upsert('staff_content', { course_id: course.id, key: k, data: rest }, 'course_id,key');
    }
  } else if (isWeekKey(k)) {
    // Keep a full personal copy (the week's shared settings included, as a
    // fallback); the shared copy wins on load. Facilitator notes live only in
    // the shared copy.
    // Answers sent for grading also go to week_submissions; other people's
    // (which staff see for grading) stay out of the personal copy.
    const personal = { ...val, anns: (val.anns || []).filter(a => a.set !== FAC_SET && !a._from && !isForeignSet(val, a.set)),
      sets: (val.sets || []).filter(x => !x._from),
      sshare: (val.sshare || []).filter(x => !x._from),
      subs: (val.subs || []).filter(x => !x._from), qsubs: (val.qsubs || []).filter(x => !x._from) };
    await upsert('user_state', userRow(k, personal), 'course_id,user_id,key');
    await saveSubmissions(k, val);
    await saveSharedItems(k, val);
    if (isStaff()) await saveShared('week:' + k, sharedOfWeek(val));
  } else if (isTextKey(k)) {
    if (isStaff()) await upsert('reading_texts',
      { course_id: course.id, reading_key: k.slice(9), body: val }, 'course_id,reading_key');
  } else {
    await upsert('user_state', userRow(k, val), 'course_id,user_id,key');
  }
}

async function saveShared(key, data) {
  const s = JSON.stringify(data);
  if (BASE.get(key) === s) return;
  await upsert('course_content', { course_id: course.id, key, data }, 'course_id,key');
  BASE.set(key, s);
}

function warn(msg, ms = 8000) {
  console.warn(msg);
  let w = $('#cloudWarn');
  if (!w) {
    w = document.createElement('div');
    w.id = 'cloudWarn';
    w.style.cssText = 'position:fixed;bottom:12px;left:12px;right:12px;z-index:9997;background:#e57858;color:#fff;padding:10px 14px;font-family:system-ui';
    document.body.appendChild(w);
  }
  w.textContent = msg;
  w.style.whiteSpace = 'pre-wrap';
  clearTimeout(w._t);
  if (ms) w._t = setTimeout(() => w.remove(), ms);
}

// Show unexpected errors on the page, so they can be reported.
addEventListener('error', e => warn('Something went wrong: ' + (e.message || e.error) +
  (e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno}:${e.colno})` : ''), 0));
addEventListener('unhandledrejection', e => warn('Something went wrong: ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason), 0));

// Flush pending saves when leaving the page.
addEventListener('pagehide', () => { for (const [k, t] of timers) { clearTimeout(t); save(k); } });

// ---------------------------------------------------------------- storage bridge
function installStorageBridge() {
  const P = Storage.prototype;
  const get = P.getItem, set = P.setItem, rem = P.removeItem;
  P.getItem = function (k) {
    if (this === window.localStorage && managed(k)) return STORE.has(k) ? STORE.get(k) : null;
    return get.call(this, k);
  };
  P.setItem = function (k, v) {
    if (this === window.localStorage && managed(k)) {
      v = String(v);
      if (STORE.get(k) === v) return;
      STORE.set(k, v);
      queueSave(k);
      return;
    }
    return set.call(this, k, v);
  };
  P.removeItem = function (k) {
    if (this === window.localStorage && managed(k)) {
      if (!STORE.has(k)) return;
      STORE.delete(k);
      queueSave(k);
      return;
    }
    return rem.call(this, k);
  };
  // The prototype's role and facilitator pickers become the real ones.
  sessionStorage.setItem('pup-role', ROLE_LETTER[me.role]);
  if (isStaff()) sessionStorage.setItem('pup-inst', tagOf(me));
}

// ---------------------------------------------------------------- account bar and People pane
const initials = name => {
  const w = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((w[0] || '?')[0] + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase();
};
const picHtml = () => me.avatar_url
  ? `<img src="${esc(me.avatar_url)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(document.createTextNode('${esc(initials(me.display_name)).replace(/'/g, '')}'))">`
  : esc(initials(me.display_name));

function accountBar(email) {
  const row = document.querySelector('header.top .row');
  if (!row) return;
  const span = document.createElement('span');
  span.id = 'acct';
  span.innerHTML = (isStaff() ? `<button id="acctPeople">People${pendingCount() ? ` (${pendingCount()} waiting)` : ''}</button>` : '') +
    `<button id="acctPic" title="${esc(me.display_name || email)}: account menu" aria-label="Account menu (${esc(me.display_name || email)})">${picHtml()}</button>`;
  row.appendChild(span);
  acctMenu(email);
  if (isStaff()) $('#acctPeople').onclick = openPeople;
}

// The profile circle opens a small menu: the profile page, the colour theme
// (moved here from the header) and Sign out.
function acctMenu(email) {
  const pic = $('#acctPic');
  const wrap = document.createElement('span');
  wrap.id = 'acctWrap';
  pic.replaceWith(wrap);
  wrap.appendChild(pic);
  pic.setAttribute('aria-haspopup', 'true');
  pic.setAttribute('aria-expanded', 'false');
  pic.setAttribute('aria-controls', 'acctMenu');
  const menu = document.createElement('div');
  menu.id = 'acctMenu';
  menu.hidden = true;
  menu.innerHTML = `<div class="am-who"><b>${esc(me.display_name || email)}</b><small>${esc(ROLE_NAME[me.role])}</small></div>
    <button id="amProfile" class="am-item">Your profile</button>
    <button id="amCourses" class="am-item">All courses</button>
    <div class="am-sec" id="amTheme"><span class="am-lbl">View</span></div>
    <button id="amOut" class="am-item">Sign out</button>`;
  wrap.appendChild(menu);
  const seg = document.querySelector('header.top [aria-label="Colour theme"]');
  if (seg) $('#amTheme').appendChild(seg);
  const items = () => [...menu.querySelectorAll('button')];
  const open = on => {
    menu.hidden = !on;
    pic.setAttribute('aria-expanded', String(on));
    if (on) (items()[0] || pic).focus();
  };
  pic.onclick = e => { e.stopPropagation(); open(menu.hidden); };
  document.addEventListener('click', e => { if (!menu.hidden && !wrap.contains(e.target)) open(false); });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') { open(false); pic.focus(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const L = items(), i = L.indexOf(document.activeElement);
    L[(i + (e.key === 'ArrowDown' ? 1 : L.length - 1)) % L.length].focus();
  });
  $('#amProfile').onclick = () => { open(false); openProfile(email); };
  $('#amCourses').onclick = () => { location.href = courseUrl(''); };
  $('#amOut').onclick = signOut;
}
function refreshPic(email) {
  const b = $('#acctPic');
  if (!b) return;
  b.innerHTML = picHtml();
  b.title = `${me.display_name || email}: account menu`;
  b.setAttribute('aria-label', `Account menu (${me.display_name || email})`);
  const w = $('#acctMenu .am-who b');
  if (w) w.textContent = me.display_name || email;
}

// ---------------------------------------------------------------- profile page
async function openProfile(email) {
  const { data: mine, error } = await sb.from('class_list').select(LIST_COLS)
    .eq('course_id', course.id).eq('user_id', me.user_id).maybeSingle();
  if (error) return warn('Could not open your profile: ' + error.message);
  const r = mine ? fromDb(mine) : { name: me.display_name || '', pronouns: '', phone: '', access: '', diet: '' };
  const name = me.display_name || r.name || '';
  let box = $('#profileBox');
  if (!box) { box = document.createElement('div'); box.id = 'profileBox'; document.body.appendChild(box); }
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-labelledby', 'pfTitle');
  box.innerHTML = `<div class="pf">
    <button id="pfBack">← Back to the course</button>
    <div class="pf-top" style="margin-top:18px"><div class="pic" aria-hidden="true">${picHtml()}</div>
      <div><h1 id="pfTitle">Your profile</h1><div class="pf-note">${esc(ROLE_NAME[me.role])}${me.tag ? ' · tag ' + esc(me.tag) : ''}</div></div></div>
    <p class="pf-note">Your name shows to everyone in the course. Everything else here is seen only by the facilitators and the Course Lead, in the Class List.</p>
    <form id="pfForm" novalidate>
      <label>Name<input id="pfName" autocomplete="name" required value="${esc(name)}"></label>
      <label>Pronouns <small>Optional</small><input id="pfPron" list="pfPronList" placeholder="e.g. she/her, they/them" value="${esc(r.pronouns)}"></label>
      <datalist id="pfPronList"><option value="she/her"><option value="he/him"><option value="they/them"><option value="she/they"><option value="he/they"><option value="any pronouns"><option value="ask me"></datalist>
      <label>Email <small>The address you sign in with. It can't be changed here.</small><input id="pfEmail" type="email" readonly value="${esc(email)}"></label>
      <label>Phone <small>Optional</small><input id="pfPhone" type="tel" autocomplete="tel" value="${esc(r.phone)}"></label>
      <label>Access needs <small>Anything that would help you take part, like captions, large print or seating</small><textarea id="pfAccess">${esc(r.access)}</textarea></label>
      <label>Dietary restrictions <small>For food at sessions</small><textarea id="pfDiet">${esc(r.diet)}</textarea></label>
      <div class="pf-row"><button class="pri" type="submit" id="pfSave">Save</button><span class="pf-msg" id="pfMsg" role="status"></span></div>
    </form>
    <h2>Account</h2>
    <div class="pf-row" style="margin-top:6px"><button id="pfOut">Sign out</button></div>
  </div>`;
  let saved = false, dirty = false;
  const msg = t => { $('#pfMsg').textContent = t; };
  box.querySelectorAll('input,textarea').forEach(el => el.addEventListener('input', () => { dirty = true; msg(''); }));
  const close = () => {
    if (dirty && !confirm('Leave without saving your changes?')) return;
    box.remove();
    document.removeEventListener('keydown', onKey);
    $('#acctPic')?.focus();
    // Staff see the Class List, which this may have changed.
    if (saved && isStaff()) location.reload();
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  $('#pfBack').onclick = close;
  $('#pfOut').onclick = signOut;
  $('#pfForm').onsubmit = async e => {
    e.preventDefault();
    const v = {
      name: $('#pfName').value.trim(), pronouns: $('#pfPron').value.trim(), phone: $('#pfPhone').value.trim(),
      access: $('#pfAccess').value.trim(), diet: $('#pfDiet').value.trim(),
    };
    if (!v.name) { msg('Please enter your name.'); $('#pfName').focus(); return; }
    $('#pfSave').disabled = true;
    msg('Saving…');
    const [p, c] = await Promise.all([
      sb.from('profiles').update({ display_name: v.name }).eq('id', me.user_id),
      sb.from('class_list').upsert({ ...toDb(v), email: email, user_id: me.user_id }, { onConflict: 'course_id,user_id' }),
    ]);
    $('#pfSave').disabled = false;
    const err = p.error || c.error;
    if (err) { msg('Could not save: ' + err.message); return; }
    saved = true; dirty = false;
    me.display_name = v.name;
    refreshPic(email);
    box.querySelector('.pic').innerHTML = picHtml();
    msg('Saved.');
  };
  $('#pfName').focus();
}

let roster = [];
const pendingCount = () => roster.filter(r => r.status === 'pending').length;

async function loadRoster() {
  if (!isStaff()) return;
  const { data, error } = await sb.rpc('course_roster', { c: course.id });
  if (!error) roster = data || [];
}

async function openPeople() {
  await loadRoster();
  const invites = isLead()
    ? ((await sb.from('invitations').select('id,email,role,accepted_at').eq('course_id', course.id).order('created_at')).data || [])
    : [];
  const roleSel = (cur, id) => `<select data-role="${id}">${Object.keys(ROLE_NAME).map(r =>
    `<option value="${r}"${r === cur ? ' selected' : ''}>${ROLE_NAME[r]}</option>`).join('')}</select>`;
  const pending = roster.filter(r => r.status === 'pending');
  const current = roster.filter(r => r.status === 'approved');
  let box = $('#peopleBox');
  if (!box) { box = document.createElement('div'); box.id = 'peopleBox'; document.body.appendChild(box); }
  box.innerHTML = `<div class="pb">
    <div style="display:flex;justify-content:space-between;align-items:center"><h2 style="margin:0">People</h2><button id="pbClose">Close</button></div>
    ${isLead() ? '' : '<p>Only the Course Lead can approve, invite or change roles.</p>'}
    <h3>Waiting for approval</h3>
    ${pending.length ? `<table><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr>${pending.map(r => `<tr>
      <td>${esc(r.display_name)}</td><td>${esc(r.email)}</td><td>${isLead() ? roleSel('participant', r.user_id) : 'Participant'}</td>
      <td>${isLead() ? `<button data-approve="${r.user_id}">Approve</button> <button data-decline="${r.user_id}">Decline</button>` : ''}</td></tr>`).join('')}</table>`
      : '<p>No one is waiting.</p>'}
    ${isLead() ? `<h3>Invite someone</h3>
      <p>They join straight away when they sign in with this email.</p>
      <input id="pbEmail" type="email" placeholder="name@example.org" style="width:260px"> ${roleSel('participant', 'new')}
      <input id="pbTag" placeholder="Tag (facilitators, no spaces)" style="width:200px"> <button id="pbInvite">Invite</button>
      ${invites.length ? `<table><tr><th>Invited</th><th>Role</th><th>Status</th><th></th></tr>${invites.map(i => `<tr><td>${esc(i.email)}</td><td>${ROLE_NAME[i.role]}</td>
        <td>${i.accepted_at ? 'Joined' : 'Not signed in yet'}</td><td>${i.accepted_at ? '' : `<button data-uninvite="${i.id}">Cancel</button>`}</td></tr>`).join('')}</table>` : ''}` : ''}
    <h3>In the course</h3>
    <table><tr><th>Name</th><th>Email</th><th>Role</th><th>Tag</th><th></th></tr>${current.map(r => `<tr>
      <td>${esc(r.display_name)}</td><td>${esc(r.email)}</td>
      <td>${isLead() && r.user_id !== me.user_id ? roleSel(r.role, r.user_id) : ROLE_NAME[r.role]}</td>
      <td>${isLead() && r.role !== 'participant' ? `<input data-tag="${r.user_id}" value="${esc(r.tag || '')}" style="width:110px">` : esc(r.tag || '')}</td>
      <td>${isLead() && r.user_id !== me.user_id ? `<button data-remove="${r.user_id}">Remove</button>` : ''}</td></tr>`).join('')}</table>
    <p id="pbMsg" class="cs-msg"></p></div>`;
  const msg = t => { $('#pbMsg').textContent = t; };
  const upd = async (uid, patch) => {
    const { error } = await sb.from('course_members').update(patch).eq('course_id', course.id).eq('user_id', uid);
    if (error) msg('Could not save: ' + error.message); else openPeople();
  };
  $('#pbClose').onclick = () => { box.remove(); location.reload(); };
  box.querySelectorAll('[data-approve]').forEach(b => b.onclick = () => {
    const role = box.querySelector(`[data-role="${b.dataset.approve}"]`)?.value || 'participant';
    upd(b.dataset.approve, { status: 'approved', role, decided_at: new Date().toISOString(), decided_by: me.user_id });
  });
  box.querySelectorAll('[data-decline]').forEach(b => b.onclick = () => {
    const reason = prompt('Reason for declining (optional):') || null;
    upd(b.dataset.decline, { status: 'declined', decline_reason: reason, decided_at: new Date().toISOString(), decided_by: me.user_id });
  });
  box.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => {
    if (confirm('Remove this person from the course? Their saved work is kept.')) upd(b.dataset.remove, { status: 'removed' });
  });
  box.querySelectorAll('select[data-role]').forEach(s => {
    if (s.dataset.role === 'new' || pending.some(p => p.user_id === s.dataset.role)) return;
    s.onchange = () => upd(s.dataset.role, { role: s.value });
  });
  box.querySelectorAll('[data-tag]').forEach(i => i.onchange = () => upd(i.dataset.tag, { tag: i.value.trim() || null }));
  box.querySelectorAll('[data-uninvite]').forEach(b => b.onclick = async () => {
    await sb.from('invitations').delete().eq('id', b.dataset.uninvite); openPeople();
  });
  const inv = $('#pbInvite');
  if (inv) inv.onclick = async () => {
    const email = $('#pbEmail').value.trim().toLowerCase();
    const role = box.querySelector('[data-role="new"]').value;
    if (!email) return;
    const { error } = await sb.from('invitations').insert({ course_id: course.id, email, role, created_by: me.user_id });
    if (error) return msg('Could not invite: ' + error.message);
    const tag = $('#pbTag').value.trim();
    if (tag) msg('Invited. Set their tag here after they first sign in.'); else openPeople();
  };
}

// ---------------------------------------------------------------- courses page
// Shown when the link names no course: your courses, and for Site Admins every
// course, a form to create one and the list of Site Admins.
const STATUS_NAME = { pending: 'Waiting for approval', declined: 'Declined', approved: '' };
async function showCourses(user, note) {
  const { data: list, error } = await sb.rpc('my_courses');
  if (error) throw error;
  const admin = (await sb.rpc('is_site_admin')).data === true;
  const mine = list.filter(c => c.status);
  // Only one course and nothing else to do here: open it.
  if (!note && !admin && mine.length === 1 && mine[0].status === 'approved') {
    location.replace(courseUrl(mine[0].slug));
    return;
  }
  const row = c => `<li><a href="${esc(courseUrl(c.slug))}">${esc(c.title)}</a>
      <small>${c.status ? esc(STATUS_NAME[c.status] || ROLE_NAME[c.role] || '') : 'Not a member'}</small></li>`;
  const others = list.filter(c => !c.status);
  screen(`<h1>${esc(SITE_NAME)}</h1>
    ${note ? `<p class="cs-msg">${esc(note)}</p>` : ''}
    <h2 class="cs-h2">Your courses</h2>
    ${mine.length ? `<ul class="cs-list">${mine.map(row).join('')}</ul>`
      : '<p>You’re not in a course yet. Ask a Course Lead for their course’s link: opening it asks to join.</p>'}
    ${admin && others.length ? `<h2 class="cs-h2">Other courses</h2><ul class="cs-list">${others.map(row).join('')}</ul>` : ''}
    ${admin ? `<button class="cs-wide" id="csNew">New course</button> <button class="cs-wide" id="csAdmins" style="margin-top:8px">Site Admins</button>` : ''}
    <p class="cs-msg">Signed in as ${esc(user.email)}</p>
    <button id="csOut">Sign out</button>`);
  $('#csOut').onclick = signOut;
  if (admin) {
    $('#csNew').onclick = () => newCourseForm(user, list);
    $('#csAdmins').onclick = () => siteAdmins(user);
  }
}

const slugify = t => String(t).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const driveId = v => {
  v = String(v || '').trim();
  const m = v.match(/\/(?:d|folders)\/([A-Za-z0-9_-]{10,})/) || v.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  return m ? m[1] : (/^[A-Za-z0-9_-]{10,}$/.test(v) ? v : '');
};

function newCourseForm(user, list) {
  screen(`<h1>New course</h1>
    <label for="ncTitle">Title</label><input id="ncTitle" placeholder="e.g. Imperialism 101">
    <label for="ncSlug">Link name <small>(the end of the course’s link)</small></label><input id="ncSlug" placeholder="imperialism-101">
    <p class="cs-note" id="ncLink"></p>
    <label for="ncLead">Course Lead’s email</label><input id="ncLead" type="email" placeholder="lead@example.org" value="${esc(user.email)}">
    <label for="ncStart">Start with</label>
    <select id="ncStart"><option value="">Blank weeks</option>${list.map(c => `<option value="${esc(c.slug)}">A copy of ${esc(c.title)}</option>`).join('')}</select>
    <div id="ncWeeksRow"><label for="ncWeeks">Number of weeks</label><input id="ncWeeks" type="number" min="1" max="52" value="12"></div>
    <p class="cs-note" id="ncCopyNote" hidden>The copy gets that course’s weeks, readings, reading texts, quizzes, practice problems and Facilitator notes. Nobody’s personal work, the wiki or the class list is copied. Every week but the first starts locked.</p>
    <label for="ncFolders">Google Drive folders <small>(one link per line; members can open files inside them)</small></label>
    <textarea id="ncFolders" rows="2"></textarea>
    <label for="ncDoc">Course Syllabus Google Doc <small>(optional, can be added later)</small></label><input id="ncDoc" placeholder="https://docs.google.com/document/d/…/edit">
    <p class="cs-msg" id="ncMsg"></p>
    <button id="ncMake">Create course</button> <button id="ncBack">Back</button>`);
  let touched = false;
  const link = () => { $('#ncLink').textContent = $('#ncSlug').value ? 'Link: ' + courseUrl($('#ncSlug').value) : ''; };
  $('#ncTitle').oninput = () => { if (!touched) $('#ncSlug').value = slugify($('#ncTitle').value); link(); };
  $('#ncSlug').oninput = () => { touched = true; link(); };
  $('#ncStart').onchange = () => { const copy = !!$('#ncStart').value; $('#ncWeeksRow').hidden = copy; $('#ncCopyNote').hidden = !copy; };
  $('#ncBack').onclick = () => showCourses(user);
  $('#ncMake').onclick = async () => {
    const lines = $('#ncFolders').value.split(/\n+/).map(x => x.trim()).filter(Boolean);
    const bad = lines.find(x => !driveId(x));
    if (bad) { $('#ncMsg').textContent = 'This isn’t a Drive folder link: ' + bad; return; }
    const doc = $('#ncDoc').value.trim();
    if (doc && !driveId(doc)) { $('#ncMsg').textContent = 'That isn’t a Google Doc link.'; return; }
    $('#ncMake').disabled = true;
    $('#ncMsg').textContent = 'Creating…';
    const { data, error } = await sb.rpc('create_course', {
      p_title: $('#ncTitle').value, p_slug: $('#ncSlug').value, p_lead_email: $('#ncLead').value,
      p_drive_folders: [...new Set(lines.map(driveId))], p_syllabus_doc: doc ? driveId(doc) : null,
      p_weeks: +$('#ncWeeks').value || 12, p_copy_from: $('#ncStart').value || null,
    });
    $('#ncMake').disabled = false;
    if (error) { $('#ncMsg').textContent = error.message; return; }
    const lead = $('#ncLead').value.trim().toLowerCase();
    screen(`<h1>${esc($('#ncTitle').value)}</h1>
      <p>The course is ready. Its link is:</p>
      <p><a href="${esc(courseUrl(data))}">${esc(courseUrl(data))}</a></p>
      <p>${lead === String(user.email).toLowerCase() ? 'You’re its Course Lead.' : esc(lead) + ' becomes its Course Lead the first time they sign in with that email.'}
      Share the link with participants and Facilitators: opening it asks to join, and the Course Lead approves them under People.</p>
      <p>The Course Lead then connects Google Drive on the course’s Syllabus page.</p>
      <button id="ncOpen">Open the course</button> <button id="ncAll">All courses</button>`);
    $('#ncOpen').onclick = () => { location.href = courseUrl(data); };
    $('#ncAll').onclick = () => showCourses(user);
  };
}

async function siteAdmins(user) {
  const { data, error } = await sb.from('site_admins').select('email,added_at').order('added_at');
  if (error) throw error;
  const myEmail = String(user.email).toLowerCase();
  screen(`<h1>Site Admins</h1>
    <p>Site Admins can create courses and see every course here. They don’t join a course or see its work unless they’re also in it.</p>
    <ul class="cs-list">${data.map(a => `<li>${esc(a.email)} ${a.email === myEmail ? '<small>(you)</small>' : `<button data-rm="${esc(a.email)}">Remove</button>`}</li>`).join('')}</ul>
    <label for="saEmail">Add a Site Admin by email</label><input id="saEmail" type="email">
    <p class="cs-msg" id="saMsg"></p>
    <button id="saAdd">Add</button> <button id="saBack">Back</button>`);
  $('#saBack').onclick = () => showCourses(user);
  document.querySelectorAll('#cloudScreen [data-rm]').forEach(b => b.onclick = async () => {
    const { error } = await sb.from('site_admins').delete().eq('email', b.dataset.rm);
    if (error) $('#saMsg').textContent = error.message; else siteAdmins(user);
  });
  $('#saAdd').onclick = async () => {
    const email = $('#saEmail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { $('#saMsg').textContent = 'Enter an email address.'; return; }
    const { error } = await sb.from('site_admins').insert({ email, added_by: user.id });
    if (error) $('#saMsg').textContent = error.message; else siteAdmins(user);
  };
}

// ---------------------------------------------------------------- start
async function start() {
  addStyles();
  screen('<p>Loading…</p>');
  await loadScript(SUPABASE_JS);
  sb = window.supabase.createClient(CFG.url, CFG.key, {
    auth: { flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
  });
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return showSignIn();
  const user = session.user;

  // Which course? The link's ?course=, else the one chosen before signing in.
  let slug = urlCourse();
  if (!slug) {
    try { slug = localStorage.getItem(NEXT_KEY) || ''; localStorage.removeItem(NEXT_KEY); } catch (e) { /* private mode */ }
    if (slug) history.replaceState(null, '', courseUrl(slug));
  }
  if (!slug) return showCourses(user);

  const c = await sb.from('courses').select('id,slug,title').eq('slug', slug).maybeSingle();
  if (c.error) throw c.error;
  if (!c.data) return showCourses(user, 'There’s no course at that link. Check the link, or pick a course below.');
  course = c.data;
  document.title = course.title;
  const { data: status, error: joinErr } = await sb.rpc('join_course', { course_slug: slug });
  if (joinErr) return showSignIn('Something went wrong: ' + joinErr.message);
  if (status !== 'approved') return showWaiting(status, user.email, course.title);

  const m = await sb.from('course_members').select('user_id,role,status,tag').eq('course_id', course.id).eq('status', 'approved');
  if (m.error) throw m.error;
  const ids = m.data.map(x => x.user_id);
  const p = await sb.from('profiles').select('id,display_name,avatar_url').in('id', ids);
  const prof = Object.fromEntries((p.data || []).map(x => [x.id, x]));
  members = m.data.map(x => ({ ...x, display_name: prof[x.user_id]?.display_name || '', avatar_url: prof[x.user_id]?.avatar_url || null }));
  me = members.find(x => x.user_id === user.id);
  if (!me) return showWaiting('pending', user.email, course.title);
  // The course's Drive folders and Syllabus Doc (staff only; the server
  // function checks them again for every file).
  let settings = null;
  if (isStaff()) {
    const st = await sb.from('course_settings').select('drive_folders,syllabus_doc').eq('course_id', course.id).maybeSingle();
    settings = st.data || { drive_folders: [], syllabus_doc: null };
  }
  // Read-only handles for google.js (Drive, Docs and Slides through the course's server function).
  window.pupCloud = {
    get sb() { return sb; }, get me() { return me; }, get course() { return course; },
    get settings() { return settings; },
    // Course Lead: change the course's Drive folders and Syllabus Doc.
    async saveSettings(v) {
      const row = { course_id: course.id, drive_folders: v.drive_folders || [], syllabus_doc: v.syllabus_doc || null };
      const { error } = await sb.from('course_settings').upsert(row, { onConflict: 'course_id' });
      if (error) throw error;
      settings = { drive_folders: row.drive_folders, syllabus_doc: row.syllabus_doc };
    },
  };
  // Natural voices made ahead for each reading (see app.js ckSync and
  // .github/workflows/tts.yml): download a piece, check which are made, and
  // (staff) ask the server to make missing ones.
  window.pupTTS = {
    async get(voice, hash) {
      const { data, error } = await sb.storage.from('tts').download(`${course.id}/${voice}/${hash}.mp3`);
      if (error || !data) return null;
      return await data.arrayBuffer();
    },
    async status(voice, hashes) {
      const out = {};
      for (let i = 0; i < hashes.length; i += 1500) {
        const { data, error } = await sb.rpc('tts_status', { c: course.id, v: voice, hashes: hashes.slice(i, i + 1500) });
        if (error) throw error;
        for (const r of data || []) out[r.hash] = r.status;
      }
      return out;
    },
    async ask(rows) {
      for (let i = 0; i < rows.length; i += 500) {
        const part = rows.slice(i, i + 500).map(r => ({ course_id: course.id, ...r }));
        const { error } = await sb.from('tts_chunks').upsert(part, { onConflict: 'course_id,voice,hash', ignoreDuplicates: true });
        if (error) throw error;
      }
      // Pieces that failed before are asked for again.
      const byVoice = {};
      for (const r of rows) (byVoice[r.voice] = byVoice[r.voice] || []).push(r.hash);
      for (const [voice, hs] of Object.entries(byVoice))
        for (let i = 0; i < hs.length; i += 150)
          await sb.from('tts_chunks').update({ status: 'pending' }).eq('course_id', course.id).eq('voice', voice)
            .eq('status', 'failed').in('hash', hs.slice(i, i + 150));
    },
  };
  // Quiz screen log: the quiz page records each click-out here, and staff
  // read everyone's (the database lets participants read only their own).
  let qChain = Promise.resolve();
  window.pupQuiz = {
    log(week, windowAt, row) {
      qChain = qChain.then(async () => {
        const { error } = await sb.from('quiz_screen_log').upsert(
          { course_id: course.id, week_key: week, user_id: me.user_id, window_at: windowAt, ...row },
          { onConflict: 'course_id,week_key,user_id,window_at' });
        if (error) console.warn('quiz screen log', error.message);
      }).catch(() => {});
      return qChain;
    },
    async list(week) {
      const { data, error } = await sb.from('quiz_screen_log')
        .select('user_id,window_at,started_at,submitted_at,away_count,away,secs,score')
        .eq('course_id', course.id).eq('week_key', week).order('started_at');
      if (error) throw error;
      const name = Object.fromEntries(members.map(m => [m.user_id, m.display_name || 'Someone']));
      return data.map(r => ({ ...r, name: name[r.user_id] || 'Someone' }));
    },
  };

  await loadAll(user.id);
  sendEarlierSubmissions().catch(err => warn('Could not send your earlier answers for grading: ' + err.message));
  await loadRoster();
  installStorageBridge();
  $('#cloudScreen')?.remove();
  // Week module types (modules.js is the registry; each type registers itself).
  for (const f of MODULE_SCRIPTS) await loadScript(f + BUILD);
  await loadScript('app.js' + BUILD);
  accountBar(user.email);
}

start().catch(err => {
  console.error(err);
  screen(`<h1>${esc(course ? course.title : SITE_NAME)}</h1><p>The course couldn't load: ${esc(err.message || err)}</p>
    <button onclick="location.reload()">Try again</button>`);
});
})();
