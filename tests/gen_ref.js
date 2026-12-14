// Reference vector generator: JS encoder -> .dpcm + JS-decoded f32 raw
const fs = require('fs');
const path = require('path');
const { DPCMEncoder, DPCMDecoder } = require(path.join(__dirname, '..', 'javascript', 'dpcm.js'));

const OUT = path.join(__dirname, 'ref');
fs.mkdirSync(OUT, { recursive: true });

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Signal A: 48k stereo, 1.05s: sines -> clicks -> quiet tone -> silence
function signalA() {
  const sr = 48000, n = Math.floor(sr * 1.05);
  const L = new Float32Array(n), R = new Float32Array(n);
  const rnd = mulberry32(1234);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    if (i < sr * 0.45) {
      L[i] = 0.8 * Math.sin(2 * Math.PI * 440 * t) * Math.exp(-t * 0.6) + 0.15 * Math.sin(2 * Math.PI * 1320 * t);
      R[i] = 0.6 * Math.sin(2 * Math.PI * 554 * t + 1.0) * Math.exp(-t * 0.6) + 0.1 * Math.sin(2 * Math.PI * 880 * t);
    } else if (i < sr * 0.70) {
      const k = i - Math.floor(sr * 0.45);
      let v = 0.05 * Math.sin(2 * Math.PI * 220 * t);
      if (k % 4800 === 0) v += 0.9 * (rnd() * 2 - 1);
      else if (k % 4800 < 40) v += 0.7 * Math.exp(-(k % 4800) / 8) * (rnd() * 2 - 1);
      L[i] = v; R[i] = v * 0.8 + 0.03 * Math.sin(2 * Math.PI * 330 * t);
    } else if (i < sr * 0.95) {
      L[i] = 0.01 * Math.sin(2 * Math.PI * 1000 * t) + 0.002 * Math.sin(2 * Math.PI * 3000 * t);
      R[i] = 0.01 * Math.sin(2 * Math.PI * 1000 * t);
    } else {
      L[i] = 0; R[i] = 0;
    }
    if (!Number.isFinite(L[i])) L[i] = 0;
    if (!Number.isFinite(R[i])) R[i] = 0;
  }
  return { L, R, sr };
}

// Signal B: 44100 stereo, 0.37s noise + tones
function signalB() {
  const sr = 44100, n = Math.floor(sr * 0.37);
  const L = new Float32Array(n), R = new Float32Array(n);
  const rnd = mulberry32(777);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    L[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.2 * (rnd() * 2 - 1) + 0.1 * Math.sin(2 * Math.PI * 5000 * t);
    R[i] = 0.3 * Math.sin(2 * Math.PI * 220 * t + 0.3) + 0.2 * (rnd() * 2 - 1);
  }
  return { L, R, sr };
}

// Signal C: 22050 mono tone
function signalC() {
  const sr = 22050, n = Math.floor(sr * 0.4);
  const L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = 0.5 * Math.sin(2 * Math.PI * 880 * (i / sr));
  return { L, R: null, sr };
}

// Signal D: 96000 stereo sine (24-bit rate geometry)
function signalD() {
  const sr = 96000, n = Math.floor(sr * 0.06);
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    L[i] = 0.7 * Math.sin(2 * Math.PI * 3000 * t);
    R[i] = 0.7 * Math.sin(2 * Math.PI * 3000 * t + 0.5);
  }
  return { L, R, sr };
}

function writeF32(name, L, R) {
  const n = L.length;
  const buf = Buffer.alloc(n * 2 * 4);
  for (let i = 0; i < n; i++) {
    buf.writeFloatLE(L[i], i * 8);
    buf.writeFloatLE(R ? R[i] : L[i], i * 8 + 4);
  }
  fs.writeFileSync(path.join(OUT, name), buf);
}

const META = {
  title: 'Test Title \u00e9\u4e2d',
  artist: 'The Artist',
  album: 'Album X',
  albumArtist: 'Album Artist',
  composer: 'Composer',
  genre: 'Electronic',
  date: '2026-03-04',
  trackNumber: 3,
  trackTotal: 12,
  discNumber: 1,
  discTotal: 2,
  bpm: '128',
  isrc: 'XX-123-45',
  comment: 'A comment here',
  lyrics: 'Line one\nLine two',
  userText: { CUSTOM_KEY: 'custom value', MOOD2: 'happy' },
  replayGain: { trackGain: -3.25, trackPeak: 0.99, albumGain: -4.5, albumPeak: 1.0 },
  rating: 200,
  chapters: [
    { id: 'chp1', startTimeMs: 0, endTimeMs: 450, title: 'Intro', subtitle: '', url: '' },
    { id: 'chp2', startTimeMs: 450, endTimeMs: 900, title: 'Main', subtitle: 'Sub', url: 'https://example.com' },
  ],
  syncedLyrics: {
    language: 'eng', description: '',
    lines: [
      { timeMs: 100, text: 'first line' },
      { timeMs: 1250, text: 'second line' },
      { timeMs: 9870, text: 'third' },
    ],
  },
  pictures: [{
    mimeType: 'image/png', pictureType: 3, description: 'cover',
    data: new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')),
  }],
};

const A = signalA(), B = signalB(), C = signalC(), D = signalD();
writeF32('sigA.f32', A.L, A.R);
writeF32('sigB.f32', B.L, B.R);
writeF32('sigC.f32', C.L, C.L);
writeF32('sigD.f32', D.L, D.R);
fs.writeFileSync(path.join(OUT, 'signal_info.json'), JSON.stringify({
  A: { sr: A.sr, n: A.L.length }, B: { sr: B.sr, n: B.L.length },
  C: { sr: C.sr, n: C.L.length }, D: { sr: D.sr, n: D.L.length },
}, null, 2));

const cases = [
  ['A_int16', A, {}],
  ['A_uint8', A, { sampleFormat: 'uint8' }],
  ['A_int24', A, { sampleFormat: 'int24' }],
  ['A_int32', A, { sampleFormat: 'int32' }],
  ['A_float32', A, { sampleFormat: 'float32' }],
  ['A_adpcm4', A, { sampleFormat: 'adpcm4' }],
  ['A_adpcm3', A, { sampleFormat: 'adpcm3' }],
  ['A_adpcm_auto', A, { sampleFormat: 'adpcm' }],
  ['A_auto', A, { sampleFormat: 'auto' }],
  ['A_mdct_lossless', A, { sampleFormat: 'mdct' }],
  ['A_mdct_128', A, { sampleFormat: 'mdct', maxBitrate: 128 }],
  ['A_mdct_64', A, { sampleFormat: 'mdct', maxBitrate: 64 }],
  ['A_mdct_32', A, { sampleFormat: 'mdct', maxBitrate: 32 }],
  ['A_mdct_64_lr', A, { sampleFormat: 'mdct', maxBitrate: 64, stereoMode: 'lr' }],
  ['A_mdct_64_nopsy', A, { sampleFormat: 'mdct', maxBitrate: 64, psychoacoustic: false }],
  ['A_mdct_64_nointensity', A, { sampleFormat: 'mdct', maxBitrate: 64, intensityStereo: false }],
  ['A_pcm_96k', A, { maxBitrate: 96 }],
  ['A_pcm_32k', A, { maxBitrate: 32 }],
  ['A_int16_fixed512', A, { frameMode: 'fixed', fixedFrameSize: 512 }],
  ['A_int16_nocrc', A, { enableFrameCRC16: false }],
  ['A_int16_meta', A, {}, META],
  ['A_mdct_96_meta', A, { sampleFormat: 'mdct', maxBitrate: 96 }, META],
  ['B_int16', B, {}],
  ['B_auto', B, { sampleFormat: 'auto' }],
  ['B_mdct_64', B, { sampleFormat: 'mdct', maxBitrate: 64 }],
  ['B_adpcm_auto', B, { sampleFormat: 'adpcm' }],
  ['C_mono_int16', C, {}],
  ['C_mono_mdct_48', C, { sampleFormat: 'mdct', maxBitrate: 48 }],
  ['C_mono_adpcm4', C, { sampleFormat: 'adpcm4' }],
  ['D_hires_int16', D, {}],
  ['D_hires_mdct_128', D, { sampleFormat: 'mdct', maxBitrate: 128 }],
  ['D_hires_auto', D, { sampleFormat: 'auto' }],
];

const manifest = [];
for (const [name, sig, opts, meta] of cases) {
  const enc = new DPCMEncoder({ baseSampleRate: sig.sr, ...opts });
  const bytes = enc.encode(sig.L, sig.R, meta || null);
  fs.writeFileSync(path.join(OUT, name + '.dpcm'), Buffer.from(bytes));
  const dec = new DPCMDecoder();
  const out = dec.decode(bytes);
  const n = out.left.length;
  const raw = Buffer.alloc(n * 8);
  for (let i = 0; i < n; i++) { raw.writeFloatLE(out.left[i], i * 8); raw.writeFloatLE(out.right[i], i * 8 + 4); }
  fs.writeFileSync(path.join(OUT, name + '.jsdec.f32'), raw);
  const insp = new (require(path.join(__dirname, '..', 'javascript', 'dpcm.js')).DPCMInspector)();
  const rep = insp.inspect(bytes, true);
  manifest.push({ name, sr: out.sampleRate, samples: n, bytes: bytes.length, valid: rep.valid, jsDecodedSamples: n });
  console.log(name, 'bytes=' + bytes.length, 'samples=' + n, 'sr=' + out.sampleRate, 'valid=' + rep.valid);
}
fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('done', manifest.length);
