// JS reference files with metadata subsets for ffmpeg -metadata comparison.
const fs = require('fs');
const path = require('path');
const { DPCMEncoder } = require(path.join(__dirname, '..', 'javascript', 'dpcm.js'));
const REF = path.join(__dirname, 'ref');
const WORK = path.join(__dirname, 'work');
fs.mkdirSync(WORK, { recursive: true });

// load sigA from ref f32
const raw = fs.readFileSync(path.join(REF, 'sigA.f32'));
const n = raw.length / 8;
const L = new Float32Array(n), R = new Float32Array(n);
for (let i = 0; i < n; i++) { L[i] = raw.readFloatLE(i * 8); R[i] = raw.readFloatLE(i * 8 + 4); }

const META_AUDIO = {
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
};

const META_SYNCED = {
  syncedLyrics: {
    language: 'eng', description: '',
    lines: [
      { timeMs: 100, text: 'first line' },
      { timeMs: 1250, text: 'second line' },
      { timeMs: 9870, text: 'third' },
    ],
  },
};

for (const [name, meta] of [['meta_audio', META_AUDIO], ['meta_synced', META_SYNCED]]) {
  const enc = new DPCMEncoder({ baseSampleRate: 48000 });
  const bytes = enc.encode(L, R, meta);
  fs.writeFileSync(path.join(WORK, name + '.js.dpcm'), Buffer.from(bytes));
  console.log(name, bytes.length);
}
