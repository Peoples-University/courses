// Makes the ready-made reading voices.
//
// The course site asks for audio by adding rows to public.tts_chunks (status
// 'pending', with the phonemes of one short piece of a reading). This script
// takes pending rows, speaks them with Kokoro-82M (the same q8 model and voice
// files the site uses in the browser, from site/tts), encodes MP3 with ffmpeg,
// uploads to the private "tts" storage bucket at
// <course id>/<voice>/<hash>.mp3 and marks the row 'done'.
//
// Run by .github/workflows/tts.yml. Needs SUPABASE_URL and SUPABASE_SERVICE_KEY.
// Optional: MAX_MINUTES (default 300), THREADS, SHARD and SHARDS (split the work
// between parallel jobs by the first hex digit of the hash).
//
// Local check without a database:  node generate.mjs --say "<phonemes>" bf_emma out.mp3
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import * as ort from 'onnxruntime-node';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TTS = path.join(HERE, '..', '..', 'site', 'tts');
const SR = 24000;
const BITRATE = '32k';

// ---------------------------------------------------------------- model
function loadModel() {
  const man = JSON.parse(readFileSync(path.join(TTS, 'manifest.json'), 'utf8'));
  const b64 = man.model.parts.map(p => readFileSync(path.join(TTS, p), 'utf8')).join('').replace(/\s+/g, '');
  const bytes = gunzipSync(Buffer.from(b64, 'base64'));
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== man.model.bytes || sha !== man.model.sha256) throw Error('model file does not match manifest.json');
  return bytes;
}
const vocabFile = JSON.parse(readFileSync(path.join(TTS, 'vocab.json'), 'utf8'));
const VOCAB = vocabFile.vocab;
const STRIP = new RegExp(vocabFile.strip, 'gu');
const VOICES = {};
function voice(id) {
  if (!/^[a-z]{2}_[a-z]+$/.test(id)) throw Error('bad voice ' + id);
  if (!VOICES[id]) {
    const b = Buffer.from(readFileSync(path.join(TTS, 'voices', id + '.b64.txt'), 'utf8').replace(/\s+/g, ''), 'base64');
    VOICES[id] = new Float32Array(b.buffer, b.byteOffset, b.length / 4);
  }
  return VOICES[id];
}
// Same as site/tts/kokoro-worker.js.
function encode(ph) {
  const ids = [0];
  for (const ch of ph.replace(STRIP, '')) { const v = VOCAB[ch]; if (v !== undefined) ids.push(v); }
  ids.push(0);
  return ids;
}
let sess;
async function speak(ph, vid) {
  const ids = encode(ph).slice(0, 512);
  if (ids[ids.length - 1] !== 0) ids[ids.length - 1] = 0;
  const n = ids.length;
  const off = 256 * Math.min(Math.max(n - 2, 0), 509);
  const style = voice(vid).slice(off, off + 256);
  const out = await sess.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, n]),
    style: new ort.Tensor('float32', style, [1, 256]),
    speed: new ort.Tensor('float32', new Float32Array([1]), [1]),
  });
  return out.waveform.data;
}
function mp3(samples) {
  return new Promise((res, rej) => {
    const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', 'pipe:0',
      '-codec:a', 'libmp3lame', '-b:a', BITRATE, '-f', 'mp3', 'pipe:1']);
    const chunks = [];
    let err = '';
    ff.stdout.on('data', d => chunks.push(d));
    ff.stderr.on('data', d => { err += d; });
    ff.on('error', rej);
    ff.on('close', code => code === 0 ? res(Buffer.concat(chunks)) : rej(Error('ffmpeg: ' + err.trim())));
    ff.stdin.end(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  });
}

// ---------------------------------------------------------------- database
const URL_ = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_KEY || '';
// New-style secret keys (sb_secret_…) go only in the apikey header.
const H = KEY.startsWith('sb_') ? { apikey: KEY } : { apikey: KEY, Authorization: 'Bearer ' + KEY };
async function api(p, opt = {}) {
  const r = await fetch(URL_ + p, { ...opt, headers: { ...H, ...(opt.headers || {}) } });
  if (!r.ok) throw Error(`${opt.method || 'GET'} ${p.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r.status === 204 ? null : r.json().catch(() => null);
}
const rowFilter = r => `course_id=eq.${r.course_id}&voice=eq.${r.voice}&hash=eq.${r.hash}`;
const mark = (r, patch) => api('/rest/v1/tts_chunks?' + rowFilter(r), {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(patch),
});

async function main() {
  const say = process.argv.indexOf('--say');
  const start = async () => {
    sess = await ort.InferenceSession.create(loadModel(), {
      intraOpNumThreads: +process.env.THREADS || os.availableParallelism?.() || os.cpus().length,
      graphOptimizationLevel: 'all',
    });
  };
  if (say >= 0) {
    await start();
    const [ph, vid, out] = process.argv.slice(say + 1);
    const t0 = Date.now();
    const a = await speak(ph, vid);
    await writeFile(out, await mp3(a));
    console.log(`${(a.length / SR).toFixed(1)} s of speech in ${((Date.now() - t0) / 1000).toFixed(1)} s -> ${out}`);
    return;
  }
  if (!URL_ || !KEY) throw Error('SUPABASE_URL and SUPABASE_SERVICE_KEY are needed');
  const shards = Math.max(1, +process.env.SHARDS || 1), shard = +process.env.SHARD || 0;
  const hex = '0123456789abcdefg', lo = hex[Math.floor(16 * shard / shards)], hi = hex[Math.floor(16 * (shard + 1) / shards)];
  const range = `&hash=gte.${lo}&hash=lt.${hi}`;
  const stopAt = Date.now() + (+process.env.MAX_MINUTES || 300) * 60000;
  let made = 0, failed = 0, secs = 0;
  const t0 = Date.now();
  while (Date.now() < stopAt) {
    const rows = await api('/rest/v1/tts_chunks?status=eq.pending&order=created_at&limit=100&select=course_id,voice,hash,ph' + range);
    if (!rows.length) break;
    if (!sess) await start();
    for (const r of rows) {
      if (Date.now() >= stopAt) break;
      try {
        const a = await speak(r.ph, r.voice);
        const file = await mp3(a);
        const obj = `${r.course_id}/${r.voice}/${r.hash}.mp3`;
        await api('/storage/v1/object/tts/' + obj, {
          method: 'POST', headers: { 'Content-Type': 'audio/mpeg', 'x-upsert': 'true', 'Cache-Control': 'max-age=31536000' }, body: file,
        });
        await mark(r, { status: 'done', bytes: file.length, secs: +(a.length / SR).toFixed(2), done_at: new Date().toISOString(), error: null });
        made++; secs += a.length / SR;
      } catch (e) {
        failed++;
        console.error(`failed ${r.voice}/${r.hash}: ${e.message}`);
        await mark(r, { status: 'failed', error: String(e.message).slice(0, 500) }).catch(() => {});
      }
    }
    console.log(`${made} pieces made (${(secs / 60).toFixed(1)} min of speech) in ${((Date.now() - t0) / 60000).toFixed(1)} min; ${failed} failed`);
  }
  console.log(`Done: ${made} made, ${failed} failed, ${(secs / 3600).toFixed(2)} hours of speech.`);
}
main().catch(e => { console.error(e); process.exit(1); });
