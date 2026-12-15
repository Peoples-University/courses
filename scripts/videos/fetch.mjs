// The video worker: downloads the YouTube videos staff add to a week's
// Videos page and saves them in the course Drive, the same way the course's
// first videos are kept.
//
// The site adds rows to public.course_videos (source 'youtube', status
// 'pending'). For each one this script:
//   1. downloads the video (MP4, up to 720p) and its English captions;
//   2. saves the whole file in <course Drive>/Videos/Originals as "<Title>.mp4";
//   3. cuts it into parts of 7,000,000 bytes, named "<id>.partNNofMM", in
//      <course Drive>/Videos/Video Playback Parts (for the course app); the
//      site's Play button fetches these in order and joins them;
//   4. turns the captions into the transcript beside the player;
//   5. fills in the title, channel and length (keeping anything staff typed)
//      and marks the row 'ready', or 'failed' with the reason.
//
// Drive access is the Course Lead's Google connection (public.google_connection),
// the same one the site's "google" server function uses.
//
// Run by .github/workflows/videos.yml, or by hand on any computer with
// yt-dlp and ffmpeg:
//   SUPABASE_URL=… SUPABASE_SERVICE_KEY=… GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… node scripts/videos/fetch.mjs
// Optional: YTDLP (path to yt-dlp), YTDLP_COOKIES (a cookies.txt file, for
// videos YouTube only shows to signed-in viewers), MAX_VIDEOS (default 10).
//
// Local checks without a database or Drive:
//   node scripts/videos/fetch.mjs --captions <file.json3>   prints the transcript
//   node scripts/videos/fetch.mjs --download <url or id>    downloads into ./video-test
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, mkdir } from 'node:fs/promises';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PART = 7_000_000;
const FOLDERS = { top: 'Videos', full: 'Originals', part: 'Video Playback Parts (for the course app)' };
const FOLDER = 'application/vnd.google-apps.folder';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const env = (k, d = '') => process.env[k] ?? d;

// ---------------------------------------------------------------- download
function run(cmd, args, opts = {}) {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; if (opts.echo) process.stderr.write(d); });
    p.on('error', no);
    p.on('close', code => code === 0 ? ok(out) : no(Object.assign(new Error(lastLine(err) || `${cmd} exited ${code}`), { stderr: err })));
  });
}
const lastLine = s => String(s).trim().split('\n').filter(l => /ERROR|error/i.test(l)).pop()?.replace(/^.*ERROR:\s*/, '').slice(0, 300) || String(s).trim().split('\n').pop()?.slice(0, 300);

// Downloads one YouTube video into dir. Returns { file, info, captions }.
export async function download(yt, dir) {
  const bin = env('YTDLP', 'yt-dlp');
  const url = 'https://www.youtube.com/watch?v=' + yt;
  const common = ['--no-playlist', '--no-progress', '--no-warnings', ...(env('YTDLP_COOKIES') ? ['--cookies', env('YTDLP_COOKIES')] : [])];
  await run(bin, [
    ...common,
    '-f', 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b',
    '--merge-output-format', 'mp4', '--remux-video', 'mp4',
    // web players need the index at the front of the file to start quickly
    '--postprocessor-args', 'ffmpeg:-movflags +faststart',
    '--write-info-json', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-orig,en-US,en-GB,en.*', '--sub-format', 'json3',
    '-o', path.join(dir, 'video.%(ext)s'), url,
  ], { echo: true });
  const names = await readdir(dir);
  const file = names.find(n => /^video\.mp4$/.test(n)) || names.find(n => /^video\.(mp4|m4v|webm|mkv)$/.test(n));
  if (!file) throw new Error('yt-dlp finished but left no video file');
  const info = JSON.parse(await readFile(path.join(dir, 'video.info.json'), 'utf8').catch(() => '{}'));
  // prefer captions people wrote over automatic ones
  const subs = names.filter(n => n.endsWith('.json3'));
  const pick = subs.find(n => /\.en(-[A-Z]{2})?\.json3$/.test(n) && info.subtitles && Object.keys(info.subtitles).some(k => n.includes('.' + k + '.'))) || subs.find(n => /\.en-orig\.json3$/.test(n)) || subs.find(n => /\.en\.json3$/.test(n)) || subs[0];
  const captions = pick ? JSON.parse(await readFile(path.join(dir, pick), 'utf8')) : null;
  return { file: path.join(dir, file), info, captions };
}

// YouTube json3 captions -> [[seconds, "line"], ...], joined into lines of a
// sentence or so, like the course's other transcripts.
export function transcript(j) {
  if (!j || !Array.isArray(j.events)) return null;
  const words = [];
  for (const e of j.events) {
    if (!e.segs) continue;
    const t0 = (e.tStartMs || 0) / 1000;
    for (const s of e.segs) {
      const w = String(s.utf8 || '').replace(/\s+/g, ' ');
      if (!w.trim() || /^\s*\[[^\]]+\]\s*$/.test(w)) continue;
      words.push([t0 + (s.tOffsetMs || 0) / 1000, w]);
    }
  }
  const out = [];
  let cur = null;
  for (const [t, w] of words) {
    if (!cur) cur = [Math.round(t * 10) / 10, ''];
    cur[1] += (cur[1] && !cur[1].endsWith(' ') && !w.startsWith(' ') ? ' ' : '') + w;
    const txt = cur[1].trim();
    if ((/[.?!]["”’)]?$/.test(txt) && txt.length > 40) || txt.length > 160) { out.push([cur[0], txt.replace(/\s+/g, ' ')]); cur = null; }
  }
  if (cur && cur[1].trim()) out.push([cur[0], cur[1].trim().replace(/\s+/g, ' ')]);
  // drop YouTube's [Music] style tags when they stand alone
  return out.filter(l => !/^\[[^\]]+\]$/.test(l[1]));
}

// ---------------------------------------------------------------- database
const DB = () => env('SUPABASE_URL').replace(/\/$/, '') + '/rest/v1/';
function dbHeaders(extra = {}) {
  const key = env('SUPABASE_SERVICE_KEY');
  return { apikey: key, ...(key.startsWith('sb_') ? {} : { Authorization: 'Bearer ' + key }), 'content-type': 'application/json', ...extra };
}
async function db(pathq, init = {}) {
  const r = await fetch(DB() + pathq, { ...init, headers: dbHeaders(init.headers) });
  if (!r.ok) throw new Error(`database ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
}
const patch = (id, body) => db('course_videos?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(body) });

// ---------------------------------------------------------------- Google Drive
const TOKENS = new Map();
async function token(course) {
  const hit = TOKENS.get(course);
  if (hit && hit.exp > Date.now() + 120_000) return hit.at;
  const rows = await db(`google_connection?course_id=eq.${course}&select=refresh_token`);
  if (!rows.length) throw new Error('the course’s Google Drive isn’t connected (Syllabus page, Google Drive)');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'), refresh_token: rows[0].refresh_token, grant_type: 'refresh_token' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error === 'invalid_grant' ? 'the course’s Google connection has expired; the Course Lead reconnects it on the Syllabus page' : 'Google sign-in failed: ' + (j.error_description || j.error || r.status));
  TOKENS.set(course, { at: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}
async function g(course, url, init = {}) {
  const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + await token(course) } });
  if (!r.ok) {
    const t = await r.text();
    let m = t.slice(0, 200); try { m = JSON.parse(t).error.message; } catch { /* text */ }
    throw new Error(`Google Drive ${r.status}: ${m}`);
  }
  return r;
}
const q = v => "'" + v.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
async function folderIn(course, parent, name) {
  const f = await (await g(course, `${DRIVE}?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=` +
    encodeURIComponent(`${q(parent)} in parents and name = ${q(name)} and mimeType = '${FOLDER}' and trashed = false`))).json();
  if (f.files?.length) return f.files[0].id;
  return (await (await g(course, `${DRIVE}?supportsAllDrives=true&fields=id`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
  })).json()).id;
}
// Resumable upload of bytes [start, end) of a file, in 16 MiB pieces.
async function upload(course, file, start, end, name, parent) {
  const size = end - start;
  const init = await g(course, `${UPLOAD}?uploadType=resumable&supportsAllDrives=true&fields=id`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=UTF-8', 'x-upload-content-type': 'video/mp4', 'x-upload-content-length': String(size) },
    body: JSON.stringify({ name, mimeType: 'video/mp4', parents: [parent] }),
  });
  const url = init.headers.get('location');
  const fh = await open(file, 'r');
  try {
    const PIECE = 16 * 1024 * 1024;
    for (let at = 0; at < size;) {
      const n = Math.min(PIECE, size - at);
      const buf = Buffer.alloc(n);
      await fh.read(buf, 0, n, start + at);
      const r = await fetch(url, { method: 'PUT', headers: { 'content-range': `bytes ${at}-${at + n - 1}/${size}` }, body: buf });
      if (r.status === 200 || r.status === 201) return (await r.json()).id;
      if (r.status !== 308) throw new Error(`Google Drive upload ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const got = r.headers.get('range');
      at = got ? +got.split('-')[1] + 1 : 0;
    }
  } finally { await fh.close(); }
  throw new Error('Google Drive upload ended without a file');
}
const clean = s => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

// ---------------------------------------------------------------- one video
async function handle(row) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vid-'));
  try {
    console.log(`Video ${row.yt} (${row.id})`);
    const sets = await db(`course_settings?course_id=eq.${row.course_id}&select=drive_folders`);
    const root = sets[0]?.drive_folders?.[0];
    if (!root) throw new Error('the course has no Drive folder (Syllabus page, Course Settings)');
    const { file, info, captions } = await download(row.yt, dir);
    const size = (await stat(file)).size;
    const title = row.title || info.title || row.yt;
    const top = await folderIn(row.course_id, root, FOLDERS.top);
    const fullDir = await folderIn(row.course_id, top, FOLDERS.full);
    const partDir = await folderIn(row.course_id, top, FOLDERS.part);
    console.log(`  ${(size / 1e6).toFixed(1)} MB; saving to Drive`);
    const drive_file = await upload(row.course_id, file, 0, size, clean(title) + '.mp4', fullDir);
    const n = Math.max(1, Math.ceil(size / PART)), parts = [];
    for (let i = 0; i < n; i++) {
      const nm = `${row.yt}.part${String(i + 1).padStart(2, '0')}of${String(n).padStart(2, '0')}`;
      parts.push(await upload(row.course_id, file, i * PART, Math.min(size, (i + 1) * PART), nm, partDir));
    }
    const tr = transcript(captions);
    await patch(row.id, {
      status: 'ready', error: null, drive_file, parts,
      title, sub: row.sub || '',
      creator: row.creator || info.channel || info.uploader || '',
      creator_url: row.creator_url || info.channel_url || info.uploader_url || '',
      len: Math.round(info.duration || row.len || 0),
      ...(row.transcript ? {} : { transcript: tr && tr.length ? tr : null }),
    });
    console.log(`  ready: ${n} part(s)${tr ? ', ' + tr.length + ' transcript lines' : ', no captions'}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function why(e) {
  const m = String(e && e.message || e);
  if (/Sign in to confirm|not a bot/i.test(m)) return 'YouTube asked the downloader to sign in (it blocks some servers). Add a YTDLP_COOKIES secret or run the worker on a computer at home.';
  if (/Private video|Video unavailable|removed/i.test(m)) return 'YouTube says this video is private or unavailable.';
  if (/ENOENT.*yt-dlp|spawn yt-dlp/i.test(m)) return 'yt-dlp isn’t installed where the worker runs.';
  return m.slice(0, 300);
}

async function main() {
  const a = process.argv.slice(2);
  if (a[0] === '--captions') { console.log(JSON.stringify(transcript(JSON.parse(await readFile(a[1], 'utf8'))), null, 1)); return; }
  if (a[0] === '--download') {
    const id = (/(?:v=|youtu\.be\/|shorts\/)([A-Za-z0-9_-]{11})/.exec(a[1]) || [, a[1]])[1];
    const dir = path.resolve('video-test'); await mkdir(dir, { recursive: true });
    const r = await download(id, dir);
    console.log(r.file, r.info.title, r.info.duration, 'captions:', !!r.captions);
    return;
  }
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) if (!env(k)) throw new Error(k + ' is not set');
  // rows a crashed run left 'working' for over an hour go back in the queue
  await db(`course_videos?status=eq.working&updated_at=lt.${new Date(Date.now() - 3600_000).toISOString()}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'pending' }),
  });
  const max = +env('MAX_VIDEOS', '10');
  for (let done = 0; done < max; done++) {
    const rows = await db('course_videos?status=eq.pending&source=eq.youtube&order=created_at&limit=1&select=*');
    if (!rows.length) { console.log(done ? 'No more videos waiting.' : 'No videos waiting.'); return; }
    const row = rows[0];
    // claim it (only if still pending, so two runs don't take the same one)
    const got = await db(`course_videos?id=eq.${row.id}&status=eq.pending`, {
      method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ status: 'working', attempts: (row.attempts || 0) + 1 }),
    });
    if (!got.length) continue;
    try { await handle(row); }
    catch (e) {
      console.error('  failed:', e.message);
      await patch(row.id, { status: 'failed', error: why(e) }).catch(() => {});
    }
  }
}
main().catch(e => { console.error(e.message || e); process.exit(1); });
