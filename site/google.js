// Google Drive, Docs and Slides for the course app, through the course's own
// server function (supabase/functions/google) instead of Claude connectors.
// The Course Lead connects one Google account once; after that every approved
// member can open the course's Drive files, and staff can sync the Course
// Syllabus Doc and slide notes. Nobody else needs a Google connection.
(() => {
'use strict';
const FN = 'https://eubjcsknvlzgyyyvwwks.supabase.co/functions/v1/google';
const KEY = 'sb_publishable_wROWBG-8bgGgkhJBuU7F5g_Vd5GOb_s';   // public by design

const fail = (code, message, extra) => Object.assign(new Error(message || code), { code }, extra || {});

async function token() {
  const sb = window.pupCloud && window.pupCloud.sb;
  if (!sb) throw fail('signed_out');
  const { data: { session } } = await sb.auth.getSession();
  if (!session) throw fail('signed_out');
  return session.access_token;
}
async function post(body) {
  let r;
  try {
    r = await fetch(FN, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: KEY, authorization: 'Bearer ' + await token() },
      body: JSON.stringify({ course: window.pupCloud && window.pupCloud.course ? window.pupCloud.course.slug : undefined, ...body }),
    });
  } catch (e) {
    if (e && e.code) throw e;
    throw fail('offline', 'The course’s Google service couldn’t be reached.');
  }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw fail(j.error || (r.status === 404 ? 'not_deployed' : 'server_error'), j.message || ('HTTP ' + r.status), { status: r.status });
  }
  return r;
}
async function call(action, body) { return (await post({ action, ...(body || {}) })).json(); }

// A Drive file as a Blob. Google Slides decks come back as .pptx.
const FILES = new Map();
function file(id) {
  if (!FILES.has(id)) {
    const p = (async () => {
      const r = await post({ action: 'file', id });
      const blob = await r.blob();
      return { blob, name: decodeURIComponent(r.headers.get('x-file-name') || ''), type: r.headers.get('x-file-type') || blob.type };
    })();
    FILES.set(id, p);
    p.catch(() => FILES.delete(id));
    // keep only a few in memory; the app keeps its own copies in IndexedDB
    if (FILES.size > 6) FILES.delete(FILES.keys().next().value);
  }
  return FILES.get(id);
}

// ---------------------------------------------------------------- connecting (Course Lead)
let ST = null, GIS = null;
function loadGis() {
  return GIS || (GIS = new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.onload = ok;
    s.onerror = () => { GIS = null; no(fail('offline', 'Google’s sign-in script didn’t load.')); };
    document.head.appendChild(s);
  }));
}
async function status(fresh) {
  if (!ST || fresh) ST = call('status').catch(e => { ST = null; throw e; });
  return ST;
}
// Call when the Connect button appears, so the click can open Google's window
// straight away (browsers block pop-ups that open after a wait).
function prepare() { return Promise.all([status(), loadGis()]).catch(() => {}); }
async function connect() {
  const st = await status();
  if (!st.client_id) throw fail('not_set_up');
  await loadGis();
  return new Promise((ok, no) => {
    const client = google.accounts.oauth2.initCodeClient({
      client_id: st.client_id,
      scope: st.scopes,
      ux_mode: 'popup',
      select_account: true,
      callback: async r => {
        if (r.error) return no(fail(r.error === 'access_denied' ? 'cancelled' : r.error, r.error_description));
        try { const j = await call('connect', { code: r.code }); ST = null; ok(j); } catch (e) { no(e); }
      },
      error_callback: e => no(fail(e && e.type === 'popup_closed' ? 'cancelled' : (e && e.type) || 'cancelled', e && e.message)),
    });
    client.requestCode();
  });
}
async function disconnect() { const j = await call('disconnect'); ST = null; return j; }

// ---------------------------------------------------------------- messages
const folderName = () => {
  const t = window.pupCloud && window.pupCloud.course && window.pupCloud.course.title;
  return t ? 'the “' + t + '” course’s Drive folders' : 'the course’s Drive folders';
};
const lead = () => window.pupCloud && window.pupCloud.me && window.pupCloud.me.role === 'lead';
function explain(e) {
  const c = e && e.code;
  const fix = lead() ? 'Connect it on the Syllabus page, under Google Drive.' : 'Ask the Course Lead to connect it on the Syllabus page.';
  switch (c) {
    case 'not_connected': return 'The course’s Google Drive isn’t connected yet. ' + fix;
    case 'needs_reconnect': return 'The course’s Google connection has expired or lost access. ' + (lead() ? 'Reconnect it on the Syllabus page, under Google Drive.' : 'Ask the Course Lead to reconnect it on the Syllabus page.');
    case 'not_allowed': return 'This file isn’t in ' + folderName() + ', so it can’t be shown here. Move it into that folder in Drive' + (lead() ? ', or add its folder under Course settings on the Syllabus page.' : '.');
    case 'not_found': return 'Google Drive couldn’t find this file, or the connected Google account can’t open it.';
    case 'google_forbidden': return 'The connected Google account can’t open this file. Share it with that account in Drive.';
    case 'forbidden': return 'Only staff can do this.';
    case 'signed_out': return 'Your sign-in has run out. Reload the page and sign in again.';
    case 'not_deployed': case 'not_set_up': return 'The course’s Google service isn’t set up yet.';
    case 'offline': return 'The course’s Google service couldn’t be reached. Check your connection and try again.';
    case 'cancelled': return 'Google sign-in was closed before it finished.';
    case 'missing_scopes': return 'Google didn’t grant all the access the course needs (' + (e.message || '') + '). Connect again and tick every box.';
    case 'no_refresh_token': return 'Google didn’t send a lasting key. Remove this app’s access at myaccount.google.com/connections, then connect again.';
    case 'not_a_file': return 'That Drive item is a Google Doc or Sheet, not a file the app can open.';
    default: return 'Google Drive didn’t answer as expected' + (e && e.message && e.message !== c ? ': ' + e.message : '.');
  }
}

window.pupGoogle = { call, file, status, prepare, connect, disconnect, explain };
})();
