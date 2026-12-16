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
// Optional: YTDLP, DENO, FFMPEG (tool paths; Prism's own tools are found by
// themselves), YTDLP_COOKIES (a cookies.txt file) or YTDLP_COOKIES_FROM_BROWSER
// (e.g. chrome), for when YouTube asks the downloader to sign in;
// DOWNLOADER=prism (download through the Prism app); MAX_VIDEOS (default 10).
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

// The download follows Prism's protocol (github.com/FortoGraphy/prism-download-manager,
// crates/prism-video): yt-dlp from its nightly builds, deno as yt-dlp's JavaScript runtime
// (YouTube needs one to unlock its streams), --ignore-config, 8 parallel fragments,
// "bv*[height<=H]+ba/b[height<=H]/b" with MP4 merge and remux, and ffmpeg told to write a
// movie timescale of 1000 in every MP4 step. We add H.264/AAC first in the format list
// (every browser plays it) and "faststart" so playback can begin before the end arrives.
//
// On a computer with the Prism app, its own tools are used (~/Library/Application
// Support/Prism/tools on a Mac), and DOWNLOADER=prism hands the video download itself to
// the Prism app through its command line (Settings > MCP & CLI must be on); yt-dlp then
// only fetches the captions and details.
const HEIGHT = 720;
const PRISM_TOOLS = [
  path.join(os.homedir(), 'Library', 'Application Support', 'Prism', 'tools'),
  path.join(os.homedir(), '.local', 'share', 'Prism', 'tools'),
  path.join(process.env.APPDATA || '', 'Prism', 'tools'),
];
const MP4_STEPS = ['Merger', 'VideoRemuxer', 'ExtractAudio', 'Metadata', 'EmbedSubtitle', 'EmbedThumbnail', 'ModifyChapters',
  'FixupM3u8', 'FixupM4a', 'FixupTimestamp', 'FixupDuration', 'FixupDuplicateMoov'];
async function exists(f) { try { await stat(f); return true; } catch { return false; } }
async function tool(name, envKey) {
  if (env(envKey)) return env(envKey);
  for (const d of PRISM_TOOLS) for (const n of [name, name + '.exe']) if (await exists(path.join(d, n))) return path.join(d, n);
  return name;   // on PATH
}
async function ytdlpBase() {
  const a = ['--ignore-config', '--no-playlist', '--no-warnings', '--no-mtime', '--windows-filenames'];
  const deno = await tool('deno', 'DENO');
  if (deno !== 'deno' || await run(deno, ['--version']).then(() => true, () => false)) a.push('--js-runtimes', 'deno:' + deno);
  const ff = await tool('ffmpeg', 'FFMPEG');
  if (ff !== 'ffmpeg') a.push('--ffmpeg-location', path.dirname(ff));
  if (env('YTDLP_COOKIES')) a.push('--cookies', env('YTDLP_COOKIES'));
  else if (env('YTDLP_COOKIES_FROM_BROWSER')) a.push('--cookies-from-browser', env('YTDLP_COOKIES_FROM_BROWSER'));
  return a;
}
const SUBS = ['--write-info-json', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-orig,en-US,en-GB,en.*', '--sub-format', 'json3'];
function mp4Args() {
  const out = [];
  for (const step of MP4_STEPS) {
    const extra = step === 'Merger' || step === 'VideoRemuxer' ? ' -movflags +faststart' : '';
    out.push('--postprocessor-args', `${step}+ffmpeg_o:-movie_timescale 1000${extra}`);
  }
  return out;
}
async function viaPrism(url, dir) {
  const host = env('PRISM_CLI') || (await exists('/Applications/Prism.app/Contents/MacOS/prism-native-host') ? '/Applications/Prism.app/Contents/MacOS/prism-native-host' : 'prism-native-host');
  await run(host, ['add', url, '--quality', String(HEIGHT), '--folder', dir, '--wait', '--json'], { echo: true });
}

// Downloads one YouTube video into dir. Returns { file, info, captions }.
export async function download(yt, dir) {
  const bin = await tool('yt-dlp', 'YTDLP');
  const url = 'https://www.youtube.com/watch?v=' + yt;
  const base = await ytdlpBase();
  if (env('DOWNLOADER') === 'prism') {
    await viaPrism(url, dir);
    await run(bin, [...base, '--skip-download', ...SUBS, '-o', path.join(dir, 'video.%(ext)s'), url], { echo: true });
  } else {
    const h = `[height<=${HEIGHT}]`;
    await run(bin, [
      ...base,
      '-f', `bv*${h}[vcodec^=avc1]+ba[ext=m4a]/bv*${h}+ba/b${h}/b`,
      '--merge-output-format', 'mp4', '--remux-video', 'mp4', '-N', '8',
      ...mp4Args(), ...SUBS,
      '-o', path.join(dir, 'video.%(ext)s'), url,
    ], { echo: true });
  }
  const names = await readdir(dir);
  const file = names.find(n => /^video\.mp4$/.test(n)) || names.find(n => /\.(mp4|m4v)$/i.test(n)) || names.find(n => /\.(webm|mkv|mov)$/i.test(n));
  if (!file) throw new Error('the download finished but left no video file');
  const info = JSON.parse(await readFile(path.join(dir, 'video.info.json'), 'utf8').catch(() => '{}'));
  // prefer captions people wrote over automatic ones
  const subs = names.filter(n => n.endsWith('.json3'));
  const manual = Object.keys(info.subtitles || {});
  const pick = subs.find(n => manual.some(k => n.endsWith('.' + k + '.json3'))) || subs.find(n => /\.en-orig\.json3$/.test(n)) || subs.find(n => /\.en\.json3$/.test(n)) || subs[0];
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
      ...(row.transcript ? {} : { transcript: tr && tr.length ? tr : null, needs_transcript: !(tr && tr.length) }),
    });
    console.log(`  ready: ${n} part(s)${tr ? ', ' + tr.length + ' transcript lines' : ', no captions'}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
// ---------------------------------------------------------------- transcripts (Whisper)
// For videos with no YouTube captions: the whole file comes back from Drive
// (or its parts, joined), ffmpeg takes out the audio, and faster-whisper
// (scripts/videos/transcribe.py) writes the lines with their times.
async function fetchTo(course, id, fh) {
  const r = await g(course, `${DRIVE}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`);
  for await (const chunk of r.body) await fh.write(chunk);
}
async function transcribeRow(row) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vtr-'));
  try {
    console.log(`Transcript for "${row.title}" (${row.id})`);
    const video = path.join(dir, 'video.mp4');
    const fh = await open(video, 'w');
    try {
      if (row.drive_file) await fetchTo(row.course_id, row.drive_file, fh);
      else for (const p of row.parts) await fetchTo(row.course_id, p, fh);
    } finally { await fh.close(); }
    const wav = path.join(dir, 'audio.wav');
    await run(await tool('ffmpeg', 'FFMPEG'), ['-loglevel', 'error', '-y', '-i', video, '-vn', '-ac', '1', '-ar', '16000', wav]);
    const py = env('PYTHON', 'python3');
    const here = path.dirname(new URL(import.meta.url).pathname);
    const out = await run(py, ['-I', path.join(here, 'transcribe.py'), wav, env('WHISPER_MODEL', 'small.en')], { echo: true });
    const lines = JSON.parse(out);
    await patch(row.id, { transcript: lines.length ? lines : null, needs_transcript: false, transcript_error: lines.length ? null : 'No speech was found in the video.' });
    console.log(`  ${lines.length} transcript lines`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function whyTr(e) {
  const m = String(e && e.message || e);
  if (/No module named .?faster_whisper/i.test(m)) return 'faster-whisper isn’t installed where the worker runs (pip install faster-whisper).';
  if (/ENOENT|spawn /i.test(m)) return 'A tool the transcript needs (ffmpeg or python3) isn’t installed where the worker runs.';
  return m.slice(0, 300);
}

function why(e) {
  const m = String(e && e.message || e);
  if (/Sign in to confirm|not a bot/i.test(m)) return 'YouTube asked the downloader to sign in (it blocks some servers). Add a YTDLP_COOKIES secret or run the worker on a computer at home.';
  if (/Private video|Video unavailable|removed/i.test(m)) return 'YouTube says this video is private or unavailable.';
  if (/ENOENT|spawn /i.test(m)) return 'A download tool (yt-dlp, deno, ffmpeg or Prism) isn’t installed where the worker runs: ' + m.slice(0, 120);
  return m.slice(0, 300);
}

// On a Mac the four settings can be kept in the login Keychain after one
// `--setup`, so later runs need no pasting.
const KEYS = ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'];
const DEFAULTS = { SUPABASE_URL: 'https://eubjcsknvlzgyyyvwwks.supabase.co', GOOGLE_CLIENT_ID: '336767602106-kifmp3474i6mhlf6ess8vgfoduqhcam6.apps.googleusercontent.com' };
const KC = 'course-videos';
async function fromKeychain() {
  for (const k of KEYS) {
    if (env(k)) continue;
    if (process.platform === 'darwin') {
      const v = await run('security', ['find-generic-password', '-a', KC, '-s', KC + ':' + k, '-w']).catch(() => '');
      if (v.trim()) { process.env[k] = v.trim(); continue; }
    }
    if (DEFAULTS[k]) process.env[k] = DEFAULTS[k];
  }
}
async function setup() {
  if (process.platform !== 'darwin') throw new Error('--setup keeps the keys in the macOS Keychain; elsewhere set them as environment variables');
  const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
  for (const k of ['SUPABASE_SERVICE_KEY', 'GOOGLE_CLIENT_SECRET']) {
    const v = (await rl.question(k === 'SUPABASE_SERVICE_KEY' ? 'Supabase secret key (Project Settings > API Keys): ' : 'Google client secret: ')).trim();
    if (!v) { console.log('  skipped'); continue; }
    await run('security', ['add-generic-password', '-U', '-a', KC, '-s', KC + ':' + k, '-w', v]);
    console.log('  saved in your Keychain');
  }
  rl.close();
  console.log('Done. From now on just run: node scripts/videos/fetch.mjs');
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
  if (a[0] === '--setup') return setup();
  await fromKeychain();
  for (const k of KEYS) if (!env(k)) throw new Error(k + ' is not set' + (process.platform === 'darwin' ? ' (run once: node scripts/videos/fetch.mjs --setup)' : ''));
  // rows a crashed run left 'working' for over an hour go back in the queue
  await db(`course_videos?status=eq.working&updated_at=lt.${new Date(Date.now() - 3600_000).toISOString()}`, {
    method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'pending' }),
  });
  const max = +env('MAX_VIDEOS', '10');
  for (let done = 0; done < max; done++) {
    const rows = await db('course_videos?status=eq.pending&source=eq.youtube&order=created_at&limit=1&select=*');
    if (!rows.length) { console.log(done ? 'No more videos waiting.' : 'No videos waiting.'); break; }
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
async function transcripts() {
  if (env('TRANSCRIBE') === 'off') return;
  const rows = await db('course_videos?status=eq.ready&needs_transcript=is.true&order=created_at&limit=' + (+env('MAX_TRANSCRIPTS', '5')) + '&select=id,course_id,title,drive_file,parts');
  if (!rows.length) { console.log('No transcripts waiting.'); return; }
  for (const row of rows) {
    try { await transcribeRow(row); }
    catch (e) {
      console.error('  transcript failed:', e.message);
      await patch(row.id, { needs_transcript: false, transcript_error: whyTr(e) }).catch(() => {});
    }
  }
}
main().then(() => process.argv.length > 2 ? null : transcripts()).catch(e => { console.error(e.message || e); process.exit(1); });
