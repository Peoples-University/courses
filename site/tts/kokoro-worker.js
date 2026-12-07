/* Kokoro-82M text to speech, run off the page's main thread.
   The page sends the model and runtime bytes once ("init"), then one message per piece of text
   ("gen": phoneme string + voice style + speed) and gets back 24 kHz audio samples.
   Model: Kokoro-82M v1.0 (Apache-2.0), q8 ONNX. Runtime: onnxruntime-web (MIT). */
import * as ort from './ort.bundle.js';

let sess = null, vocab = null, strip = null;
const VO = {};

function encode(ph) {
  const ids = [0];
  for (const ch of ph.replace(strip, '')) { const v = vocab[ch]; if (v !== undefined) ids.push(v); }
  ids.push(0);
  return ids;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === 'init') {
      ort.env.wasm.numThreads = m.threads || 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmBinary = m.wasm;
      vocab = m.vocab.vocab;
      strip = new RegExp(m.vocab.strip, 'gu');
      sess = await ort.InferenceSession.create(new Uint8Array(m.model), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      self.postMessage({ type: 'ready' });
    } else if (m.type === 'len') {
      self.postMessage({ type: 'len', id: m.id, n: encode(m.ph).length });
    } else if (m.type === 'gen') {
      const ids = encode(m.ph).slice(0, 512);
      if (ids[ids.length - 1] !== 0) ids[ids.length - 1] = 0;
      const n = ids.length;
      const off = 256 * Math.min(Math.max(n - 2, 0), 509);
      if (m.voice) VO[m.vid] = m.voice;
      const style = VO[m.vid].slice(off, off + 256);
      const out = await sess.run({
        input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, n]),
        style: new ort.Tensor('float32', style, [1, 256]),
        speed: new ort.Tensor('float32', new Float32Array([m.speed || 1]), [1]),
      });
      const w = out.waveform.data;
      const a = new Float32Array(w.length); a.set(w);
      self.postMessage({ type: 'gen', id: m.id, audio: a }, [a.buffer]);
    }
  } catch (e) {
    self.postMessage({ type: 'err', id: m.id, msg: (e && e.message) || String(e) });
  }
};
