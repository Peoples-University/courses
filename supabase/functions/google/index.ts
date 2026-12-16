// Google Drive, Docs and Slides for the course app, without Claude connectors.
//
// The Course Lead connects a Google account once (Syllabus page > "Connect
// Google Drive"). This function keeps that account's refresh token in
// public.google_connection (server only) and uses it to:
//   - serve course files from Drive (reading PDFs, video copies, slide decks
//     exported as .pptx) to approved members of the course;
//   - read and write the Course Syllabus Doc and slide speaker notes for staff.
//
// Members only ever reach files inside their course's Drive folders
// (course_settings.drive_folders), so the Lead's other files stay private.
//
// Secrets (Supabase dashboard > Edge Functions > Secrets):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   the Google sign-in client
// Supabase provides SUPABASE_URL, SUPABASE_ANON_KEY and
// SUPABASE_SERVICE_ROLE_KEY itself.

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';

// The course comes from each request (`course`: its link name). Without one,
// the first course is used, so older pages keep working.
const DEFAULT_COURSE = Deno.env.get('COURSE_SLUG') ?? 'political-economy-101';
// Each course's Drive folders (anything inside them, at any depth, can be
// served to its members) and its Course Syllabus Doc live in
// public.course_settings, set when the course is created.
const ORIGINS = new Set([
  'https://peoples-university.github.io',
  'http://localhost:8000', 'http://127.0.0.1:8000',
]);
export const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/drive.readonly',
  // Lets the server add files it makes itself (Lab submissions) to the course folder.
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/documents',
  'https://www.googleapis.com/auth/presentations',
].join(' ');
const COLAB = 'application/vnd.google.colaboratory';
const FOLDER = 'application/vnd.google-apps.folder';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

const env = (k: string) => Deno.env.get(k) ?? '';
// Newer projects may only have the new-style keys, passed as JSON objects.
const newKey = (k: string) => { try { return JSON.parse(env(k)).default ?? ''; } catch { return ''; } };
const serviceKey = () => env('SUPABASE_SERVICE_ROLE_KEY') || newKey('SUPABASE_SECRET_KEYS');
const admin = () => createClient(env('SUPABASE_URL'), serviceKey(), { auth: { persistSession: false } });

class Fail extends Error {
  constructor(public code: string, public status = 400, msg?: string) { super(msg ?? code); }
}

function cors(req: Request): Record<string, string> {
  const o = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.has(o) ? o : 'https://peoples-university.github.io',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Expose-Headers': 'x-file-name, x-file-type',
    'Vary': 'Origin',
  };
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), 'content-type': 'application/json' } });

// ------------------------------------------------------------------ caller
type Caller = { uid: string; course: string; role: string; folders: string[]; doc: string | null };
async function caller(req: Request, b: Record<string, any>): Promise<Caller> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) throw new Fail('signed_out', 401);
  // Ask the database as the caller, so membership comes from the same
  // privacy rules the app uses, not from anything the page says.
  const sb: SupabaseClient = createClient(env('SUPABASE_URL'),
    env('SUPABASE_ANON_KEY') || newKey('SUPABASE_PUBLISHABLE_KEYS') || (req.headers.get('apikey') ?? ''), {
    global: { headers: { Authorization: auth } }, auth: { persistSession: false },
  });
  const { data: u, error: ue } = await sb.auth.getUser(auth.slice(7));
  if (ue || !u?.user) throw new Fail('signed_out', 401);
  const slug = String(b.course ?? '') || DEFAULT_COURSE;
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Fail('not_member', 403);
  const { data: c } = await sb.from('courses').select('id').eq('slug', slug).maybeSingle();
  if (!c) throw new Fail('not_member', 403);
  const { data: role } = await sb.rpc('my_role', { c: c.id });
  if (!role) throw new Fail('not_member', 403);
  const { data: set } = await admin().from('course_settings').select('drive_folders,syllabus_doc').eq('course_id', c.id).maybeSingle();
  return { uid: u.user.id, course: c.id, role: String(role), folders: set?.drive_folders ?? [], doc: set?.syllabus_doc ?? null };
}
const isStaff = (c: Caller) => c.role === 'facilitator' || c.role === 'lead';
function need(c: Caller, what: 'staff' | 'lead') {
  if (what === 'lead' ? c.role !== 'lead' : !isStaff(c)) throw new Fail('forbidden', 403);
}

// ------------------------------------------------------------------ Google token
let TOKEN: { course: string; at: string; exp: number } | null = null;
async function googleToken(course: string): Promise<string> {
  if (TOKEN && TOKEN.course === course && TOKEN.exp > Date.now() + 60_000) return TOKEN.at;
  const { data } = await admin().from('google_connection').select('refresh_token').eq('course_id', course).maybeSingle();
  if (!data) throw new Fail('not_connected', 409);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'),
      refresh_token: data.refresh_token, grant_type: 'refresh_token',
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === 'invalid_grant') throw new Fail('needs_reconnect', 409);
    throw new Fail('google_error', 502, j.error_description || j.error || 'token refresh failed');
  }
  TOKEN = { course, at: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return TOKEN.at;
}
async function g(course: string, url: string, init: RequestInit = {}): Promise<Response> {
  const at = await googleToken(course);
  const r = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${at}` } });
  if (r.ok) return r;
  const t = await r.text();
  let msg = t.slice(0, 300);
  try { msg = JSON.parse(t).error?.message ?? msg; } catch { /* plain text */ }
  if (r.status === 404) throw new Fail('not_found', 404, msg);
  if (r.status === 401) { TOKEN = null; throw new Fail('needs_reconnect', 409, msg); }
  if (r.status === 403) throw new Fail(/insufficient|scope/i.test(msg) ? 'needs_reconnect' : 'google_forbidden', 403, msg);
  throw new Fail('google_error', 502, msg);
}
const gj = async (course: string, url: string, init?: RequestInit) => (await g(course, url, init)).json();

// ------------------------------------------------------------------ what members may open
type Meta = { id: string; name: string; mimeType: string; parents?: string[]; size?: string };
const DRIVE = 'https://www.googleapis.com/drive/v3/files/';
const metaOf = (course: string, id: string): Promise<Meta> =>
  gj(course, `${DRIVE}${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name,mimeType,parents,size`);
const INSIDE = new Map<string, { ok: boolean; t: number }>();
async function inCourseFolders(c: Caller, id: string, depth = 0): Promise<boolean> {
  if (c.folders.includes(id)) return true;
  const course = c.course, key = course + ':' + id;
  const hit = INSIDE.get(key);
  if (hit && Date.now() - hit.t < 30 * 60_000) return hit.ok;
  let ok = false;
  if (depth < 12) {
    const m = await metaOf(course, id).catch((e) => {
      // a folder the account can't see just ends the walk; a broken connection is reported
      if (e instanceof Fail && (e.code === 'not_found' || e.code === 'google_forbidden')) return null;
      throw e;
    });
    for (const p of m?.parents ?? []) if (await inCourseFolders(c, p, depth + 1)) { ok = true; break; }
  }
  INSIDE.set(key, { ok, t: Date.now() });
  return ok;
}
// A folder named "Staff Only" (anywhere inside the course folders) holds what
// participants must not open, such as Lab solutions: only staff get its files.
const STAFF_ONLY = /^staff only\b/i;
const STAFFONLY = new Map<string, { yes: boolean; t: number }>();
async function inStaffOnly(c: Caller, id: string, depth = 0): Promise<boolean> {
  if (c.folders.includes(id) || depth > 12) return false;
  const key = c.course + ':' + id;
  const hit = STAFFONLY.get(key);
  if (hit && Date.now() - hit.t < 30 * 60_000) return hit.yes;
  const m = await metaOf(c.course, id);
  let yes = m.mimeType === FOLDER && STAFF_ONLY.test(m.name.trim());
  if (!yes) for (const p of m.parents ?? []) if (await inStaffOnly(c, p, depth + 1)) { yes = true; break; }
  STAFFONLY.set(key, { yes, t: Date.now() });
  return yes;
}
async function mayOpen(c: Caller, id: string, docOk = false) {
  if (docOk && c.doc && id === c.doc) return;
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new Fail('bad_id');
  if (!(await inCourseFolders(c, id))) throw new Fail('not_allowed', 403);
}


// ------------------------------------------------------------------ Lab submissions
const q = (v: string) => "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
async function folderIn(course: string, parent: string, name: string): Promise<string> {
  const found = await gj(course, `${DRIVE}?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=` +
    encodeURIComponent(`${q(parent)} in parents and name = ${q(name)} and mimeType = '${FOLDER}' and trashed = false`));
  if (found.files?.length) return found.files[0].id;
  const made = await gj(course, `${DRIVE}?supportsAllDrives=true&fields=id`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
  });
  return made.id;
}
async function putNotebook(course: string, existing: string | null, meta: { name: string; parents: string[] }, body: string): Promise<string> {
  if (existing) {
    try {
      const r = await gj(course, `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing)}?uploadType=media&supportsAllDrives=true&fields=id`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body,
      });
      // keep the name up to date (a renamed participant or Lab)
      await g(course, `${DRIVE}${encodeURIComponent(existing)}?supportsAllDrives=true`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: meta.name }),
      }).catch(() => {});
      return r.id;
    } catch (e) {
      if (!(e instanceof Fail && (e.code === 'not_found' || e.code === 'google_forbidden'))) throw e;
    }
  }
  const boundary = 'lab' + crypto.randomUUID();
  const multipart = `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ ...meta, mimeType: COLAB }) +
    `\r\n--${boundary}\r\ncontent-type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  const r = await gj(course, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id', {
    method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body: multipart,
  });
  return r.id;
}
// ------------------------------------------------------------------ course videos
// The same folder names the first course already uses, made if missing.
export const VIDEO_FOLDERS = { top: 'Videos', full: 'Originals', part: 'Video Playback Parts (for the course app)' };
async function videoFolder(course: string, root: string, kind: 'full' | 'part'): Promise<string> {
  const top = await folderIn(course, root, VIDEO_FOLDERS.top);
  return folderIn(course, top, kind === 'part' ? VIDEO_FOLDERS.part : VIDEO_FOLDERS.full);
}
const safeName = (v: unknown, max = 80) => String(v ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// ------------------------------------------------------------------ actions
async function handle(req: Request, c: Caller, b: Record<string, any>): Promise<Response> {
  switch (b.action) {
    case 'status': {
      const { data } = await admin().from('google_connection').select('email,connected_at').eq('course_id', c.course).maybeSingle();
      return json(req, {
        connected: !!data, client_id: env('GOOGLE_CLIENT_ID'), scopes: SCOPES,
        ...(data && isStaff(c) ? { email: data.email, connected_at: data.connected_at } : {}),
      });
    }
    case 'connect': {
      need(c, 'lead');
      // Codes from Google's pop-up are exchanged with redirect_uri "postmessage";
      // fall back to the page's origin if Google expects that instead.
      const exchange = (redirect_uri: string) => fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        body: new URLSearchParams({
          code: String(b.code ?? ''), client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'),
          redirect_uri, grant_type: 'authorization_code',
        }),
      });
      let r = await exchange('postmessage');
      let j = await r.json().catch(() => ({}));
      const origin = req.headers.get('origin') ?? '';
      if (!r.ok && j.error === 'redirect_uri_mismatch' && ORIGINS.has(origin)) {
        r = await exchange(origin);
        j = await r.json().catch(() => ({}));
      }
      if (!r.ok) throw new Fail('google_error', 502, j.error_description || j.error || 'code exchange failed');
      const granted = String(j.scope ?? '');
      const missing = SCOPES.split(' ').filter((s) => s.startsWith('https://') && !granted.includes(s));
      if (missing.length) throw new Fail('missing_scopes', 400, missing.map((s) => s.split('/').pop()).join(', '));
      let email: string | null = null;
      try { email = JSON.parse(atob(String(j.id_token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email ?? null; } catch { /* no id token */ }
      const db = admin();
      let refresh = j.refresh_token as string | undefined;
      if (!refresh) {
        // Google sends a refresh token only the first time an account agrees.
        const { data } = await db.from('google_connection').select('refresh_token,email').eq('course_id', c.course).maybeSingle();
        if (data && data.email === email) refresh = data.refresh_token;
      }
      if (!refresh) throw new Fail('no_refresh_token', 400);
      const { error } = await db.from('google_connection').upsert({
        course_id: c.course, refresh_token: refresh, email, scopes: granted, connected_by: c.uid, connected_at: new Date().toISOString(),
      });
      if (error) throw new Fail('db_error', 500, error.message);
      TOKEN = null; INSIDE.clear();
      return json(req, { connected: true, email });
    }
    case 'disconnect': {
      need(c, 'lead');
      const db = admin();
      const { data } = await db.from('google_connection').select('refresh_token').eq('course_id', c.course).maybeSingle();
      if (data) await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(data.refresh_token), { method: 'POST' }).catch(() => {});
      await db.from('google_connection').delete().eq('course_id', c.course);
      TOKEN = null; INSIDE.clear();
      return json(req, { connected: false });
    }
    case 'file': {
      // Any approved member: a file in the course's Drive folders. Google
      // Slides decks come back as .pptx (export: "pptx").
      const id = String(b.id ?? '');
      await mayOpen(c, id);
      // Fail closed: if we can't tell whether it's in a Staff Only folder, refuse.
      if (!isStaff(c) && await inStaffOnly(c, id).catch(() => true)) throw new Fail('not_allowed', 403);
      const m = await metaOf(c.course, id);
      let r: Response, type = m.mimeType, name = m.name;
      if (m.mimeType === 'application/vnd.google-apps.presentation') {
        r = await g(c.course, `${DRIVE}${encodeURIComponent(id)}/export?mimeType=${encodeURIComponent(PPTX)}`);
        type = PPTX; name += '.pptx';
      } else if (m.mimeType.startsWith('application/vnd.google-apps.')) {
        throw new Fail('not_a_file', 400);
      } else {
        r = await g(c.course, `${DRIVE}${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`);
      }
      return new Response(r.body, {
        headers: {
          ...cors(req), 'content-type': type, 'x-file-type': type,
          'x-file-name': encodeURIComponent(name), 'cache-control': 'private, max-age=3600',
          ...(r.headers.get('content-length') ? { 'content-length': r.headers.get('content-length')! } : {}),
        },
      });
    }
    case 'meta': {
      need(c, 'staff');
      const id = String(b.id ?? '');
      await mayOpen(c, id);
      const m = await metaOf(c.course, id);
      return json(req, { id: m.id, name: m.name, mimeType: m.mimeType, staffOnly: await inStaffOnly(c, id) });
    }
    case 'doc_get': {
      need(c, 'staff');
      const id = String(b.id ?? '');
      await mayOpen(c, id, true);
      return json(req, await gj(c.course, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(id)}?includeTabsContent=true`));
    }
    case 'doc_update': {
      need(c, 'staff');
      const id = String(b.id ?? '');
      await mayOpen(c, id, true);
      return json(req, await gj(c.course, `https://docs.googleapis.com/v1/documents/${encodeURIComponent(id)}:batchUpdate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requests: b.requests ?? [], ...(b.writeControl ? { writeControl: b.writeControl } : {}) }),
      }));
    }
    case 'slides_get': {
      need(c, 'staff');
      const id = String(b.id ?? '');
      await mayOpen(c, id);
      const f = Array.isArray(b.fields) ? b.fields.join(',') : String(b.fields ?? '');
      return json(req, await gj(c.course, `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(id)}${f ? '?fields=' + encodeURIComponent(f) : ''}`));
    }
    case 'slides_update': {
      need(c, 'staff');
      const id = String(b.id ?? '');
      await mayOpen(c, id);
      return json(req, await gj(c.course, `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(id)}:batchUpdate`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requests: b.requests ?? [] }),
      }));
    }
    case 'lab_submit': {
      // Any approved member: copy their finished Lab notebook into the course
      // Drive's Submissions folder and record it for grading.
      const module = String(b.module ?? ''), week = String(b.week ?? '');
      if (!/^[a-z][a-z0-9]*-[A-Za-z0-9_-]{1,40}$/.test(module) || !/^[A-Za-z0-9_-]{1,40}$/.test(week)) throw new Fail('bad_request');
      const nb = b.notebook;
      if (!nb || typeof nb !== 'object' || !Array.isArray(nb.cells)) throw new Fail('bad_notebook');
      const body = JSON.stringify(nb);
      if (body.length > 8_000_000) throw new Fail('too_big', 413, 'The notebook is over 8 MB. Clear large outputs (Edit, Clear all outputs) and submit again.');
      if (!c.folders.length) throw new Fail('no_drive_folder', 409);
      const db = admin();
      const { data: prof } = await db.from('profiles').select('display_name').eq('id', c.uid).maybeSingle();
      const { data: u } = await db.auth.admin.getUserById(c.uid).catch(() => ({ data: null as any }));
      const who = safeName(prof?.display_name) || safeName(u?.user?.email) || 'Participant';
      const title = safeName(b.title) || 'Lab';
      const { data: old } = await db.from('lab_submissions').select('drive_file_id')
        .eq('course_id', c.course).eq('module_id', module).eq('user_id', c.uid).maybeSingle();
      const subs = await folderIn(c.course, c.folders[0], 'Submissions');
      const labFolder = await folderIn(c.course, subs, title);
      const fileId = await putNotebook(c.course, old?.drive_file_id ?? null, { name: `${title} – ${who}.ipynb`, parents: [labFolder] }, body);
      const row = {
        course_id: c.course, module_id: module, user_id: c.uid, week_key: week, lab_title: title, user_name: who,
        notebook: nb, drive_file_id: fileId, submitted_at: new Date().toISOString(), status: 'submitted',
      };
      const { error } = await db.from('lab_submissions').upsert(row, { onConflict: 'course_id,module_id,user_id' });
      if (error) throw new Fail('db_error', 500, error.message);
      return json(req, { drive_file_id: fileId, submitted_at: row.submitted_at, status: 'submitted', name: `${title} – ${who}.ipynb` });
    }
    case 'video_upload': {
      // Staff: start an upload of a video (or one playback part of it) into
      // the course Drive. The page then sends the bytes straight to Google
      // through the returned upload link, so large files never pass through
      // this function. Full files go to Videos/Originals; parts (each under
      // 7 MB, which is how the site plays videos) go to Videos/Video Playback
      // Parts (for the course app).
      need(c, 'staff');
      if (!c.folders.length) throw new Fail('no_drive_folder', 409);
      const kind = b.kind === 'part' ? 'part' : 'full';
      const size = Number(b.size);
      if (!Number.isFinite(size) || size <= 0) throw new Fail('bad_request');
      if (kind === 'part' && size > 7_000_000) throw new Fail('too_big', 413, 'A playback part must be under 7 MB.');
      if (size > 5_000_000_000) throw new Fail('too_big', 413, 'The video is over 5 GB.');
      const mime = /^video\/[a-z0-9.+-]+$/i.test(String(b.mime ?? '')) ? String(b.mime) : 'video/mp4';
      const name = safeName(b.name, 120);
      if (!name) throw new Fail('bad_request');
      const origin = req.headers.get('origin') ?? '';
      const parent = await videoFolder(c.course, c.folders[0], kind);
      const r = await g(c.course, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size', {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-type': mime, 'x-upload-content-length': String(size),
          // Google lets a browser on this origin send the bytes to the link.
          ...(ORIGINS.has(origin) ? { origin } : {}),
        },
        body: JSON.stringify({ name, mimeType: mime, parents: [parent] }),
      });
      const url = r.headers.get('location');
      if (!url) throw new Fail('google_error', 502, 'Google gave no upload link.');
      return json(req, { upload_url: url, folder: parent });
    }
    case 'video_run': {
      // Staff: start the "Download course videos" workflow now instead of
      // waiting for its next scheduled run. Uses VIDEOS_DISPATCH_TOKEN, a
      // GitHub token that may only run this repository's workflows, set on the
      // server by the "Deploy server functions" workflow; nobody pastes it.
      need(c, 'staff');
      const tok = env('VIDEOS_DISPATCH_TOKEN');
      if (!tok) throw new Fail('no_dispatch_token', 409, 'The “Download Now” button isn’t set up yet (VIDEOS_DISPATCH_TOKEN).');
      const repo = env('VIDEOS_REPO') || 'Peoples-University/courses';
      const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/videos.yml/dispatches`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'course-site' },
        body: JSON.stringify({ ref: 'main' }),
      });
      if (r.status !== 204) {
        const t = (await r.text()).slice(0, 200);
        throw new Fail('dispatch_failed', 502, r.status === 401 || r.status === 403 || r.status === 404
          ? 'GitHub refused to start the downloader. The VIDEOS_DISPATCH_TOKEN may have expired or lack “Actions: write” on the repository.'
          : `GitHub answered ${r.status}: ${t}`);
      }
      return json(req, { started: true });
    }
    default:
      throw new Fail('unknown_action');
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors(req) });
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  try {
    const b = await req.json().catch(() => ({}));
    const c = await caller(req, b);
    return await handle(req, c, b);
  } catch (e) {
    if (e instanceof Fail) return json(req, { error: e.code, message: e.message }, e.status);
    console.error(e);
    return json(req, { error: 'server_error', message: String((e as Error)?.message ?? e) }, 500);
  }
});
