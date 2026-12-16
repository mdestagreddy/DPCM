/**
 * dpcm.js (v1.1)
 * Experimental Dynamic PCM (.dpcm) Audio Encoder, Decoder, Metadata Tagger, Inspector, and Player
 * Features:
 *  - Audio-Adaptive Initial State (Start Sample Rate, Auto Bit-Depth, Channel Mode & Energy Follow Opening Audio)
 *  - Per-Frame Spectral f_max Sample Rate Tracking (2.22x Nyquist Headroom + Perceptual Noise-Floor Masking) & 24-Bit Hi-Res Rate Support (>65.5 kHz)
 *  - 8 Bit Modes (3a, 4a, 8u, 16s, 24s, 32s, 32f, mdct), Per-Frame Auto Bit-Depth & Live Dynamic Format Switching (PCM/ADPCM <-> MDCT)
 *  - Pure MDCT (TDAC) Codec Engine (O(N log N) Fast DCT-IV, Transient-Adaptive Long/Start/Short/Stop Windows, 22-Band Dynamic SFB, Dual-Context RLE Range Coder & Bit Reservoir)
 *  - Optional Psychoacoustic Model (Terhardt ATH, 22-Band Bark Critical Masking, Temporal Post-Masking & Anti-Birdie Spectral Despeckling)
 *  - Joint Stereo (Mid/Side), Perceptual Intensity Stereo (IS) & Dynamic Channel Folding
 *  - Configurable Max Bitrate Ceiling (kbps) with Real-Time Sample Rate, Bit-Depth, Bandwidth & Channel Adaptation
 *  - 16-Tap Linear-Phase Kaiser-Windowed Sinc Resampling + 6th-Order Butterworth Anti-Aliasing
 *  - Micro-Overlap Between Frames with Raised-Cosine Crossfade & Cross-Format Boundary Bridging (Click-Free Transitions)
 *  - Adaptive Low-Bitrate & MDCT Spectral Noise Suppression (suppressNoise)
 *  - ID3v2.4-Style UTF-8 Metadata Container (TIT2, TPE1, TALB, APIC Cover Art, USLT/SYLT Lyrics, CHAP, RVA2, TXXX, etc.) & .lrc Parser/Exporter (DPCMLrcHelper)
 *  - Direct In-Place .dpcm Metadata Read / Write / Patch / Strip Without Re-Encoding Audio
 *  - Corrupt Frame Auto-Resync Scanner, Per-Frame CRC16, NaN/Inf Sanitization & Underrun Fade-Out
 *  - AudioWorklet Player with In-Process Playback Control (Signed Varispeed playbackRate Float Clamped to [-16, 16] with Reverse Playback via History Window & Seek-Back Refill, Linear Volume Gain 0..Unlimited Applied Directly in process())
 *  - Zero-Allocation Hot-Loop Architecture (ES6+ / Node.js / AudioWorklet Compatible)
 */

const DPCM_MAGIC = 0x4450434D; // "DPCM" in ASCII (Big-Endian constant for DataView)
const INFO_MAGIC = 0x494E464F; // "INFO"
const META_MAGIC = 0x4D455441; // "META"
const DPCM_VERSION = 1;
const META_SCHEMA_VERSION = 1;
const FRAME_SYNC = 0xAA55;
const LIVE_STREAM_FRAME_COUNT = 0xFFFFFFFF;

const GLOBAL_HEADER_SIZE_16 = 12; // 4B magic + 1B ver + 1B fmt + 2B baseSampleRate + 4B totalFrames
const GLOBAL_HEADER_SIZE_24 = 13; // 4B magic + 1B ver + 1B fmt + 3B baseSampleRate + 4B totalFrames
const FRAME_HEADER_SIZE_16 = 14;  // 2B sync + 2B activeSampleRate + 1B fmt/ch + 4B samples + 2B missing + 1B overlap + 2B CRC16
const FRAME_HEADER_SIZE_24 = 15;  // 2B sync + 3B activeSampleRate + 1B fmt/ch + 4B samples + 2B missing + 1B overlap + 2B CRC16
const INFO_PAYLOAD_SIZE_16 = 64;
const INFO_PAYLOAD_SIZE_24 = 67;  // +3 bytes untuk minHz, maxHz, timeWeightedAvgHz (24-bit)

const RATE_24BIT_MASK = 0xC0; // Bit 7 & Bit 6 aktif bersamaan = mode 24-bit (> 65.535 Hz)

// Format Identifiers (0 = Inherit from Global Header, 1..7 = Explicit Bit Mode)
const FORMAT_AUTO = 0;
const FORMAT_UINT8 = 1;
const FORMAT_INT16 = 2;
const FORMAT_INT24 = 3;
const FORMAT_INT32 = 4;
const FORMAT_FLOAT32 = 5;
const FORMAT_ADPCM4 = 6;
const FORMAT_ADPCM3 = 7;
const FORMAT_MDCT = 8;

// Channel Layout Identifiers (stored in lower 4 bits of Frame Header fmt/ch byte)
const CH_INFO = 0;
const CH_MONO = 1;
const CH_STEREO_LR = 2;
const CH_JOINT_MS = 3;
const CH_META = 4;

const INV_128 = 1.0 / 128.0;
const INV_32768 = 1.0 / 32768.0;
const INV_8388608 = 1.0 / 8388608.0;
const INV_2147483648 = 1.0 / 2147483648.0;

// 6th-Order Butterworth Cascaded Biquad Q-factors (36 dB/octave steep rolloff, flat passband)
const BUTTERWORTH6_Q1 = 0.5176380902050415;
const BUTTERWORTH6_Q2 = 0.7071067811865476;
const BUTTERWORTH6_Q3 = 1.9318516525781366;

// Pre-computed IEEE 802.3 CRC32 lookup table (allocated once at module load)
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

// Pre-computed CRC16-CCITT (0x1021) lookup table for zero-allocation per-frame validation
const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let crc = i << 8;
  for (let k = 0; k < 8; k++) {
    crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
  }
  CRC16_TABLE[i] = crc & 0xFFFF;
}

function computeCRC32(bytes, start = 0, end = bytes.length) {
  let crc = 0xFFFFFFFF;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function computeFrameCRC16(frameBytes, totalLen = frameBytes.length, is24BitRate = false) {
  const frameHdrSize = is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
  const crcOffset = frameHdrSize - 2; // 12 (16-bit) atau 13 (24-bit)
  let crc = 0xFFFF;
  for (let b = 0; b < crcOffset; b++) {
    crc = ((crc << 8) ^ CRC16_TABLE[((crc >>> 8) ^ frameBytes[b]) & 0xFF]) & 0xFFFF;
  }
  for (let b = frameHdrSize; b < totalLen; b++) {
    crc = ((crc << 8) ^ CRC16_TABLE[((crc >>> 8) ^ frameBytes[b]) & 0xFF]) & 0xFFFF;
  }
  return crc === 0 ? 0xFFFF : crc;
}

const FORMAT_META_BY_ID = [
  { formatId: FORMAT_AUTO, sampleFormat: 'auto', label: 'auto (per-frame)', bitDepth: 0, bytesPerSample: 4, isFloat: false, isAdpcm: false, isMdct: false, headerByte5: 0 },
  { formatId: FORMAT_UINT8, sampleFormat: 'uint8', label: '8-bit unsigned', bitDepth: 8, bytesPerSample: 1, isFloat: false, isAdpcm: false, isMdct: false, headerByte5: 8 },
  { formatId: FORMAT_INT16, sampleFormat: 'int16', label: '16-bit signed', bitDepth: 16, bytesPerSample: 2, isFloat: false, isAdpcm: false, isMdct: false, headerByte5: 16 },
  { formatId: FORMAT_INT24, sampleFormat: 'int24', label: '24-bit signed', bitDepth: 24, bytesPerSample: 3, isFloat: false, isAdpcm: false, isMdct: false, headerByte5: 24 },
  { formatId: FORMAT_INT32, sampleFormat: 'int32', label: '32-bit signed', bitDepth: 32, bytesPerSample: 4, isFloat: false, isAdpcm: false, isMdct: false, headerByte5: 32 },
  { formatId: FORMAT_FLOAT32, sampleFormat: 'float32', label: '32-bit floating-point', bitDepth: 32, bytesPerSample: 4, isFloat: true, isAdpcm: false, isMdct: false, headerByte5: 0x80 | 32 },
  { formatId: FORMAT_ADPCM4, sampleFormat: 'adpcm4', label: '4-bit IMA ADPCM', bitDepth: 4, bytesPerSample: 0.5, isFloat: false, isAdpcm: true, isMdct: false, headerByte5: 0x40 | 4 },
  { formatId: FORMAT_ADPCM3, sampleFormat: 'adpcm3', label: '3-bit IMA ADPCM', bitDepth: 3, bytesPerSample: 0.375, isFloat: false, isAdpcm: true, isMdct: false, headerByte5: 0x40 | 3 },
  { formatId: FORMAT_MDCT, sampleFormat: 'mdct', label: 'Pure MDCT (TDAC)', bitDepth: 16, bytesPerSample: 2, isFloat: false, isAdpcm: false, isMdct: true, headerByte5: 0x20 | 16 },
];

// Maps sub-format IDs to bits-per-bin for MDCT spectral coefficient quantization
function getMdctBitsForFormat(subFmtId) {
  switch (subFmtId) {
    case FORMAT_ADPCM3: return 3;
    case FORMAT_ADPCM4: return 4;
    case FORMAT_UINT8:  return 8;
    case FORMAT_INT24:  return 24;
    case FORMAT_INT16:
    default:            return 16;
  }
}

// Calculates MDCT frame payload size (4-byte Float32 peak scale per channel + packed bit-stream)
function calcMdctPayloadBytes(activeBins, physCh, subFmtId) {
  const bitsPerBin = getMdctBitsForFormat(subFmtId);
  const totalBins = activeBins * physCh;
  return physCh * 4 + ((totalBins * bitsPerBin + 7) >> 3);
}

// IMA ADPCM Standard Table (4-bit, 3-bit, & 89-step table)
const IMA_INDEX_TABLE_4 = new Int8Array([
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8
]);

const IMA_INDEX_TABLE_3 = new Int8Array([
  -1, -1, 1, 2,
  -1, -1, 1, 2
]);

const IMA_STEP_TABLE = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17,
  19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118,
  130, 143, 157, 173, 190, 209, 230, 253, 279, 307,
  337, 371, 408, 449, 494, 544, 598, 658, 724, 796,
  876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066,
  2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358,
  5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899,
  15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767
]);

// Calculating the frame payload size (including a 4B state header per channel for ADPCM)
function calcFramePayloadBytes(sampleCount, physCh, formatId) {
  if (formatId === FORMAT_ADPCM4) {
    const totalCodes = sampleCount * physCh;
    return physCh * 4 + ((totalCodes + 1) >> 1);
  }
  if (formatId === FORMAT_ADPCM3) {
    const totalCodes = sampleCount * physCh;
    return physCh * 4 + ((totalCodes * 3 + 7) >> 3);
  }
  return sampleCount * physCh * FORMAT_META_BY_ID[formatId].bytesPerSample;
}

function resolveSampleFormat(options = {}) {
  const rawFmt = typeof options === 'string'
    ? options.toLowerCase()
    : (options.sampleFormat || options.format || '').toString().toLowerCase();
  const bitDepthOpt = typeof options === 'number' ? options : options.bitDepth;
  const isAdpcmOpt = Boolean(options.adpcm) || rawFmt.startsWith('adpcm') || rawFmt === '3a' || rawFmt === '4a';
  const isExplicitFixedAdpcm =
    rawFmt === 'adpcm3' || rawFmt === '3a' || rawFmt === '3bit' ||
    rawFmt === 'adpcm4' || rawFmt === '4a' || rawFmt === '4bit' ||
    bitDepthOpt === 3 || bitDepthOpt === 4;
  const isAutoOpt =
    Boolean(options.autoBitDepth) ||
    rawFmt === 'auto' ||
    rawFmt === 'adpcm-auto' ||
    rawFmt === 'auto-adpcm' ||
    bitDepthOpt === 'auto' ||
    (isAdpcmOpt && !isExplicitFixedAdpcm && options.autoBitDepth !== false);

  if (Boolean(options.mdct) || rawFmt === 'mdct' || rawFmt.startsWith('mdct')) {
    return FORMAT_META_BY_ID[FORMAT_MDCT];
  }
  if (isAutoOpt) return FORMAT_META_BY_ID[FORMAT_AUTO];
  if (isAdpcmOpt) {
    if (rawFmt === 'adpcm3' || rawFmt === '3a' || rawFmt === '3bit' || bitDepthOpt === 3) {
      return FORMAT_META_BY_ID[FORMAT_ADPCM3];
    }
    return FORMAT_META_BY_ID[FORMAT_ADPCM4];
  }
  if (rawFmt === 'uint8' || rawFmt === '8u' || rawFmt === 'u8' || (!rawFmt && bitDepthOpt === 8)) {
    return FORMAT_META_BY_ID[FORMAT_UINT8];
  }
  if (rawFmt === 'int24' || rawFmt === '24s' || rawFmt === 's24' || (!rawFmt && bitDepthOpt === 24)) {
    return FORMAT_META_BY_ID[FORMAT_INT24];
  }
  if (
    rawFmt === 'float32' || rawFmt === '32f' || rawFmt === 'f32' || rawFmt === 'float' ||
    (bitDepthOpt === 32 && Boolean(options.float || options.isFloat))
  ) {
    return FORMAT_META_BY_ID[FORMAT_FLOAT32];
  }
  if (rawFmt === 'int32' || rawFmt === '32s' || rawFmt === 's32' || (!rawFmt && bitDepthOpt === 32)) {
    return FORMAT_META_BY_ID[FORMAT_INT32];
  }
  return FORMAT_META_BY_ID[FORMAT_INT16];
}

function is24BitGlobalByte5(rawByte5) {
  return (rawByte5 & RATE_24BIT_MASK) === RATE_24BIT_MASK;
}

function readUint24LE(view, offset) {
  return view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
}

function writeUint24LE(view, offset, val) {
  view.setUint8(offset, val & 0xFF);
  view.setUint8(offset + 1, (val >>> 8) & 0xFF);
  view.setUint8(offset + 2, (val >>> 16) & 0xFF);
}

function readSampleRate(view, offset, is24BitRate) {
  return is24BitRate ? readUint24LE(view, offset) : view.getUint16(offset, true);
}

function writeSampleRate(view, offset, val, is24BitRate) {
  if (is24BitRate) writeUint24LE(view, offset, val);
  else view.setUint16(offset, val & 0xFFFF, true);
}

function parseHeaderByte5(rawByte5) {
  if ((rawByte5 & RATE_24BIT_MASK) === RATE_24BIT_MASK) {
    const fmtId = rawByte5 & 0x0F;
    const baseMeta = FORMAT_META_BY_ID[fmtId] || FORMAT_META_BY_ID[FORMAT_INT16];
    return { ...baseMeta, is24BitRate: true, autoBitDepth: fmtId === FORMAT_AUTO };
  }
  if (rawByte5 === 0) return { ...FORMAT_META_BY_ID[FORMAT_AUTO], is24BitRate: false, autoBitDepth: true };
  if (rawByte5 === (0x20 | 16)) {
    return { ...FORMAT_META_BY_ID[FORMAT_MDCT], is24BitRate: false, autoBitDepth: false };
  }
  
  const isFloat = (rawByte5 & 0x80) !== 0;
  const isAdpcm = (rawByte5 & 0x40) !== 0;
  const bitDepth = rawByte5 & 0x3F;
  let baseMeta;
  if (isAdpcm) {
    baseMeta = bitDepth === 3 ? FORMAT_META_BY_ID[FORMAT_ADPCM3] : FORMAT_META_BY_ID[FORMAT_ADPCM4];
  } else if (bitDepth === 8 && !isFloat) {
    baseMeta = FORMAT_META_BY_ID[FORMAT_UINT8];
  } else if (bitDepth === 24 && !isFloat) {
    baseMeta = FORMAT_META_BY_ID[FORMAT_INT24];
  } else if (bitDepth === 32 && isFloat) {
    baseMeta = FORMAT_META_BY_ID[FORMAT_FLOAT32];
  } else if (bitDepth === 32 && !isFloat) {
    baseMeta = FORMAT_META_BY_ID[FORMAT_INT32];
  } else {
    baseMeta = FORMAT_META_BY_ID[FORMAT_INT16];
  }
  return { ...baseMeta, is24BitRate: false, autoBitDepth: false };
}

class DPCMRangeCoder {
  constructor() {
    this.alphabetSize = 256;
    // Dual-context tables: Context 0 = Low-Band (dense), Context 1 = High-Band (sparse/RLE)
    this.freq0 = new Uint16Array(256);
    this.bit0 = new Uint16Array(257);
    this.totalFreq0 = 0;

    this.freq1 = new Uint16Array(256);
    this.bit1 = new Uint16Array(257);
    this.totalFreq1 = 0;

    this.freq = this.freq0;
    this.bit = this.bit0;
    this.totalFreq = 0;
    this.activeCtx = 0;

    this.low = 0;
    this.range = 0xFFFFFFFF;
    this.code = 0;
    this.decodePtr = 0;
  }

  _initTable(freq, bit, alphabetSize, isHighBand) {
    bit.fill(0);
    let sum = 0;
    for (let i = 0; i < alphabetSize; i++) {
      let w;
      if (isHighBand) {
        // Symbols 0..15 = Zero-Run lengths 1..16 (heavily favored in high frequencies)
        w = i < 16 ? (48 >>> (i >> 2)) : (i < 24 ? 6 : 1);
      } else {
        // Symbols 0..15 = Zero-Runs, 16..32 = small non-zero magnitudes
        w = i < 4 ? (32 >> i) : (i < 16 ? 4 : (i < 32 ? 12 : (i < 80 ? 3 : 1)));
      }
      if (w < 1) w = 1;
      freq[i] = w;
      bit[i + 1] = w;
      sum += w;
    }
    for (let i = 1; i <= 256; i++) {
      const parent = i + (i & -i);
      if (parent <= 256) bit[parent] += bit[i];
    }
    return sum;
  }

  resetModel(alphabetSize = 256) {
    this.alphabetSize = alphabetSize;
    this.totalFreq0 = this._initTable(this.freq0, this.bit0, alphabetSize, false);
    this.totalFreq1 = this._initTable(this.freq1, this.bit1, alphabetSize, true);
    this.activeCtx = 0;
    this.freq = this.freq0;
    this.bit = this.bit0;
    this.totalFreq = this.totalFreq0;
  }

  setContext(ctxId) {
    if (ctxId === this.activeCtx) return;
    if (this.activeCtx === 0) this.totalFreq0 = this.totalFreq;
    else this.totalFreq1 = this.totalFreq;

    this.activeCtx = ctxId;
    if (ctxId === 0) {
      this.freq = this.freq0;
      this.bit = this.bit0;
      this.totalFreq = this.totalFreq0;
    } else {
      this.freq = this.freq1;
      this.bit = this.bit1;
      this.totalFreq = this.totalFreq1;
    }
  }

  _updateModel(sym) {
    const freq = this.freq;
    const bit = this.bit;
    freq[sym] += 4;
    this.totalFreq += 4;

    for (let i = sym + 1; i <= 256; i += i & -i) {
      bit[i] += 4;
    }

    if (this.totalFreq >= 16384) {
      const n = this.alphabetSize;
      bit.fill(0);
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const f = (freq[i] + 1) >>> 1;
        freq[i] = f;
        bit[i + 1] = f;
        sum += f;
      }
      for (let i = 1; i <= 256; i++) {
        const parent = i + (i & -i);
        if (parent <= 256) bit[parent] += bit[i];
      }
      this.totalFreq = sum;
    }
  }

  beginEncode(alphabetSize = 256) {
    this.resetModel(alphabetSize);
    this.low = 0;
    this.range = 0xFFFFFFFF;
  }

  encodeSymbol(sym, dstBytes, ptr) {
    if (sym < 0 || sym >= this.alphabetSize || (sym | 0) !== sym) sym = 0;
    const bit = this.bit;
    let cumLow = 0;
    for (let i = sym; i > 0; i &= i - 1) cumLow += bit[i];
    const symFreq = this.freq[sym];
    const total = this.totalFreq;

    let low = this.low >>> 0;
    let range = ((this.range >>> 0) / total) >>> 0;
    if (range === 0) range = 1;
    low = (low + cumLow * range) >>> 0;
    range = (symFreq * range) >>> 0;
    if (range === 0) range = 1;

    while (true) {
      if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
        if (range >= 0x00010000) break;
        range = ((-low) >>> 0) & 0x0000FFFF;
        if (range === 0) range = 1;
      }
      dstBytes[ptr++] = (low >>> 24) & 0xFF;
      range = (range << 8) >>> 0;
      low = (low << 8) >>> 0;
    }

    this.low = low;
    this.range = range;
    this._updateModel(sym);
    return ptr;
  }

  encodeBit(bitVal, dstBytes, ptr) {
    let low = this.low >>> 0;
    let range = (this.range >>> 1) || 1;
    if (bitVal) low = (low + range) >>> 0;

    while (true) {
      if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
        if (range >= 0x00010000) break;
        range = ((-low) >>> 0) & 0x0000FFFF;
        if (range === 0) range = 1;
      }
      dstBytes[ptr++] = (low >>> 24) & 0xFF;
      range = (range << 8) >>> 0;
      low = (low << 8) >>> 0;
    }

    this.low = low;
    this.range = range;
    return ptr;
  }

  encodeRawBits(val, bitCount, dstBytes, ptr) {
    let low = this.low >>> 0;
    let range = this.range >>> 0;
    for (let b = bitCount - 1; b >= 0; b--) {
      range >>>= 1;
      if (range === 0) range = 1;
      if ((val >>> b) & 1) low = (low + range) >>> 0;
      while (true) {
        if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
          if (range >= 0x00010000) break;
          range = ((-low) >>> 0) & 0x0000FFFF;
          if (range === 0) range = 1;
        }
        dstBytes[ptr++] = (low >>> 24) & 0xFF;
        range = (range << 8) >>> 0;
        low = (low << 8) >>> 0;
      }
    }
    this.low = low;
    this.range = range;
    return ptr;
  }

  finishEncode(dstBytes, ptr) {
    let low = this.low >>> 0;
    for (let i = 0; i < 4; i++) {
      dstBytes[ptr++] = (low >>> 24) & 0xFF;
      low = (low << 8) >>> 0;
    }
    return ptr;
  }

  beginDecode(alphabetSize, srcBytes, ptr, endPtr = srcBytes.length) {
    this.resetModel(alphabetSize);
    this.low = 0;
    this.range = 0xFFFFFFFF;
    let code = 0;
    for (let i = 0; i < 4; i++) {
      const byteVal = ptr < endPtr ? srcBytes[ptr++] : 0;
      code = ((code << 8) | byteVal) >>> 0;
    }
    this.code = code;
    this.decodePtr = ptr;
    return ptr;
  }

  decodeSymbol(srcBytes, endPtr = srcBytes.length) {
    const total = this.totalFreq;
    let low = this.low >>> 0;
    let range = ((this.range >>> 0) / total) >>> 0;
    if (range === 0) range = 1;

    let code = this.code >>> 0;
    let ptr = this.decodePtr;
    const rawTarget = (((code - low) >>> 0) / range) >>> 0;
    const target = rawTarget >= total ? (total - 1) : rawTarget;

    const bit = this.bit;
    let sym = 0;
    let cumLow = 0;
    for (let step = 128; step > 0; step >>= 1) {
      const nextIdx = sym + step;
      const nextCum = cumLow + bit[nextIdx];
      if (nextCum <= target) {
        sym = nextIdx;
        cumLow = nextCum;
      }
    }
    const symFreq = this.freq[sym];

    low = (low + cumLow * range) >>> 0;
    range = (symFreq * range) >>> 0;
    if (range === 0) range = 1;

    while (true) {
      if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
        if (range >= 0x00010000) break;
        range = ((-low) >>> 0) & 0x0000FFFF;
        if (range === 0) range = 1;
      }
      const byteVal = ptr < endPtr ? srcBytes[ptr++] : 0;
      code = ((code << 8) | byteVal) >>> 0;
      range = (range << 8) >>> 0;
      low = (low << 8) >>> 0;
    }

    this.low = low;
    this.range = range;
    this.code = code;
    this.decodePtr = ptr;
    this._updateModel(sym);
    return sym;
  }

  decodeBit(srcBytes, endPtr = srcBytes.length) {
    let low = this.low >>> 0;
    let range = (this.range >>> 1) || 1;
    let code = this.code >>> 0;
    let ptr = this.decodePtr;

    const bitVal = ((code - low) >>> 0) >= range ? 1 : 0;
    if (bitVal) low = (low + range) >>> 0;

    while (true) {
      if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
        if (range >= 0x00010000) break;
        range = ((-low) >>> 0) & 0x0000FFFF;
        if (range === 0) range = 1;
      }
      const byteVal = ptr < endPtr ? srcBytes[ptr++] : 0;
      code = ((code << 8) | byteVal) >>> 0;
      range = (range << 8) >>> 0;
      low = (low << 8) >>> 0;
    }

    this.low = low;
    this.range = range;
    this.code = code;
    this.decodePtr = ptr;
    return bitVal;
  }

  decodeRawBits(bitCount, srcBytes, endPtr = srcBytes.length) {
    let low = this.low >>> 0;
    let range = this.range >>> 0;
    let code = this.code >>> 0;
    let ptr = this.decodePtr;
    let val = 0;

    for (let b = bitCount - 1; b >= 0; b--) {
      range >>>= 1;
      if (range === 0) range = 1;
      if (((code - low) >>> 0) >= range) {
        val |= (1 << b);
        low = (low + range) >>> 0;
      }
      while (true) {
        if (((low ^ ((low + range) >>> 0)) >>> 0) >= 0x01000000) {
          if (range >= 0x00010000) break;
          range = ((-low) >>> 0) & 0x0000FFFF;
          if (range === 0) range = 1;
        }
        const byteVal = ptr < endPtr ? srcBytes[ptr++] : 0;
        code = ((code << 8) | byteVal) >>> 0;
        range = (range << 8) >>> 0;
        low = (low << 8) >>> 0;
      }
    }

    this.low = low;
    this.range = range;
    this.code = code;
    this.decodePtr = ptr;
    return val;
  }
}

// ============================================================================
// PureMDCTCore: MP3-Style Pure MDCT Engine (No Hybrid PQMF, with Psychoacoustic toggle)
// - O(N log N) Orthonormal Fast DCT-IV via Radix-2 Complex FFT
// - Princen-Bradley Compliant Windows: Long, Start, Short (4x N/4), and Stop
// - Time-Domain Energy-Jump Transient Detector (Prevents Pre-Echo)
// - 22 Logarithmic Scale Factor Bands + Non-Linear Quantization (|X|^0.75)
// ============================================================================

const MDCT_BLOCK_LONG = 0;
const MDCT_BLOCK_START = 1; // Long-to-Short transition window
const MDCT_BLOCK_SHORT = 2; // 4x Short sub-blocks (each N/4)
const MDCT_BLOCK_STOP = 3;  // Short-to-Long transition window

// 22 logarithmic Scale Factor Band (SFB) normalized boundaries (MP3-inspired)
const MDCT_SFB_RATIOS = new Float32Array([
  0.0000, 0.0070, 0.0140, 0.0210, 0.0280, 0.0350, 0.0420, 0.0520,
  0.0625, 0.0760, 0.0920, 0.1110, 0.1340, 0.1610, 0.1940, 0.2340,
  0.2830, 0.3420, 0.4150, 0.5050, 0.6180, 0.7650, 1.0000
]);

class FastDCT4 {
  constructor(N) {
    if ((N & (N - 1)) !== 0 || N < 8) {
      throw new Error("FastDCT4 requires a power-of-two block size N >= 8.");
    }
    this.N = N;
    this.halfN = N >> 1;

    const M = this.halfN;
    this.preCos = new Float32Array(M);
    this.preSin = new Float32Array(M);
    this.postCos = new Float32Array(M);
    this.postSin = new Float32Array(M);
    this.fftCos = new Float32Array(M >> 1);
    this.fftNegSin = new Float32Array(M >> 1);
    this.bitRev = new Uint16Array(M);

    const orthoScale = Math.sqrt(2.0 / N);
    for (let k = 0; k < M; k++) {
      const preAngle = (Math.PI * (2 * k + 0.5)) / (2 * N);
      this.preCos[k] = Math.cos(preAngle);
      this.preSin[k] = Math.sin(preAngle);

      const postAngle = (Math.PI * k) / N;
      this.postCos[k] = Math.cos(postAngle) * orthoScale;
      this.postSin[k] = Math.sin(postAngle) * orthoScale;
    }

    for (let i = 0; i < (M >> 1); i++) {
      const angle = (2 * Math.PI * i) / M;
      this.fftCos[i] = Math.cos(angle);
      this.fftNegSin[i] = -Math.sin(angle);
    }

    const bits = Math.log2(M) | 0;
    for (let i = 0; i < M; i++) {
      let rev = 0;
      let val = i;
      for (let b = 0; b < bits; b++) {
        rev = (rev << 1) | (val & 1);
        val >>= 1;
      }
      this.bitRev[i] = rev;
    }

    this.re = new Float32Array(M);
    this.im = new Float32Array(M);
  }

  transform(input, output) {
    const N = this.N;
    const M = this.halfN;
    const re = this.re;
    const im = this.im;
    const preCos = this.preCos;
    const preSin = this.preSin;
    const bitRev = this.bitRev;

    // 1. Pre-rotation & bit-reversed folding
    for (let k = 0; k < M; k++) {
      const k2 = k << 1;
      const a = input[k2];
      const b = input[N - 1 - k2];
      const c = preCos[k];
      const s = preSin[k];
      const dst = bitRev[k];
      re[dst] = a * c + b * s;
      im[dst] = b * c - a * s;
    }

    // 2. Unrolled Radix-2 Stage 1 (size = 2) & Stage 2 (size = 4)
    for (let i = 0; i < M; i += 4) {
      const r0 = re[i],     i0 = im[i];
      const r1 = re[i + 1], i1 = im[i + 1];
      const r2 = re[i + 2], i2 = im[i + 2];
      const r3 = re[i + 3], i3 = im[i + 3];

      const a0r = r0 + r1, a0i = i0 + i1;
      const a1r = r0 - r1, a1i = i0 - i1;
      const a2r = r2 + r3, a2i = i2 + i3;
      const a3r = r2 - r3, a3i = i2 - i3;

      // j = 0 (W = 1) and j = 1 (W = -i)
      re[i]     = a0r + a2r;
      im[i]     = a0i + a2i;
      re[i + 2] = a0r - a2r;
      im[i + 2] = a0i - a2i;

      re[i + 1] = a1r + a3i;
      im[i + 1] = a1i - a3r;
      re[i + 3] = a1r - a3i;
      im[i + 3] = a1i + a3r;
    }

    // 3. Remaining Radix-2 Complex FFT stages (size >= 8)
    const fftCos = this.fftCos;
    const fftNegSin = this.fftNegSin;
    for (let size = 8; size <= M; size <<= 1) {
      const half = size >> 1;
      const step = M / size;
      for (let i = 0; i < M; i += size) {
        let twIdx = 0;
        for (let j = 0; j < half; j++) {
          const wr = fftCos[twIdx];
          const wi = fftNegSin[twIdx];
          twIdx += step;

          const even = i + j;
          const odd = even + half;
          const oR = re[odd];
          const oI = im[odd];

          const tr = wr * oR - wi * oI;
          const ti = wr * oI + wi * oR;

          re[odd] = re[even] - tr;
          im[odd] = im[even] - ti;
          re[even] += tr;
          im[even] += ti;
        }
      }
    }

    // 4. Post-rotation to real orthonormal DCT-IV coefficients
    const postCos = this.postCos;
    const postSin = this.postSin;
    for (let k = 0; k < M; k++) {
      const k2 = k << 1;
      const r = re[k];
      const i = im[k];
      const c = postCos[k];
      const s = postSin[k];
      output[k2] = r * c + i * s;
      output[N - 1 - k2] = r * s - i * c;
    }
  }
}

const MDCT_SF_SCALE_TABLE = new Float64Array(16);
const MDCT_INV_SF_SCALE_TABLE = new Float64Array(16);
for (let i = 0; i < 16; i++) {
  MDCT_SF_SCALE_TABLE[i] = Math.pow(2.0, -0.5 * i);
  MDCT_INV_SF_SCALE_TABLE[i] = Math.pow(2.0, 0.5 * i);
}

const MDCT_GAIN_STEP_TABLE = new Float64Array(256);
const MDCT_INV_GAIN_STEP_TABLE = new Float64Array(256);
for (let g = 0; g < 256; g++) {
  const step = Math.pow(2.0, (g - 210) * 0.25);
  MDCT_GAIN_STEP_TABLE[g] = step;
  MDCT_INV_GAIN_STEP_TABLE[g] = 1.0 / step;
}

// Fast direct LUT for |x|^0.75 quantization with balanced Laplacian dead-zone (-0.30)
const MDCT_QUANT34_LUT = new Uint16Array(16384);
for (let i = 0; i < 16384; i++) {
  const x = (i + 0.5) * 0.0625;
  const q = Math.round(Math.pow(x, 0.75) - 0.30);
  MDCT_QUANT34_LUT[i] = q < 0 ? 0 : (q > 8191 ? 8191 : q);
}

const MDCT_QUANT34_TRANSIENT_LUT = new Uint16Array(16384);
for (let i = 0; i < 16384; i++) {
  const x = (i + 0.5) * 0.0625;
  const q = Math.round(Math.pow(x, 0.75) - 0.22);
  MDCT_QUANT34_TRANSIENT_LUT[i] = q < 0 ? 0 : (q > 8191 ? 8191 : q);
}

const MDCT_QUANT34_HIFI_LUT = new Uint16Array(16384);
for (let i = 0; i < 16384; i++) {
  const x = (i + 0.5) * 0.0625;
  const q = Math.round(Math.pow(x, 0.75) - 0.16);
  MDCT_QUANT34_HIFI_LUT[i] = q < 0 ? 0 : (q > 8191 ? 8191 : q);
}

const MDCT_QUANT34_NOISE_LUT = new Uint16Array(16384);
for (let i = 0; i < 16384; i++) {
  const x = (i + 0.5) * 0.0625;
  const q = Math.round(Math.pow(x, 0.75) - 0.24);
  MDCT_QUANT34_NOISE_LUT[i] = q < 0 ? 0 : (q > 8191 ? 8191 : q);
}

class PureMDCTCore {
  constructor(N = 512) {
    this.N = N;
    this.shortN = N >> 2;
    this.dctLong = new FastDCT4(N);
    this.dctShort = new FastDCT4(this.shortN);

    this.winLong = new Float32Array(2 * N);
    this.winStart = new Float32Array(2 * N);
    this.winStop = new Float32Array(2 * N);
    this.winShort = new Float32Array(2 * this.shortN);
    this._buildWindows();

    this.winBuf = new Float32Array(2 * N);
    this.dctIn = new Float32Array(N);
    this.dctOut = new Float32Array(N);
    this.shortWinBuf = new Float32Array(2 * this.shortN);
    this.shortDctIn = new Float32Array(this.shortN);
    this.shortDctOut = new Float32Array(this.shortN);

    this.sfbStart = new Uint16Array(22);
    this.sfbEnd = new Uint16Array(22);
    this.sfbWeight = new Float32Array(22);
    this.sfbInvWeight = new Float32Array(22);
    this.sfbLogEnergy = new Float32Array(22);
    this.sfbBandRms = new Float32Array(22);
    this.sfbBandHasSignal = new Uint8Array(22);
    this.sfbZeroRatio = new Float32Array(22);
    this._buildSFBTables();

    // 16-level perceptual Intensity Stereo pan LUT (index 7 = 0.0 center)
    this.isPanTable = new Float32Array(16);
    for (let c = 0; c < 15; c++) {
      const u = (c - 7) / 7.0;
      const absU = u < 0 ? -u : u;
      const curved = 0.65 * absU + 0.35 * absU * absU;
      this.isPanTable[c] = u < 0 ? -curved : curved;
    }
    this.isPanTable[15] = 1.0;

    this.pow43NormalTable = new Float32Array(8192);
    this.pow43TransientTable = new Float32Array(8192);
    this.pow43HiFiTable = new Float32Array(8192);
    this.pow43NoiseTable = new Float32Array(8192);

    this.lastPsychoSampleRate = -1;
    this.binAthPower = new Float32Array(N);
    this.sfbBark = new Float32Array(22);
    this.psychoSpreadMatrix = new Float32Array(22 * 22);
    this.sfbBandEnergy = new Float32Array(22);
    this.sfbMaskerPower = new Float32Array(22);
    this.sfbMaskThreshold = new Float32Array(22);

    // Kurva rekonstruksi x^(4/3) dengan deadzone presisi untuk meredam birdies
    this.pow43NormalTable[1] = Math.pow(1.04, 4.0 / 3.0);
    this.pow43TransientTable[1] = Math.pow(1.07, 4.0 / 3.0);
    this.pow43HiFiTable[1] = Math.pow(1.05, 4.0 / 3.0);
    this.pow43NoiseTable[1] = Math.pow(1.01, 4.0 / 3.0);

    for (let i = 2; i < 8192; i++) {
      this.pow43NormalTable[i] = Math.pow(i + 0.16, 4.0 / 3.0);
      this.pow43TransientTable[i] = Math.pow(i + 0.11, 4.0 / 3.0);
      this.pow43HiFiTable[i] = Math.pow(i + 0.08, 4.0 / 3.0);
      this.pow43NoiseTable[i] = Math.pow(i + 0.13, 4.0 / 3.0);
    }
  }

  // Bandwidth adaptif agar bit terfokus ke kejernihan vokal/midrange di bitrate rendah-menengah
  computeRateAdaptiveCutoff(sampleRate, maxBitrate, numChannels) {
    const nyquist = sampleRate * 0.5;
    const maxAudioHz = Math.min(20000.0, nyquist * 0.96);
    if (maxBitrate <= 0) {
      return Math.max(16, Math.min(this.N, Math.floor((maxAudioHz * this.N) / nyquist)));
    }

    const kbpsPerCh = maxBitrate / Math.max(1, numChannels === 2 ? 1.65 : 1.0);
    let cutoffHz;
    if (kbpsPerCh <= 24) cutoffHz = 9500.0;
    else if (kbpsPerCh <= 32) cutoffHz = 11200.0;
    else if (kbpsPerCh <= 40) cutoffHz = 12800.0;
    else if (kbpsPerCh <= 48) cutoffHz = 14200.0;
    else if (kbpsPerCh <= 58) cutoffHz = 15600.0;
    else if (kbpsPerCh <= 72) cutoffHz = 17000.0;
    else if (kbpsPerCh <= 96) cutoffHz = 18500.0;
    else cutoffHz = maxAudioHz;

    if (cutoffHz > maxAudioHz) cutoffHz = maxAudioHz;
    return Math.max(16, Math.min(this.N, Math.floor((cutoffHz * this.N) / nyquist)));
  }
  
  updatePsychoacousticTables(sampleRate) {
    const rate = sampleRate > 0 ? sampleRate : 48000;
    if (this.lastPsychoSampleRate === rate) return;
    this.lastPsychoSampleRate = rate;

    const N = this.N;
    const twoN = 2 * N;
    const normScale = N * 0.25; // Daya bin MDCT untuk sinus 0 dBFS = N / 4

    for (let k = 0; k < N; k++) {
      const freqHz = ((k + 0.5) * rate) / twoN;
      if (freqHz > 20000.0) {
        this.binAthPower[k] = Infinity; // Ultrasonik (> 20 kHz) tidak terdengar manusia
        continue;
      }
      const f = freqHz < 20.0 ? 20.0 : freqHz;
      const fKhz = f * 0.001;
      // Kurva Absolute Threshold of Hearing (Terhardt, dB SPL)
      const athDbSpl =
        3.64 * Math.pow(fKhz, -0.8) -
        6.5 * Math.exp(-0.6 * (fKhz - 3.3) * (fKhz - 3.3)) +
        0.001 * fKhz * fKhz * fKhz * fKhz;
      const threshDbfs = Math.max(-102.0, Math.min(-12.0, athDbSpl - 96.0));
      this.binAthPower[k] = normScale * Math.pow(10.0, threshDbfs * 0.1);
    }

    // Skala kritis Bark untuk 22 Scale Factor Bands
    for (let b = 0; b < 22; b++) {
      const midBin = 0.5 * (this.sfbStart[b] + this.sfbEnd[b]);
      const freqHz = Math.max(20.0, (midBin * rate) / twoN);
      const fRatio = freqHz / 7500.0;
      this.sfbBark[b] = 13.0 * Math.atan(0.00076 * freqHz) + 3.5 * Math.atan(fRatio * fRatio);
    }

    // Matriks penyebaran masking asimetris antar-pita Bark (22x22)
    for (let dst = 0; dst < 22; dst++) {
      const zDst = this.sfbBark[dst];
      let rowSum = 0.0;
      for (let src = 0; src < 22; src++) {
        const dz = zDst - this.sfbBark[src];
        const spreadDb = dz >= 0.0 ? (-11.5 * dz) : (24.0 * dz);
        const w = spreadDb < -60.0 ? 0.0 : Math.pow(10.0, spreadDb * 0.1);
        this.psychoSpreadMatrix[dst * 22 + src] = w;
        rowSum += w;
      }
      if (rowSum > 1.35) {
        const inv = 1.35 / rowSum;
        for (let src = 0; src < 22; src++) {
          this.psychoSpreadMatrix[dst * 22 + src] *= inv;
        }
      }
    }
  }

  applyPsychoacousticMasking(
    coeffs,
    activeBins,
    sampleRate,
    bitsPerBin,
    isTransientBlock,
    temporalMaskState,
    isUnlimitedBitrate = false
  ) {
    this.updatePsychoacousticTables(sampleRate);
    const N = this.N;
    const binAthPower = this.binAthPower;

    // 1. Buang frekuensi ultrasonik > 20 kHz
    let audibleBins = activeBins;
    while (audibleBins > 1 && binAthPower[audibleBins - 1] === Infinity) {
      audibleBins--;
    }
    if (audibleBins < N) {
      coeffs.fill(0.0, audibleBins, N);
    }

    // 2. Hitung energi & tonalitas (SFM) per pita kritis Bark
    const sfbBandEnergy = this.sfbBandEnergy;
    const sfbMaskerPower = this.sfbMaskerPower;
    const sfbMaskThreshold = this.sfbMaskThreshold;

    for (let b = 0; b < 22; b++) {
      const start = this.sfbStart[b];
      const end = this.sfbEnd[b] < audibleBins ? this.sfbEnd[b] : audibleBins;
      const count = end - start;
      if (count <= 0) {
        sfbBandEnergy[b] = 0.0;
        sfbMaskerPower[b] = 0.0;
        continue;
      }

      let sumP = 0.0;
      let sumLogP = 0.0;
      for (let k = start; k < end; k++) {
        const v = coeffs[k];
        const p = v * v;
        sumP += p;
        sumLogP += Math.log(p + 1e-18);
      }
      sfbBandEnergy[b] = sumP;

      const meanP = sumP / count;
      if (meanP <= 1e-15) {
        sfbMaskerPower[b] = 0.0;
        continue;
      }

      const sfm = Math.exp(sumLogP / count - Math.log(meanP));
      const tonality = Math.max(0.0, Math.min(1.0, 1.0 - sfm * 1.4));

      // Masker noise memiliki daya masking lebih kuat (~ -8.5 dB) dibanding nada murni (~ -16.5 dB)
      const baseOffsetDb = -8.5 - 8.0 * tonality;
      const rateBiasDb = isUnlimitedBitrate ? -5.0 : (bitsPerBin < 1.35 ? 2.0 : (bitsPerBin < 2.2 ? 0.5 : -2.0));
      sfbMaskerPower[b] = sumP * Math.pow(10.0, (baseOffsetDb + rateBiasDb) * 0.1);
    }

    // 3. Simultaneous Frequency Masking + Temporal Post-Masking
    const spread = this.psychoSpreadMatrix;
    const tempDecay = isTransientBlock ? 0.12 : 0.32;

    for (let b = 0; b < 22; b++) {
      let simMask = 0.0;
      const rowOff = b * 22;
      for (let j = 0; j < 22; j++) {
        simMask += sfbMaskerPower[j] * spread[rowOff + j];
      }

      let tempMask = 0.0;
      if (temporalMaskState) {
        tempMask = temporalMaskState[b] * tempDecay;
        temporalMaskState[b] = tempMask > simMask * 0.45 ? tempMask : simMask * 0.45;
      }

      sfbMaskThreshold[b] = simMask > tempMask ? simMask : tempMask;
    }

    // 4. Nolkan koefisien di bawah ATH atau ambang masking
    const athScale = isUnlimitedBitrate ? 0.35 : 1.0;

    for (let b = 0; b < 22; b++) {
      const start = this.sfbStart[b];
      if (start >= audibleBins) break;
      const end = this.sfbEnd[b] < audibleBins ? this.sfbEnd[b] : audibleBins;
      const count = end - start;
      if (count <= 0) continue;

      const perBinMaskPower = sfbMaskThreshold[b] / count;

      for (let k = start; k < end; k++) {
        const v = coeffs[k];
        if (v === 0.0) continue;
        const p = v * v;
        const athThresh = binAthPower[k] * athScale;
        let thresh = perBinMaskPower > athThresh ? perBinMaskPower : athThresh;

        // Lindungi puncak harmonik lokal agar tidak terpotong
        const absV = v < 0 ? -v : v;
        const prevAbs = k > start ? (coeffs[k - 1] < 0 ? -coeffs[k - 1] : coeffs[k - 1]) : 0.0;
        const nextAbs = k + 1 < end ? (coeffs[k + 1] < 0 ? -coeffs[k + 1] : coeffs[k + 1]) : 0.0;
        if (absV > prevAbs * 1.35 && absV > nextAbs * 1.35) {
          thresh *= 0.35;
        }

        if (p < thresh) {
          coeffs[k] = 0.0;
        }
      }
    }

    return audibleBins;
  }
  
  applyIntensityStereo(coeffsM, coeffsS, activeBins, bitsPerBin, isTransientBlock, outSfbPan) {
    let baseStartBand;
    if (bitsPerBin < 0.72) baseStartBand = 9;
    else if (bitsPerBin < 0.95) baseStartBand = 10;
    else if (bitsPerBin < 1.20) baseStartBand = 12;
    else if (bitsPerBin < 1.50) baseStartBand = 14;
    else if (bitsPerBin < 1.80) baseStartBand = 16;
    else baseStartBand = 18;

    if (isTransientBlock) {
      baseStartBand = Math.min(20, baseStartBand + 2);
    }

    let isStartBand = baseStartBand;
    for (let b = baseStartBand; b < 22; b++) {
      const start = this.sfbStart[b];
      if (start >= activeBins) break;
      const end = this.sfbEnd[b] < activeBins ? this.sfbEnd[b] : activeBins;

      let eM = 0.0;
      let eS = 0.0;
      for (let k = start; k < end; k++) {
        const m = coeffsM[k];
        const s = coeffsS[k];
        eM += m * m;
        eS += s * s;
      }
      // Jika pita dominan out-of-phase, geser batas IS ke atas pita ini
      if (eS > eM * 1.25 && eS > 1e-10) {
        isStartBand = b + 1;
      }
    }

    if (isStartBand >= 22 || this.sfbStart[isStartBand] >= activeBins) {
      return 22;
    }

    const panTable = this.isPanTable;
    for (let b = 0; b < isStartBand; b++) {
      outSfbPan[b] = 7;
    }

    for (let b = isStartBand; b < 22; b++) {
      const start = this.sfbStart[b];
      const end = this.sfbEnd[b] < activeBins ? this.sfbEnd[b] : activeBins;
      if (start >= end) {
        outSfbPan[b] = 7;
        continue;
      }

      let eL = 0.0;
      let eR = 0.0;
      let eM = 0.0;
      let eS = 0.0;

      for (let k = start; k < end; k++) {
        const m = coeffsM[k];
        const s = coeffsS[k];
        const l = m + s;
        const r = m - s;
        eL += l * l;
        eR += r * r;
        eM += m * m;
        eS += s * s;
      }

      if (eL + eR <= 1e-18 || eM <= 1e-18) {
        outSfbPan[b] = 7;
        coeffsS.fill(0.0, start, end);
        continue;
      }

      const rmsL = Math.sqrt(eL);
      const rmsR = Math.sqrt(eR);
      let alpha = (rmsL - rmsR) / (rmsL + rmsR);
      if (alpha < -1.0) alpha = -1.0;
      else if (alpha > 1.0) alpha = 1.0;

      let bestCode = 7;
      let bestDist = Infinity;
      for (let c = 0; c < 15; c++) {
        const d = Math.abs(panTable[c] - alpha);
        if (d < bestDist) {
          bestDist = d;
          bestCode = c;
        }
      }

      const qAlpha = panTable[bestCode];
      let gainComp = Math.sqrt((eM + eS) / ((1.0 + qAlpha * qAlpha) * eM));
      if (gainComp < 1.0) gainComp = 1.0;
      else if (gainComp > 1.35) gainComp = 1.35;

      for (let k = start; k < end; k++) {
        coeffsM[k] *= gainComp;
        coeffsS[k] = 0.0;
      }

      outSfbPan[b] = bestCode;
    }

    const clearStart = this.sfbStart[isStartBand];
    if (clearStart < this.N) {
      coeffsS.fill(0.0, clearStart, this.N);
    }

    return isStartBand;
  }

  _buildWindows() {
    const N = this.N;
    const sN = this.shortN;

    for (let n = 0; n < 2 * N; n++) {
      this.winLong[n] = Math.sin((Math.PI / (2 * N)) * (n + 0.5));
    }

    for (let n = 0; n < 2 * sN; n++) {
      this.winShort[n] = Math.sin((Math.PI / (2 * sN)) * (n + 0.5));
    }

    const flatLen = (N - sN) >> 1;
    for (let n = 0; n < N; n++) {
      this.winStart[n] = this.winLong[n];
    }
    for (let n = 0; n < flatLen; n++) {
      this.winStart[N + n] = 1.0;
    }
    for (let n = 0; n < sN; n++) {
      this.winStart[N + flatLen + n] = this.winShort[sN + n];
    }
    for (let n = N + flatLen + sN; n < 2 * N; n++) {
      this.winStart[n] = 0.0;
    }

    for (let n = 0; n < 2 * N; n++) {
      this.winStop[n] = this.winStart[2 * N - 1 - n];
    }
  }

  _buildSFBTables() {
    const N = this.N;
    for (let b = 0; b < 22; b++) {
      this.sfbStart[b] = Math.round(MDCT_SFB_RATIOS[b] * N);
      this.sfbEnd[b] = Math.round(MDCT_SFB_RATIOS[b + 1] * N);
      // Finer quantizer step in 1-6 kHz presence region (SFB 7..15), slightly coarser in sub-bass & extreme highs
      let w;
      if (b <= 2) {
        w = 1.04 - 0.02 * b;
      } else if (b <= 6) {
        w = 0.98 - 0.02 * (b - 3);
      } else if (b <= 15) {
        w = 0.89 + 0.006 * (b - 7);
      } else {
        w = 0.95 + 0.022 * (b - 16);
      }
      this.sfbWeight[b] = w;
      this.sfbInvWeight[b] = 1.0 / w;
    }
  }

  detectTransient(frame2N) {
    const segLen = this.N >> 2;
    let prevEnergy = 1e-8;
    let prevHpEnergy = 1e-8;
    let prevUhfEnergy = 1e-8;
    let baselineEnergy = 1e-8;
    let baselineHpEnergy = 1e-8;
    let baselineUhfEnergy = 1e-8;
    let maxJump = 0.0;
    let maxHpJump = 0.0;
    let maxUhfJump = 0.0;
    let maxUhfPeakJump = 0.0;
    let prevUhfPeak = 1e-5;

    for (let s = 0; s < 8; s++) {
      let energy = 1e-8;
      let hpEnergy = 1e-8;
      let uhfEnergy = 1e-8;
      let uhfPeak = 1e-5;
      const offset = s * segLen;

      let p1 = offset > 0 ? frame2N[offset - 1] : frame2N[0];
      let p2 = offset > 1 ? frame2N[offset - 2] : p1;

      for (let i = 0; i < segLen; i++) {
        const v = frame2N[offset + i];
        const hp = v - p1; // Mid-high attack detector (2-12 kHz, tidak tertutup sub-bass)
        const uhf = v - 2.0 * p1 + p2;
        p2 = p1;
        p1 = v;

        const absUhf = uhf < 0 ? -uhf : uhf;
        if (absUhf > uhfPeak) uhfPeak = absUhf;

        energy += v * v;
        hpEnergy += hp * hp;
        uhfEnergy += uhf * uhf;
      }

      if (s === 0) {
        baselineEnergy = energy;
        baselineHpEnergy = hpEnergy;
        baselineUhfEnergy = uhfEnergy;
      } else {
        const jump = Math.min(energy / prevEnergy, energy / baselineEnergy);
        const hpJump = Math.min(hpEnergy / prevHpEnergy, hpEnergy / baselineHpEnergy);
        const uhfJump = Math.min(uhfEnergy / prevUhfEnergy, uhfEnergy / baselineUhfEnergy);
        const peakJump = uhfPeak / prevUhfPeak;

        if (s >= 2) {
          if (energy > 2e-4 && jump > maxJump) maxJump = jump;
          if (hpEnergy > 1.2e-4 && hpJump > maxHpJump) maxHpJump = hpJump;
          if (uhfEnergy > 1e-4 && uhfJump > maxUhfJump) maxUhfJump = uhfJump;
          if (uhfEnergy > 1e-4 && peakJump > maxUhfPeakJump) maxUhfPeakJump = peakJump;
        }

        baselineEnergy = 0.72 * baselineEnergy + 0.28 * energy;
        baselineHpEnergy = 0.72 * baselineHpEnergy + 0.28 * hpEnergy;
        baselineUhfEnergy = 0.72 * baselineUhfEnergy + 0.28 * uhfEnergy;
      }

      prevEnergy = energy;
      prevHpEnergy = hpEnergy;
      prevUhfEnergy = uhfEnergy;
      prevUhfPeak = uhfPeak;
    }

    return (
      maxJump > 5.2 ||
      maxHpJump > 4.2 ||
      maxUhfJump > 3.4 ||
      (maxUhfPeakJump > 2.6 && maxUhfJump > 2.3)
    );
  }

  // Returns spectral tonality in [0..1] (0 = broadband white/pink noise, 1 = pure harmonic/tonal)
  computeSpectralTonality(coeffs, activeBins) {
    const startBin = 2;
    const endBin = activeBins > 8 ? activeBins : 8;
    let sumPower = 0.0;
    let sumLogPower = 0.0;
    let count = 0;

    for (let k = startBin; k < endBin; k++) {
      const c = coeffs[k];
      const p = c * c + 1e-12;
      sumPower += p;
      sumLogPower += Math.log(p);
      count++;
    }

    if (count === 0 || sumPower <= 1e-9 * count) return 1.0;
    const meanPower = sumPower / count;
    const meanLog = sumLogPower / count;
    const sfm = Math.exp(meanLog - Math.log(meanPower));
    const tonality = 1.0 - Math.max(0.0, Math.min(1.0, sfm * 1.45));
    return tonality;
  }

  // Removes isolated single-frame ±1 speckles ("birdies") across both tonal & noisy spectra at low/mid bitrates
  despeckleNoiseBins(quantInt16, activeBins, bitsPerBin, tonality, blockType, prevQuantInt16 = null) {
    if (bitsPerBin >= 2.2) return;
    if (blockType !== MDCT_BLOCK_LONG && blockType !== MDCT_BLOCK_STOP) return;

    const startBin = this.N >> 3;
    const upperStart = this.N >> 2;
    const limit = activeBins - 1;

    for (let k = startBin; k < limit; k++) {
      const q = quantInt16[k];
      if ((q === 1 || q === -1) && quantInt16[k - 1] === 0 && quantInt16[k + 1] === 0) {
        const wasZeroPrev = !prevQuantInt16 || prevQuantInt16[k] === 0;
        if (k >= upperStart || wasZeroPrev || tonality < 0.58) {
          quantInt16[k] = 0;
        }
      }
    }
  }

  forward(frame2N, blockType, outCoeffs) {
    if (blockType === MDCT_BLOCK_SHORT) {
      this._forwardShortSequence(frame2N, outCoeffs);
      return;
    }

    const N = this.N;
    const halfN = N >> 1;
    const win = blockType === MDCT_BLOCK_START ? this.winStart
              : blockType === MDCT_BLOCK_STOP  ? this.winStop
              : this.winLong;

    const wBuf = this.winBuf;
    const twoN = 2 * N;
    for (let n = 0; n < twoN; n++) {
      wBuf[n] = frame2N[n] * win[n];
    }

    const dIn = this.dctIn;
    for (let n = 0; n < halfN; n++) {
      dIn[n] = -wBuf[N + halfN - 1 - n] - wBuf[N + halfN + n];
      dIn[halfN + n] = wBuf[n] - wBuf[N - 1 - n];
    }

    this.dctLong.transform(dIn, outCoeffs);
  }

  inverse(inCoeffs, blockType, outFrame2N) {
    if (blockType === MDCT_BLOCK_SHORT) {
      this._inverseShortSequence(inCoeffs, outFrame2N);
      return;
    }

    const N = this.N;
    const halfN = N >> 1;
    const win = blockType === MDCT_BLOCK_START ? this.winStart
              : blockType === MDCT_BLOCK_STOP  ? this.winStop
              : this.winLong;

    const dOut = this.dctOut;
    this.dctLong.transform(inCoeffs, dOut);

    for (let n = 0; n < halfN; n++) {
      outFrame2N[n] = dOut[halfN + n] * win[n];
      outFrame2N[halfN + n] = -dOut[N - 1 - n] * win[halfN + n];
      outFrame2N[N + n] = -dOut[halfN - 1 - n] * win[N + n];
      outFrame2N[N + halfN + n] = -dOut[n] * win[N + halfN + n];
    }
  }

  _forwardShortSequence(frame2N, outCoeffs) {
    const N = this.N;
    const sN = this.shortN;
    const halfSN = sN >> 1;
    const flatOffset = (N - sN) >> 1;
    const win = this.winShort;
    const wBuf = this.shortWinBuf;
    const dIn = this.shortDctIn;
    const dOut = this.shortDctOut;
    const twoSN = 2 * sN;

    for (let sb = 0; sb < 4; sb++) {
      const start = flatOffset + sb * sN;
      for (let n = 0; n < twoSN; n++) {
        wBuf[n] = frame2N[start + n] * win[n];
      }
      for (let n = 0; n < halfSN; n++) {
        dIn[n] = -wBuf[sN + halfSN - 1 - n] - wBuf[sN + halfSN + n];
        dIn[halfSN + n] = wBuf[n] - wBuf[sN - 1 - n];
      }
      this.dctShort.transform(dIn, dOut);

      for (let k = 0; k < sN; k++) {
        outCoeffs[(k << 2) + sb] = dOut[k];
      }
    }
  }

  _inverseShortSequence(inCoeffs, outFrame2N) {
    const N = this.N;
    const sN = this.shortN;
    const halfSN = sN >> 1;
    const flatOffset = (N - sN) >> 1;
    const win = this.winShort;
    const dIn = this.shortDctIn;
    const dOut = this.shortDctOut;

    outFrame2N.fill(0);

    for (let sb = 0; sb < 4; sb++) {
      for (let k = 0; k < sN; k++) {
        dIn[k] = inCoeffs[(k << 2) + sb];
      }
      this.dctShort.transform(dIn, dOut);

      const start = flatOffset + sb * sN;
      for (let n = 0; n < halfSN; n++) {
        outFrame2N[start + n] += dOut[halfSN + n] * win[n];
        outFrame2N[start + halfSN + n] += -dOut[sN - 1 - n] * win[halfSN + n];
        outFrame2N[start + sN + n] += -dOut[halfSN - 1 - n] * win[sN + n];
        outFrame2N[start + sN + halfSN + n] += -dOut[n] * win[sN + halfSN + n];
      }
    }
  }

  static _getWeightBlendForMode(weightMode) {
    if (weightMode === 2) return 0.25;
    if (weightMode === 1) return 0.60;
    if (weightMode === 3) return 0.0;
    return 1.0;
  }

  quantizeCoeffs(
    coeffs,
    globalGain,
    sfbScaleFactors,
    outQuantInt16,
    isTransientBlock = false,
    bitsPerBin = 2.0,
    isNoisyContent = false,
    prevQuant = null
  ) {
    const gIdx = globalGain < 0 ? 0 : (globalGain > 255 ? 255 : globalGain);
    const baseStep = MDCT_GAIN_STEP_TABLE[gIdx];
    const invBaseStep = 1.0 / baseStep;
    const weightBlend = bitsPerBin >= 2.5 ? 0.35 : (bitsPerBin >= 1.55 ? 0.65 : 1.0);
    const isLowBitrate = bitsPerBin < 1.65;

    // Deadzone sedikit lebih rapat di bitrate rendah untuk mencegah lonjakan ±1 acak (birdies)
    const baseRoundOffset = isTransientBlock
      ? 0.42
      : (isNoisyContent ? 0.43 : (isLowBitrate ? 0.41 : 0.405));

    for (let b = 0; b < 22; b++) {
      const start = this.sfbStart[b];
      const end = this.sfbEnd[b];
      const sf = sfbScaleFactors ? (sfbScaleFactors[b] & 15) : 0;
      const effWeight = 1.0 + (this.sfbWeight[b] - 1.0) * weightBlend;
      const invStep = invBaseStep / (effWeight * MDCT_SF_SCALE_TABLE[sf]);
      const hfTighten = (isLowBitrate && b >= 14) ? 0.04 : 0.0;

      for (let k = start; k < end; k++) {
        const c = coeffs[k];
        if (!Number.isFinite(c) || c === 0.0) {
          outQuantInt16[k] = 0;
          continue;
        }
        const absC = c < 0 ? -c : c;
        const scaled = absC * invStep;
        if (scaled <= 0.12) {
          outQuantInt16[k] = 0;
          continue;
        }

        const qFloat = Math.pow(scaled, 0.75);
        // Temporal hysteresis: pertahankan harmonik yang konsisten antar-frame
        const hadPrev = prevQuant !== null && prevQuant[k] !== 0;
        const roundOffset = hadPrev
          ? Math.max(0.34, baseRoundOffset - 0.06)
          : Math.min(0.48, baseRoundOffset + hfTighten);

        let q = (qFloat + roundOffset) | 0;
        if (q > 8191) q = 8191;
        outQuantInt16[k] = c < 0 ? -q : q;
      }
    }
  }

  dequantizeCoeffs(
    quantInt16,
    globalGain,
    sfbScaleFactors,
    outCoeffs,
    noiseLevel = 0,
    noiseSeed = 1,
    weightMode = 0,
    blockType = MDCT_BLOCK_LONG,
    suppressMusicalNoise = false,
    extInfo = null,
    maxFillBandOverride = 21,
    prevBandRms = null
  ) {
    const gIdx = globalGain < 0 ? 0 : (globalGain > 255 ? 255 : globalGain);
    const baseStep = MDCT_GAIN_STEP_TABLE[gIdx];
    const isTransientBlock = blockType === MDCT_BLOCK_SHORT || blockType === MDCT_BLOCK_START;

    const hasExt = extInfo !== null && extInfo.hasExtMeta;
    const tonality = hasExt && extInfo.tonality >= 0 ? extInfo.tonality : -1.0;
    const hfRestoreMode = hasExt ? (extInfo.hfRestoreMode | 0) : 0;
    const postDeRing = hasExt && Boolean(extInfo.postDeRing);

    const isNoisyFill = !isTransientBlock && (noiseLevel >= 4 || (tonality >= 0 && tonality < 0.45));
    const pow43 = isTransientBlock
      ? this.pow43TransientTable
      : (weightMode >= 2 ? this.pow43HiFiTable : (isNoisyFill ? this.pow43NoiseTable : this.pow43NormalTable));

    const weightBlend = PureMDCTCore._getWeightBlendForMode(weightMode);
    const N = this.N;
    const noiseStartBin = N >> 4;
    const suppressSpeckles = suppressMusicalNoise && (blockType === MDCT_BLOCK_LONG || blockType === MDCT_BLOCK_STOP);
    const speckleStartBin = N >> 3;
    const sfbBandRms = this.sfbBandRms;
    const sfbBandHasSignal = this.sfbBandHasSignal;
    const sfbZeroRatio = this.sfbZeroRatio;
    let lastActiveBand = -1;

    for (let b = 0; b < 22; b++) {
      const start = this.sfbStart[b];
      const end = this.sfbEnd[b];
      const sf = sfbScaleFactors ? (sfbScaleFactors[b] & 15) : 0;
      const effWeight = 1.0 + (this.sfbWeight[b] - 1.0) * weightBlend;
      const step = baseStep * effWeight * MDCT_SF_SCALE_TABLE[sf];

      let bandEnergy = 0.0;
      let nonZeroCount = 0;

      for (let k = start; k < end; k++) {
        const q = quantInt16[k];
        if (q === 0) {
          outCoeffs[k] = 0.0;
        } else if (q === 1 || q === -1) {
          const isIsolatedSpeckle =
            suppressSpeckles &&
            k >= speckleStartBin &&
            k + 1 < N &&
            quantInt16[k - 1] === 0 &&
            quantInt16[k + 1] === 0;

          let damp;
          if (isIsolatedSpeckle) {
            if (tonality >= 0) {
              damp = tonality >= 0.70 ? 0.20 : (tonality >= 0.45 ? 0.32 : 0.62);
            } else {
              damp = isNoisyFill ? 0.50 : 0.28;
            }
          } else {
            damp = isNoisyFill ? 0.85 : 1.0;
          }

          if (postDeRing && k > (N >> 2) && k + 2 < N && quantInt16[k + 1] === 0 && quantInt16[k + 2] === 0) {
            damp *= 0.86;
          }

          const mag = pow43[1] * step * damp;
          const val = q > 0 ? mag : -mag;
          outCoeffs[k] = val;
          bandEnergy += val * val;
          nonZeroCount++;
        } else {
          let absQ = q > 0 ? q : -q;
          if (absQ > 8191) absQ = 8191;
          let val = (q > 0 ? pow43[absQ] : -pow43[absQ]) * step;
          if (postDeRing && k > (N >> 2) && k + 2 < N && quantInt16[k + 1] === 0 && quantInt16[k + 2] === 0) {
            val *= 0.90;
          }
          outCoeffs[k] = val;
          bandEnergy += val * val;
          nonZeroCount++;
        }
      }

      const bandWidth = end - start;
      sfbBandHasSignal[b] = nonZeroCount > 0 ? 1 : 0;
      if (nonZeroCount > 0) lastActiveBand = b;
      const curRms = bandWidth > 0 ? Math.sqrt(bandEnergy / bandWidth) : 0.0;
      if (prevBandRms !== null) {
        const smoothedRms = isTransientBlock ? curRms : (0.68 * curRms + 0.32 * prevBandRms[b]);
        prevBandRms[b] = smoothedRms;
        sfbBandRms[b] = smoothedRms;
      } else {
        sfbBandRms[b] = curRms;
      }
      sfbZeroRatio[b] = bandWidth > 0 ? (bandWidth - nonZeroCount) / bandWidth : 0.0;
    }

    const effNoiseLevel = noiseLevel > 0 ? noiseLevel : (hfRestoreMode >= 2 && !isTransientBlock ? 2 : 0);
    if ((effNoiseLevel > 0 || hfRestoreMode > 0) && lastActiveBand >= 0 && maxFillBandOverride >= 0) {
      let rng = (noiseSeed | 1) >>> 0;
      const baseFillGain = isTransientBlock
        ? (0.12 + 0.025 * effNoiseLevel)
        : (0.26 + 0.06 * effNoiseLevel);
      const tonalityScale = tonality >= 0 ? (1.22 - 0.60 * tonality) : 1.0;
      const fillGain = baseFillGain * tonalityScale;

      const inv24Bit = 1.0 / 16777216.0;
      const hfLimitBin = Math.min(N, Math.round(N * 0.93));
      const rawMaxFillBand = hfRestoreMode > 0 ? 21 : (lastActiveBand + 2 < 21 ? lastActiveBand + 2 : 21);
      const maxFillBand = rawMaxFillBand < maxFillBandOverride ? rawMaxFillBand : maxFillBandOverride;

      let carryRms = 0.0;
      let carryBand = -1;

      for (let b = 0; b <= maxFillBand; b++) {
        const start = this.sfbStart[b];
        if (start >= hfLimitBin) break;
        const end = this.sfbEnd[b] < hfLimitBin ? this.sfbEnd[b] : hfLimitBin;
        const hasCur = sfbBandHasSignal[b];

        if (hasCur) {
          carryRms = sfbBandRms[b];
          carryBand = b;
        }

        if (end <= noiseStartBin) continue;

        let localRms = 0.0;
        let activeGain = fillGain;

        if (hasCur) {
          localRms = sfbBandRms[b];
        } else if (carryBand >= 0) {
          const bandDist = b - carryBand;
          if (hfRestoreMode > 0 && b > lastActiveBand) {
            const decay = 0.54 + 0.05 * hfRestoreMode;
            localRms = carryRms * Math.pow(decay, bandDist);
            const hfBoost = (0.18 + 0.08 * hfRestoreMode) * (tonality >= 0 ? (1.12 - 0.45 * tonality) : 0.88);
            activeGain = Math.max(fillGain, hfBoost);
          } else if (bandDist <= 3) {
            localRms = carryRms * Math.pow(0.55, bandDist);
          } else {
            continue;
          }
        } else {
          continue;
        }

        if (localRms <= 1e-9 || !Number.isFinite(localRms)) continue;

        const sparsityScale = 0.35 + 0.65 * sfbZeroRatio[b];
        // Gentle roll-off di pita paling atas agar tidak terdengar desis digital kasar
        const topRollOff = b >= 18 ? (1.0 - 0.14 * (b - 17)) : 1.0;
        const bandTilt = (0.86 + 0.22 * (b / 21.0)) * topRollOff;
        const bandNoiseAmp = localRms * activeGain * bandTilt * sparsityScale;
        const fillStart = start > noiseStartBin ? start : noiseStartBin;

        for (let k = fillStart; k < end; k++) {
          if (quantInt16[k] === 0) {
            rng ^= rng << 13;
            rng ^= rng >>> 17;
            rng ^= rng << 5;
            const u1 = (rng >>> 8) * inv24Bit;

            rng ^= rng << 13;
            rng ^= rng >>> 17;
            rng ^= rng << 5;
            const u2 = (rng >>> 8) * inv24Bit;

            outCoeffs[k] = (u1 - u2) * bandNoiseAmp;
          }
        }
      }
    }
  }
  
  _encodeChannelRLE(quant, lastNonZero, splitBin, dstBytes, ptr, rangeCoder, allowLongZeroRun = false) {
    let i = 0;
    const maxRun = allowLongZeroRun ? 272 : 16;
    while (i < lastNonZero) {
      rangeCoder.setContext(i < splitBin ? 0 : 1);
      const v = quant[i];
      if (v === 0) {
        let run = 1;
        while (i + run < lastNonZero && run < maxRun && quant[i + run] === 0) {
          run++;
        }
        if (run <= 16) {
          // Simbol 0..15 = zero-run 1..16
          ptr = rangeCoder.encodeSymbol(run - 1, dstBytes, ptr);
        } else {
          // Simbol 255 (sebelumnya tidak terpakai) = extended zero-run 17..272
          ptr = rangeCoder.encodeSymbol(255, dstBytes, ptr);
          ptr = rangeCoder.encodeRawBits(run - 17, 8, dstBytes, ptr);
        }
        i += run;
      } else {
        const mag = v < 0 ? -v : v;
        if (mag <= 238) {
          ptr = rangeCoder.encodeSymbol(mag + 15, dstBytes, ptr);
          ptr = rangeCoder.encodeBit(v < 0 ? 1 : 0, dstBytes, ptr);
        } else {
          ptr = rangeCoder.encodeSymbol(254, dstBytes, ptr);
          ptr = rangeCoder.encodeRawBits(mag > 8191 ? 8191 : mag, 13, dstBytes, ptr);
          ptr = rangeCoder.encodeBit(v < 0 ? 1 : 0, dstBytes, ptr);
        }
        i++;
      }
    }
    return ptr;
  }

  _decodeChannelRLE(outQuant, lastNonZero, splitBin, srcBytes, endPtr, rangeCoder, allowLongZeroRun = false) {
    const N = this.N;
    const limit = lastNonZero < N ? lastNonZero : N;
    let i = 0;
    while (i < limit) {
      rangeCoder.setContext(i < splitBin ? 0 : 1);
      const sym = rangeCoder.decodeSymbol(srcBytes, endPtr);
      if (sym < 16) {
        const run = sym + 1;
        const endRun = i + run < limit ? i + run : limit;
        while (i < endRun) outQuant[i++] = 0;
      } else if (sym === 255 && allowLongZeroRun) {
        const run = 17 + rangeCoder.decodeRawBits(8, srcBytes, endPtr);
        const endRun = i + run < limit ? i + run : limit;
        while (i < endRun) outQuant[i++] = 0;
      } else if (sym < 254) {
        const mag = sym - 15;
        const sign = rangeCoder.decodeBit(srcBytes, endPtr);
        outQuant[i++] = sign ? -mag : mag;
      } else {
        const mag = rangeCoder.decodeRawBits(13, srcBytes, endPtr);
        const sign = rangeCoder.decodeBit(srcBytes, endPtr);
        outQuant[i++] = sign ? -mag : mag;
      }
    }
    if (limit < N) {
      outQuant.fill(0, limit, N);
    }
  }

  encodeBlockBitstream(
    dstView,
    dstBytes,
    payloadPtr,
    quantL,
    quantR,
    gainL,
    gainR,
    sfbL,
    sfbR,
    activeBins,
    blockType,
    channelMode,
    rangeCoder,
    noiseLevel = 0,
    weightMode = 0,
    allowLongZeroRun = false,
    isStartBand = 22
  ) {
    const N = this.N;
    const isStereo = channelMode !== CH_MONO;
    const limitBins = activeBins > 0 && activeBins < N ? activeBins : N;
    const hasDynamicSfb = sfbL !== null;
    const hasIntensityStereo = isStereo && hasDynamicSfb && isStartBand < 22;
    const noiseCode = noiseLevel <= 0 ? 0 : Math.min(3, (noiseLevel + 1) >> 1);
    const wMode = weightMode & 0x03;

    let lastNonZeroL = limitBins;
    while (lastNonZeroL > 0 && quantL[lastNonZeroL - 1] === 0) lastNonZeroL--;

    let lastNonZeroR = 0;
    if (isStereo) {
      const rLimit = hasIntensityStereo ? Math.min(limitBins, this.sfbStart[isStartBand]) : limitBins;
      lastNonZeroR = rLimit;
      while (lastNonZeroR > 0 && quantR[lastNonZeroR - 1] === 0) lastNonZeroR--;
    }

    const flags =
      (blockType & 0x03) |
      (hasDynamicSfb ? 0x04 : 0) |
      0x08 |
      (noiseCode << 4) |
      (wMode << 6);

    dstBytes[payloadPtr++] = flags;
    dstBytes[payloadPtr++] = gainL & 0xFF;
    if (isStereo) {
      dstBytes[payloadPtr++] = gainR & 0xFF;
    }
    dstView.setUint16(payloadPtr, lastNonZeroL & 0xFFFF, true);
    payloadPtr += 2;
    if (isStereo) {
      const packedLastR = hasIntensityStereo
        ? ((lastNonZeroR & 0x1FFF) | 0x8000)
        : (lastNonZeroR & 0xFFFF);
      dstView.setUint16(payloadPtr, packedLastR, true);
      payloadPtr += 2;
    }

    if (hasDynamicSfb) {
      for (let b = 0; b < 22; b += 2) {
        dstBytes[payloadPtr++] = (sfbL[b] & 0x0F) | ((sfbL[b + 1] & 0x0F) << 4);
      }
      if (isStereo && sfbR) {
        for (let b = 0; b < 22; b += 2) {
          dstBytes[payloadPtr++] = (sfbR[b] & 0x0F) | ((sfbR[b + 1] & 0x0F) << 4);
        }
      }
      if (hasIntensityStereo) {
        dstBytes[payloadPtr++] = isStartBand & 0x1F;
      }
    }

    const splitBin = N >> 2;
    rangeCoder.beginEncode(256);
    payloadPtr = this._encodeChannelRLE(quantL, lastNonZeroL, splitBin, dstBytes, payloadPtr, rangeCoder, allowLongZeroRun);
    if (isStereo) {
      payloadPtr = this._encodeChannelRLE(quantR, lastNonZeroR, splitBin, dstBytes, payloadPtr, rangeCoder, allowLongZeroRun);
    }

    return rangeCoder.finishEncode(dstBytes, payloadPtr);
  }

  decodeBlockBitstream(
    srcView,
    srcBytes,
    payloadPtr,
    endPtr,
    outQuantL,
    outQuantR,
    outSfbL,
    outSfbR,
    channelMode,
    rangeCoder,
    allowLongZeroRun = false,
    outIsPan = null
  ) {
    const N = this.N;
    const isStereo = channelMode !== CH_MONO;
    const flags = srcBytes[payloadPtr++];
    const blockType = flags & 0x03;
    const hasDynamicSfb = (flags & 0x04) !== 0;
    const hasCutoff = (flags & 0x08) !== 0;
    const noiseLevel = ((flags >>> 4) & 0x03) << 1;
    const weightMode = (flags >>> 6) & 0x03;

    const gainL = srcBytes[payloadPtr++];
    const gainR = isStereo ? srcBytes[payloadPtr++] : gainL;

    const lastNonZeroL = hasCutoff ? Math.min(N, srcView.getUint16(payloadPtr, true)) : N;
    if (hasCutoff) payloadPtr += 2;

    const rawLastR = isStereo
      ? (hasCutoff ? srcView.getUint16(payloadPtr, true) : N)
      : 0;
    if (isStereo && hasCutoff) payloadPtr += 2;

    const hasIntensityStereo = isStereo && hasCutoff && ((rawLastR & 0x8000) !== 0);
    const lastNonZeroR = hasIntensityStereo ? (rawLastR & 0x1FFF) : Math.min(N, rawLastR);
    let isStartBand = 22;

    if (hasDynamicSfb) {
      for (let b = 0; b < 22; b += 2) {
        const packed = srcBytes[payloadPtr++];
        outSfbL[b] = packed & 0x0F;
        outSfbL[b + 1] = (packed >>> 4) & 0x0F;
      }
      if (isStereo) {
        for (let b = 0; b < 22; b += 2) {
          const packed = srcBytes[payloadPtr++];
          outSfbR[b] = packed & 0x0F;
          outSfbR[b + 1] = (packed >>> 4) & 0x0F;
        }
        if (hasIntensityStereo) {
          isStartBand = Math.min(22, srcBytes[payloadPtr++] & 0x1F);
          if (outIsPan) outIsPan.set(outSfbR);
          for (let b = isStartBand; b < 22; b++) {
            outSfbR[b] = 0;
          }
        }
      } else {
        outSfbR.set(outSfbL);
      }
    } else {
      outSfbL.fill(0);
      outSfbR.fill(0);
    }

    const splitBin = N >> 2;
    rangeCoder.beginDecode(256, srcBytes, payloadPtr, endPtr);
    this._decodeChannelRLE(outQuantL, lastNonZeroL, splitBin, srcBytes, endPtr, rangeCoder, allowLongZeroRun);

    if (isStereo) {
      this._decodeChannelRLE(outQuantR, lastNonZeroR, splitBin, srcBytes, endPtr, rangeCoder, allowLongZeroRun);
    } else {
      outQuantR.set(outQuantL);
    }

    return { blockType, gainL, gainR, hasDynamicSfb, noiseLevel, weightMode, isStartBand };
  }
}

// ============================================================================
// 0. DPCM METADATA TAGGER (ID3v2.4-Style Binary Frame Codec & Direct Editor)
// ============================================================================
const ID3_TEXT_FIELD_TO_FRAME = {
  title: 'TIT2',
  subtitle: 'TIT3',
  grouping: 'TIT1',
  artist: 'TPE1',
  album: 'TALB',
  albumArtist: 'TPE2',
  composer: 'TCOM',
  lyricist: 'TEXT',
  conductor: 'TPE3',
  remixer: 'TPE4',
  genre: 'TCON',
  year: 'TDRC',
  date: 'TDRC',
  recordingDate: 'TDRC',
  releaseDate: 'TDRL',
  originalYear: 'TDOR',
  originalReleaseDate: 'TDOR',
  bpm: 'TBPM',
  initialKey: 'TKEY',
  key: 'TKEY',
  isrc: 'TSRC',
  copyright: 'TCOP',
  publisher: 'TPUB',
  label: 'TPUB',
  encodedBy: 'TENC',
  encoderSettings: 'TSSE',
  language: 'TLAN',
  mood: 'TMOO',
  mediaType: 'TMED',
  compilation: 'TCMP',
  movement: 'MVNM',
  movementName: 'MVNM',
  movementIndex: 'MVIN',
  titleSort: 'TSOT',
  artistSort: 'TSOP',
  albumSort: 'TSOA',
  albumArtistSort: 'TSO2',
  composerSort: 'TSOC',
  artistUrl: 'WOAR',
  audioSourceUrl: 'WOAS',
  publisherUrl: 'WPUB',
  copyrightUrl: 'WCOP',
};

const ID3_FRAME_TO_TEXT_FIELD = {
  TIT2: 'title',
  TIT3: 'subtitle',
  TIT1: 'grouping',
  TPE1: 'artist',
  TALB: 'album',
  TPE2: 'albumArtist',
  TCOM: 'composer',
  TEXT: 'lyricist',
  TPE3: 'conductor',
  TPE4: 'remixer',
  TCON: 'genre',
  TDRC: 'date',
  TDRL: 'releaseDate',
  TDOR: 'originalYear',
  TBPM: 'bpm',
  TKEY: 'initialKey',
  TSRC: 'isrc',
  TCOP: 'copyright',
  TPUB: 'publisher',
  TENC: 'encodedBy',
  TSSE: 'encoderSettings',
  TLAN: 'language',
  TMOO: 'mood',
  TMED: 'mediaType',
  TCMP: 'compilation',
  MVNM: 'movement',
  MVIN: 'movementIndex',
  TSOT: 'titleSort',
  TSOP: 'artistSort',
  TSOA: 'albumSort',
  TSO2: 'albumArtistSort',
  TSOC: 'composerSort',
  WOAR: 'artistUrl',
  WOAS: 'audioSourceUrl',
  WPUB: 'publisherUrl',
  WCOP: 'copyrightUrl',
};

const APIC_PICTURE_TYPES = {
  0: 'Other',
  1: '32x32 File Icon',
  2: 'Other File Icon',
  3: 'Cover (Front)',
  4: 'Cover (Back)',
  5: 'Leaflet Page',
  6: 'Media (Label)',
  7: 'Lead Artist',
  8: 'Artist / Performer',
  9: 'Conductor',
  10: 'Band / Orchestra',
  11: 'Composer',
  12: 'Lyricist',
  13: 'Recording Location',
  14: 'During Recording',
  15: 'During Performance',
  16: 'Movie / Video Screen Capture',
  17: 'A Bright Coloured Fish',
  18: 'Illustration',
  19: 'Band / Artist Logotype',
  20: 'Publisher / Studio Logotype',
};

class DPCMMetadata {
  static _encodeUTF8(str) {
    const s = str == null ? '' : String(str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
      } else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
        const c2 = s.charCodeAt(++i);
        const cp = 0x10000 + (((c & 0x3FF) << 10) | (c2 & 0x3FF));
        out.push(
          0xF0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3F),
          0x80 | ((cp >> 6) & 0x3F),
          0x80 | (cp & 0x3F)
        );
      } else {
        out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      }
    }
    return new Uint8Array(out);
  }

  static _decodeUTF8(bytes, start = 0, end = bytes.length) {
    const slice = bytes.subarray(start, end);
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(slice);
    }
    let out = '';
    let i = 0;
    while (i < slice.length) {
      const b0 = slice[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xE0) === 0xC0 && i < slice.length) {
        out += String.fromCharCode(((b0 & 0x1F) << 6) | (slice[i++] & 0x3F));
      } else if ((b0 & 0xF0) === 0xE0 && i + 1 < slice.length) {
        out += String.fromCharCode(((b0 & 0x0F) << 12) | ((slice[i++] & 0x3F) << 6) | (slice[i++] & 0x3F));
      } else if ((b0 & 0xF8) === 0xF0 && i + 2 < slice.length) {
        const cp = ((b0 & 0x07) << 18) | ((slice[i++] & 0x3F) << 12) | ((slice[i++] & 0x3F) << 6) | (slice[i++] & 0x3F);
        const v = cp - 0x10000;
        out += String.fromCharCode(0xD800 + (v >> 10), 0xDC00 + (v & 0x3FF));
      } else { out += '\uFFFD'; }
    }
    return out;
  }

  static _writeU16String(str) {
    const utf8 = DPCMMetadata._encodeUTF8(str);
    const out = new Uint8Array(2 + utf8.length);
    out[0] = utf8.length & 0xFF;
    out[1] = (utf8.length >>> 8) & 0xFF;
    out.set(utf8, 2);
    return out;
  }

  static _writeU32String(str) {
    const utf8 = DPCMMetadata._encodeUTF8(str);
    const out = new Uint8Array(4 + utf8.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, utf8.length, true);
    out.set(utf8, 4);
    return out;
  }

  static _concatChunks(chunks) {
    let total = 0;
    for (let i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return out;
  }

  static _normalizeBinaryData(data) {
    if (!data) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (typeof data === 'string') {
      // Supports Data URL ("data:image/jpeg;base64,...") or raw Base64
      const commaIdx = data.indexOf(',');
      const b64 = (data.startsWith('data:') && commaIdx !== -1) ? data.slice(commaIdx + 1) : data;
      if (typeof atob === 'function') {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
      }
      if (typeof Buffer !== 'undefined') {
        return new Uint8Array(Buffer.from(b64, 'base64'));
      }
    }
    return new Uint8Array(0);
  }

  static _detectMimeFromBytes(bytes, fallback = 'image/jpeg') {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      return 'image/jpeg';
    }
    if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      return 'image/webp';
    }
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return 'image/gif';
    }
    return fallback;
  }

  static _makeTagFrame(fourCC, flags, payloadBytes) {
    const frame = new Uint8Array(10 + payloadBytes.byteLength);
    for (let i = 0; i < 4; i++) {
      frame[i] = i < fourCC.length ? (fourCC.charCodeAt(i) & 0x7F) : 0x58;
    }
    const dv = new DataView(frame.buffer);
    dv.setUint16(4, flags & 0xFFFF, true);
    dv.setUint32(6, payloadBytes.byteLength >>> 0, true);
    frame.set(payloadBytes, 10);
    return frame;
  }

  static _encodeSlashPair(primary, total, existingStr) {
    if (existingStr != null && typeof existingStr === 'string' && existingStr.includes('/')) {
      return existingStr;
    }
    if (primary == null && total == null) return null;
    const p = primary != null ? String(primary) : '1';
    return total != null && total !== '' ? `${p}/${total}` : p;
  }

  /**
   * Serializes a rich ID3v2.4-style metadata object into the binary META payload.
   */
  static encodePayload(metadata = {}) {
    if (!metadata || typeof metadata !== 'object') {
      return new Uint8Array(0);
    }

    const frames = [];
    let metaFlags = 0;

    // 1. Standard ID3v2.4 UTF-8 Text & URL Frames
    for (const [key, fourCC] of Object.entries(ID3_TEXT_FIELD_TO_FRAME)) {
      const val = metadata[key];
      if (val === undefined || val === null || val === '') continue;
      if (fourCC === 'TDRC' && metadata.date && key === 'year') continue;
      if (fourCC === 'TDOR' && metadata.originalReleaseDate && key === 'originalYear') continue;
      if (fourCC === 'TKEY' && metadata.initialKey && key === 'key') continue;
      if (fourCC === 'TPUB' && metadata.publisher && key === 'label') continue;
      if (fourCC === 'MVNM' && metadata.movement && key === 'movementName') continue;

      const textVal = Array.isArray(val) ? val.join('; ') : String(val);
      const payload = DPCMMetadata._encodeUTF8(textVal);
      frames.push(DPCMMetadata._makeTagFrame(fourCC, 0x0001, payload));
    }

    // 2. Track Number / Total (TRCK: e.g. "3/12")
    const trck = DPCMMetadata._encodeSlashPair(
      metadata.trackNumber ?? metadata.track,
      metadata.trackTotal ?? metadata.totalTracks,
      typeof metadata.track === 'string' ? metadata.track : null
    );
    if (trck) {
      frames.push(DPCMMetadata._makeTagFrame('TRCK', 0x0001, DPCMMetadata._encodeUTF8(trck)));
    }

    // 3. Disc Number / Total (TPOS: e.g. "1/2")
    const tpos = DPCMMetadata._encodeSlashPair(
      metadata.discNumber ?? metadata.disc,
      metadata.discTotal ?? metadata.totalDiscs,
      typeof metadata.disc === 'string' ? metadata.disc : null
    );
    if (tpos) {
      frames.push(DPCMMetadata._makeTagFrame('TPOS', 0x0001, DPCMMetadata._encodeUTF8(tpos)));
    }

    // 4. Comments (COMM): string | { language, description, text } | array
    if (metadata.comment != null || metadata.comments != null) {
      const rawComms = metadata.comments != null
        ? (Array.isArray(metadata.comments) ? metadata.comments : [metadata.comments])
        : [metadata.comment];

      for (const c of rawComms) {
        if (c == null || c === '') continue;
        const obj = typeof c === 'string' ? { language: 'eng', description: '', text: c } : c;
        const lang = ((obj.language || 'eng') + '   ').slice(0, 3);
        const langBytes = new Uint8Array([lang.charCodeAt(0) & 0x7F, lang.charCodeAt(1) & 0x7F, lang.charCodeAt(2) & 0x7F]);
        const descBytes = DPCMMetadata._writeU16String(obj.description || '');
        const textBytes = DPCMMetadata._encodeUTF8(obj.text || '');
        frames.push(DPCMMetadata._makeTagFrame('COMM', 0x0001, DPCMMetadata._concatChunks([langBytes, descBytes, textBytes])));
      }
    }

    // 5. Unsynchronized Lyrics (USLT): string | { language, description, text } | array
    if (metadata.lyrics != null || metadata.unsyncedLyrics != null) {
      const srcLyrics = metadata.unsyncedLyrics ?? metadata.lyrics;
      const list = Array.isArray(srcLyrics) ? srcLyrics : [srcLyrics];
      for (const item of list) {
        if (item == null || item === '') continue;
        const obj = typeof item === 'string' ? { language: 'eng', description: '', text: item } : item;
        const lang = ((obj.language || 'eng') + '   ').slice(0, 3);
        const langBytes = new Uint8Array([lang.charCodeAt(0) & 0x7F, lang.charCodeAt(1) & 0x7F, lang.charCodeAt(2) & 0x7F]);
        const descBytes = DPCMMetadata._writeU16String(obj.description || '');
        const textBytes = DPCMMetadata._encodeUTF8(obj.text || '');
        frames.push(DPCMMetadata._makeTagFrame('USLT', 0x0001, DPCMMetadata._concatChunks([langBytes, descBytes, textBytes])));
      }
    }

    // 6. Synchronized Lyrics / Karaoke (SYLT): [{ timeMs, text }, ...] or { language, description, lines: [...] }
    if (metadata.syncedLyrics != null) {
      const syltObj = Array.isArray(metadata.syncedLyrics)
        ? { language: 'eng', description: '', lines: metadata.syncedLyrics }
        : metadata.syncedLyrics;
      const lines = Array.isArray(syltObj.lines) ? syltObj.lines : [];
      if (lines.length > 0) {
        metaFlags |= 0x04;
        const lang = ((syltObj.language || 'eng') + '   ').slice(0, 3);
        const langBytes = new Uint8Array([lang.charCodeAt(0) & 0x7F, lang.charCodeAt(1) & 0x7F, lang.charCodeAt(2) & 0x7F]);
        const descBytes = DPCMMetadata._writeU16String(syltObj.description || '');
        const countBuf = new Uint8Array(4);
        new DataView(countBuf.buffer).setUint32(0, lines.length, true);
        const lineChunks = [langBytes, descBytes, countBuf];
        for (const ln of lines) {
          const tBuf = new Uint8Array(4);
          new DataView(tBuf.buffer).setUint32(0, Math.max(0, Math.round(ln.timeMs || 0)), true);
          lineChunks.push(tBuf, DPCMMetadata._writeU16String(ln.text || ''));
        }
        frames.push(DPCMMetadata._makeTagFrame('SYLT', 0x0003, DPCMMetadata._concatChunks(lineChunks)));
      }
    }

    // 7. User-Defined Text (TXXX): { KEY: 'value' } or [{ description, value }]
    if (metadata.userText != null || metadata.custom != null) {
      const ut = metadata.userText ?? metadata.custom;
      const entries = Array.isArray(ut)
        ? ut.map((x) => [x.description || x.key || '', x.value ?? ''])
        : Object.entries(ut);
      for (const [desc, val] of entries) {
        if (!desc || val === undefined || val === null) continue;
        const payload = DPCMMetadata._concatChunks([
          DPCMMetadata._writeU16String(desc),
          DPCMMetadata._encodeUTF8(String(val)),
        ]);
        frames.push(DPCMMetadata._makeTagFrame('TXXX', 0x0001, payload));
      }
    }

    // 8. User-Defined URLs (WXXX): string | { description, url } | array
    if (metadata.url != null || metadata.urls != null) {
      const rawUrls = metadata.urls != null
        ? (Array.isArray(metadata.urls) ? metadata.urls : [metadata.urls])
        : [metadata.url];
      for (const u of rawUrls) {
        if (!u) continue;
        const obj = typeof u === 'string' ? { description: '', url: u } : u;
        const payload = DPCMMetadata._concatChunks([
          DPCMMetadata._writeU16String(obj.description || ''),
          DPCMMetadata._encodeUTF8(obj.url || ''),
        ]);
        frames.push(DPCMMetadata._makeTagFrame('WXXX', 0x0001, payload));
      }
    }

    // 9. ReplayGain (RVA2 + standard TXXX compatibility)
    if (metadata.replayGain != null && typeof metadata.replayGain === 'object') {
      const rg = metadata.replayGain;
      const rgBuf = new Uint8Array(17);
      const dv = new DataView(rgBuf.buffer);
      let mask = 0;
      if (rg.trackGain != null) { mask |= 1; dv.setFloat32(1, Number(rg.trackGain), true); }
      if (rg.trackPeak != null) { mask |= 2; dv.setFloat32(5, Number(rg.trackPeak), true); }
      if (rg.albumGain != null) { mask |= 4; dv.setFloat32(9, Number(rg.albumGain), true); }
      if (rg.albumPeak != null) { mask |= 8; dv.setFloat32(13, Number(rg.albumPeak), true); }
      rgBuf[0] = mask;
      if (mask !== 0) {
        frames.push(DPCMMetadata._makeTagFrame('RVA2', 0x0002, rgBuf));
      }
    }

    // 10. Popularimeter / Rating (POPM): number (0..255 or 1..5 stars) | { email, rating, playCount }
    if (metadata.rating != null || metadata.popularimeter != null) {
      const rawPop = metadata.popularimeter ?? metadata.rating;
      const obj = typeof rawPop === 'number'
        ? { email: 'user@dpcm', rating: rawPop <= 5 ? Math.round(rawPop * 51) : rawPop, playCount: 0 }
        : rawPop;
      const ratingByte = Math.max(0, Math.min(255, Math.round(obj.rating ?? 0)));
      const playCount = Math.max(0, Math.round(obj.playCount ?? 0));
      const tail = new Uint8Array(5);
      tail[0] = ratingByte;
      new DataView(tail.buffer).setUint32(1, playCount >>> 0, true);
      const payload = DPCMMetadata._concatChunks([
        DPCMMetadata._writeU16String(obj.email || 'user@dpcm'),
        tail,
      ]);
      frames.push(DPCMMetadata._makeTagFrame('POPM', 0x0002, payload));
    }

    // 11. Attached Pictures / Cover Art (APIC): { mimeType, pictureType, description, data } | Uint8Array | array
    const rawPics = metadata.pictures ?? metadata.picture ?? metadata.coverArt ?? metadata.cover;
    if (rawPics != null) {
      const picList = Array.isArray(rawPics) ? rawPics : [rawPics];
      for (const pic of picList) {
        if (!pic) continue;
        const isRaw = pic instanceof Uint8Array || pic instanceof ArrayBuffer || typeof pic === 'string';
        const dataBytes = DPCMMetadata._normalizeBinaryData(isRaw ? pic : pic.data);
        if (dataBytes.byteLength === 0) continue;

        let mimeType = !isRaw && pic.mimeType ? pic.mimeType : '';
        if (!mimeType && typeof pic === 'string' && pic.startsWith('data:')) {
          const semi = pic.indexOf(';');
          if (semi > 5) mimeType = pic.slice(5, semi);
        }
        if (!mimeType) {
          mimeType = DPCMMetadata._detectMimeFromBytes(dataBytes);
        }

        const picType = !isRaw && pic.pictureType != null ? (pic.pictureType & 0xFF) : 3; // 3 = Cover (Front)
        const desc = !isRaw && pic.description ? pic.description : '';

        metaFlags |= 0x01;
        const payload = DPCMMetadata._concatChunks([
          DPCMMetadata._writeU16String(mimeType),
          new Uint8Array([picType]),
          DPCMMetadata._writeU16String(desc),
          dataBytes,
        ]);
        frames.push(DPCMMetadata._makeTagFrame('APIC', 0x0002, payload));
      }
    }

    // 12. Chapters (CHAP): [{ id, startTimeMs, endTimeMs, title, subtitle, url }]
    if (Array.isArray(metadata.chapters) && metadata.chapters.length > 0) {
      metaFlags |= 0x02;
      for (let i = 0; i < metadata.chapters.length; i++) {
        const ch = metadata.chapters[i];
        const hdr = new Uint8Array(8);
        const dv = new DataView(hdr.buffer);
        dv.setUint32(0, Math.max(0, Math.round(ch.startTimeMs || 0)), true);
        dv.setUint32(4, Math.max(0, Math.round(ch.endTimeMs || 0)), true);
        const payload = DPCMMetadata._concatChunks([
          DPCMMetadata._writeU16String(ch.id || `chp${i + 1}`),
          hdr,
          DPCMMetadata._writeU16String(ch.title || ''),
          DPCMMetadata._writeU16String(ch.subtitle || ''),
          DPCMMetadata._writeU16String(ch.url || ''),
        ]);
        frames.push(DPCMMetadata._makeTagFrame('CHAP', 0x0003, payload));
      }
    }

    // 13. Private Binary Frames (PRIV): { owner, data } | array
    if (metadata.privateFrames != null) {
      const privList = Array.isArray(metadata.privateFrames) ? metadata.privateFrames : [metadata.privateFrames];
      for (const pv of privList) {
        if (!pv || !pv.owner) continue;
        const bin = DPCMMetadata._normalizeBinaryData(pv.data);
        const payload = DPCMMetadata._concatChunks([
          DPCMMetadata._writeU16String(pv.owner),
          bin,
        ]);
        frames.push(DPCMMetadata._makeTagFrame('PRIV', 0x0002, payload));
      }
    }

    // 14. Raw custom ID3 frames passthrough
    if (Array.isArray(metadata.rawFrames)) {
      for (const rf of metadata.rawFrames) {
        if (!rf || !rf.id || rf.id.length !== 4) continue;
        if (ID3_FRAME_TO_TEXT_FIELD[rf.id]) continue; // Already emitted from normalized fields
        const bin = rf.data instanceof Uint8Array
          ? rf.data
          : DPCMMetadata._encodeUTF8(String(rf.value ?? ''));
        frames.push(DPCMMetadata._makeTagFrame(rf.id, rf.flags ?? 0x0001, bin));
      }
    }

    if (frames.length === 0) {
      return new Uint8Array(0);
    }

    const body = DPCMMetadata._concatChunks(frames);
    const metaCRC32 = computeCRC32(body, 0, body.length);

    const header = new Uint8Array(16);
    const hv = new DataView(header.buffer);
    hv.setUint32(0, META_MAGIC, false);
    hv.setUint16(4, META_SCHEMA_VERSION, true);
    hv.setUint16(6, metaFlags, true);
    hv.setUint32(8, frames.length >>> 0, true);
    hv.setUint32(12, metaCRC32 >>> 0, true);

    return DPCMMetadata._concatChunks([header, body]);
  }

  /**
   * Parses a binary META payload back into a rich ID3v2.4-style metadata object.
   */
  static decodePayload(payloadBytes) {
    const bytes = payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes);
    if (bytes.byteLength < 16) return null;

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, false) !== META_MAGIC) return null;

    const schemaVersion = dv.getUint16(4, true);
    const metaFlags = dv.getUint16(6, true);
    const declaredFrameCount = dv.getUint32(8, true);
    const expectedCRC32 = dv.getUint32(12, true);
    const actualCRC32 = computeCRC32(bytes, 16, bytes.byteLength);
    const crcValid = expectedCRC32 === 0 || expectedCRC32 === actualCRC32;

    const result = {
      schemaVersion,
      crcValid,
      hasCoverArt: (metaFlags & 0x01) !== 0,
      hasChapters: (metaFlags & 0x02) !== 0,
      hasSyncedLyrics: (metaFlags & 0x04) !== 0,
      comments: [],
      lyrics: [],
      syncedLyrics: null,
      userText: {},
      urls: [],
      pictures: [],
      chapters: [],
      privateFrames: [],
      rawFrames: [],
    };

    const readU16Str = (offset) => {
      if (offset + 2 > bytes.byteLength) return { str: '', next: bytes.byteLength };
      const len = dv.getUint16(offset, true);
      const end = Math.min(bytes.byteLength, offset + 2 + len);
      return { str: DPCMMetadata._decodeUTF8(bytes, offset + 2, end), next: end };
    };

    let ptr = 16;
    let parsedCount = 0;

    while (ptr + 10 <= bytes.byteLength && parsedCount < declaredFrameCount) {
      const id = String.fromCharCode(bytes[ptr], bytes[ptr + 1], bytes[ptr + 2], bytes[ptr + 3]);
      const flags = dv.getUint16(ptr + 4, true);
      const len = dv.getUint32(ptr + 6, true);
      const dataStart = ptr + 10;
      const dataEnd = dataStart + len;
      if (dataEnd > bytes.byteLength) break;

      const slice = bytes.subarray(dataStart, dataEnd);
      result.rawFrames.push({ id, flags, byteLength: len, data: slice });

      if (ID3_FRAME_TO_TEXT_FIELD[id]) {
        const fieldName = ID3_FRAME_TO_TEXT_FIELD[id];
        const textVal = DPCMMetadata._decodeUTF8(bytes, dataStart, dataEnd);
        result[fieldName] = textVal;
        if (id === 'TDRC') result.year = textVal.slice(0, 4);
      } else if (id === 'TRCK') {
        const raw = DPCMMetadata._decodeUTF8(bytes, dataStart, dataEnd);
        result.track = raw;
        const parts = raw.split('/');
        const n = parseInt(parts[0], 10);
        if (!Number.isNaN(n)) result.trackNumber = n;
        if (parts[1]) {
          const tot = parseInt(parts[1], 10);
          if (!Number.isNaN(tot)) result.trackTotal = tot;
        }
      } else if (id === 'TPOS') {
        const raw = DPCMMetadata._decodeUTF8(bytes, dataStart, dataEnd);
        result.disc = raw;
        const parts = raw.split('/');
        const n = parseInt(parts[0], 10);
        if (!Number.isNaN(n)) result.discNumber = n;
        if (parts[1]) {
          const tot = parseInt(parts[1], 10);
          if (!Number.isNaN(tot)) result.discTotal = tot;
        }
      } else if (id === 'COMM' && len >= 5) {
        const lang = String.fromCharCode(bytes[dataStart], bytes[dataStart + 1], bytes[dataStart + 2]);
        const { str: description, next } = readU16Str(dataStart + 3);
        const text = DPCMMetadata._decodeUTF8(bytes, next, dataEnd);
        result.comments.push({ language: lang, description, text });
        if (!result.comment) result.comment = text;
      } else if (id === 'USLT' && len >= 5) {
        const lang = String.fromCharCode(bytes[dataStart], bytes[dataStart + 1], bytes[dataStart + 2]);
        const { str: description, next } = readU16Str(dataStart + 3);
        const text = DPCMMetadata._decodeUTF8(bytes, next, dataEnd);
        result.lyrics.push({ language: lang, description, text });
        if (!result.unsyncedLyrics) result.unsyncedLyrics = text;
      } else if (id === 'SYLT' && len >= 9) {
        const lang = String.fromCharCode(bytes[dataStart], bytes[dataStart + 1], bytes[dataStart + 2]);
        const { str: description, next } = readU16Str(dataStart + 3);
        if (next + 4 <= dataEnd) {
          const lineCount = dv.getUint32(next, true);
          let cur = next + 4;
          const lines = [];
          for (let l = 0; l < lineCount && cur + 6 <= dataEnd; l++) {
            const timeMs = dv.getUint32(cur, true);
            const lineRes = readU16Str(cur + 4);
            lines.push({ timeMs, text: lineRes.str });
            cur = lineRes.next;
          }
          result.syncedLyrics = { language: lang, description, lines };
        }
      } else if (id === 'TXXX' && len >= 2) {
        const { str: description, next } = readU16Str(dataStart);
        const value = DPCMMetadata._decodeUTF8(bytes, next, dataEnd);
        result.userText[description] = value;
      } else if (id === 'WXXX' && len >= 2) {
        const { str: description, next } = readU16Str(dataStart);
        const url = DPCMMetadata._decodeUTF8(bytes, next, dataEnd);
        result.urls.push({ description, url });
        if (!result.url) result.url = url;
      } else if (id === 'RVA2' && len >= 17) {
        const mask = bytes[dataStart];
        const rg = {};
        if (mask & 1) rg.trackGain = +dv.getFloat32(dataStart + 1, true).toFixed(4);
        if (mask & 2) rg.trackPeak = +dv.getFloat32(dataStart + 5, true).toFixed(6);
        if (mask & 4) rg.albumGain = +dv.getFloat32(dataStart + 9, true).toFixed(4);
        if (mask & 8) rg.albumPeak = +dv.getFloat32(dataStart + 13, true).toFixed(6);
        result.replayGain = rg;
      } else if (id === 'POPM' && len >= 7) {
        const { str: email, next } = readU16Str(dataStart);
        if (next + 5 <= dataEnd) {
          const rating = bytes[next];
          const playCount = dv.getUint32(next + 1, true);
          result.popularimeter = { email, rating, stars: +(rating / 51).toFixed(2), playCount };
          result.rating = rating;
        }
      } else if (id === 'APIC' && len >= 5) {
        const mimeRes = readU16Str(dataStart);
        if (mimeRes.next + 3 <= dataEnd) {
          const pictureType = bytes[mimeRes.next];
          const descRes = readU16Str(mimeRes.next + 1);
          const imgData = bytes.slice(descRes.next, dataEnd);
          result.pictures.push({
            mimeType: mimeRes.str,
            pictureType,
            pictureTypeLabel: APIC_PICTURE_TYPES[pictureType] || 'Other',
            description: descRes.str,
            byteLength: imgData.byteLength,
            data: imgData,
          });
        }
      } else if (id === 'CHAP' && len >= 16) {
        const idRes = readU16Str(dataStart);
        if (idRes.next + 8 <= dataEnd) {
          const startTimeMs = dv.getUint32(idRes.next, true);
          const endTimeMs = dv.getUint32(idRes.next + 4, true);
          const titleRes = readU16Str(idRes.next + 8);
          const subRes = readU16Str(titleRes.next);
          const urlRes = readU16Str(subRes.next);
          result.chapters.push({
            id: idRes.str,
            startTimeMs,
            endTimeMs,
            title: titleRes.str,
            subtitle: subRes.str,
            url: urlRes.str,
          });
        }
      } else if (id === 'PRIV' && len >= 2) {
        const ownerRes = readU16Str(dataStart);
        result.privateFrames.push({
          owner: ownerRes.str,
          data: bytes.slice(ownerRes.next, dataEnd),
        });
      }

      ptr = dataEnd;
      parsedCount++;
    }

    if (result.pictures.length > 0) {
      result.coverArt = result.pictures.find((p) => p.pictureType === 3) || result.pictures[0];
    }

    return result;
  }

  /**
   * Builds a complete 14-byte (16-bit rate) or 15-byte (24-bit rate) Frame Header + META Payload Uint8Array.
   */
  static buildMetaFrame(metadata, enableCRC16 = true, is24BitRate = false) {
    const payload = DPCMMetadata.encodePayload(metadata);
    if (payload.byteLength === 0) return new Uint8Array(0);

    const frameHdrSize = is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const rateBytes = is24BitRate ? 3 : 2;
    const totalLen = frameHdrSize + payload.byteLength;
    const frame = new Uint8Array(totalLen);
    const dv = new DataView(frame.buffer);

    dv.setUint16(0, FRAME_SYNC, true);
    writeSampleRate(dv, 2, 0, is24BitRate); // System/non-audio frame marker
    dv.setUint8(2 + rateBytes, CH_META & 0x0F);
    dv.setUint32(3 + rateBytes, payload.byteLength >>> 0, true);
    dv.setInt16(7 + rateBytes, 0, true);
    dv.setUint8(9 + rateBytes, 0);
    dv.setUint16(10 + rateBytes, 0, true);

    frame.set(payload, frameHdrSize);

    if (enableCRC16) {
      dv.setUint16(10 + rateBytes, computeFrameCRC16(frame, totalLen, is24BitRate), true);
    }

    return frame;
  }

  /**
   * Reads ID3v2.4-style metadata directly from an existing .dpcm Uint8Array or ArrayBuffer.
   */
  static read(dpcmInput) {
    const u8 = dpcmInput instanceof Uint8Array ? dpcmInput : new Uint8Array(dpcmInput);
    if (u8.byteLength < GLOBAL_HEADER_SIZE_16) return null;

    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (view.getUint32(0, false) !== DPCM_MAGIC) return null;

    const is24 = is24BitGlobalByte5(view.getUint8(5));
    const globalHdrSize = is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    const frameHdrSize = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const rateBytes = is24 ? 3 : 2;
    if (u8.byteLength < globalHdrSize) return null;

    let ptr = globalHdrSize;
    // Scan leading system frames (INFO / META) at the start of the stream
    while (ptr + frameHdrSize <= u8.byteLength) {
      const sync = view.getUint16(ptr, true);
      if (sync !== FRAME_SYNC) break;

      const rate = readSampleRate(view, ptr + 2, is24);
      const chMode = view.getUint8(ptr + 2 + rateBytes) & 0x0F;
      const payloadLen = view.getUint32(ptr + 3 + rateBytes, true);

      if (rate !== 0) break; // Reached first audio frame
      if (ptr + frameHdrSize + payloadLen > u8.byteLength) break;

      if (chMode === CH_META) {
        const payload = u8.subarray(ptr + frameHdrSize, ptr + frameHdrSize + payloadLen);
        return DPCMMetadata.decodePayload(payload);
      }

      ptr += frameHdrSize + payloadLen;
    }

    return null;
  }

  /**
   * Injects or replaces ID3v2.4-style metadata directly in an existing .dpcm file without re-encoding audio.
   */
  static write(dpcmInput, metadata, options = {}) {
    const u8 = dpcmInput instanceof Uint8Array ? dpcmInput : new Uint8Array(dpcmInput);
    if (u8.byteLength < GLOBAL_HEADER_SIZE_16) {
      throw new Error('Invalid DPCM file: truncated global header.');
    }

    const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (view.getUint32(0, false) !== DPCM_MAGIC) {
      throw new Error('Invalid DPCM file: bad magic number.');
    }

    const is24 = is24BitGlobalByte5(view.getUint8(5));
    const globalHdrSize = is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    const frameHdrSize = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const infoPayloadSize = is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    const rateBytes = is24 ? 3 : 2;
    const totalFramesOffset = 6 + rateBytes;

    if (u8.byteLength < globalHdrSize) {
      throw new Error('Invalid DPCM file: truncated global header.');
    }

    const declaredTotalFrames = view.getUint32(totalFramesOffset, true);
    const isLiveStream = declaredTotalFrames === LIVE_STREAM_FRAME_COUNT;

    let ptr = globalHdrSize;
    let infoEndOffset = globalHdrSize;
    let existingMetaStart = -1;
    let existingMetaEnd = -1;
    let hasFrameCRC16 = options.enableCRC16 ?? false;

    while (ptr + frameHdrSize <= u8.byteLength) {
      const sync = view.getUint16(ptr, true);
      if (sync !== FRAME_SYNC) break;

      const rate = readSampleRate(view, ptr + 2, is24);
      const chMode = view.getUint8(ptr + 2 + rateBytes) & 0x0F;
      const payloadLen = view.getUint32(ptr + 3 + rateBytes, true);
      const storedCrc16 = view.getUint16(ptr + 10 + rateBytes, true);
      const frameEnd = ptr + frameHdrSize + payloadLen;

      if (frameEnd > u8.byteLength) break;

      if (rate === 0 && chMode === CH_INFO) {
        infoEndOffset = frameEnd;
        if (payloadLen >= infoPayloadSize && view.getUint32(ptr + frameHdrSize, false) === INFO_MAGIC) {
          const flags = view.getUint16(ptr + frameHdrSize + 6, true);
          if (options.enableCRC16 === undefined) {
            hasFrameCRC16 = (flags & 0x20) !== 0;
          }
        }
        ptr = frameEnd;
        continue;
      }

      if (rate === 0 && chMode === CH_META) {
        existingMetaStart = ptr;
        existingMetaEnd = frameEnd;
        if (options.enableCRC16 === undefined && storedCrc16 !== 0) {
          hasFrameCRC16 = true;
        }
        ptr = frameEnd;
        continue;
      }

      // First audio frame reached
      if (options.enableCRC16 === undefined && storedCrc16 !== 0) {
        hasFrameCRC16 = true;
      }
      break;
    }

    const newMetaFrame = metadata ? DPCMMetadata.buildMetaFrame(metadata, hasFrameCRC16, is24) : new Uint8Array(0);
    const hasExistingMeta = existingMetaStart !== -1;
    const hasNewMeta = newMetaFrame.byteLength > 0;

    // Preserve prefix up to INFO frame, skip old META frame if present, append new META frame, then rest of audio
    const prefixEnd = hasExistingMeta ? existingMetaStart : infoEndOffset;
    const suffixStart = hasExistingMeta ? existingMetaEnd : infoEndOffset;

    const prefix = u8.subarray(0, prefixEnd);
    const suffix = u8.subarray(suffixStart);
    const rebuilt = DPCMMetadata._concatChunks([prefix, newMetaFrame, suffix]);

    // Update totalFrames in Global Header (unless unbounded live stream)
    if (!isLiveStream) {
      const outView = new DataView(rebuilt.buffer, rebuilt.byteOffset, rebuilt.byteLength);
      let updatedFrames = declaredTotalFrames;
      if (!hasExistingMeta && hasNewMeta) updatedFrames += 1;
      else if (hasExistingMeta && !hasNewMeta && updatedFrames > 0) updatedFrames -= 1;
      outView.setUint32(totalFramesOffset, updatedFrames >>> 0, true);
    }

    return rebuilt;
  }

  /**
   * Merges new/updated metadata fields into an existing .dpcm file while preserving untouched fields & cover art.
   */
  static update(dpcmInput, patchMetadata, options = {}) {
    const current = DPCMMetadata.read(dpcmInput) || {};
    const merged = { ...current, ...patchMetadata };

    // Remove derived read-only helper properties before re-encoding
    delete merged.schemaVersion;
    delete merged.crcValid;
    delete merged.hasCoverArt;
    delete merged.hasChapters;
    delete merged.hasSyncedLyrics;
    delete merged.rawFrames;

    // Allow explicit deletion of fields by setting them to null
    for (const [k, v] of Object.entries(patchMetadata || {})) {
      if (v === null) {
        delete merged[k];
        if (k === 'coverArt' || k === 'picture' || k === 'pictures') {
          delete merged.pictures;
          delete merged.coverArt;
        }
      }
    }

    return DPCMMetadata.write(dpcmInput, merged, options);
  }

  /**
   * Removes any embedded ID3v2.4-style metadata frame from an existing .dpcm file.
   */
  static remove(dpcmInput) {
    return DPCMMetadata.write(dpcmInput, null);
  }
}

class DPCMLrcHelper {
  static parseLrc(lrcText, defaultLang = 'en') {
    const lines = [];
    const meta = {};
    const rawLines = String(lrcText || '').split(/\r?\n/);

    // Supports [mm:ss.xx], [mm:ss.xxx], or [mm:ss]
    const timeRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
    // Supports LRC header tags such as [ti:Title], [ar:Artist], [al:Album], [offset:+200]
    const tagRegex = /^\[(ti|ar|al|au|by|re|ve|offset):([^\]]*)\]$/i;

    let offsetMs = 0;

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;

      // Check if the line is an LRC metadata tag
      const tagMatch = trimmed.match(tagRegex);
      if (tagMatch && !/\[\d{1,3}:\d{2}/.test(trimmed)) {
        const key = tagMatch[1].toLowerCase();
        const val = tagMatch[2].trim();
        if (key === 'ti') meta.title = val;
        else if (key === 'ar') meta.artist = val;
        else if (key === 'al') meta.album = val;
        else if (key === 'au') meta.lyricist = val;
        else if (key === 'offset') offsetMs = parseInt(val, 10) || 0;
        continue;
      }

      // Extract all timestamps in a single line
      const timestamps = [];
      let match;
      timeRegex.lastIndex = 0;
      while ((match = timeRegex.exec(trimmed)) !== null) {
        const mins = parseInt(match[1], 10);
        const secs = parseInt(match[2], 10);
        const fracStr = match[3] || '0';
        // Convert fractional seconds (.5 -> 500ms, .52 -> 520ms, .525 -> 525ms)
        const millis = parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10);
        timestamps.push(mins * 60000 + secs * 1000 + millis);
      }

      if (timestamps.length > 0) {
        const lyricText = trimmed.replace(timeRegex, '').trim();
        for (const t of timestamps) {
          lines.push({
            timeMs: Math.max(0, t + offsetMs),
            text: lyricText,
          });
        }
      }
    }

    // Sort chronologically by timeMs (important for multi-timestamp choruses)
    lines.sort((a, b) => a.timeMs - b.timeMs);

    return {
      ...meta,
      // Also store the plain text version as a USLT fallback
      unsyncedLyrics: lines.map((l) => l.text).filter(Boolean).join('\n'),
      syncedLyrics: {
        language: defaultLang,
        description: 'Imported LRC',
        lines,
      },
    };
  }

  /**
   * Exports a tags object from DPCMMetadata.read() back into a standard .lrc file string.
   */
  static toLrc(dpcmTags) {
    if (!dpcmTags || !dpcmTags.syncedLyrics || !Array.isArray(dpcmTags.syncedLyrics.lines)) {
      return '';
    }

    const out = [];
    if (dpcmTags.title) out.push(`[ti:${dpcmTags.title}]`);
    if (dpcmTags.artist) out.push(`[ar:${dpcmTags.artist}]`);
    if (dpcmTags.album) out.push(`[al:${dpcmTags.album}]`);
    if (out.length > 0) out.push('');

    for (const line of dpcmTags.syncedLyrics.lines) {
      const totalMs = Math.max(0, Math.round(line.timeMs || 0));
      const mins = Math.floor(totalMs / 60000);
      const secs = Math.floor((totalMs % 60000) / 1000);
      const hundredths = Math.floor((totalMs % 1000) / 10);

      const mm = String(mins).padStart(2, '0');
      const ss = String(secs).padStart(2, '0');
      const xx = String(hundredths).padStart(2, '0');
      out.push(`[${mm}:${ss}.${xx}]${line.text || ''}`);
    }

    return out.join('\n');
  }
}

// ============================================================================
// 1. DPCM ENCODER
// ============================================================================
class DPCMEncoder {
  constructor(options = {}) {
    this.baseSampleRate = options.baseSampleRate || 48000;
    this._syncRateGeometry();
    this.minSampleRate = Math.max(256, options.minSampleRate || 1000);
    this.frameMode = options.frameMode || 'auto';
    this.fixedFrameSize = options.fixedFrameSize || 1024;
    this.minFrameSize = options.minFrameSize || 256;
    this.maxFrameSize = Math.max(this.fixedFrameSize, options.maxFrameSize || 2048);
    this.overlapSamples = Math.max(0, Math.min(255, (options.overlapSamples ?? 64) | 0));
    this.enableFrameCRC16 = options.enableFrameCRC16 ?? true;
    this.stereoThreshold = options.stereoThreshold ?? 0.015;
    this.releaseTimeMs = options.releaseTimeMs || 65;
    this.nyquistHeadroom = options.nyquistHeadroom || 2.22;
    this.encoderTag = (options.encoderTag || 'DPCM-JS v1.1').slice(0, 14);
    this.metadata = options.metadata || null;
    this.psychoacoustic = options.psychoacoustic ?? true;
    this.intensityStereo = options.intensityStereo ?? true;
    this.mdctTemporalMaskL = new Float32Array(22);
    this.mdctTemporalMaskR = new Float32Array(22);

    // Optional maximum bitrate ceiling in kbps (0 = unlimited)
    const rawMaxBitrate = options.maxBitrate ?? options.maxBitrateKbps ?? 0;
    this.maxBitrate = rawMaxBitrate > 0 ? Number(rawMaxBitrate) : 0;

    // Stereo Coding Mode: 'auto' (Mono / Joint M-S / LR), 'joint' (Joint M-S), or 'lr' (Standard L/R)
    const rawStereoMode = (options.stereoMode || (options.jointStereo === false ? 'lr' : 'auto')).toLowerCase();
    this.stereoMode = (rawStereoMode === 'joint' || rawStereoMode === 'ms' || rawStereoMode === 'midside')
      ? 'joint'
      : (rawStereoMode === 'lr' || rawStereoMode === 'dual')
        ? 'lr'
        : 'auto';

    // Resolve fixed bit mode or per-frame 'auto' bit-depth mode
    const rawFmtStr = typeof options === 'string'
      ? options.toLowerCase()
      : (options.sampleFormat || options.format || '').toString().toLowerCase();
    this.adpcm = Boolean(options.adpcm) || rawFmtStr.startsWith('adpcm') || rawFmtStr === '3a' || rawFmtStr === '4a';

    this.formatInfo = resolveSampleFormat(options);
    this.autoBitDepth = this.formatInfo.formatId === FORMAT_AUTO;
    this.formatId = this.formatInfo.formatId;
    this.sampleFormat = this.formatInfo.sampleFormat;
    this.bitDepth = this.formatInfo.bitDepth;
    this.bytesPerSample = this.formatInfo.bytesPerSample;
    this.isFloat = this.formatInfo.isFloat;
    this.isAdpcm = this.adpcm || this.formatInfo.isAdpcm;
    this.headerByte5 = this.formatInfo.headerByte5;

    // Constraints for Auto Bit-Depth mode
    if (this.isAdpcm) {
      this.minBitDepth = options.minBitDepth || 3;
      this.maxBitDepth = options.maxBitDepth || 4;
    } else {
      this.minBitDepth = options.minBitDepth || 8;
      this.maxBitDepth = options.maxBitDepth || 32;
    }
    this.allowFloat32 = options.allowFloat32 ?? true;

    // MDCT & Dynamic Format Switching
    this.allowFormatSwitch = Boolean(options.allowFormatSwitch || options.dynamicFormat);
    this.isMdct = this.formatId === FORMAT_MDCT;
    this.bitReservoir = options.bitReservoir ?? true;
    this.hasExplicitMdctBlockSize = options.mdctBlockSize !== undefined;
    this._pendingFormatTransition = null;

    const rawMdctBlock = options.mdctBlockSize || options.fixedFrameSize || 1024;
    let blockN = 128;
    while (blockN < rawMdctBlock && blockN < 4096) blockN <<= 1;
    this.defaultMdctBlockSize = blockN;

    if (this.isMdct || this.allowFormatSwitch) {
      this._initMdctEncoderState(blockN);
      this._syncMdctBitrateConfig();
    }

    if (this.isMdct) {
      this.autoBitDepth = false;
      this.minBitDepth = 16;
      this.maxBitDepth = 16;
      this.minSampleRate = Math.max(8000, this.minSampleRate);
    }

    // 1. Pre-allocated Scratchpad Arena (accommodates maxFrameSize / MDCT downsampling + guard)
    const needsMdctBuffers = this.isMdct || this.allowFormatSwitch;
    const maxPossibleOverlap = this.baseSampleRate >= 65536 ? 255 : this.overlapSamples;
    const maxMdctDownsampleRatio = Math.max(1, Math.ceil(this.baseSampleRate / Math.max(1000, this.minSampleRate)));
    const effectivePlaneBase = Math.max(
      this.maxFrameSize,
      needsMdctBuffers ? Math.max(blockN, 512) * Math.max(2, maxMdctDownsampleRatio) : 0
    );
    const planeLen = effectivePlaneBase + maxPossibleOverlap + 20;
    const scratchBytes = planeLen * 4 * Float32Array.BYTES_PER_ELEMENT;
    this.scratchBuffer = new ArrayBuffer(scratchBytes);

    this.inL = new Float32Array(this.scratchBuffer, 0, planeLen);
    this.inR = new Float32Array(this.scratchBuffer, planeLen * 4, planeLen);
    this.filtL = new Float32Array(this.scratchBuffer, planeLen * 8, planeLen);
    this.filtR = new Float32Array(this.scratchBuffer, planeLen * 12, planeLen);

    // Shared 16-Tap Kaiser-Windowed Sinc Polyphase Table (1024 phases x 16 taps)
    this.sincTable = DPCMDecoder._getSincTable();

    // 2. Pre-allocated Zero-Allocation FFT Arena (Max 2048-point Radix-2 Complex FFT)
    this.maxFftSize = 2048;
    this.maxFftBits = 11; // log2(2048)
    const fftArenaBytes =
      this.maxFftSize * 4 * Float32Array.BYTES_PER_ELEMENT +
      this.maxFftSize * Uint16Array.BYTES_PER_ELEMENT;
    this.fftBuffer = new ArrayBuffer(fftArenaBytes);

    let fftOffset = 0;
    this.fftReal = new Float32Array(this.fftBuffer, fftOffset, this.maxFftSize);
    fftOffset += this.maxFftSize * 4;
    this.fftImag = new Float32Array(this.fftBuffer, fftOffset, this.maxFftSize);
    fftOffset += this.maxFftSize * 4;
    this.fftCos = new Float32Array(this.fftBuffer, fftOffset, this.maxFftSize >> 1);
    fftOffset += (this.maxFftSize >> 1) * 4;
    this.fftSin = new Float32Array(this.fftBuffer, fftOffset, this.maxFftSize >> 1);
    fftOffset += (this.maxFftSize >> 1) * 4;
    this.fftBinPower = new Float32Array(this.fftBuffer, fftOffset, this.maxFftSize >> 1);
    fftOffset += (this.maxFftSize >> 1) * 4;
    this.fftBitRev = new Uint16Array(this.fftBuffer, fftOffset, this.maxFftSize);

    const halfMaxFft = this.maxFftSize >> 1;
    for (let i = 0; i < halfMaxFft; i++) {
      const angle = (-2.0 * Math.PI * i) / this.maxFftSize;
      this.fftCos[i] = Math.cos(angle);
      this.fftSin[i] = Math.sin(angle);
    }
    for (let i = 0; i < this.maxFftSize; i++) {
      let rev = 0;
      let v = i;
      for (let b = 0; b < this.maxFftBits; b++) {
        rev = (rev << 1) | (v & 1);
        v >>>= 1;
      }
      this.fftBitRev[i] = rev;
    }

    // 3. Pre-allocated Output Bitstream Arena
    const effectiveMaxBlock = Math.max(this.maxFrameSize, needsMdctBuffers ? this.mdctBlockSize : 0);
    const maxEncodedSamplesPerFrame = effectiveMaxBlock + maxPossibleOverlap;
    const adpcmOverhead = (this.isAdpcm || this.allowFormatSwitch) ? 8 : 0;
    const maxBps = needsMdctBuffers ? 5 : this.bytesPerSample;
    this.maxBytesPerStereoFrame = FRAME_HEADER_SIZE_24 + adpcmOverhead + Math.ceil(maxEncodedSamplesPerFrame * 2 * maxBps);
    const maxTotalSamples = Math.ceil(this.baseSampleRate * (options.maxDurationSec || 600));
    const maxFrames = Math.ceil(maxTotalSamples / this.minFrameSize) + 16;
    const maxOutputBytes = GLOBAL_HEADER_SIZE_24 + (FRAME_HEADER_SIZE_24 + INFO_PAYLOAD_SIZE_24) + maxFrames * this.maxBytesPerStereoFrame;

    this.outBuffer = new ArrayBuffer(maxOutputBytes);
    this.outView = new DataView(this.outBuffer);
    this.outBytes = new Uint8Array(this.outBuffer);

    // 4. Pre-allocated Live Streaming Accumulation Arena (up to 65536 samples)
    this.streamQueueCap = Math.max(65536, (this.maxFrameSize + maxPossibleOverlap) * 8);
    this.streamQueueL = new Float32Array(this.streamQueueCap);
    this.streamQueueR = new Float32Array(this.streamQueueCap);
    this.streamQueueLen = 0;
    this.streamHeaderEmitted = false;
    this.streamIsStereo = true;

    const streamChunkMaxBytes = GLOBAL_HEADER_SIZE_24 + 64 * this.maxBytesPerStereoFrame;
    this.streamChunkBuffer = new ArrayBuffer(streamChunkMaxBytes);
    this.streamChunkView = new DataView(this.streamChunkBuffer);
    this.streamChunkBytes = new Uint8Array(this.streamChunkBuffer);

    // 5. 6th-Order Butterworth Biquad Filter Coefficients & States (3 cascaded stages)
    this.b0_1 = 1; this.b1_1 = 0; this.b2_1 = 0; this.a1_1 = 0; this.a2_1 = 0;
    this.b0_2 = 1; this.b1_2 = 0; this.b2_2 = 0; this.a1_2 = 0; this.a2_2 = 0;
    this.b0_3 = 1; this.b1_3 = 0; this.b2_3 = 0; this.a1_3 = 0; this.a2_3 = 0;
    this.activeCutoffHz = this.baseSampleRate * 0.488;
    this.lastComputedCutoffHz = -1;
    this.wasFiltered = false;

    this.z1_L1 = 0; this.z2_L1 = 0;
    this.z1_L2 = 0; this.z2_L2 = 0;
    this.z1_L3 = 0; this.z2_L3 = 0;
    this.z1_R1 = 0; this.z2_R1 = 0;
    this.z1_R2 = 0; this.z2_R2 = 0;
    this.z1_R3 = 0; this.z2_R3 = 0;

    // Audio-adaptive state registers (snap directly to opening audio on Frame 0)
    this.isFirstFrame = true;
    this.currentSampleRate = this.baseSampleRate;
    this.runningFrameEnergy = 0.0;
    this.activeChannelMode = CH_MONO;
    this.stereoHoldFrames = 0;
    this.activeFrameFormatId = this.autoBitDepth
      ? (this.isAdpcm ? FORMAT_ADPCM4 : FORMAT_INT16)
      : this.formatId;
    this.bitDepthHoldFrames = 0;

    this.encHistL = new Float32Array(8);
    this.encHistR = new Float32Array(8);
    this.hasEncHist = false;

    // Zero-allocation scalar registers for maxBitrate enforcement
    this._cappedRate = this.baseSampleRate;
    this._cappedChannelMode = CH_STEREO_LR;
    this._cappedFormatId = this.activeFrameFormatId;

    // Scalar registers updated per encodeFrame()
    this.lastEncodedBytes = 0;
    this.lastActiveSampleRate = this.baseSampleRate;
    this.lastDetectedMaxFreqHz = 0;
    this.lastChannelMode = CH_STEREO_LR;
    this.lastFrameFormatId = this.activeFrameFormatId;
    this.lastOutSampleCount = 0;
    this.lastMissingSamples = 0;
    this.lastOverlapSamples = 0;
  }
  
  _initMdctEncoderState(defaultBlockN = 1024) {
    const maxN = Math.max(defaultBlockN, 512);
    this.mdctBlockSize = defaultBlockN;
    this.mdctCoreDefault = new PureMDCTCore(defaultBlockN);
    this.mdctCore512 = defaultBlockN === 512 ? this.mdctCoreDefault : new PureMDCTCore(512);
    this.mdctCore = this.mdctCoreDefault;

    this.mdctRangeCoder = new DPCMRangeCoder();
    this.mdctHistoryL = new Float32Array(2 * maxN);
    this.mdctHistoryR = new Float32Array(2 * maxN);
    this.mdctLookahead2NL = new Float32Array(2 * maxN);
    this.mdctLookahead2NR = new Float32Array(2 * maxN);
    this.mdctResampledL = new Float32Array(maxN);
    this.mdctResampledR = new Float32Array(maxN);
    this.mdctCoeffsL = new Float32Array(maxN);
    this.mdctCoeffsR = new Float32Array(maxN);
    this.mdctQuantL = new Int16Array(maxN);
    this.mdctQuantR = new Int16Array(maxN);
    this.mdctPrevQuantL = new Int16Array(maxN);
    this.mdctPrevQuantR = new Int16Array(maxN);
    this.hasMdctPrevQuant = false;
    this.mdctPrevGain = -1;
    this.mdctSfbL = new Uint8Array(22);
    this.mdctSfbR = new Uint8Array(22);
    this.mdctIsPan = new Uint8Array(22);
    this.mdctPrevBlockType = MDCT_BLOCK_LONG;
    this.mdctBitReservoir = 0;
    this.mdctExactBaseCursor = 0.0;
  }

  _syncMdctBitrateConfig() {
    if ((!this.isMdct && !this.allowFormatSwitch) || !this.mdctCoreDefault) return;
    const prevN = this.mdctBlockSize;
    // Keep N=1024 down to 56 kbps so 64-96 kbps frames avoid 31% header overhead
    const isUltraLowBitrate = this.maxBitrate > 0 && this.maxBitrate < 56;
    const targetN = this.hasExplicitMdctBlockSize
      ? this.defaultMdctBlockSize
      : (isUltraLowBitrate ? 512 : this.defaultMdctBlockSize);

    this.mdctBlockSize = targetN;
    this.mdctCore = targetN === 512 ? this.mdctCore512 : this.mdctCoreDefault;

    if (prevN && prevN !== targetN && this.mdctHistoryL && this.mdctHistoryR) {
      if (prevN === 512 && targetN === 1024) {
        this.mdctHistoryL.copyWithin(1024, 0, 1024);
        this.mdctHistoryR.copyWithin(1024, 0, 1024);
      } else if (prevN === 1024 && targetN === 512) {
        this.mdctHistoryL.copyWithin(512, 1536, 2048);
        this.mdctHistoryR.copyWithin(512, 1536, 2048);
      } else {
        this.mdctHistoryL.fill(0);
        this.mdctHistoryR.fill(0);
      }
      this.mdctPrevBlockType = MDCT_BLOCK_LONG;
      this._resetMdctTransitionState(false);
    }
  }

  _getMdctTargetSampleRate(isStereo) {
    if (this.maxBitrate <= 0 || this.baseSampleRate <= 8000) {
      return this.baseSampleRate;
    }

    // Keep native sample rate (fast 21.3ms hop) at medium bitrates (>=88 kbps stereo / >=52 kbps mono)
    // and let activeBins control bandwidth cleanly without temporal smearing
    let desiredRate;
    if (isStereo) {
      if (this.maxBitrate >= 88) return this.baseSampleRate;
      desiredRate = this.maxBitrate >= 56 ? 32000 : (this.maxBitrate >= 36 ? 24000 : 16000);
    } else {
      if (this.maxBitrate >= 52) return this.baseSampleRate;
      desiredRate = this.maxBitrate >= 32 ? 32000 : 24000;
    }

    const clamped = Math.max(this.minSampleRate, Math.min(this.baseSampleRate, desiredRate));
    return clamped >= this.baseSampleRate * 0.96 ? this.baseSampleRate : clamped;
  }

  _filterAndDownsampleMdctBlock(srcL, srcR, srcOffset, availableBaseLen, baseFrameLen, srcStereo, targetSampleRate, targetLen) {
    for (let i = 0; i < baseFrameLen; i++) {
      const rawL = i < availableBaseLen ? srcL[srcOffset + i] : 0.0;
      const rawR = i < availableBaseLen ? (srcStereo ? srcR[srcOffset + i] : rawL) : 0.0;
      this.inL[i + 8] = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
      this.inR[i + 8] = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
    }

    const targetCutoffHz = 0.47 * targetSampleRate;
    if (!this.wasFiltered) {
      this.activeCutoffHz = targetCutoffHz;
      this._updateFilterCoefficients(this.activeCutoffHz);
      this.z1_L1 = 0; this.z2_L1 = 0;
      this.z1_L2 = 0; this.z2_L2 = 0;
      this.z1_L3 = 0; this.z2_L3 = 0;
      this.z1_R1 = 0; this.z2_R1 = 0;
      this.z1_R2 = 0; this.z2_R2 = 0;
      this.z1_R3 = 0; this.z2_R3 = 0;

      const mirrorSpan = Math.min(32, baseFrameLen) - 1;
      for (let w = mirrorSpan; w >= 0; w--) {
        const xL = this.inL[w + 8];
        const xR = this.inR[w + 8];

        const y1L = this.b0_1 * xL + this.z1_L1;
        this.z1_L1 = this.b1_1 * xL - this.a1_1 * y1L + this.z2_L1;
        this.z2_L1 = this.b2_1 * xL - this.a2_1 * y1L;
        const y2L = this.b0_2 * y1L + this.z1_L2;
        this.z1_L2 = this.b1_2 * y1L - this.a1_2 * y2L + this.z2_L2;
        this.z2_L2 = this.b2_2 * y1L - this.a2_2 * y2L;
        const y3L = this.b0_3 * y2L + this.z1_L3;
        this.z1_L3 = this.b1_3 * y2L - this.a1_3 * y3L + this.z2_L3;
        this.z2_L3 = this.b2_3 * y2L - this.a2_3 * y3L;

        const y1R = this.b0_1 * xR + this.z1_R1;
        this.z1_R1 = this.b1_1 * xR - this.a1_1 * y1R + this.z2_R1;
        this.z2_R1 = this.b2_1 * xR - this.a2_1 * y1R;
        const y2R = this.b0_2 * y1R + this.z1_R2;
        this.z1_R2 = this.b1_2 * y1R - this.a1_2 * y2R + this.z2_R2;
        this.z2_R2 = this.b2_2 * y1R - this.a2_2 * y2R;
        const y3R = this.b0_3 * y2R + this.z1_R3;
        this.z1_R3 = this.b1_3 * y2R - this.a1_3 * y3R + this.z2_R3;
        this.z2_R3 = this.b2_3 * y2R - this.a2_3 * y3R;
      }
    }

    const glideLen = Math.min(64, baseFrameLen);
    const startCutoff = this.activeCutoffHz;
    const deltaCutoff = targetCutoffHz - startCutoff;

    let z1_L1 = this.z1_L1, z2_L1 = this.z2_L1;
    let z1_L2 = this.z1_L2, z2_L2 = this.z2_L2;
    let z1_L3 = this.z1_L3, z2_L3 = this.z2_L3;
    let z1_R1 = this.z1_R1, z2_R1 = this.z2_R1;
    let z1_R2 = this.z1_R2, z2_R2 = this.z2_R2;
    let z1_R3 = this.z1_R3, z2_R3 = this.z2_R3;

    for (let i = 0; i < baseFrameLen; i++) {
      if ((i & 7) === 0) {
        if (i < glideLen && Math.abs(deltaCutoff) > 0.5) {
          const t = i / glideLen;
          const smoothT = 0.5 * (1.0 - Math.cos(Math.PI * t));
          this._updateFilterCoefficients(startCutoff + deltaCutoff * smoothT);
        } else {
          this._updateFilterCoefficients(targetCutoffHz);
        }
      }

      const idx = i + 8;
      const rawInL = this.inL[idx];
      const rawInR = this.inR[idx];

      const y1L = this.b0_1 * rawInL + z1_L1;
      z1_L1 = this.b1_1 * rawInL - this.a1_1 * y1L + z2_L1;
      z2_L1 = this.b2_1 * rawInL - this.a2_1 * y1L;
      const y2L = this.b0_2 * y1L + z1_L2;
      z1_L2 = this.b1_2 * y1L - this.a1_2 * y2L + z2_L2;
      z2_L2 = this.b2_2 * y1L - this.a2_2 * y2L;
      const y3L = this.b0_3 * y2L + z1_L3;
      z1_L3 = this.b1_3 * y2L - this.a1_3 * y3L + z2_L3;
      z2_L3 = this.b2_3 * y2L - this.a2_3 * y3L;

      const y1R = this.b0_1 * rawInR + z1_R1;
      z1_R1 = this.b1_1 * rawInR - this.a1_1 * y1R + z2_R1;
      z2_R1 = this.b2_1 * rawInR - this.a2_1 * y1R;
      const y2R = this.b0_2 * y1R + z1_R2;
      z1_R2 = this.b1_2 * y1R - this.a1_2 * y2R + z2_R2;
      z2_R2 = this.b2_2 * y1R - this.a2_2 * y2R;
      const y3R = this.b0_3 * y2R + z1_R3;
      z1_R3 = this.b1_3 * y2R - this.a1_3 * y3R + z2_R3;
      z2_R3 = this.b2_3 * y2R - this.a2_3 * y3R;

      this.filtL[idx] = y3L;
      this.filtR[idx] = y3R;
    }

    this.z1_L1 = z1_L1; this.z2_L1 = z2_L1;
    this.z1_L2 = z1_L2; this.z2_L2 = z2_L2;
    this.z1_L3 = z1_L3; this.z2_L3 = z2_L3;
    this.z1_R1 = z1_R1; this.z2_R1 = z2_R1;
    this.z1_R2 = z1_R2; this.z2_R2 = z2_R2;
    this.z1_R3 = z1_R3; this.z2_R3 = z2_R3;
    this.activeCutoffHz = targetCutoffHz;
    this.wasFiltered = true;

    const lastIdx = baseFrameLen + 7;
    if (this.hasEncHist && baseFrameLen >= 8) {
      for (let g = 0; g < 8; g++) {
        this.filtL[g] = this.encHistL[g];
        this.filtR[g] = this.encHistR[g];
      }
    } else {
      const firstL = this.filtL[8];
      const firstR = this.filtR[8];
      for (let g = 1; g <= 8; g++) {
        const mirrorLeftIdx = Math.min(lastIdx, 8 + g);
        this.filtL[8 - g] = 2.0 * firstL - this.filtL[mirrorLeftIdx];
        this.filtR[8 - g] = 2.0 * firstR - this.filtR[mirrorLeftIdx];
      }
    }

    if (baseFrameLen >= 8) {
      for (let g = 0; g < 8; g++) {
        this.encHistL[g] = this.filtL[baseFrameLen + g];
        this.encHistR[g] = this.filtR[baseFrameLen + g];
      }
      this.hasEncHist = true;
    }

    const lastL = this.filtL[lastIdx];
    const lastR = this.filtR[lastIdx];
    for (let g = 1; g <= 8; g++) {
      const mirrorRightIdx = Math.max(8, lastIdx - g);
      this.filtL[lastIdx + g] = 2.0 * lastL - this.filtL[mirrorRightIdx];
      this.filtR[lastIdx + g] = 2.0 * lastR - this.filtR[mirrorRightIdx];
    }

    const filtL = this.filtL;
    const filtR = this.filtR;
    const dstL = this.mdctResampledL;
    const dstR = this.mdctResampledR;
    const maxPos = baseFrameLen - 0.50001;
    const sampleScale = baseFrameLen / targetLen;
    const sincTable = this.sincTable;

    for (let n = 0; n < targetLen; n++) {
      const rawPos = (n + 0.5) * sampleScale - 0.5;
      const srcPos = rawPos < -0.5 ? -0.5 : rawPos > maxPos ? maxPos : rawPos;
      const i0 = Math.floor(srcPos);
      const mu = srcPos - i0;
      const phaseIdx = ((mu * 1024.0) | 0) & 1023;
      const tOff = phaseIdx << 4;
      const base = i0 + 1;

      dstL[n] =
        filtL[base]      * sincTable[tOff]      +
        filtL[base + 1]  * sincTable[tOff + 1]  +
        filtL[base + 2]  * sincTable[tOff + 2]  +
        filtL[base + 3]  * sincTable[tOff + 3]  +
        filtL[base + 4]  * sincTable[tOff + 4]  +
        filtL[base + 5]  * sincTable[tOff + 5]  +
        filtL[base + 6]  * sincTable[tOff + 6]  +
        filtL[base + 7]  * sincTable[tOff + 7]  +
        filtL[base + 8]  * sincTable[tOff + 8]  +
        filtL[base + 9]  * sincTable[tOff + 9]  +
        filtL[base + 10] * sincTable[tOff + 10] +
        filtL[base + 11] * sincTable[tOff + 11] +
        filtL[base + 12] * sincTable[tOff + 12] +
        filtL[base + 13] * sincTable[tOff + 13] +
        filtL[base + 14] * sincTable[tOff + 14] +
        filtL[base + 15] * sincTable[tOff + 15];

      dstR[n] =
        filtR[base]      * sincTable[tOff]      +
        filtR[base + 1]  * sincTable[tOff + 1]  +
        filtR[base + 2]  * sincTable[tOff + 2]  +
        filtR[base + 3]  * sincTable[tOff + 3]  +
        filtR[base + 4]  * sincTable[tOff + 4]  +
        filtR[base + 5]  * sincTable[tOff + 5]  +
        filtR[base + 6]  * sincTable[tOff + 6]  +
        filtR[base + 7]  * sincTable[tOff + 7]  +
        filtR[base + 8]  * sincTable[tOff + 8]  +
        filtR[base + 9]  * sincTable[tOff + 9]  +
        filtR[base + 10] * sincTable[tOff + 10] +
        filtR[base + 11] * sincTable[tOff + 11] +
        filtR[base + 12] * sincTable[tOff + 12] +
        filtR[base + 13] * sincTable[tOff + 13] +
        filtR[base + 14] * sincTable[tOff + 14] +
        filtR[base + 15] * sincTable[tOff + 15];
    }
  }
  
  _detectUpcomingMdctTransient(srcL, srcR, nextOffset, availableNextLen, nextBaseLen, srcStereo, targetSampleRate) {
    if (availableNextLen <= 0) return false;
    const N = this.mdctBlockSize;
    const laL = this.mdctLookahead2NL;
    const laR = this.mdctLookahead2NR;

    laL.set(this.mdctHistoryL.subarray(N, 2 * N), 0);
    if (srcStereo) laR.set(this.mdctHistoryR.subarray(N, 2 * N), 0);

    const step = (nextBaseLen > 0 ? nextBaseLen : N) / N;
    for (let i = 0; i < N; i++) {
      const srcIdx = Math.min(availableNextLen - 1, (i * step) | 0);
      const rawL = srcIdx >= 0 ? srcL[nextOffset + srcIdx] : 0.0;
      laL[N + i] = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
      if (srcStereo) {
        const rawR = srcIdx >= 0 ? srcR[nextOffset + srcIdx] : rawL;
        laR[N + i] = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
      }
    }

    return this.mdctCore.detectTransient(laL) || (srcStereo && this.mdctCore.detectTransient(laR));
  }

  // Determines valid Princen-Bradley transition block sequence without psychoacoustic lookahead
  _nextMdctBlockType(currentTransient, upcomingTransient) {
    const prev = this.mdctPrevBlockType;
    const needShortSoon = currentTransient || upcomingTransient;
    let nextType = MDCT_BLOCK_LONG;

    if (prev === MDCT_BLOCK_LONG) {
      nextType = needShortSoon ? MDCT_BLOCK_START : MDCT_BLOCK_LONG;
    } else if (prev === MDCT_BLOCK_START) {
      nextType = MDCT_BLOCK_SHORT;
    } else if (prev === MDCT_BLOCK_SHORT) {
      nextType = needShortSoon ? MDCT_BLOCK_SHORT : MDCT_BLOCK_STOP;
    } else if (prev === MDCT_BLOCK_STOP) {
      nextType = needShortSoon ? MDCT_BLOCK_START : MDCT_BLOCK_LONG;
    }

    this.mdctPrevBlockType = nextType;
    return nextType;
  }

  // Psychoacoustic SFB allocation: prevents sub-bass from starving 1-6 kHz vocal/instrument presence bands
  _computeDynamicSfb(coeffs, activeBins, bitsPerBin, outSfb, usePsychoacoustic = false) {
    const core = this.mdctCore;
    const sfbLogE = core.sfbLogEnergy;
    const sfbMaskThresh = core.sfbMaskThreshold;
    let activeBands = 0;
    let maxBandEnergy = 1e-12;

    for (let b = 0; b < 22; b++) {
      const start = core.sfbStart[b];
      if (start >= activeBins) {
        outSfb[b] = 0;
        sfbLogE[b] = -999.0;
        continue;
      }
      const end = core.sfbEnd[b] < activeBins ? core.sfbEnd[b] : activeBins;
      let bandEnergy = 1e-12;
      for (let k = start; k < end; k++) {
        const v = coeffs[k];
        bandEnergy += v * v;
      }
      const count = end - start;
      const meanE = bandEnergy / (count > 1 ? count : 1);
      if (meanE > maxBandEnergy) maxBandEnergy = meanE;
      sfbLogE[b] = Math.log2(meanE);
      activeBands++;
    }

    const activeLogFloor = Math.log2(Math.max(1e-12, maxBandEnergy * 1e-6));
    let sumActiveLogE = 0.0;
    let validBandCount = 0;
    const refStartBand = activeBands > 4 ? 2 : 0;
    for (let b = refStartBand; b < activeBands; b++) {
      if (sfbLogE[b] >= activeLogFloor) {
        sumActiveLogE += sfbLogE[b];
        validBandCount++;
      }
    }

    const avgLogEnergy = validBandCount > 0 ? (sumActiveLogE / validBandCount) : -36.0;
    const tilt = bitsPerBin < 1.3 ? 0.16 : (bitsPerBin < 2.2 ? 0.13 : 0.10);
    const airBoostMax = bitsPerBin >= 2.0 ? 2.8 : (bitsPerBin >= 1.25 ? 2.0 : 1.1);

    for (let b = 0; b < activeBands; b++) {
      if (sfbLogE[b] < activeLogFloor) {
        outSfb[b] = 0;
      } else {
        const bandBias = b <= 2 ? -1.2 : (b >= 7 && b <= 15 ? 1.8 : 0.5);
        const highBandProgress = b > 11 ? ((b - 11) / 10.0) : 0.0;
        const airComp = highBandProgress * airBoostMax;

        let smrAdjust = 0.0;
        if (usePsychoacoustic) {
          const bandWidth = Math.max(1, core.sfbEnd[b] - core.sfbStart[b]);
          const maskLogE = Math.log2(Math.max(1e-18, sfbMaskThresh[b] / bandWidth));
          const smrLog2 = sfbLogE[b] - maskLogE;
          smrAdjust = Math.max(-1.8, Math.min(2.4, (smrLog2 - 3.0) * 0.35));
        }

        // Gunakan seluruh 4-bit (0..15) pada SFB nibble (rentang dinamik 45 dB)
        const sf = Math.round(2.0 + (sfbLogE[b] - avgLogEnergy) * tilt + bandBias + airComp + smrAdjust);
        outSfb[b] = sf < 0 ? 0 : (sf > 15 ? 15 : sf);
      }
    }
  }

  _computeMinSafeGain(coeffs, sfbFactors, activeBins) {
    const core = this.mdctCore;
    let maxRatio = 0.0;
    for (let b = 0; b < 22; b++) {
      const start = core.sfbStart[b];
      if (start >= activeBins) break;
      const end = core.sfbEnd[b] < activeBins ? core.sfbEnd[b] : activeBins;
      const invBandScale = core.sfbInvWeight[b] * MDCT_INV_SF_SCALE_TABLE[sfbFactors[b] & 15];
      for (let k = start; k < end; k++) {
        const a = coeffs[k] < 0 ? -coeffs[k] : coeffs[k];
        const r = a * invBandScale;
        if (r > maxRatio) maxRatio = r;
      }
    }
    const minStep = maxRatio > 0 ? maxRatio / 163815.0 : 1e-9;
    const rawMinGain = Math.ceil(210.0 + 4.0 * Math.log2(minStep));
    return rawMinGain < 96 ? 96 : (rawMinGain > 255 ? 255 : rawMinGain);
  }
  
  _syncRateGeometry() {
    if (!Number.isFinite(this.baseSampleRate) || this.baseSampleRate < 256 || this.baseSampleRate > 0xFFFFFF) {
      throw new RangeError(`baseSampleRate (${this.baseSampleRate}) must be between 256 Hz and 16,777,215 Hz.`);
    }
    this.baseSampleRate = Math.round(this.baseSampleRate);
    this.is24BitRate = this.baseSampleRate > 65535;
    this.globalHeaderSize = this.is24BitRate ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    this.frameHeaderSize = this.is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    this.infoPayloadSize = this.is24BitRate ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    this.infoFrameTotalSize = this.frameHeaderSize + this.infoPayloadSize;
  }

  setMetadata(metadata) {
    this.metadata = metadata || null;
  }
  
  _resetMdctTransitionState(resetHistory = false) {
    this.hasMdctPrevQuant = false;
    this.lastMdctGain = -1;
    this.mdctPrevGain = -1;
    if (this.mdctTemporalMaskL) this.mdctTemporalMaskL.fill(0);
    if (this.mdctTemporalMaskR) this.mdctTemporalMaskR.fill(0);
    if (this.mdctPrevQuantL) this.mdctPrevQuantL.fill(0);
    if (this.mdctPrevQuantR) this.mdctPrevQuantR.fill(0);
    if (resetHistory) {
      if (this.mdctHistoryL) this.mdctHistoryL.fill(0);
      if (this.mdctHistoryR) this.mdctHistoryR.fill(0);
    }
  }

  setMaxBitrate(maxBitrate) {
    const nextBitrate = Number.isFinite(maxBitrate) && maxBitrate > 0 ? maxBitrate : 0;
    if (this.maxBitrate !== nextBitrate) {
      this.maxBitrate = nextBitrate;
      this._lastAppliedMaxBitrate = nextBitrate;
      this.mdctBitReservoir = 0;
      this._resetMdctTransitionState(false);
      if (this.isMdct || this.allowFormatSwitch) {
        this._syncMdctBitrateConfig();
      }
    }
  }
  
  setPsychoacoustic(enabled) {
    this.psychoacoustic = Boolean(enabled);
    if (!this.psychoacoustic) {
      if (this.mdctTemporalMaskL) this.mdctTemporalMaskL.fill(0);
      if (this.mdctTemporalMaskR) this.mdctTemporalMaskR.fill(0);
    }
  }
  
  setIntensityStereo(enabled) {
    this.intensityStereo = Boolean(enabled);
  }
  
  setFormat(options = {}) {
    const nextFmt = resolveSampleFormat(options);
    const wasMdct = this.isMdct;
    const nextMdct = nextFmt.formatId === FORMAT_MDCT;

    this.allowFormatSwitch = true;
    this.formatInfo = nextFmt;
    this.autoBitDepth = nextFmt.formatId === FORMAT_AUTO;
    this.formatId = nextFmt.formatId;
    this.sampleFormat = nextFmt.sampleFormat;
    this.bitDepth = nextFmt.bitDepth;
    this.bytesPerSample = nextFmt.bytesPerSample;
    this.isFloat = nextFmt.isFloat;
    this.adpcm = nextFmt.isAdpcm;
    this.isAdpcm = nextFmt.isAdpcm;
    this.isMdct = nextMdct;

    if (nextMdct) {
      if (!this.mdctCoreDefault) {
        this._initMdctEncoderState(this.defaultMdctBlockSize);
      }
      this._syncMdctBitrateConfig();

      const maxPossibleOverlap = this.baseSampleRate >= 65536 ? 255 : this.overlapSamples;
      const maxRatio = Math.max(1, Math.ceil(this.baseSampleRate / Math.max(1000, this.minSampleRate)));
      const reqPlane = Math.max(this.mdctBlockSize, 512) * Math.max(2, maxRatio) + maxPossibleOverlap + 20;
      this._ensureScratchCapacity(reqPlane);
      this.maxBytesPerStereoFrame = Math.max(
        this.maxBytesPerStereoFrame,
        FRAME_HEADER_SIZE_24 + 64 + this.mdctBlockSize * 2 * 5
      );

      this.autoBitDepth = false;
      this.mdctPrevBlockType = MDCT_BLOCK_LONG;
      this.mdctExactBaseCursor = 0.0;
      this._lastMdctActiveRate = undefined;
      if (!wasMdct) {
        this._pendingFormatTransition = 'to_mdct';
      }
    } else {
      this.activeFrameFormatId = this.autoBitDepth
        ? (this.isAdpcm ? FORMAT_ADPCM4 : FORMAT_INT16)
        : this.formatId;
      this.bitDepthHoldFrames = 0;
      this._lastMdctActiveRate = undefined;
      if (wasMdct) {
        this._pendingFormatTransition = 'to_pcm';
      }
    }
  }
  
  setBitReservoir(enabled) {
    this.bitReservoir = Boolean(enabled);
    if (!this.bitReservoir) {
      this.mdctBitReservoir = 0;
    }
  }

  _calcEncodedFrameBytes(encodeLen, rate, channelMode, frameFormatId) {
    const physCh = channelMode === CH_MONO ? 1 : 2;
    const outSamples = rate === this.baseSampleRate
      ? encodeLen
      : Math.max(1, Math.round(encodeLen / (this.baseSampleRate / rate)));
    return this.frameHeaderSize + calcFramePayloadBytes(outSamples, physCh, frameFormatId);
  }

  _enforceMaxBitrate(encodeLen, frameLen, initialRate, initialChannelMode, initialFormatId) {
    let rate = initialRate;
    let chMode = initialChannelMode;
    let fmtId = initialFormatId;

    const actualFrameLen = frameLen > 0 ? frameLen : this.minFrameSize;
    const minHeaderFloor = this.frameHeaderSize + 16;
    const maxAllowedBytes = Math.max(
      minHeaderFloor,
      Math.floor((this.maxBitrate * actualFrameLen * 125.0) / this.baseSampleRate)
    );

    if (this._calcEncodedFrameBytes(encodeLen, rate, chMode, fmtId) <= maxAllowedBytes) {
      this._cappedRate = rate;
      this._cappedChannelMode = chMode;
      this._cappedFormatId = fmtId;
      return;
    }

    if (this.autoBitDepth) {
      if (this.isAdpcm) {
        if (fmtId === FORMAT_ADPCM4 && this.minBitDepth <= 3 &&
            this._calcEncodedFrameBytes(encodeLen, rate, chMode, fmtId) > maxAllowedBytes) {
          fmtId = FORMAT_ADPCM3;
        }
      } else {
        const minFmt =
          this.minBitDepth >= 32 ? (this.allowFloat32 ? FORMAT_FLOAT32 : FORMAT_INT32) :
          this.minBitDepth >= 24 ? FORMAT_INT24 :
          this.minBitDepth >= 16 ? FORMAT_INT16 : FORMAT_UINT8;

        while (fmtId > minFmt && this._calcEncodedFrameBytes(encodeLen, rate, chMode, fmtId) > maxAllowedBytes) {
          fmtId--;
        }
      }
    }

    if (this._calcEncodedFrameBytes(encodeLen, rate, chMode, fmtId) > maxAllowedBytes) {
      const physCh = chMode === CH_MONO ? 1 : 2;
      const overhead = this.frameHeaderSize + (fmtId === FORMAT_ADPCM4 || fmtId === FORMAT_ADPCM3 ? physCh * 4 : 0);
      const availPayload = Math.max(1, maxAllowedBytes - overhead);
      const maxOutSamples =
        fmtId === FORMAT_ADPCM4 ? Math.max(1, Math.floor((availPayload * 2) / physCh)) :
        fmtId === FORMAT_ADPCM3 ? Math.max(1, Math.floor((availPayload * 8) / (3 * physCh))) :
        Math.max(1, Math.floor(availPayload / (physCh * FORMAT_META_BY_ID[fmtId].bytesPerSample)));

      let targetRate = Math.floor((maxOutSamples * this.baseSampleRate) / encodeLen);
      targetRate = Math.max(this.minSampleRate, Math.min(rate, targetRate));
      while (
        targetRate > this.minSampleRate &&
        this._calcEncodedFrameBytes(encodeLen, targetRate, chMode, fmtId) > maxAllowedBytes
      ) {
        targetRate--;
      }
      rate = targetRate;
    }

    if (
      chMode !== CH_MONO &&
      this.stereoMode === 'auto' &&
      this._calcEncodedFrameBytes(encodeLen, rate, chMode, fmtId) > maxAllowedBytes
    ) {
      chMode = CH_MONO;
      const overhead = this.frameHeaderSize + (fmtId === FORMAT_ADPCM4 || fmtId === FORMAT_ADPCM3 ? 4 : 0);
      const availPayload = Math.max(1, maxAllowedBytes - overhead);
      const maxOutSamples =
        fmtId === FORMAT_ADPCM4 ? Math.max(1, availPayload * 2) :
        fmtId === FORMAT_ADPCM3 ? Math.max(1, Math.floor((availPayload * 8) / 3)) :
        Math.max(1, Math.floor(availPayload / FORMAT_META_BY_ID[fmtId].bytesPerSample));

      let targetRate = Math.floor((maxOutSamples * this.baseSampleRate) / encodeLen);
      targetRate = Math.max(this.minSampleRate, Math.min(initialRate, targetRate));
      while (
        targetRate > this.minSampleRate &&
        this._calcEncodedFrameBytes(encodeLen, targetRate, chMode, fmtId) > maxAllowedBytes
      ) {
        targetRate--;
      }
      rate = targetRate;
    }

    this._cappedRate = rate;
    this._cappedChannelMode = chMode;
    this._cappedFormatId = fmtId;
  }

  _ensureOutCapacity(requiredBytes) {
    if (requiredBytes <= this.outBuffer.byteLength) return;
    let newSize = this.outBuffer.byteLength * 2;
    while (newSize < requiredBytes) newSize *= 2;
    const nextBuf = new ArrayBuffer(newSize);
    const nextBytes = new Uint8Array(nextBuf);
    nextBytes.set(this.outBytes);
    this.outBuffer = nextBuf;
    this.outView = new DataView(nextBuf);
    this.outBytes = nextBytes;
  }

  reset() {
    this.z1_L1 = 0; this.z2_L1 = 0;
    this.z1_L2 = 0; this.z2_L2 = 0;
    this.z1_L3 = 0; this.z2_L3 = 0;
    this.z1_R1 = 0; this.z2_R1 = 0;
    this.z1_R2 = 0; this.z2_R2 = 0;
    this.z1_R3 = 0; this.z2_R3 = 0;
    this.isFirstFrame = true;
    this.currentSampleRate = this.baseSampleRate;
    this.runningFrameEnergy = 0.0;
    this.activeCutoffHz = this.baseSampleRate * 0.488;
    this.lastComputedCutoffHz = -1;
    this.wasFiltered = false;
    this.activeChannelMode = CH_MONO;
    this.stereoHoldFrames = 0;
    this.activeFrameFormatId = this.autoBitDepth
      ? (this.isAdpcm ? FORMAT_ADPCM4 : FORMAT_INT16)
      : this.formatId;
    this.bitDepthHoldFrames = 0;
    this.streamQueueLen = 0;
    this.streamHeaderEmitted = false;
    this.hasEncHist = false;
    this._pendingFormatTransition = null;

    if ((this.isMdct || this.allowFormatSwitch) && this.mdctHistoryL) {
      this._syncMdctBitrateConfig();
      this.mdctHistoryL.fill(0);
      this.mdctHistoryR.fill(0);
      if (this.mdctPrevQuantL) this.mdctPrevQuantL.fill(0);
      if (this.mdctPrevQuantR) this.mdctPrevQuantR.fill(0);
      this.hasMdctPrevQuant = false;
      this.mdctPrevGain = -1;
      this.mdctPrevBlockType = MDCT_BLOCK_LONG;
      this.mdctBitReservoir = 0;
      this.mdctExactBaseCursor = 0.0;
    }
    if (this.mdctTemporalMaskL) this.mdctTemporalMaskL.fill(0);
    if (this.mdctTemporalMaskR) this.mdctTemporalMaskR.fill(0);
  }
  
  _encodeAdpcmBlock(dstView, dstBytes, byteOffset, samplesL, samplesR, count, isStereo, is3Bit) {
    const floatToInt16 = (v) => {
      const c = (v === v && v !== Infinity && v !== -Infinity) ? (v < -1.0 ? -1.0 : v > 1.0 ? 1.0 : v) : 0.0;
      const i = Math.round(c * 32767.0);
      return i < -32768 ? -32768 : i > 32767 ? 32767 : i;
    };

    const initStepIdx = (samples, len) => {
      const look = len < 8 ? len : 8;
      let maxDiff = 0;
      let prev = floatToInt16(samples[0]);
      for (let k = 1; k < look; k++) {
        const cur = floatToInt16(samples[k]);
        const d = Math.abs(cur - prev);
        if (d > maxDiff) maxDiff = d;
        prev = cur;
      }
      const targetStep = maxDiff >> 1;
      let idx = 0;
      while (idx < 88 && IMA_STEP_TABLE[idx] < targetStep) idx++;
      return idx;
    };

    const s0L = floatToInt16(samplesL[0]);
    let predL = s0L;
    let idxL = initStepIdx(samplesL, count);

    dstView.setInt16(byteOffset, predL, true);
    dstView.setUint8(byteOffset + 2, idxL);
    dstView.setUint8(byteOffset + 3, 0);
    let ptr = byteOffset + 4;

    let predR = 0;
    let idxR = 0;
    if (isStereo) {
      const s0R = floatToInt16(samplesR[0]);
      predR = s0R;
      idxR = initStepIdx(samplesR, count);
      dstView.setInt16(ptr, predR, true);
      dstView.setUint8(ptr + 2, idxR);
      dstView.setUint8(ptr + 3, 0);
      ptr += 4;
    }

    const encodeSample4 = (target, isRight) => {
      let pred = isRight ? predR : predL;
      let idx = isRight ? idxR : idxL;
      const step = IMA_STEP_TABLE[idx];
      let diff = target - pred;
      let code = 0;
      if (diff < 0) {
        code = 8;
        diff = -diff;
      }
      let diffq = step >> 3;
      if (diff >= step) { code |= 4; diff -= step; diffq += step; }
      const step2 = step >> 1;
      if (diff >= step2) { code |= 2; diff -= step2; diffq += step2; }
      const step4 = step >> 2;
      if (diff >= step4) { code |= 1; diffq += step4; }

      pred += (code & 8) ? -diffq : diffq;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;

      idx += IMA_INDEX_TABLE_4[code];
      if (idx < 0) idx = 0;
      else if (idx > 88) idx = 88;

      if (isRight) { predR = pred; idxR = idx; }
      else { predL = pred; idxL = idx; }
      return code & 0x0F;
    };

    const encodeSample3 = (target, isRight) => {
      let pred = isRight ? predR : predL;
      let idx = isRight ? idxR : idxL;
      const step = IMA_STEP_TABLE[idx];
      let diff = target - pred;
      let code = 0;
      if (diff < 0) {
        code = 4;
        diff = -diff;
      }
      let diffq = step >> 2;
      if (diff >= step) { code |= 2; diff -= step; diffq += step; }
      const step2 = step >> 1;
      if (diff >= step2) { code |= 1; diffq += step2; }

      pred += (code & 4) ? -diffq : diffq;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;

      idx += IMA_INDEX_TABLE_3[code];
      if (idx < 0) idx = 0;
      else if (idx > 88) idx = 88;

      if (isRight) { predR = pred; idxR = idx; }
      else { predL = pred; idxL = idx; }
      return code & 0x07;
    };

    if (!is3Bit) {
      let pendingNibble = -1;
      for (let n = 0; n < count; n++) {
        const cL = encodeSample4(floatToInt16(samplesL[n]), false);
        if (pendingNibble < 0) {
          pendingNibble = cL;
        } else {
          dstBytes[ptr++] = pendingNibble | (cL << 4);
          pendingNibble = -1;
        }
        if (isStereo) {
          const cR = encodeSample4(floatToInt16(samplesR[n]), true);
          if (pendingNibble < 0) {
            pendingNibble = cR;
          } else {
            dstBytes[ptr++] = pendingNibble | (cR << 4);
            pendingNibble = -1;
          }
        }
      }
      if (pendingNibble >= 0) {
        dstBytes[ptr++] = pendingNibble;
      }
    } else {
      let bitAcc = 0;
      let bitCount = 0;
      for (let n = 0; n < count; n++) {
        const cL = encodeSample3(floatToInt16(samplesL[n]), false);
        bitAcc |= (cL << bitCount);
        bitCount += 3;
        while (bitCount >= 8) {
          dstBytes[ptr++] = bitAcc & 0xFF;
          bitAcc >>>= 8;
          bitCount -= 8;
        }
        if (isStereo) {
          const cR = encodeSample3(floatToInt16(samplesR[n]), true);
          bitAcc |= (cR << bitCount);
          bitCount += 3;
          while (bitCount >= 8) {
            dstBytes[ptr++] = bitAcc & 0xFF;
            bitAcc >>>= 8;
            bitCount -= 8;
          }
        }
      }
      if (bitCount > 0) {
        dstBytes[ptr++] = bitAcc & 0xFF;
      }
    }

    return ptr;
  }
  
  _ensureScratchCapacity(requiredPlaneLen) {
    if (!this.inL || requiredPlaneLen <= this.inL.length) return;
    const scratchBytes = requiredPlaneLen * 4 * Float32Array.BYTES_PER_ELEMENT;
    this.scratchBuffer = new ArrayBuffer(scratchBytes);
    this.inL = new Float32Array(this.scratchBuffer, 0, requiredPlaneLen);
    this.inR = new Float32Array(this.scratchBuffer, requiredPlaneLen * 4, requiredPlaneLen);
    this.filtL = new Float32Array(this.scratchBuffer, requiredPlaneLen * 8, requiredPlaneLen);
    this.filtR = new Float32Array(this.scratchBuffer, requiredPlaneLen * 12, requiredPlaneLen);
  }

  encodeMdctFrame(
    srcL,
    srcR,
    srcOffset,
    availableBaseLen,
    baseFrameLen,
    targetSampleRate,
    srcStereo,
    dstView,
    dstByteOffset,
    nextAvailableBaseLen = 0,
    nextBaseFrameLen = 0
  ) {
    if (this._lastAppliedMaxBitrate !== this.maxBitrate) {
      this._lastAppliedMaxBitrate = this.maxBitrate;
      this._syncMdctBitrateConfig();
      this._resetMdctTransitionState(false);
    }

    const N = this.mdctBlockSize;
    const histL = this.mdctHistoryL;
    const histR = this.mdctHistoryR;
    const activeRate = targetSampleRate || this.baseSampleRate;
    
    if (this._lastAppliedMaxBitrate !== this.maxBitrate) {
      this._lastAppliedMaxBitrate = this.maxBitrate;
      this._resetMdctTransitionState(false);
    }

    if (this._lastMdctActiveRate !== undefined && this._lastMdctActiveRate !== activeRate) {
      this._resetMdctTransitionState(true);
    }
    this._lastMdctActiveRate = activeRate;

    histL.copyWithin(0, N, 2 * N);
    histR.copyWithin(0, N, 2 * N);

    let midEnergy = 1e-12;
    let sideEnergy = 0.0;

    if (activeRate < this.baseSampleRate) {
      this._filterAndDownsampleMdctBlock(
        srcL,
        srcR,
        srcOffset,
        availableBaseLen,
        baseFrameLen,
        srcStereo,
        activeRate,
        N
      );
      const resL = this.mdctResampledL;
      const resR = this.mdctResampledR;
      for (let i = 0; i < N; i++) {
        const l = resL[i];
        const r = resR[i];
        histL[N + i] = l;
        histR[N + i] = r;

        const mid = 0.5 * (l + r);
        const side = 0.5 * (l - r);
        midEnergy += mid * mid;
        sideEnergy += side * side;
      }
    } else {
      this.wasFiltered = false;
      
      for (let i = 0; i < N; i++) {
        const rawL = i < availableBaseLen ? srcL[srcOffset + i] : 0.0;
        const rawR = i < availableBaseLen ? (srcStereo ? srcR[srcOffset + i] : rawL) : 0.0;
        const l = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
        const r = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
        histL[N + i] = l;
        histR[N + i] = r;

        const mid = 0.5 * (l + r);
        const side = 0.5 * (l - r);
        midEnergy += mid * mid;
        sideEnergy += side * side;
      }
    }

    const targetStereoMode = this.stereoMode === 'lr' ? CH_STEREO_LR : CH_JOINT_MS;
    const channelMode = srcStereo ? targetStereoMode : CH_MONO;
    this.activeChannelMode = channelMode;
    this.stereoHoldFrames = 0;

    const isTransient = this.mdctCore.detectTransient(histL) || (srcStereo && this.mdctCore.detectTransient(histR));
    const upcomingTransient = this._detectUpcomingMdctTransient(
      srcL,
      srcR,
      srcOffset + baseFrameLen,
      nextAvailableBaseLen,
      nextBaseFrameLen,
      srcStereo,
      activeRate
    );
    const blockType = this._nextMdctBlockType(isTransient, upcomingTransient);

    if (channelMode === CH_JOINT_MS) {
      for (let i = 0; i < 2 * N; i++) {
        const l = histL[i];
        const r = histR[i];
        this.inL[i] = 0.5 * (l + r);
        this.inR[i] = 0.5 * (l - r);
      }
      this.mdctCore.forward(this.inL, blockType, this.mdctCoeffsL);
      this.mdctCore.forward(this.inR, blockType, this.mdctCoeffsR);
    } else if (channelMode === CH_MONO) {
      for (let i = 0; i < 2 * N; i++) {
        this.inL[i] = 0.5 * (histL[i] + histR[i]);
      }
      this.mdctCore.forward(this.inL, blockType, this.mdctCoeffsL);
    } else {
      this.mdctCore.forward(histL, blockType, this.mdctCoeffsL);
      this.mdctCore.forward(histR, blockType, this.mdctCoeffsR);
    }

    const physCh = channelMode === CH_MONO ? 1 : 2;
    const dstU8 = new Uint8Array(dstView.buffer, dstView.byteOffset);
    const payloadStart = dstByteOffset + this.frameHeaderSize;
    const useDynamicSfb = this.maxBitrate > 0;

    const isTransientBlock = blockType === MDCT_BLOCK_SHORT || blockType === MDCT_BLOCK_START;
    let activeBins = N;
    let bitsPerBin = 8.0;
    let strictMaxFrameBytes = 65535;
    let targetFrameBytes = 65535;

    const sideRatio = sideEnergy / (midEnergy + sideEnergy);

    if (this.maxBitrate > 0) {
      const baseBudgetBytes = Math.floor((this.maxBitrate * N * 125.0) / activeRate);
      const needsAttackBits = isTransientBlock || isTransient;
      const reservoirBonus = (this.bitReservoir && needsAttackBits)
        ? Math.min(this.mdctBitReservoir, (baseBudgetBytes * 3) >> 2)
        : 0;
      strictMaxFrameBytes = Math.max(this.frameHeaderSize + 18, baseBudgetBytes + reservoirBonus);
      targetFrameBytes = Math.max(this.frameHeaderSize + 18, baseBudgetBytes);

      const sfbOverhead = useDynamicSfb ? (11 * physCh) : 0;
      const overheadBytes = this.frameHeaderSize + (physCh === 2 ? 7 : 4) + sfbOverhead + 4;
      const availPayloadBits = Math.max(64, (targetFrameBytes - overheadBytes) * 8);

      // When downsampled, Butterworth anti-aliasing rolls off at 0.47 * activeRate (~0.92 * N)
      const maxFilterBins = activeRate < this.baseSampleRate
        ? Math.max(64, (Math.round(N * 0.92) + 7) & ~7)
        : N;

      activeBins = maxFilterBins;
      bitsPerBin = availPayloadBits / (activeBins * physCh);

      // Smooth perceptual lowpass bandwidth scaling at low-to-medium bitrates (prevents robotic bin starvation)
      if (bitsPerBin < 2.05) {
        const bwRatio = Math.max(0.52, Math.min(1.0, 0.34 + bitsPerBin * 0.34));
        const targetBins = Math.max(64, (Math.round(N * bwRatio) + 7) & ~7);
        if (targetBins < activeBins) {
          activeBins = targetBins;
          bitsPerBin = availPayloadBits / (activeBins * physCh);
        }
      }

      if (activeBins < N) {
        this.mdctCoeffsL.fill(0.0, activeBins, N);
        if (physCh === 2) this.mdctCoeffsR.fill(0.0, activeBins, N);
      }

      // Gentle high-band Side taper instead of abrupt cutoff to avoid stereo phase swirl
      if (channelMode === CH_JOINT_MS && bitsPerBin < 2.0 && sideRatio < 0.25) {
        const sideTaperStart = Math.max(32, Math.round(activeBins * (0.68 + bitsPerBin * 0.14)));
        if (sideTaperStart < activeBins) {
          const span = activeBins - sideTaperStart;
          for (let k = sideTaperStart; k < activeBins; k++) {
            const fade = 1.0 - 0.75 * ((k - sideTaperStart) / span);
            this.mdctCoeffsR[k] *= fade;
          }
        }
      }
      
      const maxBins = this.mdctCore.computeRateAdaptiveCutoff(activeRate, this.maxBitrate, physCh);
      if (activeBins > maxBins) {
        activeBins = maxBins;
      }
    }
    
    // Buang data spektral yang tidak terdengar manusia (ultrasonik >20kHz, sub-ATH, & masked bins)
    if (this.psychoacoustic) {
      const unlimited = this.maxBitrate <= 0;
      const audibleL = this.mdctCore.applyPsychoacousticMasking(
        this.mdctCoeffsL,
        activeBins,
        activeRate,
        bitsPerBin,
        isTransientBlock,
        this.mdctTemporalMaskL,
        unlimited
      );

      if (physCh === 2) {
        const audibleR = this.mdctCore.applyPsychoacousticMasking(
          this.mdctCoeffsR,
          activeBins,
          activeRate,
          bitsPerBin,
          isTransientBlock,
          this.mdctTemporalMaskR,
          unlimited
        );
        activeBins = audibleL > audibleR ? audibleL : audibleR;

        // Binaural masking: buang perbedaan fasa Side lemah di atas 3.5 kHz yang tertutup Mid
        if (channelMode === CH_JOINT_MS) {
          const stereoMaskStart = Math.max(16, Math.floor((3500.0 * 2.0 * N) / activeRate));
          for (let k = stereoMaskStart; k < activeBins; k++) {
            const m = this.mdctCoeffsL[k];
            const s = this.mdctCoeffsR[k];
            if (s * s < m * m * 0.004) {
              this.mdctCoeffsR[k] = 0.0;
            }
          }
        }
      } else {
        activeBins = audibleL;
      }

      if (this.maxBitrate > 0 && activeBins > 0) {
        const sfbOverhead = useDynamicSfb ? (11 * physCh) : 0;
        const overheadBytes = this.frameHeaderSize + (physCh === 2 ? 7 : 4) + sfbOverhead + 4;
        const availPayloadBits = Math.max(64, (targetFrameBytes - overheadBytes) * 8);
        bitsPerBin = availPayloadBits / (activeBins * physCh);
      }
    }

    // Intensity Stereo (khusus MDCT bitrate rendah hingga menengah)
    let isStartBand = 22;
    if (
      this.intensityStereo &&
      channelMode === CH_JOINT_MS &&
      useDynamicSfb &&
      this.maxBitrate > 0 &&
      bitsPerBin < 1.95
    ) {
      isStartBand = this.mdctCore.applyIntensityStereo(
        this.mdctCoeffsL,
        this.mdctCoeffsR,
        activeBins,
        bitsPerBin,
        isTransientBlock,
        this.mdctIsPan
      );

      if (isStartBand < 22) {
        const sideCodedBins = Math.min(activeBins, this.mdctCore.sfbStart[isStartBand]);
        const effectiveCodedBins = Math.max(1, activeBins + sideCodedBins);
        const sfbOverhead = (11 * physCh) + 1;
        const overheadBytes = this.frameHeaderSize + 7 + sfbOverhead + 4;
        const availPayloadBits = Math.max(64, (targetFrameBytes - overheadBytes) * 8);
        bitsPerBin = availPayloadBits / effectiveCodedBins;
      }
    }

    const tonalityL = this.mdctCore.computeSpectralTonality(this.mdctCoeffsL, activeBins);
    const tonalityR = (physCh === 2 && isStartBand >= 22)
      ? this.mdctCore.computeSpectralTonality(this.mdctCoeffsR, activeBins)
      : tonalityL;
    const minTonality = tonalityL < tonalityR ? tonalityL : tonalityR;
    const isNoisyContent = minTonality < 0.56;

    let noiseLevel = 0;
    if (this.maxBitrate > 0 && bitsPerBin < 2.55) {
      if (minTonality < 0.52) {
        noiseLevel = bitsPerBin < 1.45 ? 6 : 4;
      } else if (minTonality < 0.74) {
        noiseLevel = bitsPerBin < 1.35 ? 4 : 2;
      } else {
        noiseLevel = bitsPerBin < 1.30 ? 4 : 2;
      }
      if (isTransientBlock) noiseLevel = Math.max(0, noiseLevel - 2);
    }

    const sfbL = useDynamicSfb ? this.mdctSfbL : null;
    const sfbR = useDynamicSfb && physCh === 2 ? this.mdctSfbR : null;

    if (useDynamicSfb) {
      this._computeDynamicSfb(this.mdctCoeffsL, activeBins, bitsPerBin, this.mdctSfbL, this.psychoacoustic);
      if (physCh === 2) {
        const sideLimitBins = isStartBand < 22 ? Math.min(activeBins, this.mdctCore.sfbStart[isStartBand]) : activeBins;
        const sideBits = (channelMode === CH_JOINT_MS && sideRatio < 0.25) ? bitsPerBin * 0.92 : bitsPerBin;
        this._computeDynamicSfb(this.mdctCoeffsR, sideLimitBins, sideBits, this.mdctSfbR, this.psychoacoustic);
        if (isStartBand < 22) {
          for (let b = isStartBand; b < 22; b++) {
            this.mdctSfbR[b] = this.mdctIsPan[b] & 0x0F;
          }
        }
      }
    } else {
      this.mdctSfbL.fill(0);
      this.mdctSfbR.fill(0);
    }

    const sideMaxBin = (physCh === 2 && isStartBand < 22)
      ? Math.min(activeBins, this.mdctCore.sfbStart[isStartBand])
      : activeBins;
    const minSafeGainL = this._computeMinSafeGain(this.mdctCoeffsL, this.mdctSfbL, activeBins);
    const minSafeGainR = (physCh === 2 && sideMaxBin > 0)
      ? this._computeMinSafeGain(this.mdctCoeffsR, this.mdctSfbR, sideMaxBin)
      : minSafeGainL;

    const frameRms = Math.sqrt((midEnergy + sideEnergy) / N);
    const isWideStereo = sideRatio >= 0.20;
    const sideGainOffset = (channelMode === CH_JOINT_MS && this.maxBitrate > 0)
      ? (isWideStereo || frameRms < 0.035 || bitsPerBin >= 1.85 ? 0 : (bitsPerBin < 1.15 ? 2 : 1))
      : 0;

    const weightMode = bitsPerBin >= 2.5 ? 2 : (bitsPerBin >= 1.55 ? 1 : 0);
    const prevQuantL = (this.hasMdctPrevQuant && !isTransientBlock) ? this.mdctPrevQuantL : null;
    const prevQuantR = (this.hasMdctPrevQuant && !isTransientBlock) ? this.mdctPrevQuantR : null;

    let finalUsedGain = minSafeGainL;

    const tryEncodeWithGain = (baseGain) => {
      finalUsedGain = baseGain;
      const gL = baseGain < minSafeGainL ? minSafeGainL : baseGain;
      const gR = physCh === 2
        ? Math.min(255, Math.max(minSafeGainR, baseGain + sideGainOffset))
        : gL;

      this.mdctCore.quantizeCoeffs(
        this.mdctCoeffsL, gL, this.mdctSfbL, this.mdctQuantL,
        isTransientBlock, bitsPerBin, isNoisyContent, prevQuantL
      );
      this.mdctCore.despeckleNoiseBins(this.mdctQuantL, activeBins, bitsPerBin, tonalityL, blockType, prevQuantL);

      if (physCh === 2) {
        if (sideMaxBin > 0) {
          this.mdctCore.quantizeCoeffs(
            this.mdctCoeffsR, gR, this.mdctSfbR, this.mdctQuantR,
            isTransientBlock, bitsPerBin, isNoisyContent, prevQuantR
          );
          if (sideMaxBin < N) {
            this.mdctQuantR.fill(0, sideMaxBin, N);
          }
          this.mdctCore.despeckleNoiseBins(this.mdctQuantR, sideMaxBin, bitsPerBin, tonalityR, blockType, prevQuantR);
        } else {
          this.mdctQuantR.fill(0, 0, N);
        }
      }

      return this.mdctCore.encodeBlockBitstream(
        dstView, dstU8, payloadStart,
        this.mdctQuantL, this.mdctQuantR,
        gL, gR, sfbL, sfbR,
        activeBins, blockType, channelMode,
        this.mdctRangeCoder, noiseLevel, weightMode,
        true,
        isStartBand
      );
    };

    let payloadEnd = payloadStart;

    if (this.maxBitrate <= 0) {
      let gain = minSafeGainL > minSafeGainR ? minSafeGainL : minSafeGainR;
      payloadEnd = tryEncodeWithGain(gain);
      while ((payloadEnd - payloadStart) > 65535 && gain < 255) {
        gain = Math.min(255, gain + 6);
        payloadEnd = tryEncodeWithGain(gain);
      }
    } else {
      let lo = minSafeGainL < minSafeGainR ? minSafeGainL : minSafeGainR;
      let hi = 255;
      if (lo > hi) lo = hi;

      const energyBias = frameRms < 0.04 ? 14.0 : (frameRms < 0.12 ? 6.0 : 0.0);
      const coldEstGain = Math.max(lo, Math.min(220, Math.round(204.0 - bitsPerBin * 12.0 - energyBias)));
      // Anchor initial gain to previous frame gain to eliminate ~47 Hz gain-pumping modulation
      let estGain = (this.mdctPrevGain >= 0 && !isTransientBlock)
        ? Math.max(lo, Math.min(hi, Math.round(0.75 * this.mdctPrevGain + 0.25 * coldEstGain)))
        : coldEstGain;

      let lastEncodedGain = estGain;
      payloadEnd = tryEncodeWithGain(estGain);
      let totalBytes = payloadEnd - dstByteOffset;

      if (totalBytes > strictMaxFrameBytes) {
        lo = Math.min(255, estGain + 1);
        let bestGain = 255;
        let bestEnd = -1;
        let stepGuess = estGain + Math.max(1, Math.ceil((totalBytes - strictMaxFrameBytes) / 14));
        if (stepGuess > hi) stepGuess = hi;

        while (lo <= hi) {
          const mid = stepGuess >= lo && stepGuess <= hi ? stepGuess : ((lo + hi) >>> 1);
          stepGuess = -1;
          lastEncodedGain = mid;
          const testEnd = tryEncodeWithGain(mid);
          const testBytes = testEnd - dstByteOffset;
          if (testBytes <= strictMaxFrameBytes) {
            bestGain = mid;
            bestEnd = testEnd;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        if (lastEncodedGain !== bestGain || bestEnd < 0) {
          bestEnd = tryEncodeWithGain(bestGain);
        }
        payloadEnd = bestEnd;
      } else if (totalBytes < targetFrameBytes * 0.78 && estGain > lo) {
        // Only lower gain if significantly under budget; otherwise save surplus in bit reservoir
        hi = estGain - 1;
        let bestGain = estGain;
        let bestEnd = payloadEnd;
        let stepGuess = estGain - Math.max(1, Math.floor((targetFrameBytes * 0.88 - totalBytes) / 14));
        if (stepGuess < lo) stepGuess = lo;

        while (lo <= hi) {
          const mid = stepGuess >= lo && stepGuess <= hi ? stepGuess : ((lo + hi) >>> 1);
          stepGuess = -1;
          lastEncodedGain = mid;
          const testEnd = tryEncodeWithGain(mid);
          const testBytes = testEnd - dstByteOffset;
          if (testBytes <= strictMaxFrameBytes) {
            bestGain = mid;
            bestEnd = testEnd;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
        if (lastEncodedGain !== bestGain) {
          bestEnd = tryEncodeWithGain(bestGain);
        }
        payloadEnd = bestEnd;
      }

      this.mdctPrevGain = finalUsedGain;

      if (this.bitReservoir) {
        const finalBytes = payloadEnd - dstByteOffset;
        const baseBudgetBytes = Math.floor((this.maxBitrate * N * 125.0) / activeRate);
        const maxReservoir = Math.max(64, baseBudgetBytes);
        this.mdctBitReservoir = Math.max(
          0,
          Math.min(maxReservoir, this.mdctBitReservoir + (baseBudgetBytes - finalBytes))
        );
      } else {
        this.mdctBitReservoir = 0;
      }
    }

    // Store quantized bins for temporal anti-birdie hysteresis on the next long/stop frame
    if (blockType === MDCT_BLOCK_LONG || blockType === MDCT_BLOCK_STOP) {
      this.mdctPrevQuantL.set(this.mdctQuantL.subarray(0, N));
      if (physCh === 2) {
        this.mdctPrevQuantR.set(this.mdctQuantR.subarray(0, N));
      }
      this.hasMdctPrevQuant = true;
    } else {
      this.hasMdctPrevQuant = false;
    }

    const payloadByteLen = payloadEnd - payloadStart;
    const rateBytes = this.is24BitRate ? 3 : 2;
    const packedByte4 = ((FORMAT_MDCT & 0x0F) << 4) | (channelMode & 0x0F);

    const avgTonality = physCh === 2 ? 0.5 * (tonalityL + tonalityR) : tonalityL;
    const tonalityCode = Math.max(0, Math.min(7, Math.round(avgTonality * 7.0)));
    const bwRatioActual = activeBins / N;
    const hfRestoreMode = this.maxBitrate <= 0 || bwRatioActual >= 0.90
      ? 0
      : (bwRatioActual >= 0.76 ? 1 : (bwRatioActual >= 0.62 ? 2 : 3));
    const longZeroRunFlag = 1;
    const stereoWidthBoost = (channelMode === CH_JOINT_MS && this.maxBitrate > 0 && bitsPerBin < 2.1 && sideRatio >= 0.08) ? 1 : 0;
    const postDeRingFlag = (this.maxBitrate > 0 && (bitsPerBin < 2.2 || isTransientBlock)) ? 1 : 0;
    
    const mdctExtByte =
      (tonalityCode & 0x07) |
      ((hfRestoreMode & 0x03) << 3) |
      (longZeroRunFlag ? 0x20 : 0) |
      (stereoWidthBoost ? 0x40 : 0) |
      (postDeRingFlag ? 0x80 : 0);
    
    dstView.setUint16(dstByteOffset, FRAME_SYNC, true);
    writeSampleRate(dstView, dstByteOffset + 2, activeRate, this.is24BitRate);
    dstView.setUint8(dstByteOffset + 2 + rateBytes, packedByte4);
    dstView.setUint32(dstByteOffset + 3 + rateBytes, N, true);
    dstView.setUint16(dstByteOffset + 7 + rateBytes, payloadByteLen & 0xFFFF, true);
    dstView.setUint8(dstByteOffset + 9 + rateBytes, mdctExtByte);
    dstView.setUint16(dstByteOffset + 10 + rateBytes, 0, true);

    const totalFrameBytes = payloadEnd - dstByteOffset;
    if (this.enableFrameCRC16) {
      const frameSlice = new Uint8Array(dstView.buffer, dstView.byteOffset + dstByteOffset, totalFrameBytes);
      dstView.setUint16(
        dstByteOffset + 10 + rateBytes,
        computeFrameCRC16(frameSlice, totalFrameBytes, this.is24BitRate),
        true
      );
    }

    this.isFirstFrame = false;
    this.lastEncodedBytes = totalFrameBytes;
    this.lastActiveSampleRate = activeRate;
    this.lastChannelMode = channelMode;
    this.lastFrameFormatId = FORMAT_MDCT;
    this.lastOutSampleCount = N;
    this.lastMissingSamples = payloadByteLen;
    this.lastOverlapSamples = N;
    return totalFrameBytes;
  }

  _writeSample(dstView, byteOffset, sampleFloat, formatId) {
    const clean = (sampleFloat === sampleFloat && sampleFloat !== Infinity && sampleFloat !== -Infinity)
      ? sampleFloat
      : 0.0;
    const clamped = clean < -1.0 ? -1.0 : clean > 1.0 ? 1.0 : clean;
    switch (formatId) {
      case FORMAT_UINT8: {
        const u8 = Math.round(clamped * 127.0 + 128.0);
        dstView.setUint8(byteOffset, u8 < 0 ? 0 : u8 > 255 ? 255 : u8);
        return 1;
      }
      case FORMAT_INT24: {
        let i24 = Math.round(clamped * 8388607.0);
        if (i24 < -8388608) i24 = -8388608;
        else if (i24 > 8388607) i24 = 8388607;
        dstView.setUint8(byteOffset, i24 & 0xFF);
        dstView.setUint8(byteOffset + 1, (i24 >> 8) & 0xFF);
        dstView.setUint8(byteOffset + 2, (i24 >> 16) & 0xFF);
        return 3;
      }
      case FORMAT_INT32: {
        let i32 = Math.round(clamped * 2147483647.0);
        if (i32 < -2147483648) i32 = -2147483648;
        else if (i32 > 2147483647) i32 = 2147483647;
        dstView.setInt32(byteOffset, i32, true);
        return 4;
      }
      case FORMAT_FLOAT32: {
        dstView.setFloat32(byteOffset, clean, true);
        return 4;
      }
      case FORMAT_INT16:
      default: {
        let i16 = Math.round(clamped * 32767.0);
        if (i16 < -32768) i16 = -32768;
        else if (i16 > 32767) i16 = 32767;
        dstView.setInt16(byteOffset, i16, true);
        return 2;
      }
    }
  }

  _selectAutoFrameFormat(peakAbs, rmsLevel, minDeltaAbs) {
    if (!this.autoBitDepth) {
      return this.formatId;
    }
    
    if (this.isAdpcm) {
      const crestFactor = peakAbs / (rmsLevel + 1e-12);
      const peakDb = 20.0 * Math.log10(peakAbs + 1e-12);

      let targetAdpcm = (peakAbs > 1e-5 && (peakDb > -18.0 || peakDb < -48.0)) || crestFactor > 2.5 ? FORMAT_ADPCM4 : FORMAT_ADPCM3;

      if (this.minBitDepth >= 4) targetAdpcm = FORMAT_ADPCM4;
      if (this.maxBitDepth <= 3) targetAdpcm = FORMAT_ADPCM3;

      if (this.isFirstFrame) {
        this.activeFrameFormatId = targetAdpcm;
        this.bitDepthHoldFrames = targetAdpcm === FORMAT_ADPCM4 ? 2 : 0;
      } else if (targetAdpcm === FORMAT_ADPCM4) {
        this.activeFrameFormatId = FORMAT_ADPCM4;
        this.bitDepthHoldFrames = 2;
      } else if (this.bitDepthHoldFrames > 0) {
        this.bitDepthHoldFrames--;
      } else {
        this.activeFrameFormatId = FORMAT_ADPCM3;
      }
      return this.activeFrameFormatId;
    }

    let targetFmt = FORMAT_INT16;

    if (peakAbs > 1.0001 && this.maxBitDepth >= 32 && this.allowFloat32) {
      targetFmt = FORMAT_FLOAT32;
    } else if (peakAbs < 1e-5) {
      targetFmt = this.minBitDepth <= 8 ? FORMAT_UINT8 : FORMAT_INT16;
    } else {
      const crestFactor = peakAbs / (rmsLevel + 1e-12);
      const peakDb = 20.0 * Math.log10(peakAbs + 1e-12);

      if (peakDb < -42.0 || crestFactor > 14.0 || (minDeltaAbs > 0 && minDeltaAbs < 3.5e-5 && peakDb < -18.0)) {
        if (this.maxBitDepth >= 32 && (peakDb < -66.0 || crestFactor > 24.0)) {
          targetFmt = this.allowFloat32 ? FORMAT_FLOAT32 : FORMAT_INT32;
        } else if (this.maxBitDepth >= 24) {
          targetFmt = FORMAT_INT24;
        } else {
          targetFmt = FORMAT_INT16;
        }
      } else if (peakDb < -24.0 || crestFactor > 7.5) {
        targetFmt = this.maxBitDepth >= 24 ? FORMAT_INT24 : FORMAT_INT16;
      } else if (peakDb > -8.0 && crestFactor < 2.6 && this.minBitDepth <= 8) {
        targetFmt = FORMAT_UINT8;
      } else {
        targetFmt = FORMAT_INT16;
      }
    }

    const minFmt =
      this.minBitDepth >= 32 ? (this.allowFloat32 ? FORMAT_FLOAT32 : FORMAT_INT32) :
      this.minBitDepth >= 24 ? FORMAT_INT24 :
      this.minBitDepth >= 16 ? FORMAT_INT16 : FORMAT_UINT8;

    const maxFmt =
      this.maxBitDepth <= 8 ? FORMAT_UINT8 :
      this.maxBitDepth <= 16 ? FORMAT_INT16 :
      this.maxBitDepth <= 24 ? FORMAT_INT24 :
      (this.allowFloat32 ? FORMAT_FLOAT32 : FORMAT_INT32);

    if (targetFmt < minFmt) targetFmt = minFmt;
    if (targetFmt > maxFmt) targetFmt = maxFmt;

    if (this.isFirstFrame) {
      this.activeFrameFormatId = targetFmt;
      this.bitDepthHoldFrames = targetFmt > minFmt ? 3 : 0;
    } else if (targetFmt >= this.activeFrameFormatId) {
      this.activeFrameFormatId = targetFmt;
      this.bitDepthHoldFrames = 3;
    } else if (this.bitDepthHoldFrames > 0) {
      this.bitDepthHoldFrames--;
    } else {
      this.activeFrameFormatId = targetFmt;
    }

    return this.activeFrameFormatId;
  }

  analyzeTargetSampleRateFFT(analyzeSourceLen) {
    const analyzeLen = analyzeSourceLen < this.maxFftSize ? analyzeSourceLen : this.maxFftSize;

    let fftSize = 256;
    let fftBits = 8;
    while (fftSize < analyzeLen && fftSize < this.maxFftSize) {
      fftSize <<= 1;
      fftBits++;
    }

    const real = this.fftReal;
    const imag = this.fftImag;
    const inL = this.inL;
    const inR = this.inR;

    const denom = analyzeLen > 1 ? analyzeLen - 1 : 1;
    const wStep = (2.0 * Math.PI) / denom;

    for (let i = 0; i < analyzeLen; i++) {
      const phase = wStep * i;
      const win = 0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2.0 * phase);
      real[i] = inL[i + 8] * win;
      imag[i] = inR[i + 8] * win;
    }
    for (let i = analyzeLen; i < fftSize; i++) {
      real[i] = 0.0;
      imag[i] = 0.0;
    }

    const shift = this.maxFftBits - fftBits;
    const bitRev = this.fftBitRev;
    for (let i = 0; i < fftSize; i++) {
      const j = bitRev[i] >>> shift;
      if (j > i) {
        const tmpR = real[i];
        const tmpI = imag[i];
        real[i] = real[j];
        imag[i] = imag[j];
        real[j] = tmpR;
        imag[j] = tmpI;
      }
    }

    const cosTbl = this.fftCos;
    const sinTbl = this.fftSin;
    const maxFft = this.maxFftSize;

    for (let len = 2; len <= fftSize; len <<= 1) {
      const halfLen = len >> 1;
      const tableStep = maxFft / len;

      for (let i = 0; i < fftSize; i += len) {
        let k = 0;
        for (let j = 0; j < halfLen; j++) {
          const idxEven = i + j;
          const idxOdd = idxEven + halfLen;

          const wR = cosTbl[k];
          const wI = sinTbl[k];
          k += tableStep;

          const oR = real[idxOdd];
          const oI = imag[idxOdd];

          const tR = wR * oR - wI * oI;
          const tI = wR * oI + wI * oR;

          real[idxOdd] = real[idxEven] - tR;
          imag[idxOdd] = imag[idxEven] - tI;
          real[idxEven] += tR;
          imag[idxEven] += tI;
        }
      }
    }

    const halfN = fftSize >> 1;
    const binPower = this.fftBinPower;
    const normFactor = 1.0 / (analyzeLen * analyzeLen * 0.1764);
    let totalSpectralEnergy = 1e-15;
    let peakBinPower = 1e-15;

    for (let k = 1; k < halfN; k++) {
      const nk = fftSize - k;
      const pPos = real[k] * real[k] + imag[k] * imag[k];
      const pNeg = real[nk] * real[nk] + imag[nk] * imag[nk];
      const p = (pPos + pNeg) * normFactor;
      binPower[k] = p;
      totalSpectralEnergy += p;
      if (p > peakBinPower) peakBinPower = p;
    }

    if (peakBinPower < 1e-9 && totalSpectralEnergy < 1e-8) {
      this.lastDetectedMaxFreqHz = 0;
      return this.minSampleRate;
    }

    const peakMask = peakBinPower * 6.3e-6;
    const energyMask = totalSpectralEnergy * 3.2e-6;
    const absFloor = 1e-7;
    let threshold = peakMask > energyMask ? peakMask : energyMask;
    if (absFloor > threshold) threshold = absFloor;

    let highestActiveBin = 1;
    for (let k = halfN - 1; k >= 2; k--) {
      const pairMean = 0.5 * (binPower[k] + binPower[k - 1]);
      if (pairMean > threshold || binPower[k] > threshold * 2.5) {
        highestActiveBin = k;
        break;
      }
    }

    const maxFreqHz = ((highestActiveBin + 0.5) * this.baseSampleRate) / fftSize;
    this.lastDetectedMaxFreqHz = maxFreqHz;

    const requiredRate = maxFreqHz * this.nyquistHeadroom;
    if (requiredRate >= this.baseSampleRate * 0.96) {
      return this.baseSampleRate;
    }

    return Math.max(this.minSampleRate, Math.min(this.baseSampleRate, requiredRate));
  }

  _updateFilterCoefficients(cutoffHz) {
    const clampedHz = Math.max(100.0, Math.min(this.baseSampleRate * 0.488, cutoffHz));
    if (Math.abs(clampedHz - this.lastComputedCutoffHz) < 0.25) return;
    this.lastComputedCutoffHz = clampedHz;

    const omega = (2.0 * Math.PI * clampedHz) / this.baseSampleRate;
    const sinW = Math.sin(omega);
    const cosW = Math.cos(omega);
    const b1 = 1.0 - cosW;
    const b0 = 0.5 * b1;

    const alpha1 = sinW / (2.0 * BUTTERWORTH6_Q1);
    const invA0_1 = 1.0 / (1.0 + alpha1);
    this.b0_1 = b0 * invA0_1;
    this.b1_1 = b1 * invA0_1;
    this.b2_1 = b0 * invA0_1;
    this.a1_1 = (-2.0 * cosW) * invA0_1;
    this.a2_1 = (1.0 - alpha1) * invA0_1;

    const alpha2 = sinW / (2.0 * BUTTERWORTH6_Q2);
    const invA0_2 = 1.0 / (1.0 + alpha2);
    this.b0_2 = b0 * invA0_2;
    this.b1_2 = b1 * invA0_2;
    this.b2_2 = b0 * invA0_2;
    this.a1_2 = (-2.0 * cosW) * invA0_2;
    this.a2_2 = (1.0 - alpha2) * invA0_2;

    const alpha3 = sinW / (2.0 * BUTTERWORTH6_Q3);
    const invA0_3 = 1.0 / (1.0 + alpha3);
    this.b0_3 = b0 * invA0_3;
    this.b1_3 = b1 * invA0_3;
    this.b2_3 = b0 * invA0_3;
    this.a1_3 = (-2.0 * cosW) * invA0_3;
    this.a2_3 = (1.0 - alpha3) * invA0_3;
  }

  detectDynamicFrameSize(srcL, srcR, startOffset, totalSamples, isStereo) {
    const remaining = totalSamples - startOffset;
    if (remaining <= this.minFrameSize) return remaining;

    const maxScan = Math.min(remaining, this.maxFrameSize);
    if (this.frameMode === 'fixed') {
      return Math.min(remaining, this.fixedFrameSize);
    }

    const blockStep = 64;
    let cutIndex = maxScan;

    if (this.isFirstFrame) {
      let initEnergy = 0.0;
      for (let i = 0; i < blockStep; i++) {
        const idx = startOffset + i;
        const s = isStereo ? 0.5 * (srcL[idx] + srcR[idx]) : srcL[idx];
        initEnergy += s * s;
      }
      this.runningFrameEnergy = Math.max(1e-8, initEnergy / blockStep);
    }

    for (let offset = this.minFrameSize; offset + blockStep <= maxScan; offset += blockStep) {
      let blockEnergy = 0.0;
      for (let i = 0; i < blockStep; i++) {
        const idx = startOffset + offset + i;
        const s = isStereo ? 0.5 * (srcL[idx] + srcR[idx]) : srcL[idx];
        blockEnergy += s * s;
      }
      const meanEnergy = blockEnergy / blockStep;

      if (meanEnergy > this.runningFrameEnergy * 3.2 && meanEnergy > 0.0005) {
        const searchEnd = Math.min(maxScan - 1, offset + 64);
        let prev = isStereo
          ? 0.5 * (srcL[startOffset + offset] + srcR[startOffset + offset])
          : srcL[startOffset + offset];

        for (let z = offset + 1; z <= searchEnd; z++) {
          const curr = isStereo
            ? 0.5 * (srcL[startOffset + z] + srcR[startOffset + z])
            : srcL[startOffset + z];
          if ((prev <= 0.0 && curr > 0.0) || (prev >= 0.0 && curr < 0.0)) {
            cutIndex = z;
            break;
          }
          prev = curr;
        }
        if (cutIndex === maxScan) cutIndex = offset;
        break;
      }

      this.runningFrameEnergy = 0.85 * this.runningFrameEnergy + 0.15 * meanEnergy;
    }

    return cutIndex;
  }

  encodeFrame(srcL, srcR, srcOffset, frameLen, srcStereo, dstView, dstByteOffset, maxAvailableOverlap = 0) {
    const maxAvail = maxAvailableOverlap < 0 ? 0 : (maxAvailableOverlap > 255 ? 255 : (maxAvailableOverlap | 0));
    const initialOverlap = Math.min(this.overlapSamples, maxAvail);
    const initialLen = frameLen + initialOverlap;

    let midEnergy = 1e-12;
    let sideEnergy = 0.0;
    let peakAbs = 0.0;
    let sumSqTotal = 0.0;
    let minDeltaAbs = Infinity;
    let prevMid = 0.0;

    for (let i = 0; i < initialLen; i++) {
      const rawL = srcL[srcOffset + i];
      const rawR = srcStereo ? srcR[srcOffset + i] : rawL;
      const l = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
      const r = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
      const mid = 0.5 * (l + r);
      const side = 0.5 * (l - r);

      this.inL[i + 8] = l;
      this.inR[i + 8] = r;

      const absL = l < 0 ? -l : l;
      const absR = r < 0 ? -r : r;
      if (absL > peakAbs) peakAbs = absL;
      if (absR > peakAbs) peakAbs = absR;

      if (i > 0) {
        const d = mid > prevMid ? (mid - prevMid) : (prevMid - mid);
        if (d > 1e-9 && d < minDeltaAbs) minDeltaAbs = d;
      }
      prevMid = mid;

      midEnergy += mid * mid;
      sideEnergy += side * side;
      sumSqTotal += 0.5 * (l * l + r * r);
    }

    const rmsLevel = Math.sqrt(sumSqTotal / Math.max(1, initialLen));
    let frameFormatId = this._selectAutoFrameFormat(peakAbs, rmsLevel, minDeltaAbs === Infinity ? 0 : minDeltaAbs);
    let stepBytes = FORMAT_META_BY_ID[frameFormatId].bytesPerSample;

    const rawTargetRate = this.analyzeTargetSampleRateFFT(initialLen);

    if (this.isFirstFrame || rawTargetRate >= this.currentSampleRate) {
      this.currentSampleRate = rawTargetRate;
    } else {
      const frameDurationMs = (frameLen / this.baseSampleRate) * 1000.0;
      const releaseAlpha = Math.exp(-frameDurationMs / this.releaseTimeMs);
      this.currentSampleRate = rawTargetRate + releaseAlpha * (this.currentSampleRate - rawTargetRate);
    }

    let activeSampleRate = Math.round(
      Math.max(this.minSampleRate, Math.min(this.baseSampleRate, this.currentSampleRate))
    );
    if (activeSampleRate >= this.baseSampleRate * 0.975) {
      activeSampleRate = this.baseSampleRate;
    }

    const normalizedSideRatio = sideEnergy / (midEnergy + sideEnergy);
    const decideStereoVariant = () => {
      if (this.stereoMode === 'joint') return CH_JOINT_MS;
      if (this.stereoMode === 'lr') return CH_STEREO_LR;
      const msAsymmetry = Math.abs(midEnergy - sideEnergy) / (midEnergy + sideEnergy);
      return msAsymmetry >= 0.15 ? CH_JOINT_MS : CH_STEREO_LR;
    };

    if (!srcStereo) {
      this.activeChannelMode = CH_MONO;
      this.stereoHoldFrames = 0;
    } else if (this.isFirstFrame) {
      if (normalizedSideRatio >= this.stereoThreshold) {
        this.activeChannelMode = decideStereoVariant();
        this.stereoHoldFrames = 3;
      } else {
        this.activeChannelMode = CH_MONO;
        this.stereoHoldFrames = 0;
      }
    } else if (normalizedSideRatio >= this.stereoThreshold) {
      this.activeChannelMode = decideStereoVariant();
      this.stereoHoldFrames = 3;
    } else if (this.activeChannelMode !== CH_MONO) {
      if (this.stereoHoldFrames > 0) {
        this.stereoHoldFrames--;
        this.activeChannelMode = decideStereoVariant();
      } else if (normalizedSideRatio < this.stereoThreshold * 0.65) {
        this.activeChannelMode = CH_MONO;
      } else {
        this.activeChannelMode = decideStereoVariant();
      }
    }
    let channelMode = this.activeChannelMode;

    const calcOverlapForRate = (rate) => {
      if (this.overlapSamples <= 0) return 0;
      const minBase = Math.ceil(8.0 * (this.baseSampleRate / rate));
      return Math.min(maxAvail, Math.min(255, Math.max(this.overlapSamples, minBase)));
    };

    let actualOverlap = calcOverlapForRate(activeSampleRate);
    let encodeLen = frameLen + actualOverlap;

    const fillPendingInput = (fromIdx, toIdx) => {
      for (let i = fromIdx; i < toIdx; i++) {
        const rawL = srcL[srcOffset + i];
        const rawR = srcStereo ? srcR[srcOffset + i] : rawL;
        this.inL[i + 8] = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
        this.inR[i + 8] = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
      }
    };

    fillPendingInput(initialLen, encodeLen);

    if (this.maxBitrate > 0) {
      this._enforceMaxBitrate(encodeLen, frameLen, activeSampleRate, channelMode, frameFormatId);
      activeSampleRate = this._cappedRate;
      channelMode = this._cappedChannelMode;
      frameFormatId = this._cappedFormatId;

      const updatedOverlap = calcOverlapForRate(activeSampleRate);
      if (updatedOverlap > actualOverlap) {
        fillPendingInput(encodeLen, frameLen + updatedOverlap);
        actualOverlap = updatedOverlap;
        encodeLen = frameLen + actualOverlap;
        this._enforceMaxBitrate(encodeLen, frameLen, activeSampleRate, channelMode, frameFormatId);
        activeSampleRate = this._cappedRate;
        channelMode = this._cappedChannelMode;
        frameFormatId = this._cappedFormatId;
      }

      stepBytes = FORMAT_META_BY_ID[frameFormatId].bytesPerSample;
      if (activeSampleRate < this.currentSampleRate) {
        this.currentSampleRate = activeSampleRate;
      }
      if (this.autoBitDepth && frameFormatId < this.activeFrameFormatId) {
        this.activeFrameFormatId = frameFormatId;
        this.bitDepthHoldFrames = 0;
      }
    }

    const isStereoOut = channelMode !== CH_MONO;
    const needsFiltering = activeSampleRate < this.baseSampleRate;
    const targetCutoffHz = needsFiltering ? 0.47 * activeSampleRate : 0.488 * this.baseSampleRate;

    let endZ1_L1 = 0, endZ2_L1 = 0, endZ1_L2 = 0, endZ2_L2 = 0, endZ1_L3 = 0, endZ2_L3 = 0;
    let endZ1_R1 = 0, endZ2_R1 = 0, endZ1_R2 = 0, endZ2_R2 = 0, endZ1_R3 = 0, endZ2_R3 = 0;

    if (needsFiltering || this.wasFiltered) {
      if (!this.wasFiltered) {
        this.activeCutoffHz = targetCutoffHz;
        this._updateFilterCoefficients(this.activeCutoffHz);
        this.z1_L1 = 0; this.z2_L1 = 0;
        this.z1_L2 = 0; this.z2_L2 = 0;
        this.z1_L3 = 0; this.z2_L3 = 0;
        this.z1_R1 = 0; this.z2_R1 = 0;
        this.z1_R2 = 0; this.z2_R2 = 0;
        this.z1_R3 = 0; this.z2_R3 = 0;

        const runWarmupSample = (xL, xR) => {
          const y1L = this.b0_1 * xL + this.z1_L1;
          this.z1_L1 = this.b1_1 * xL - this.a1_1 * y1L + this.z2_L1;
          this.z2_L1 = this.b2_1 * xL - this.a2_1 * y1L;
          const y2L = this.b0_2 * y1L + this.z1_L2;
          this.z1_L2 = this.b1_2 * y1L - this.a1_2 * y2L + this.z2_L2;
          this.z2_L2 = this.b2_2 * y1L - this.a2_2 * y2L;
          const y3L = this.b0_3 * y2L + this.z1_L3;
          this.z1_L3 = this.b1_3 * y2L - this.a1_3 * y3L + this.z2_L3;
          this.z2_L3 = this.b2_3 * y2L - this.a2_3 * y3L;

          const y1R = this.b0_1 * xR + this.z1_R1;
          this.z1_R1 = this.b1_1 * xR - this.a1_1 * y1R + this.z2_R1;
          this.z2_R1 = this.b2_1 * xR - this.a2_1 * y1R;
          const y2R = this.b0_2 * y1R + this.z1_R2;
          this.z1_R2 = this.b1_2 * y1R - this.a1_2 * y2R + this.z2_R2;
          this.z2_R2 = this.b2_2 * y1R - this.a2_2 * y2R;
          const y3R = this.b0_3 * y2R + this.z1_R3;
          this.z1_R3 = this.b1_3 * y2R - this.a1_3 * y3R + this.z2_R3;
          this.z2_R3 = this.b2_3 * y2R - this.a2_3 * y3R;
        };

        const preStart = Math.max(0, srcOffset - 48);
        if (preStart < srcOffset) {
          for (let p = preStart; p < srcOffset; p++) {
            const pL = srcL[p];
            const pR = srcStereo ? srcR[p] : pL;
            runWarmupSample(pL, pR);
          }
        } else {
          const mirrorSpan = Math.min(32, encodeLen) - 1;
          for (let w = mirrorSpan; w >= 0; w--) {
            runWarmupSample(this.inL[w + 8], this.inR[w + 8]);
          }
        }
      }

      const glideLen = Math.min(actualOverlap > 0 ? actualOverlap : 64, encodeLen);
      const startCutoff = this.activeCutoffHz;
      const deltaCutoff = targetCutoffHz - startCutoff;

      let z1_L1 = this.z1_L1, z2_L1 = this.z2_L1;
      let z1_L2 = this.z1_L2, z2_L2 = this.z2_L2;
      let z1_L3 = this.z1_L3, z2_L3 = this.z2_L3;
      let z1_R1 = this.z1_R1, z2_R1 = this.z2_R1;
      let z1_R2 = this.z1_R2, z2_R2 = this.z2_R2;
      let z1_R3 = this.z1_R3, z2_R3 = this.z2_R3;

      for (let i = 0; i < encodeLen; i++) {
        if ((i & 7) === 0) {
          if (i < glideLen && Math.abs(deltaCutoff) > 0.5) {
            const t = i / glideLen;
            const smoothT = 0.5 * (1.0 - Math.cos(Math.PI * t));
            this._updateFilterCoefficients(startCutoff + deltaCutoff * smoothT);
          } else {
            this._updateFilterCoefficients(targetCutoffHz);
          }
        }

        const idx = i + 8;
        const rawInL = this.inL[idx];
        const rawInR = this.inR[idx];

        const y1L = this.b0_1 * rawInL + z1_L1;
        z1_L1 = this.b1_1 * rawInL - this.a1_1 * y1L + z2_L1;
        z2_L1 = this.b2_1 * rawInL - this.a2_1 * y1L;

        const y2L = this.b0_2 * y1L + z1_L2;
        z1_L2 = this.b1_2 * y1L - this.a1_2 * y2L + z2_L2;
        z2_L2 = this.b2_2 * y1L - this.a2_2 * y2L;

        const y3L = this.b0_3 * y2L + z1_L3;
        z1_L3 = this.b1_3 * y2L - this.a1_3 * y3L + z2_L3;
        z2_L3 = this.b2_3 * y2L - this.a2_3 * y3L;

        const y1R = this.b0_1 * rawInR + z1_R1;
        z1_R1 = this.b1_1 * rawInR - this.a1_1 * y1R + z2_R1;
        z2_R1 = this.b2_1 * rawInR - this.a2_1 * y1R;

        const y2R = this.b0_2 * y1R + z1_R2;
        z1_R2 = this.b1_2 * y1R - this.a1_2 * y2R + z2_R2;
        z2_R2 = this.b2_2 * y1R - this.a2_2 * y2R;

        const y3R = this.b0_3 * y2R + z1_R3;
        z1_R3 = this.b1_3 * y2R - this.a1_3 * y3R + z2_R3;
        z2_R3 = this.b2_3 * y2R - this.a2_3 * y3R;

        if (!isStereoOut) {
          const m = 0.5 * (y3L + y3R);
          this.filtL[idx] = m;
          this.filtR[idx] = m;
        } else {
          this.filtL[idx] = y3L;
          this.filtR[idx] = y3R;
        }

        if (i === frameLen - 1) {
          this.z1_L1 = z1_L1; this.z2_L1 = z2_L1;
          this.z1_L2 = z1_L2; this.z2_L2 = z2_L2;
          this.z1_L3 = z1_L3; this.z2_L3 = z2_L3;
          this.z1_R1 = z1_R1; this.z2_R1 = z2_R1;
          this.z1_R2 = z1_R2; this.z2_R2 = z2_R2;
          this.z1_R3 = z1_R3; this.z2_R3 = z2_R3;
        }
      }

      endZ1_L1 = z1_L1; endZ2_L1 = z2_L1;
      endZ1_L2 = z1_L2; endZ2_L2 = z2_L2;
      endZ1_L3 = z1_L3; endZ2_L3 = z2_L3;
      endZ1_R1 = z1_R1; endZ2_R1 = z2_R1;
      endZ1_R2 = z1_R2; endZ2_R2 = z2_R2;
      endZ1_R3 = z1_R3; endZ2_R3 = z2_R3;

      this.activeCutoffHz = targetCutoffHz;
      this.wasFiltered = needsFiltering;
      if (!needsFiltering) {
        this.z1_L1 = 0; this.z2_L1 = 0;
        this.z1_L2 = 0; this.z2_L2 = 0;
        this.z1_L3 = 0; this.z2_L3 = 0;
        this.z1_R1 = 0; this.z2_R1 = 0;
        this.z1_R2 = 0; this.z2_R2 = 0;
        this.z1_R3 = 0; this.z2_R3 = 0;
      }
    } else {
      for (let i = 0; i < encodeLen; i++) {
        const idx = i + 8;
        if (!isStereoOut) {
          const m = 0.5 * (this.inL[idx] + this.inR[idx]);
          this.filtL[idx] = m;
          this.filtR[idx] = m;
        } else {
          this.filtL[idx] = this.inL[idx];
          this.filtR[idx] = this.inR[idx];
        }
      }
    }

    const nextHistL0 = this.filtL[frameLen],     nextHistR0 = this.filtR[frameLen];
    const nextHistL1 = this.filtL[frameLen + 1], nextHistR1 = this.filtR[frameLen + 1];
    const nextHistL2 = this.filtL[frameLen + 2], nextHistR2 = this.filtR[frameLen + 2];
    const nextHistL3 = this.filtL[frameLen + 3], nextHistR3 = this.filtR[frameLen + 3];
    const nextHistL4 = this.filtL[frameLen + 4], nextHistR4 = this.filtR[frameLen + 4];
    const nextHistL5 = this.filtL[frameLen + 5], nextHistR5 = this.filtR[frameLen + 5];
    const nextHistL6 = this.filtL[frameLen + 6], nextHistR6 = this.filtR[frameLen + 6];
    const nextHistL7 = this.filtL[frameLen + 7], nextHistR7 = this.filtR[frameLen + 7];

    const lastIdx = encodeLen + 7;
    if (this.hasEncHist && frameLen >= 8) {
      for (let g = 0; g < 8; g++) {
        const hL = this.encHistL[g];
        const hR = this.encHistR[g];
        if (!isStereoOut) {
          const m = 0.5 * (hL + hR);
          this.filtL[g] = m;
          this.filtR[g] = m;
        } else {
          this.filtL[g] = hL;
          this.filtR[g] = hR;
        }
      }
    } else {
      const firstL = this.filtL[8];
      const firstR = this.filtR[8];
      for (let g = 1; g <= 8; g++) {
        const mirrorLeftIdx = Math.min(lastIdx, 8 + g);
        this.filtL[8 - g] = 2.0 * firstL - this.filtL[mirrorLeftIdx];
        this.filtR[8 - g] = 2.0 * firstR - this.filtR[mirrorLeftIdx];
      }
    }

    const lastL = this.filtL[lastIdx];
    const lastR = this.filtR[lastIdx];
    for (let g = 1; g <= 8; g++) {
      const lookIdx = srcOffset + encodeLen - 1 + g;
      if (lookIdx < srcL.length) {
        let l = srcL[lookIdx];
        let r = srcStereo ? srcR[lookIdx] : l;
        if (needsFiltering) {
          const y1L = this.b0_1 * l + endZ1_L1;
          endZ1_L1 = this.b1_1 * l - this.a1_1 * y1L + endZ2_L1;
          endZ2_L1 = this.b2_1 * l - this.a2_1 * y1L;
          const y2L = this.b0_2 * y1L + endZ1_L2;
          endZ1_L2 = this.b1_2 * y1L - this.a1_2 * y2L + endZ2_L2;
          endZ2_L2 = this.b2_2 * y1L - this.a2_2 * y2L;
          l = this.b0_3 * y2L + endZ1_L3;
          endZ1_L3 = this.b1_3 * y2L - this.a1_3 * l + endZ2_L3;
          endZ2_L3 = this.b2_3 * y2L - this.a2_3 * l;

          const y1R = this.b0_1 * r + endZ1_R1;
          endZ1_R1 = this.b1_1 * r - this.a1_1 * y1R + endZ2_R1;
          endZ2_R1 = this.b2_1 * r - this.a2_1 * y1R;
          const y2R = this.b0_2 * y1R + endZ1_R2;
          endZ1_R2 = this.b1_2 * y1R - this.a1_2 * y2R + endZ2_R2;
          endZ2_R2 = this.b2_2 * y1R - this.a2_2 * y2R;
          r = this.b0_3 * y2R + endZ1_R3;
          endZ1_R3 = this.b1_3 * y2R - this.a1_3 * r + endZ2_R3;
          endZ2_R3 = this.b2_3 * y2R - this.a2_3 * r;
        }
        if (!isStereoOut) {
          const m = 0.5 * (l + r);
          this.filtL[lastIdx + g] = m;
          this.filtR[lastIdx + g] = m;
        } else {
          this.filtL[lastIdx + g] = l;
          this.filtR[lastIdx + g] = r;
        }
      } else {
        const mirrorRightIdx = Math.max(8, lastIdx - g);
        this.filtL[lastIdx + g] = 2.0 * lastL - this.filtL[mirrorRightIdx];
        this.filtR[lastIdx + g] = 2.0 * lastR - this.filtR[mirrorRightIdx];
      }
    }

    if (channelMode === CH_JOINT_MS) {
      const totalSpan = encodeLen + 16;
      for (let i = 0; i < totalSpan; i++) {
        const l = this.filtL[i];
        const r = this.filtR[i];
        this.filtL[i] = 0.5 * (l + r);
        this.filtR[i] = 0.5 * (l - r);
      }
    }

    if (frameLen >= 8) {
      this.encHistL[0] = nextHistL0; this.encHistR[0] = nextHistR0;
      this.encHistL[1] = nextHistL1; this.encHistR[1] = nextHistR1;
      this.encHistL[2] = nextHistL2; this.encHistR[2] = nextHistR2;
      this.encHistL[3] = nextHistL3; this.encHistR[3] = nextHistR3;
      this.encHistL[4] = nextHistL4; this.encHistR[4] = nextHistR4;
      this.encHistL[5] = nextHistL5; this.encHistR[5] = nextHistR5;
      this.encHistL[6] = nextHistL6; this.encHistR[6] = nextHistR6;
      this.encHistL[7] = nextHistL7; this.encHistR[7] = nextHistR7;
      this.hasEncHist = true;
    }

    if (this.allowFormatSwitch && this.mdctHistoryL) {
      const N = this.mdctBlockSize;
      const avail = Math.min(N, frameLen);
      this.mdctHistoryL.copyWithin(0, avail, 2 * N);
      this.mdctHistoryR.copyWithin(0, avail, 2 * N);
      const startCopy = frameLen - avail;
      for (let i = 0; i < avail; i++) {
        const rawL = srcL[srcOffset + startCopy + i];
        const rawR = srcStereo ? srcR[srcOffset + startCopy + i] : rawL;
        this.mdctHistoryL[2 * N - avail + i] = (rawL === rawL && rawL !== Infinity && rawL !== -Infinity) ? rawL : 0.0;
        this.mdctHistoryR[2 * N - avail + i] = (rawR === rawR && rawR !== Infinity && rawR !== -Infinity) ? rawR : 0.0;
      }
    }

    const isNativeRate = activeSampleRate === this.baseSampleRate;
    const stepRatio = this.baseSampleRate / activeSampleRate;
    const outSampleCount = isNativeRate
      ? encodeLen
      : Math.max(1, Math.round(encodeLen / stepRatio));

    const decStepRatio = activeSampleRate / this.baseSampleRate;
    const baseDecodedCount = isNativeRate
      ? outSampleCount
      : Math.max(1, Math.round(outSampleCount / decStepRatio));
    const missingSamples = encodeLen - baseDecodedCount;

    const emitExplicitFmt = this.autoBitDepth || this.allowFormatSwitch;
    const packedByte4 = (((emitExplicitFmt ? frameFormatId : 0) & 0x0F) << 4) | (channelMode & 0x0F);
    const rateBytes = this.is24BitRate ? 3 : 2;

    let ptr = dstByteOffset;
    dstView.setUint16(ptr, FRAME_SYNC, true);
    writeSampleRate(dstView, ptr + 2, activeSampleRate, this.is24BitRate);
    dstView.setUint8(ptr + 2 + rateBytes, packedByte4);
    dstView.setUint32(ptr + 3 + rateBytes, outSampleCount, true);
    dstView.setInt16(ptr + 7 + rateBytes, missingSamples, true);
    dstView.setUint8(ptr + 9 + rateBytes, actualOverlap);
    dstView.setUint16(ptr + 10 + rateBytes, 0, true);
    ptr += this.frameHeaderSize;

    const filtL = this.filtL;
    const filtR = this.filtR;
    const isAdpcmFrame = frameFormatId === FORMAT_ADPCM4 || frameFormatId === FORMAT_ADPCM3;

    if (isAdpcmFrame) {
      if (isNativeRate) {
        for (let n = 0; n < outSampleCount; n++) {
          this.inL[n] = filtL[n + 8];
          if (isStereoOut) this.inR[n] = filtR[n + 8];
        }
      } else {
        const maxPos = encodeLen - 0.50001;
        const sampleScale = encodeLen / outSampleCount;
        const sincTable = this.sincTable;

        for (let n = 0; n < outSampleCount; n++) {
          const rawPos = (n + 0.5) * sampleScale - 0.5;
          const srcPos = rawPos < -0.5 ? -0.5 : rawPos > maxPos ? maxPos : rawPos;
          const i0 = Math.floor(srcPos);
          const mu = srcPos - i0;
          const phaseIdx = ((mu * 1024.0) | 0) & 1023;
          const tOff = phaseIdx << 4;
          const base = i0 + 1;

          this.inL[n] =
            filtL[base]      * sincTable[tOff]      +
            filtL[base + 1]  * sincTable[tOff + 1]  +
            filtL[base + 2]  * sincTable[tOff + 2]  +
            filtL[base + 3]  * sincTable[tOff + 3]  +
            filtL[base + 4]  * sincTable[tOff + 4]  +
            filtL[base + 5]  * sincTable[tOff + 5]  +
            filtL[base + 6]  * sincTable[tOff + 6]  +
            filtL[base + 7]  * sincTable[tOff + 7]  +
            filtL[base + 8]  * sincTable[tOff + 8]  +
            filtL[base + 9]  * sincTable[tOff + 9]  +
            filtL[base + 10] * sincTable[tOff + 10] +
            filtL[base + 11] * sincTable[tOff + 11] +
            filtL[base + 12] * sincTable[tOff + 12] +
            filtL[base + 13] * sincTable[tOff + 13] +
            filtL[base + 14] * sincTable[tOff + 14] +
            filtL[base + 15] * sincTable[tOff + 15];

          if (isStereoOut) {
            this.inR[n] =
              filtR[base]      * sincTable[tOff]      +
              filtR[base + 1]  * sincTable[tOff + 1]  +
              filtR[base + 2]  * sincTable[tOff + 2]  +
              filtR[base + 3]  * sincTable[tOff + 3]  +
              filtR[base + 4]  * sincTable[tOff + 4]  +
              filtR[base + 5]  * sincTable[tOff + 5]  +
              filtR[base + 6]  * sincTable[tOff + 6]  +
              filtR[base + 7]  * sincTable[tOff + 7]  +
              filtR[base + 8]  * sincTable[tOff + 8]  +
              filtR[base + 9]  * sincTable[tOff + 9]  +
              filtR[base + 10] * sincTable[tOff + 10] +
              filtR[base + 11] * sincTable[tOff + 11] +
              filtR[base + 12] * sincTable[tOff + 12] +
              filtR[base + 13] * sincTable[tOff + 13] +
              filtR[base + 14] * sincTable[tOff + 14] +
              filtR[base + 15] * sincTable[tOff + 15];
          }
        }
      }

      const dstU8 = new Uint8Array(dstView.buffer, dstView.byteOffset);
      ptr = this._encodeAdpcmBlock(
        dstView,
        dstU8,
        ptr,
        this.inL,
        this.inR,
        outSampleCount,
        isStereoOut,
        frameFormatId === FORMAT_ADPCM3
      );
    } else if (isNativeRate) {
      for (let n = 0; n < outSampleCount; n++) {
        const idx = n + 8;
        this._writeSample(dstView, ptr, filtL[idx], frameFormatId);
        ptr += stepBytes;

        if (isStereoOut) {
          this._writeSample(dstView, ptr, filtR[idx], frameFormatId);
          ptr += stepBytes;
        }
      }
    } else {
      const maxPos = encodeLen - 0.50001;
      const sampleScale = encodeLen / outSampleCount;
      const sincTable = this.sincTable;

      for (let n = 0; n < outSampleCount; n++) {
        const rawPos = (n + 0.5) * sampleScale - 0.5;
        const srcPos = rawPos < -0.5 ? -0.5 : rawPos > maxPos ? maxPos : rawPos;
        const i0 = Math.floor(srcPos);
        const mu = srcPos - i0;
        const phaseIdx = ((mu * 1024.0) | 0) & 1023;
        const tOff = phaseIdx << 4;
        const base = i0 + 1;

        const sampleL =
          filtL[base]      * sincTable[tOff]      +
          filtL[base + 1]  * sincTable[tOff + 1]  +
          filtL[base + 2]  * sincTable[tOff + 2]  +
          filtL[base + 3]  * sincTable[tOff + 3]  +
          filtL[base + 4]  * sincTable[tOff + 4]  +
          filtL[base + 5]  * sincTable[tOff + 5]  +
          filtL[base + 6]  * sincTable[tOff + 6]  +
          filtL[base + 7]  * sincTable[tOff + 7]  +
          filtL[base + 8]  * sincTable[tOff + 8]  +
          filtL[base + 9]  * sincTable[tOff + 9]  +
          filtL[base + 10] * sincTable[tOff + 10] +
          filtL[base + 11] * sincTable[tOff + 11] +
          filtL[base + 12] * sincTable[tOff + 12] +
          filtL[base + 13] * sincTable[tOff + 13] +
          filtL[base + 14] * sincTable[tOff + 14] +
          filtL[base + 15] * sincTable[tOff + 15];

        this._writeSample(dstView, ptr, sampleL, frameFormatId);
        ptr += stepBytes;

        if (isStereoOut) {
          const sampleR =
            filtR[base]      * sincTable[tOff]      +
            filtR[base + 1]  * sincTable[tOff + 1]  +
            filtR[base + 2]  * sincTable[tOff + 2]  +
            filtR[base + 3]  * sincTable[tOff + 3]  +
            filtR[base + 4]  * sincTable[tOff + 4]  +
            filtR[base + 5]  * sincTable[tOff + 5]  +
            filtR[base + 6]  * sincTable[tOff + 6]  +
            filtR[base + 7]  * sincTable[tOff + 7]  +
            filtR[base + 8]  * sincTable[tOff + 8]  +
            filtR[base + 9]  * sincTable[tOff + 9]  +
            filtR[base + 10] * sincTable[tOff + 10] +
            filtR[base + 11] * sincTable[tOff + 11] +
            filtR[base + 12] * sincTable[tOff + 12] +
            filtR[base + 13] * sincTable[tOff + 13] +
            filtR[base + 14] * sincTable[tOff + 14] +
            filtR[base + 15] * sincTable[tOff + 15];

          this._writeSample(dstView, ptr, sampleR, frameFormatId);
          ptr += stepBytes;
        }
      }
    }

    if (this.enableFrameCRC16) {
      const u8 = new Uint8Array(dstView.buffer, dstView.byteOffset + dstByteOffset, ptr - dstByteOffset);
      dstView.setUint16(dstByteOffset + 10 + rateBytes, computeFrameCRC16(u8, u8.length, this.is24BitRate), true);
    }

    this.isFirstFrame = false;
    this.lastEncodedBytes = ptr - dstByteOffset;
    this.lastActiveSampleRate = activeSampleRate;
    this.lastChannelMode = channelMode;
    this.lastFrameFormatId = frameFormatId;
    this.lastOutSampleCount = outSampleCount;
    this.lastMissingSamples = missingSamples;
    this.lastOverlapSamples = actualOverlap;
    return this.lastEncodedBytes;
  }

  writeGlobalHeader(dstView, byteOffset, totalFrames) {
    const rateBytes = this.is24BitRate ? 3 : 2;
    const effectiveFmtId = this.allowFormatSwitch ? FORMAT_AUTO : this.formatId;
    const effectiveByte5 = this.allowFormatSwitch ? 0 : this.headerByte5;
    const byte5 = this.is24BitRate ? (RATE_24BIT_MASK | (effectiveFmtId & 0x0F)) : effectiveByte5;
    dstView.setUint32(byteOffset, DPCM_MAGIC, false);
    dstView.setUint8(byteOffset + 4, DPCM_VERSION);
    dstView.setUint8(byteOffset + 5, byte5);
    writeSampleRate(dstView, byteOffset + 6, this.baseSampleRate, this.is24BitRate);
    dstView.setUint32(byteOffset + 6 + rateBytes, totalFrames >>> 0, true);
  }

  writeInfoFrame(
    audioFrameCount,
    totalOutputSamples,
    totalStoredSamples,
    exactDurationSec,
    minHz,
    maxHz,
    timeWeightedAvgHz,
    monoFrames,
    stereoFrames,
    audioStreamBytes,
    audioCRC32,
    hasMetadata = false
  ) {
    const view = this.outView;
    const base = this.globalHeaderSize;
    const rateBytes = this.is24BitRate ? 3 : 2;

    view.setUint16(base, FRAME_SYNC, true);
    writeSampleRate(view, base + 2, 0, this.is24BitRate);
    view.setUint8(base + 2 + rateBytes, 0);
    view.setUint32(base + 3 + rateBytes, this.infoPayloadSize, true);
    view.setInt16(base + 7 + rateBytes, 0, true);
    view.setUint8(base + 9 + rateBytes, 0);
    view.setUint16(base + 10 + rateBytes, 0, true);

    const p = base + this.frameHeaderSize;
    const flags =
      (this.frameMode === 'auto' ? 1 : 0) |
      0x02 |
      (this.isFloat ? 0x04 : 0) |
      (this.autoBitDepth ? 0x08 : 0) |
      (this.stereoMode !== 'lr' ? 0x10 : 0) |
      (this.enableFrameCRC16 ? 0x20 : 0) |
      (hasMetadata ? 0x40 : 0) |
      (this.psychoacoustic && this.isMdct ? 0x80 : 0);

    view.setUint32(p, INFO_MAGIC, false);
    view.setUint16(p + 4, 1, true);
    view.setUint16(p + 6, flags, true);
    view.setUint32(p + 8, audioFrameCount, true);
    view.setUint32(p + 12, totalOutputSamples, true);
    view.setUint32(p + 16, totalStoredSamples, true);
    view.setFloat64(p + 20, exactDurationSec, true);
    writeSampleRate(view, p + 28, minHz, this.is24BitRate);
    writeSampleRate(view, p + 28 + rateBytes, maxHz, this.is24BitRate);
    writeSampleRate(view, p + 28 + rateBytes * 2, timeWeightedAvgHz, this.is24BitRate);

    const tail = p + 28 + rateBytes * 3; // offset 34 (16-bit) atau 37 (24-bit)
    view.setUint32(tail, monoFrames, true);
    view.setUint32(tail + 4, stereoFrames, true);
    view.setUint32(tail + 8, audioStreamBytes, true);
    view.setUint32(tail + 12, audioCRC32 >>> 0, true);

    for (let i = 0; i < 14; i++) {
      const code = i < this.encoderTag.length ? this.encoderTag.charCodeAt(i) & 0x7F : 0;
      view.setUint8(tail + 16 + i, code);
    }
  }

  // ==========================================================================
  // LIVE STREAMING ENCODER API
  // ==========================================================================

  createStreamHeader(metadata = null) {
    const activeMeta = metadata || this.metadata;
    const metaFrame = activeMeta ? DPCMMetadata.buildMetaFrame(activeMeta, this.enableFrameCRC16, this.is24BitRate) : new Uint8Array(0);
    const hdr = new Uint8Array(this.globalHeaderSize + metaFrame.byteLength);
    const view = new DataView(hdr.buffer);
    this.writeGlobalHeader(view, 0, LIVE_STREAM_FRAME_COUNT);
    if (metaFrame.byteLength > 0) {
      hdr.set(metaFrame, this.globalHeaderSize);
    }
    return hdr;
  }
  
  _ensureStreamChunkCapacity(requiredBytes) {
    if (requiredBytes <= this.streamChunkBuffer.byteLength) return;
    let newSize = this.streamChunkBuffer.byteLength * 2;
    while (newSize < requiredBytes) newSize *= 2;
    const nextBuf = new ArrayBuffer(newSize);
    const nextBytes = new Uint8Array(nextBuf);
    nextBytes.set(this.streamChunkBytes);
    this.streamChunkBuffer = nextBuf;
    this.streamChunkView = new DataView(nextBuf);
    this.streamChunkBytes = nextBytes;
  }

    encodeChunk(leftChannel, rightChannel = null, isLastChunk = false) {
    const incomingLen = leftChannel ? leftChannel.length : 0;

    let writeByteOffset = 0;

    // Emit Global Header and optional META frame once at the start of the stream
    if (!this.streamHeaderEmitted) {
      if (this.isMdct || this.allowFormatSwitch) this._syncMdctBitrateConfig();

      const metaFrame = this.metadata
        ? DPCMMetadata.buildMetaFrame(this.metadata, this.enableFrameCRC16, this.is24BitRate)
        : new Uint8Array(0);
      this._ensureStreamChunkCapacity(this.globalHeaderSize + metaFrame.byteLength);
      this.writeGlobalHeader(this.streamChunkView, 0, LIVE_STREAM_FRAME_COUNT);
      writeByteOffset += this.globalHeaderSize;
      if (metaFrame.byteLength > 0) {
        this.streamChunkBytes.set(metaFrame, writeByteOffset);
        writeByteOffset += metaFrame.byteLength;
      }
      this.streamHeaderEmitted = true;
    }

    // Handle pending format switch before appending new samples
    if (this._pendingFormatTransition === 'to_pcm') {
      const N = this.mdctBlockSize;
      const targetMdctRate = this._getMdctTargetSampleRate(this.streamIsStereo);
      const maxMdctFrameBytes = this.frameHeaderSize + 64 + N * 2 * 5;
      this._ensureStreamChunkCapacity(writeByteOffset + maxMdctFrameBytes);
      writeByteOffset += this.encodeMdctFrame(
        this.streamQueueL,
        this.streamQueueR,
        0,
        0,
        N,
        targetMdctRate,
        this.streamIsStereo,
        this.streamChunkView,
        writeByteOffset
      );
      for (let g = 0; g < 8; g++) {
        this.encHistL[g] = this.mdctHistoryL[2 * N - 8 + g];
        this.encHistR[g] = this.mdctHistoryR[2 * N - 8 + g];
      }
      this.hasEncHist = true;
      this._pendingFormatTransition = null;
    } else if (this._pendingFormatTransition === 'to_mdct') {
      let drainedCursor = 0;
      while (this.streamQueueLen - drainedCursor >= this.maxFrameSize) {
        const remAfter = this.streamQueueLen - (drainedCursor + this.maxFrameSize);
        const ovl = Math.min(this.overlapSamples, remAfter);
        this._ensureStreamChunkCapacity(writeByteOffset + this.maxBytesPerStereoFrame);
        writeByteOffset += this.encodeFrame(
          this.streamQueueL.subarray(0, this.streamQueueLen),
          this.streamQueueR.subarray(0, this.streamQueueLen),
          drainedCursor,
          this.maxFrameSize,
          this.streamIsStereo,
          this.streamChunkView,
          writeByteOffset,
          ovl
        );
        drainedCursor += this.maxFrameSize;
      }
      if (drainedCursor > 0) {
        const leftover = this.streamQueueLen - drainedCursor;
        if (leftover > 0) {
          this.streamQueueL.copyWithin(0, drainedCursor, this.streamQueueLen);
          this.streamQueueR.copyWithin(0, drainedCursor, this.streamQueueLen);
        }
        this.streamQueueLen = leftover;
      }
      this.mdctPrevBlockType = MDCT_BLOCK_LONG;
      this.mdctExactBaseCursor = 0.0;
      this._pendingFormatTransition = null;
    }

    if (incomingLen > 0) {
      if (this.streamQueueLen === 0) {
        this.streamIsStereo = rightChannel !== null && rightChannel.length === incomingLen;
      }

      const requiredQueueLen = this.streamQueueLen + incomingLen;
      if (requiredQueueLen > this.streamQueueCap) {
        let newCap = this.streamQueueCap * 2;
        while (newCap < requiredQueueLen) newCap *= 2;
        const nextL = new Float32Array(newCap);
        const nextR = new Float32Array(newCap);
        nextL.set(this.streamQueueL.subarray(0, this.streamQueueLen));
        nextR.set(this.streamQueueR.subarray(0, this.streamQueueLen));
        this.streamQueueL = nextL;
        this.streamQueueR = nextR;
        this.streamQueueCap = newCap;
      }

      this.streamQueueL.set(leftChannel, this.streamQueueLen);
      if (this.streamIsStereo) {
        const srcR = rightChannel && rightChannel.length === incomingLen ? rightChannel : leftChannel;
        this.streamQueueR.set(srcR, this.streamQueueLen);
      } else {
        this.streamQueueR.set(leftChannel, this.streamQueueLen);
      }
      this.streamQueueLen += incomingLen;
    }

    if (this.isMdct) {
      this._syncMdctBitrateConfig();
      const N = this.mdctBlockSize;
      const targetMdctRate = this._getMdctTargetSampleRate(this.streamIsStereo);
      const stepRatio = this.baseSampleRate / targetMdctRate;
      const maxMdctFrameBytes = this.frameHeaderSize + 64 + N * 2 * 5;
      let sampleCursor = 0;

      while (true) {
        const nextExact = this.mdctExactBaseCursor + N * stepRatio;
        const neededBaseSamples = targetMdctRate === this.baseSampleRate
          ? N
          : Math.max(1, Math.round(nextExact) - Math.round(this.mdctExactBaseCursor));

        if (this.streamQueueLen - sampleCursor < neededBaseSamples) break;
        this.mdctExactBaseCursor = nextExact;

        const nextAvailStream = Math.max(
          0,
          Math.min(neededBaseSamples, this.streamQueueLen - (sampleCursor + neededBaseSamples))
        );
        this._ensureStreamChunkCapacity(writeByteOffset + maxMdctFrameBytes);
        writeByteOffset += this.encodeMdctFrame(
          this.streamQueueL,
          this.streamQueueR,
          sampleCursor,
          neededBaseSamples,
          neededBaseSamples,
          targetMdctRate,
          this.streamIsStereo,
          this.streamChunkView,
          writeByteOffset,
          nextAvailStream,
          neededBaseSamples
        );
        sampleCursor += neededBaseSamples;
      }

      if (isLastChunk) {
        const leftover = this.streamQueueLen - sampleCursor;
        if (leftover > 0) {
          const nextExact = this.mdctExactBaseCursor + N * stepRatio;
          const neededBaseSamples = targetMdctRate === this.baseSampleRate
            ? N
            : Math.max(1, Math.round(nextExact) - Math.round(this.mdctExactBaseCursor));
          this.mdctExactBaseCursor = nextExact;

          this._ensureStreamChunkCapacity(writeByteOffset + maxMdctFrameBytes);
          writeByteOffset += this.encodeMdctFrame(
            this.streamQueueL,
            this.streamQueueR,
            sampleCursor,
            leftover,
            neededBaseSamples,
            targetMdctRate,
            this.streamIsStereo,
            this.streamChunkView,
            writeByteOffset
          );
          sampleCursor = this.streamQueueLen;
        }

        // Flush final N-sample zero block so the last audio block receives its TDAC overlap half
        this._ensureStreamChunkCapacity(writeByteOffset + maxMdctFrameBytes);
        writeByteOffset += this.encodeMdctFrame(
          this.streamQueueL,
          this.streamQueueR,
          sampleCursor,
          0,
          N,
          targetMdctRate,
          this.streamIsStereo,
          this.streamChunkView,
          writeByteOffset
        );
      }

      if (sampleCursor > 0) {
        const remainingQueue = this.streamQueueLen - sampleCursor;
        if (remainingQueue > 0) {
          this.streamQueueL.copyWithin(0, sampleCursor, this.streamQueueLen);
          this.streamQueueR.copyWithin(0, sampleCursor, this.streamQueueLen);
        }
        this.streamQueueLen = remainingQueue;
      }

      return this.streamChunkBytes.slice(0, writeByteOffset);
    }

    const minNeededToEncode = isLastChunk ? 1 : (this.maxFrameSize + this.overlapSamples);
    let sampleCursor = 0;

    while (this.streamQueueLen - sampleCursor >= minNeededToEncode) {
      const remaining = this.streamQueueLen - sampleCursor;
      const frameLen = isLastChunk && remaining <= this.minFrameSize
        ? remaining
        : this.detectDynamicFrameSize(
            this.streamQueueL,
            this.streamQueueR,
            sampleCursor,
            this.streamQueueLen,
            this.streamIsStereo
          );

      const remainingAfterCut = this.streamQueueLen - (sampleCursor + frameLen);
      if (!isLastChunk && remainingAfterCut < this.overlapSamples) {
        break;
      }

      const actualOverlap = Math.min(this.overlapSamples, remainingAfterCut);

      this._ensureStreamChunkCapacity(writeByteOffset + this.maxBytesPerStereoFrame);

      const bytesWritten = this.encodeFrame(
        this.streamQueueL.subarray(0, this.streamQueueLen),
        this.streamQueueR.subarray(0, this.streamQueueLen),
        sampleCursor,
        frameLen,
        this.streamIsStereo,
        this.streamChunkView,
        writeByteOffset,
        actualOverlap
      );

      writeByteOffset += bytesWritten;
      sampleCursor += frameLen;
    }

    if (sampleCursor > 0) {
      const leftover = this.streamQueueLen - sampleCursor;
      if (leftover > 0) {
        this.streamQueueL.copyWithin(0, sampleCursor, this.streamQueueLen);
        this.streamQueueR.copyWithin(0, sampleCursor, this.streamQueueLen);
      }
      this.streamQueueLen = leftover;
    }

    return this.streamChunkBytes.slice(0, writeByteOffset);
  }

  flushStream() {
    if (!this.isMdct && this.streamQueueLen === 0 && !this._pendingFormatTransition) {
      return new Uint8Array(0);
    }
    return this.encodeChunk(new Float32Array(0), null, true);
  }

  // ==========================================================================
  // BATCH FILE ENCODER API (With Optional ID3v2.4-Style Metadata Frame)
  // ==========================================================================

  encode(leftChannel, rightChannel = null, metadata = null) {
    this.reset();

    const activeMetadata = metadata !== null ? metadata : this.metadata;
    const metaFrame = activeMetadata
      ? DPCMMetadata.buildMetaFrame(activeMetadata, this.enableFrameCRC16, this.is24BitRate)
      : new Uint8Array(0);
    const hasMetaFrame = metaFrame.byteLength > 0;

    const totalSamples = leftChannel.length;
    const isStereo = rightChannel !== null && rightChannel.length === totalSamples;
    const srcR = isStereo ? rightChannel : leftChannel;

    const metaOffset = this.globalHeaderSize + this.infoFrameTotalSize;
    const audioStartOffset = metaOffset + metaFrame.byteLength;
    this._ensureOutCapacity(audioStartOffset + 65536);

    if (hasMetaFrame) {
      this.outBytes.set(metaFrame, metaOffset);
    }

    let writeByteOffset = audioStartOffset;
    let sampleCursor = 0;
    let audioFrameCount = 0;

    let totalStoredSamples = 0;
    let totalOutputSamples = 0;
    let exactDurationSec = 0.0;
    let minHz = Infinity;
    let maxHz = 0;
    let weightedHzSum = 0.0;
    let monoFrames = 0;
    let stereoFrames = 0;
    let crc = 0xFFFFFFFF;

    // MDCT: encode through totalSamples + N so the final N-sample TDAC overlap tail is flushed
    const N = this.mdctBlockSize;
    const targetMdctRate = this.isMdct ? this._getMdctTargetSampleRate(isStereo) : this.baseSampleRate;
    const mdctStepRatio = this.baseSampleRate / targetMdctRate;
    let mdctTailFlushed = totalSamples === 0;

    while (this.isMdct ? (sampleCursor < totalSamples || !mdctTailFlushed) : sampleCursor < totalSamples) {
      if (this.isMdct) {
        const isFlushFrame = sampleCursor >= totalSamples;
        if (isFlushFrame) mdctTailFlushed = true;

        const nextExact = this.mdctExactBaseCursor + N * mdctStepRatio;
        const baseFrameLen = targetMdctRate === this.baseSampleRate
          ? N
          : Math.max(1, Math.round(nextExact) - Math.round(this.mdctExactBaseCursor));
        this.mdctExactBaseCursor = nextExact;

        const remaining = totalSamples - sampleCursor;
        const availableBaseLen = isFlushFrame ? 0 : (remaining > baseFrameLen ? baseFrameLen : remaining);

        const maxFrameBytes = this.frameHeaderSize + 64 + N * 2 * 5;
        this._ensureOutCapacity(writeByteOffset + maxFrameBytes);

        const remAfterCurrent = Math.max(0, totalSamples - (sampleCursor + baseFrameLen));
        const nextAvailBase = remAfterCurrent > baseFrameLen ? baseFrameLen : remAfterCurrent;

        const bytesWritten = this.encodeMdctFrame(
          leftChannel,
          srcR,
          sampleCursor,
          availableBaseLen,
          baseFrameLen,
          targetMdctRate,
          isStereo,
          this.outView,
          writeByteOffset,
          nextAvailBase,
          baseFrameLen
        );

        const outBytes = this.outBytes;
        const frameEnd = writeByteOffset + bytesWritten;
        for (let b = writeByteOffset; b < frameEnd; b++) {
          crc = CRC32_TABLE[(crc ^ outBytes[b]) & 0xFF] ^ (crc >>> 8);
        }

        const rate = this.lastActiveSampleRate;
        const decOutSamples = availableBaseLen;
        const frameDur = decOutSamples / this.baseSampleRate;

        totalStoredSamples += N;
        totalOutputSamples += decOutSamples;
        exactDurationSec += frameDur;
        weightedHzSum += rate * frameDur;

        if (rate < minHz) minHz = rate;
        if (rate > maxHz) maxHz = rate;
        if (this.lastChannelMode === CH_MONO) monoFrames++;
        else stereoFrames++;

        writeByteOffset += bytesWritten;
        sampleCursor += baseFrameLen;
        audioFrameCount++;
      } else {
        const frameLen = this.detectDynamicFrameSize(
          leftChannel,
          srcR,
          sampleCursor,
          totalSamples,
          isStereo
        );

        const remainingAfterCut = totalSamples - (sampleCursor + frameLen);
        const actualOverlap = Math.min(this.overlapSamples, remainingAfterCut);

        const maxPossibleOverlap = Math.min(255, totalSamples);
        const maxSamplesPerFrame = Math.max(this.maxFrameSize, frameLen) + maxPossibleOverlap;
        const physCh = isStereo ? 2 : 1;
        const maxBps = this.autoBitDepth ? 4 : this.bytesPerSample;
        const maxFrameBytes = this.frameHeaderSize + (this.isAdpcm ? 8 : 0) + Math.ceil(maxSamplesPerFrame * physCh * maxBps);
        this._ensureOutCapacity(writeByteOffset + maxFrameBytes);

        const bytesWritten = this.encodeFrame(
          leftChannel,
          srcR,
          sampleCursor,
          frameLen,
          isStereo,
          this.outView,
          writeByteOffset,
          actualOverlap
        );

        const outBytes = this.outBytes;
        const frameEnd = writeByteOffset + bytesWritten;
        for (let b = writeByteOffset; b < frameEnd; b++) {
          crc = CRC32_TABLE[(crc ^ outBytes[b]) & 0xFF] ^ (crc >>> 8);
        }

        const rate = this.lastActiveSampleRate;
        const stored = this.lastOutSampleCount;
        const decOutSamples = frameLen;
        const frameDur = decOutSamples / this.baseSampleRate;

        totalStoredSamples += stored;
        totalOutputSamples += decOutSamples;
        exactDurationSec += frameDur;
        weightedHzSum += rate * frameDur;

        if (rate < minHz) minHz = rate;
        if (rate > maxHz) maxHz = rate;
        if (this.lastChannelMode === CH_MONO) monoFrames++;
        else stereoFrames++;

        writeByteOffset += bytesWritten;
        sampleCursor += frameLen;
        audioFrameCount++;
      }
    }

    const finalCRC32 = (crc ^ 0xFFFFFFFF) >>> 0;
    const audioStreamBytes = writeByteOffset - audioStartOffset;
    const avgHz = exactDurationSec > 0 ? Math.round(weightedHzSum / exactDurationSec) : this.baseSampleRate;

    this.writeInfoFrame(
      audioFrameCount,
      totalOutputSamples,
      totalStoredSamples,
      exactDurationSec,
      audioFrameCount > 0 ? minHz : 0,
      audioFrameCount > 0 ? maxHz : 0,
      avgHz,
      monoFrames,
      stereoFrames,
      audioStreamBytes,
      finalCRC32,
      hasMetaFrame
    );

    const totalFrames = 1 + (hasMetaFrame ? 1 : 0) + audioFrameCount;
    this.writeGlobalHeader(this.outView, 0, totalFrames);

    return this.outBytes.subarray(0, writeByteOffset);
  }
  
  encodeFromPCM(pcmData, format = {}, metadata = null) {
    if (!pcmData) {
      throw new Error('encodeFromPCM: pcmData is empty or null.');
    }

    // Normalize to Uint8Array to ensure compatibility with both ArrayBuffer and TypedArray (including those with a byteOffset)
    let bytes;
    if (pcmData instanceof Uint8Array) {
      bytes = pcmData;
    } else if (ArrayBuffer.isView(pcmData)) {
      bytes = new Uint8Array(pcmData.buffer, pcmData.byteOffset, pcmData.byteLength);
    } else if (pcmData instanceof ArrayBuffer) {
      bytes = new Uint8Array(pcmData);
    } else {
      throw new TypeError('encodeFromPCM: pcmData must be an ArrayBuffer or TypedArray.');
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Fallback to 16-bit if the encoder is in autoBitDepth mode (this.bitDepth === 0)
    const inferredFloat = pcmData instanceof Float32Array;
    const inferredBits =
      pcmData instanceof Uint8Array ? 8 :
      (pcmData instanceof Int16Array || pcmData instanceof Uint16Array) ? 16 :
      (pcmData instanceof Int32Array || pcmData instanceof Uint32Array || pcmData instanceof Float32Array) ? 32 :
      null;
    
    const isFloat = Boolean(format.float ?? (inferredBits !== null ? inferredFloat : this.isFloat));
    const fallbackBitDepth = inferredBits ?? (this.isAdpcm ? 16 : (this.bitDepth || 16));
    const bitDepth = isFloat ? 32 : (format.bitDepth || fallbackBitDepth);
    const channels = Math.max(1, (format.channels ?? 2) | 0);
    const bytesPerSample = isFloat ? 4 : (bitDepth >> 3);
    const bytesPerFrame = channels * bytesPerSample;
    const frames = Math.floor(bytes.byteLength / bytesPerFrame);

    if (frames <= 0) {
      throw new Error('encodeFromPCM: insufficient PCM bytes for a single sample frame.');
    }

    const left = new Float32Array(frames);
    const right = channels > 1 ? new Float32Array(frames) : null;

    switch (bitDepth) {
      case 8: {
        for (let i = 0; i < frames; i++) {
          const base = i * bytesPerFrame;
          left[i] = (dv.getUint8(base) - 128) * INV_128;
          if (channels > 1) {
            right[i] = (dv.getUint8(base + 1) - 128) * INV_128;
          }
        }
        break;
      }

      case 16: {
        for (let i = 0; i < frames; i++) {
          const base = i * bytesPerFrame;
          left[i] = dv.getInt16(base, true) * INV_32768;
          if (channels > 1) {
            right[i] = dv.getInt16(base + 2, true) * INV_32768;
          }
        }
        break;
      }

      case 24: {
        for (let i = 0; i < frames; i++) {
          const base = i * bytesPerFrame;
          const lVal = ((dv.getUint8(base) | (dv.getUint8(base + 1) << 8) | (dv.getUint8(base + 2) << 16)) << 8) >> 8;
          left[i] = lVal * INV_8388608;
          if (channels > 1) {
            const rOff = base + 3;
            const rVal = ((dv.getUint8(rOff) | (dv.getUint8(rOff + 1) << 8) | (dv.getUint8(rOff + 2) << 16)) << 8) >> 8;
            right[i] = rVal * INV_8388608;
          }
        }
        break;
      }

      case 32: {
        if (isFloat) {
          for (let i = 0; i < frames; i++) {
            const base = i * bytesPerFrame;
            left[i] = dv.getFloat32(base, true);
            if (channels > 1) {
              right[i] = dv.getFloat32(base + 4, true);
            }
          }
        } else {
          for (let i = 0; i < frames; i++) {
            const base = i * bytesPerFrame;
            left[i] = dv.getInt32(base, true) * INV_2147483648;
            if (channels > 1) {
              right[i] = dv.getInt32(base + 4, true) * INV_2147483648;
            }
          }
        }
        break;
      }

      default:
        throw new Error(`encodeFromPCM: unsupported PCM bitDepth (${bitDepth}).`);
    }

    // Temporarily apply format.sampleRate and/or format.maxBitrate if provided, then restore
    const prevSampleRate = this.baseSampleRate;
    const prevMaxBitrate = this.maxBitrate;
    if (format.sampleRate && format.sampleRate > 0) {
      this.baseSampleRate = format.sampleRate;
      this._syncRateGeometry();
    }
    if (format.maxBitrate !== undefined) {
      this.maxBitrate = format.maxBitrate > 0 ? Number(format.maxBitrate) : 0;
    }

    try {
      const maxOverlap = this.baseSampleRate >= 65536 ? 255 : this.overlapSamples;
      const maxRatio = Math.max(1, Math.ceil(this.baseSampleRate / Math.max(1000, this.minSampleRate)));
      const reqPlane = Math.max(
        this.maxFrameSize,
        this.isMdct ? Math.max(this.mdctBlockSize, 512) * Math.max(2, maxRatio) : 0
      ) + maxOverlap + 20;
      this._ensureScratchCapacity(reqPlane);
      
      

      return this.encode(left, right, metadata);
    } finally {
      this.baseSampleRate = prevSampleRate;
      this._syncRateGeometry();
      if (format.maxBitrate !== undefined) {
        this.maxBitrate = format.maxBitrate > 0 ? Number(format.maxBitrate) : 0;
        if (this.isMdct || this.allowFormatSwitch) this._syncMdctBitrateConfig();
      }
    }
  }
}

// ============================================================================
// 2. DPCM DECODER (With 16-Tap Kaiser-Sinc Reconstruction, Micro-Overlap Crossfade & Auto-Resync)
// ============================================================================
class DPCMDecoder {
  constructor(options = {}) {
    this.maxInputFrameSamples = options.maxInputFrameSamples || 16640;
    this.maxOverlapSamples = 4096;
    this.maxSeekFrames = options.maxSeekFrames || 131072;
    this.suppressNoise = options.suppressNoise ?? true;
    this.noiseEnvL = 0.0;
    this.noiseEnvR = 0.0;
    
    const maxOutRate = options.defaultSampleRate || 48000;
    const maxOutputSamples = Math.ceil(maxOutRate * (options.maxOutputDurationSec || 600));

    const planeLen = this.maxInputFrameSamples + 20;
    const decScratchLen = this.maxInputFrameSamples + this.maxOverlapSamples + 16;
    const tailLen = this.maxOverlapSamples;
    const seekLen = this.maxSeekFrames;

    const arenaBytes =
      (planeLen * 2 + decScratchLen * 2 + tailLen * 6 + maxOutputSamples * 2) * Float32Array.BYTES_PER_ELEMENT +
      seekLen * 2 * Uint32Array.BYTES_PER_ELEMENT;

    this.arenaBuffer = new ArrayBuffer(arenaBytes);
    let offset = 0;

    this.frameInL = new Float32Array(this.arenaBuffer, offset, planeLen);
    offset += planeLen * 4;

    this.frameInR = new Float32Array(this.arenaBuffer, offset, planeLen);
    offset += planeLen * 4;

    this.decOutL = new Float32Array(this.arenaBuffer, offset, decScratchLen);
    offset += decScratchLen * 4;

    this.decOutR = new Float32Array(this.arenaBuffer, offset, decScratchLen);
    offset += decScratchLen * 4;

    this.prevTailL = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.prevTailR = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.pcmBridgeTailL = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.pcmBridgeTailR = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.fadeInLUT = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.fadeOutLUT = new Float32Array(this.arenaBuffer, offset, tailLen);
    offset += tailLen * 4;

    this.seekByteOffsets = new Uint32Array(this.arenaBuffer, offset, seekLen);
    offset += seekLen * 4;

    this.seekStartSamples = new Uint32Array(this.arenaBuffer, offset, seekLen);
    offset += seekLen * 4;

    this.outL = new Float32Array(this.arenaBuffer, offset, maxOutputSamples);
    offset += maxOutputSamples * 4;

    this.outR = new Float32Array(this.arenaBuffer, offset, maxOutputSamples);

    this.sincTable = DPCMDecoder._getSincTable();
    this.cachedRaisedCosineLen = -1;

    this.seekTableCount = 0;
    this.totalIndexedOutputSamples = 0;
    this.indexedBaseSampleRate = 44100;

    this.seekResult = {
      frameIndex: 0,
      byteOffset: GLOBAL_HEADER_SIZE_16,
      frameStartSample: 0,
      subFrameSampleOffset: 0,
    };

    this.hasPrevTail = false;
    this.prevOverlapLen = 0;
    this.prevActiveSampleRate = 0;
    this.prevFormatId = FORMAT_AUTO;
    this.pcmBridgeTailLen = 0;
    this.histL = new Float32Array(8);
    this.histR = new Float32Array(8);
    this.mdctLastOutL = new Float32Array(8);
    this.mdctLastOutR = new Float32Array(8);
    this.hasMdctLastOut = false;

    this.headerInfo = {
      version: DPCM_VERSION,
      frameHeaderSize: FRAME_HEADER_SIZE_16,
      bitDepth: 16,
      isFloat: false,
      autoBitDepth: false,
      formatId: FORMAT_INT16,
      sampleFormat: 'int16',
      bytesPerSample: 2,
      baseSampleRate: 44100,
      is24BitRate: false,
      globalHeaderSize: GLOBAL_HEADER_SIZE_16,
      totalFrames: 0,
      isLiveStream: false,
      hasInfoFrame: false,
      hasMetadata: false,
      metaByteOffset: 0,
      metaFrameBytes: 0,
      audioStartByteOffset: GLOBAL_HEADER_SIZE_16,
      audioFrameCount: 0,
      totalOutputSamples: 0,
      exactDurationSec: 0,
    };

    // MDCT
    this._initMdctDecoderState(512);
    this.mdctNoiseCounter = 0;

    // Live Stream Incremental Reassembly State
    this.streamHeaderParsed = false;
    this.streamPendingCap = 65536;
    this.streamPendingBytes = new Uint8Array(this.streamPendingCap);
    this.streamPendingView = new DataView(this.streamPendingBytes.buffer);
    this.streamPendingLen = 0;
    this.streamFramesDecoded = 0;

    // Error Resilience & Telemetry Counters
    this.recoveredFrames = 0;
    this.skippedCorruptedBytes = 0;

    this.lastBytesConsumed = 0;
    this.lastSamplesProduced = 0;
    this.lastMissingSamples = 0;
    this.lastOverlapSamples = 0;
    this.lastActiveSampleRate = 44100;
    this.lastChannelMode = CH_STEREO_LR;
    this.lastFrameFormatId = FORMAT_INT16;

    // Reusable header inspection result struct (Zero-Allocation)
    this._hdrCheck = {
      valid: false,
      incomplete: false,
      isSystemFrame: false,
      isInfo: false,
      isMeta: false,
      headerSize: FRAME_HEADER_SIZE_16,
      totalFrameBytes: 0,
      activeSampleRate: 0,
      channelMode: 0,
      formatId: FORMAT_INT16,
      bytesPerSample: 2,
      inSampleCount: 0,
      missingSamples: 0,
      overlapSamples: 0,
    };
  }
  
  setSuppressNoise(enabled) {
    this.suppressNoise = Boolean(enabled);
  }
  
  // Call inside DPCMDecoder constructor or when initializing MDCT stream header
  _initMdctDecoderState(mdctBlockSize = 512) {
    this.mdctBlockSize = mdctBlockSize;
    this.mdctCore = new PureMDCTCore(mdctBlockSize);
    this.mdctTime2NL = new Float32Array(2 * mdctBlockSize);
    this.mdctTime2NR = new Float32Array(2 * mdctBlockSize);
    this.mdctCoeffsL = new Float32Array(mdctBlockSize);
    this.mdctCoeffsR = new Float32Array(mdctBlockSize);
    if (!this.prevTailL || this.prevTailL.length < mdctBlockSize) {
      this.prevTailL = new Float32Array(mdctBlockSize);
      this.prevTailR = new Float32Array(mdctBlockSize);
    } else {
      this.prevTailL.fill(0);
      this.prevTailR.fill(0);
    }
    this.mdctSfbL = new Uint8Array(22);
    this.mdctSfbR = new Uint8Array(22);
    this.mdctIsPan = new Uint8Array(22);
    this.mdctPrevIsPan = new Uint8Array(22);
    this.mdctPrevIsPan.fill(7);
    this.mdctHadPrevIS = false;
    this.mdctPrevBandRmsL = new Float32Array(22);
    this.mdctPrevBandRmsR = new Float32Array(22);
    this.mdctLastSampleRate = -1;
    this.mdctDelayL = new Float32Array(8);
    this.mdctDelayR = new Float32Array(8);
    this.mdctDelayCount = 0;
    this.hasPrevTail = false;
    this.prevOverlapLen = 0;
    this.hasMdctHist = false;
    this.mdctExactOutCursor = 0.0;
    this.mdctNoiseCounter = 0;
  }

  // Reconstructs N time-domain L/R samples from one decoded MDCT frame using TDAC overlap-add
  _reconstructMdctBlock(
    quantL,
    quantR,
    gainL,
    gainR,
    blockType,
    channelMode,
    outL,
    outR,
    outOffset,
    noiseLevel = 0,
    noiseSeed = 1,
    weightMode = 0,
    extInfo = null,
    isStartBand = 22
  ) {
    const N = this.mdctBlockSize;
    const core = this.mdctCore;
    const isStereo = channelMode !== CH_MONO;
    const isJointMS = channelMode === CH_JOINT_MS;
    const hasIS = isJointMS && isStartBand < 22;
    const suppressMusicalNoise = Boolean(
      this.suppressNoise && (noiseLevel > 0 || weightMode === 0 || (extInfo && extInfo.hasExtMeta))
    );

    core.dequantizeCoeffs(
      quantL, gainL, this.mdctSfbL, this.mdctCoeffsL,
      noiseLevel, noiseSeed, weightMode, blockType, suppressMusicalNoise, extInfo, 21,
      this.mdctPrevBandRmsL
    );
    core.inverse(this.mdctCoeffsL, blockType, this.mdctTime2NL);

    if (isStereo) {
      const sideMaxFillBand = hasIS ? (isStartBand - 1) : 21;
      core.dequantizeCoeffs(
        quantR, gainR, this.mdctSfbR, this.mdctCoeffsR,
        noiseLevel, (noiseSeed + 0x9E3779B9) >>> 0, weightMode, blockType, suppressMusicalNoise, extInfo,
        sideMaxFillBand,
        this.mdctPrevBandRmsR
      );

      if (isJointMS && extInfo && extInfo.stereoWidthBoost) {
        const startWidthBin = N >> 3;
        const endWidthBin = hasIS ? core.sfbStart[isStartBand] : N;
        for (let k = startWidthBin; k < endWidthBin; k++) {
          this.mdctCoeffsR[k] *= 1.14;
        }
      }

      if (hasIS) {
        const panTable = core.isPanTable;
        const canSmoothPan = this.mdctHadPrevIS && blockType !== MDCT_BLOCK_SHORT && blockType !== MDCT_BLOCK_START;
        for (let b = isStartBand; b < 22; b++) {
          const start = core.sfbStart[b];
          const end = core.sfbEnd[b];
          const curCode = this.mdctIsPan[b] & 0x0F;
          const prevCode = this.mdctPrevIsPan[b] & 0x0F;
          const qAlpha = canSmoothPan
            ? (0.68 * panTable[curCode] + 0.32 * panTable[prevCode])
            : panTable[curCode];
          for (let k = start; k < end; k++) {
            this.mdctCoeffsR[k] = qAlpha * this.mdctCoeffsL[k];
          }
        }
        this.mdctPrevIsPan.set(this.mdctIsPan);
        this.mdctHadPrevIS = true;
      } else {
        this.mdctHadPrevIS = false;
      }

      core.inverse(this.mdctCoeffsR, blockType, this.mdctTime2NR);
    } else {
      this.mdctHadPrevIS = false;
    }

    const timeL = this.mdctTime2NL;
    const timeR = this.mdctTime2NR;
    const tailL = this.prevTailL;
    const tailR = this.prevTailR;

    if (!this.hasPrevTail) {
      if (!isStereo) {
        tailL.set(timeL.subarray(N, 2 * N));
        tailR.set(tailL.subarray(0, N));
      } else if (isJointMS) {
        for (let i = 0; i < N; i++) {
          const m = timeL[N + i];
          const s = timeR[N + i];
          tailL[i] = m + s;
          tailR[i] = m - s;
        }
      } else {
        tailL.set(timeL.subarray(N, 2 * N));
        tailR.set(timeR.subarray(N, 2 * N));
      }
      this.hasPrevTail = true;
      this.prevOverlapLen = N;
      return 0;
    }

    if (!isStereo) {
      for (let i = 0; i < N; i++) {
        const cur = timeL[i];
        outL[outOffset + i] = tailL[i] + cur;
        outR[outOffset + i] = tailR[i] + cur;
        const nextTail = timeL[N + i];
        tailL[i] = nextTail;
        tailR[i] = nextTail;
      }
    } else if (isJointMS) {
      for (let i = 0; i < N; i++) {
        const curM = timeL[i];
        const curS = timeR[i];
        outL[outOffset + i] = tailL[i] + (curM + curS);
        outR[outOffset + i] = tailR[i] + (curM - curS);
        const nextM = timeL[N + i];
        const nextS = timeR[N + i];
        tailL[i] = nextM + nextS;
        tailR[i] = nextM - nextS;
      }
    } else {
      for (let i = 0; i < N; i++) {
        outL[outOffset + i] = tailL[i] + timeL[i];
        outR[outOffset + i] = tailR[i] + timeR[i];
        tailL[i] = timeL[N + i];
        tailR[i] = timeR[N + i];
      }
    }

    return N;
  }
  
  _flushMdctDelay(baseSampleRate, dstL, dstR, dstSampleOffset, delaySampleRate = this.mdctLastSampleRate) {
    if (!this.hasMdctHist || this.mdctDelayCount <= 0) {
      return 0;
    }
    const validCount = this.mdctDelayCount;
    const activeSampleRate = delaySampleRate > 0 ? delaySampleRate : baseSampleRate;
    this.hasMdctHist = false;
    this.mdctDelayCount = 0;
  
    if (activeSampleRate === baseSampleRate) {
      for (let i = 0; i < validCount; i++) {
        dstL[dstSampleOffset + i] = this.mdctDelayL[i];
        dstR[dstSampleOffset + i] = this.mdctDelayR[i];
      }
      return validCount;
    }
  
    const frameInL = this.frameInL;
    const frameInR = this.frameInR;
    const sincTable = this.sincTable;
  
    for (let g = 0; g < 8; g++) {
      frameInL[g] = this.histL[g];
      frameInR[g] = this.histR[g];
    }
    for (let i = 0; i < validCount; i++) {
      frameInL[8 + i] = this.mdctDelayL[i];
      frameInR[8 + i] = this.mdctDelayR[i];
    }
  
    const lastIdx = 7 + validCount;
    const lastL = frameInL[lastIdx];
    const lastR = frameInR[lastIdx];
    for (let g = 1; g <= 8; g++) {
      const mirrorRightIdx = Math.max(8, lastIdx - g);
      frameInL[lastIdx + g] = 2.0 * lastL - frameInL[mirrorRightIdx];
      frameInR[lastIdx + g] = 2.0 * lastR - frameInR[mirrorRightIdx];
    }
  
    const prevExact = this.mdctExactOutCursor;
    const nextExact = prevExact + (validCount * baseSampleRate) / activeSampleRate;
    const startOutSample = Math.round(prevExact);
    const endOutSample = Math.round(nextExact);
    const upsampledCount = Math.max(1, endOutSample - startOutSample);
    this.mdctExactOutCursor = nextExact;
  
    const phaseOffset = startOutSample - prevExact;
    const exactInStep = activeSampleRate / baseSampleRate;
    const maxSrcPos = validCount - 0.50001;
  
    for (let n = 0; n < upsampledCount; n++) {
      const rawPos = (n + 0.5 + phaseOffset) * exactInStep - 0.5;
      const srcPos = rawPos < -1.0 ? -1.0 : rawPos > maxSrcPos ? maxSrcPos : rawPos;
      const i0 = Math.floor(srcPos);
      const mu = srcPos - i0;
      const phaseIdx = ((mu * 1024.0) | 0) & 1023;
      const tOff = phaseIdx << 4;
      const base = i0 + 1;
  
      const sL =
        frameInL[base] * sincTable[tOff] +
        frameInL[base + 1] * sincTable[tOff + 1] +
        frameInL[base + 2] * sincTable[tOff + 2] +
        frameInL[base + 3] * sincTable[tOff + 3] +
        frameInL[base + 4] * sincTable[tOff + 4] +
        frameInL[base + 5] * sincTable[tOff + 5] +
        frameInL[base + 6] * sincTable[tOff + 6] +
        frameInL[base + 7] * sincTable[tOff + 7] +
        frameInL[base + 8] * sincTable[tOff + 8] +
        frameInL[base + 9] * sincTable[tOff + 9] +
        frameInL[base + 10] * sincTable[tOff + 10] +
        frameInL[base + 11] * sincTable[tOff + 11] +
        frameInL[base + 12] * sincTable[tOff + 12] +
        frameInL[base + 13] * sincTable[tOff + 13] +
        frameInL[base + 14] * sincTable[tOff + 14] +
        frameInL[base + 15] * sincTable[tOff + 15];
      dstL[dstSampleOffset + n] = (sL === sL && sL !== Infinity && sL !== -Infinity) ? sL : 0.0;
  
      const sR =
        frameInR[base] * sincTable[tOff] +
        frameInR[base + 1] * sincTable[tOff + 1] +
        frameInR[base + 2] * sincTable[tOff + 2] +
        frameInR[base + 3] * sincTable[tOff + 3] +
        frameInR[base + 4] * sincTable[tOff + 4] +
        frameInR[base + 5] * sincTable[tOff + 5] +
        frameInR[base + 6] * sincTable[tOff + 6] +
        frameInR[base + 7] * sincTable[tOff + 7] +
        frameInR[base + 8] * sincTable[tOff + 8] +
        frameInR[base + 9] * sincTable[tOff + 9] +
        frameInR[base + 10] * sincTable[tOff + 10] +
        frameInR[base + 11] * sincTable[tOff + 11] +
        frameInR[base + 12] * sincTable[tOff + 12] +
        frameInR[base + 13] * sincTable[tOff + 13] +
        frameInR[base + 14] * sincTable[tOff + 14] +
        frameInR[base + 15] * sincTable[tOff + 15];
      dstR[dstSampleOffset + n] = (sR === sR && sR !== Infinity && sR !== -Infinity) ? sR : 0.0;
    }
  
    if (upsampledCount >= 8) {
      const tailStart = dstSampleOffset + upsampledCount - 8;
      for (let g = 0; g < 8; g++) {
        this.mdctLastOutL[g] = dstL[tailStart + g];
        this.mdctLastOutR[g] = dstR[tailStart + g];
      }
      this.hasMdctLastOut = true;
    } else {
      const keep = 8 - upsampledCount;
      this.mdctLastOutL.copyWithin(0, upsampledCount, 8);
      this.mdctLastOutR.copyWithin(0, upsampledCount, 8);
      for (let g = 0; g < upsampledCount; g++) {
        this.mdctLastOutL[keep + g] = dstL[dstSampleOffset + g];
        this.mdctLastOutR[keep + g] = dstR[dstSampleOffset + g];
      }
      this.hasMdctLastOut = true;
    }
  
    return upsampledCount;
  }
  
  flushStream() {
    if (!this.hasMdctHist || this.mdctDelayCount <= 0) {
      return {
        left: this.outL.subarray(0, 0),
        right: this.outR.subarray(0, 0),
        sampleRate: this.headerInfo.baseSampleRate,
        framesDecoded: 0,
        recoveredFrames: this.recoveredFrames,
        skippedCorruptedBytes: this.skippedCorruptedBytes,
      };
    }
    const baseRate = this.headerInfo.baseSampleRate;
    const flushed = this._flushMdctDelay(baseRate, this.outL, this.outR, 0);
    return {
      left: this.outL.subarray(0, flushed),
      right: this.outR.subarray(0, flushed),
      sampleRate: baseRate,
      framesDecoded: 0,
      recoveredFrames: this.recoveredFrames,
      skippedCorruptedBytes: this.skippedCorruptedBytes,
    };
  }

  _applyLowBitNoiseSuppression(dstL, dstR, startOffset, count, sampleRate, formatId) {
    if (count <= 0) return;
    const floorThresh =
      formatId === FORMAT_UINT8 ? 0.014 :
      formatId === FORMAT_ADPCM3 ? 0.012 :
      0.0045;
    const invThresh = 1.0 / floorThresh;
    const rate = sampleRate > 0 ? sampleRate : 48000;
    const attackAlpha = 1.0 - Math.exp(-1.0 / (0.001 * rate));
    const releaseAlpha = 1.0 - Math.exp(-1.0 / (0.030 * rate));

    let envL = this.noiseEnvL;
    let envR = this.noiseEnvR;

    for (let i = 0; i < count; i++) {
      const idx = startOffset + i;
      const sL = dstL[idx];
      const sR = dstR[idx];
      const absL = sL < 0 ? -sL : sL;
      const absR = sR < 0 ? -sR : sR;

      envL += (absL > envL ? attackAlpha : releaseAlpha) * (absL - envL);
      envR += (absR > envR ? attackAlpha : releaseAlpha) * (absR - envR);

      if (envL < floorThresh) {
        const rL = envL * invThresh;
        dstL[idx] = sL * (0.15 + 0.85 * rL * rL);
      }
      if (envR < floorThresh) {
        const rR = envR * invThresh;
        dstR[idx] = sR * (0.15 + 0.85 * rR * rR);
      }
    }

    this.noiseEnvL = envL;
    this.noiseEnvR = envR;
  }

  static _getSincTable() {
    if (DPCMDecoder._cachedSincTable) {
      return DPCMDecoder._cachedSincTable;
    }

    const PHASES = 1024;
    const TAPS = 16;
    const HALF_TAPS = 8;
    const BETA = 6.5;

    const besselI0 = (x) => {
      let sum = 1.0;
      let term = 1.0;
      const y = 0.25 * x * x;
      for (let k = 1; k <= 20; k++) {
        term *= y / (k * k);
        sum += term;
        if (term < 1e-12 * sum) break;
      }
      return sum;
    };

    const invI0Beta = 1.0 / besselI0(BETA);
    const table = new Float32Array(PHASES * TAPS);

    for (let p = 0; p < PHASES; p++) {
      const mu = p / PHASES;
      const rowOffset = p * TAPS;
      let weightSum = 0.0;

      for (let k = 0; k < TAPS; k++) {
        const tapDist = (k - 7) - mu;
        const normDist = tapDist / HALF_TAPS;
        if (normDist <= -1.0 || normDist >= 1.0) {
          table[rowOffset + k] = 0.0;
          continue;
        }

        const sincVal = Math.abs(tapDist) < 1e-9
          ? 1.0
          : Math.sin(Math.PI * tapDist) / (Math.PI * tapDist);
        const kaiserWin = besselI0(BETA * Math.sqrt(Math.max(0.0, 1.0 - normDist * normDist))) * invI0Beta;
        const w = sincVal * kaiserWin;
        table[rowOffset + k] = w;
        weightSum += w;
      }

      const invSum = weightSum !== 0.0 ? 1.0 / weightSum : 1.0;
      for (let k = 0; k < TAPS; k++) {
        table[rowOffset + k] *= invSum;
      }
    }

    DPCMDecoder._cachedSincTable = table;
    return table;
  }

  reset() {
    this.hasPrevTail = false;
    this.noiseEnvL = 0.0;
    this.noiseEnvR = 0.0;
    this.prevOverlapLen = 0;
    this.prevActiveSampleRate = 0;
    this.prevFormatId = FORMAT_AUTO;
    this.pcmBridgeTailLen = 0;
    this.histL.fill(0);
    this.histR.fill(0);
    this.mdctLastOutL.fill(0);
    this.mdctLastOutR.fill(0);
    this.hasMdctLastOut = false;
    this.mdctLastSampleRate = -1;

    this.streamHeaderParsed = false;
    this.streamPendingLen = 0;
    this.streamFramesDecoded = 0;

    this.recoveredFrames = 0;
    this.skippedCorruptedBytes = 0;

    this.mdctSkipInitialSamples = this.headerInfo.formatId === FORMAT_MDCT ? -1 : 0;
    this.hasMdctHist = false;
    this.mdctExactOutCursor = 0.0;
    this.mdctDelayCount = 0;
  }

  _ensureRaisedCosineLUT(len) {
    if (len <= 0 || this.cachedRaisedCosineLen === len) return;
    this.cachedRaisedCosineLen = len;
    const invLen = Math.PI / len;
    for (let i = 0; i < len; i++) {
      const wIn = 0.5 * (1.0 - Math.cos(invLen * (i + 0.5)));
      this.fadeInLUT[i] = wIn;
      this.fadeOutLUT[i] = 1.0 - wIn;
    }
  }

  static _decodeFormatByte(rawByte5) {
    if ((rawByte5 & RATE_24BIT_MASK) === RATE_24BIT_MASK) {
      const fmtId = rawByte5 & 0x0F;
      const base = FORMAT_META_BY_ID[fmtId] || FORMAT_META_BY_ID[FORMAT_INT16];
      return {
        formatId: base.formatId,
        sampleFormat: base.sampleFormat,
        bitDepth: base.bitDepth,
        bytesPerSample: base.bytesPerSample,
        isFloat: base.isFloat,
        isAdpcm: base.isAdpcm,
        isMdct: base.isMdct,
        autoBitDepth: fmtId === FORMAT_AUTO,
        is24BitRate: true,
      };
    }
    if (rawByte5 === 0) {
      return { formatId: FORMAT_AUTO, sampleFormat: 'auto', bitDepth: 0, bytesPerSample: 2, isFloat: false, isAdpcm: false, isMdct: false, autoBitDepth: true, is24BitRate: false };
    }
    if (rawByte5 === (0x20 | 16)) {
      return { formatId: FORMAT_MDCT, sampleFormat: 'mdct', bitDepth: 16, bytesPerSample: 2, isFloat: false, isAdpcm: false, isMdct: true, autoBitDepth: false, is24BitRate: false };
    }

    const isFloat = (rawByte5 & 0x80) !== 0;
    const isAdpcm = (rawByte5 & 0x40) !== 0;
    const bitDepth = rawByte5 & 0x3F;
    if (isAdpcm) {
      return bitDepth === 3
        ? { formatId: FORMAT_ADPCM3, sampleFormat: 'adpcm3', bitDepth: 3, bytesPerSample: 0.375, isFloat: false, isAdpcm: true, isMdct: false, autoBitDepth: false, is24BitRate: false }
        : { formatId: FORMAT_ADPCM4, sampleFormat: 'adpcm4', bitDepth: 4, bytesPerSample: 0.5, isFloat: false, isAdpcm: true, isMdct: false, autoBitDepth: false, is24BitRate: false };
    }
    if (bitDepth === 8 && !isFloat) {
      return { formatId: FORMAT_UINT8, sampleFormat: 'uint8', bitDepth: 8, bytesPerSample: 1, isFloat: false, isAdpcm: false, isMdct: false, autoBitDepth: false, is24BitRate: false };
    }
    if (bitDepth === 24 && !isFloat) {
      return { formatId: FORMAT_INT24, sampleFormat: 'int24', bitDepth: 24, bytesPerSample: 3, isFloat: false, isAdpcm: false, isMdct: false, autoBitDepth: false, is24BitRate: false };
    }
    if (bitDepth === 32 && isFloat) {
      return { formatId: FORMAT_FLOAT32, sampleFormat: 'float32', bitDepth: 32, bytesPerSample: 4, isFloat: true, isAdpcm: false, isMdct: false, autoBitDepth: false, is24BitRate: false };
    }
    if (bitDepth === 32 && !isFloat) {
      return { formatId: FORMAT_INT32, sampleFormat: 'int32', bitDepth: 32, bytesPerSample: 4, isFloat: false, isAdpcm: false, isMdct: false, autoBitDepth: false, is24BitRate: false };
    }
    return { formatId: FORMAT_INT16, sampleFormat: 'int16', bitDepth: 16, bytesPerSample: 2, isFloat: false, isAdpcm: false, isMdct: false, autoBitDepth: false, is24BitRate: false };
  }
  
  static _resolveFrameFormat(rawByte5, fallbackFormatId) {
    const upperFmt = (rawByte5 >>> 4) & 0x0F;
    const fmtId = upperFmt !== FORMAT_AUTO
      ? upperFmt
      : (fallbackFormatId !== FORMAT_AUTO ? fallbackFormatId : FORMAT_INT16);
    const meta = FORMAT_META_BY_ID[fmtId] || FORMAT_META_BY_ID[FORMAT_INT16];
    return { formatId: meta.formatId, bytesPerSample: meta.bytesPerSample };
  }
  
  static _decodeAdpcmBlock(srcView, payloadOffset, dstL, dstR, count, channelMode, is3Bit) {
    const isStereo = channelMode !== CH_MONO;
    const isJointMS = channelMode === CH_JOINT_MS;

    let predL = srcView.getInt16(payloadOffset, true);
    let idxL = srcView.getUint8(payloadOffset + 2);
    if (idxL > 88) idxL = 88;
    let ptr = payloadOffset + 4;

    let predR = 0;
    let idxR = 0;
    if (isStereo) {
      predR = srcView.getInt16(ptr, true);
      idxR = srcView.getUint8(ptr + 2);
      if (idxR > 88) idxR = 88;
      ptr += 4;
    }

    const srcBytes = new Uint8Array(srcView.buffer, srcView.byteOffset);

    const step4 = (code, isRight) => {
      let pred = isRight ? predR : predL;
      let idx = isRight ? idxR : idxL;
      const step = IMA_STEP_TABLE[idx];
      let diffq = step >> 3;
      if (code & 4) diffq += step;
      if (code & 2) diffq += (step >> 1);
      if (code & 1) diffq += (step >> 2);
      pred += (code & 8) ? -diffq : diffq;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;
      idx += IMA_INDEX_TABLE_4[code & 0x0F];
      if (idx < 0) idx = 0;
      else if (idx > 88) idx = 88;
      if (isRight) { predR = pred; idxR = idx; }
      else { predL = pred; idxL = idx; }
      return pred * INV_32768;
    };

    const step3 = (code, isRight) => {
      let pred = isRight ? predR : predL;
      let idx = isRight ? idxR : idxL;
      const step = IMA_STEP_TABLE[idx];
      let diffq = step >> 2;
      if (code & 2) diffq += step;
      if (code & 1) diffq += (step >> 1);
      pred += (code & 4) ? -diffq : diffq;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;
      idx += IMA_INDEX_TABLE_3[code & 0x07];
      if (idx < 0) idx = 0;
      else if (idx > 88) idx = 88;
      if (isRight) { predR = pred; idxR = idx; }
      else { predL = pred; idxL = idx; }
      return pred * INV_32768;
    };

    if (!is3Bit) {
      let curByte = 0;
      let hasHigh = false;
      const nextNibble = () => {
        if (!hasHigh) {
          curByte = srcBytes[ptr++];
          hasHigh = true;
          return curByte & 0x0F;
        }
        hasHigh = false;
        return (curByte >>> 4) & 0x0F;
      };

      for (let i = 0; i < count; i++) {
        const s0 = step4(nextNibble(), false);
        if (!isStereo) {
          dstL[i + 8] = s0;
          dstR[i + 8] = s0;
        } else {
          const s1 = step4(nextNibble(), true);
          if (isJointMS) {
            dstL[i + 8] = s0 + s1;
            dstR[i + 8] = s0 - s1;
          } else {
            dstL[i + 8] = s0;
            dstR[i + 8] = s1;
          }
        }
      }
    } else {
      let bitAcc = 0;
      let bitCount = 0;
      const nextCode3 = () => {
        while (bitCount < 3) {
          bitAcc |= (srcBytes[ptr++] << bitCount);
          bitCount += 8;
        }
        const c = bitAcc & 0x07;
        bitAcc >>>= 3;
        bitCount -= 3;
        return c;
      };

      for (let i = 0; i < count; i++) {
        const s0 = step3(nextCode3(), false);
        if (!isStereo) {
          dstL[i + 8] = s0;
          dstR[i + 8] = s0;
        } else {
          const s1 = step3(nextCode3(), true);
          if (isJointMS) {
            dstL[i + 8] = s0 + s1;
            dstR[i + 8] = s0 - s1;
          } else {
            dstL[i + 8] = s0;
            dstR[i + 8] = s1;
          }
        }
      }
    }
  }

  static _readSample(srcView, byteOffset, formatId) {
    switch (formatId) {
      case FORMAT_UINT8:
        return (srcView.getUint8(byteOffset) - 128) * INV_128;
      case FORMAT_INT24: {
        const b0 = srcView.getUint8(byteOffset);
        const b1 = srcView.getUint8(byteOffset + 1);
        const b2 = srcView.getUint8(byteOffset + 2);
        const val = (b0 | (b1 << 8) | (b2 << 16)) << 8 >> 8;
        return val * INV_8388608;
      }
      case FORMAT_INT32:
        return srcView.getInt32(byteOffset, true) * INV_2147483648;
      case FORMAT_FLOAT32: {
        const f = srcView.getFloat32(byteOffset, true);
        return (f === f && f !== Infinity && f !== -Infinity) ? f : 0.0;
      }
      case FORMAT_INT16:
      default:
        return srcView.getInt16(byteOffset, true) * INV_32768;
    }
  }

  _validateFrameHeader(view, offset, availableBytes, baseSampleRate, fallbackFormatId, is24BitRate = this.headerInfo.is24BitRate) {
    const frameHdrSize = is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const infoPayloadSize = is24BitRate ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    const rateBytes = is24BitRate ? 3 : 2;

    const res = this._hdrCheck;
    res.valid = false;
    res.incomplete = false;
    res.isSystemFrame = false;
    res.isInfo = false;
    res.isMeta = false;
    res.headerSize = frameHdrSize;

    if (offset + frameHdrSize > availableBytes) {
      res.incomplete = true;
      return res;
    }

    const sync = view.getUint16(offset, true);
    if (sync !== FRAME_SYNC) {
      return res;
    }

    const activeSampleRate = readSampleRate(view, offset + 2, is24BitRate);
    const rawByte5 = view.getUint8(offset + 2 + rateBytes);
    const upperFmt = (rawByte5 >>> 4) & 0x0F;
    const channelMode = rawByte5 & 0x0F;
    const inSampleCount = view.getUint32(offset + 3 + rateBytes, true);
    const missingSamples = view.getInt16(offset + 7 + rateBytes, true);
    const overlapSamples = view.getUint8(offset + 9 + rateBytes);
    const storedCrc16 = view.getUint16(offset + 10 + rateBytes, true);

    // Frame 0 Info check
    if (activeSampleRate === 0 && channelMode === CH_INFO) {
      if (inSampleCount < infoPayloadSize || inSampleCount > 4096) return res;
      if (offset + frameHdrSize + inSampleCount > availableBytes) {
        res.incomplete = true;
        return res;
      }
      if (view.getUint32(offset + frameHdrSize, false) !== INFO_MAGIC) return res;
      res.valid = true;
      res.isSystemFrame = true;
      res.isInfo = true;
      res.totalFrameBytes = frameHdrSize + inSampleCount;
      res.inSampleCount = inSampleCount;
      return res;
    }

    // Metadata Frame check
    if (activeSampleRate === 0 && channelMode === CH_META) {
      if (inSampleCount < 16 || inSampleCount > 67108864) return res;
      const totalFrameBytes = frameHdrSize + inSampleCount;
      if (offset + totalFrameBytes > availableBytes) {
        res.incomplete = true;
        res.totalFrameBytes = totalFrameBytes;
        return res;
      }
      if (view.getUint32(offset + frameHdrSize, false) !== META_MAGIC) return res;
      if (storedCrc16 !== 0) {
        const frameBytes = new Uint8Array(view.buffer, view.byteOffset + offset, totalFrameBytes);
        if (computeFrameCRC16(frameBytes, totalFrameBytes, is24BitRate) !== storedCrc16) return res;
      }
      res.valid = true;
      res.isSystemFrame = true;
      res.isMeta = true;
      res.totalFrameBytes = totalFrameBytes;
      res.inSampleCount = inSampleCount;
      return res;
    }

    // Strict parameter bounds check against corrupt audio headers
    if (activeSampleRate < 256 || activeSampleRate > baseSampleRate) return res;
    if (channelMode !== CH_MONO && channelMode !== CH_STEREO_LR && channelMode !== CH_JOINT_MS) return res;
    if (upperFmt > FORMAT_MDCT) return res;
    if (inSampleCount === 0 || inSampleCount > this.maxInputFrameSamples) return res;

    const isMdctStream =
      upperFmt === FORMAT_MDCT ||
      (upperFmt === FORMAT_AUTO && fallbackFormatId === FORMAT_MDCT);
    let payloadBytes = 0;

    if (isMdctStream) {
      if (inSampleCount < 128 || inSampleCount > 4096 || (inSampleCount & (inSampleCount - 1)) !== 0) {
        return res;
      }
      const rangePayloadLen = view.getUint16(offset + 7 + rateBytes, true);
      if (rangePayloadLen < 6) return res;
      payloadBytes = rangePayloadLen;
    } else {
      const maxAllowedMissing = Math.max(64, Math.ceil(baseSampleRate / activeSampleRate) + 2);
      if (Math.abs(missingSamples) > maxAllowedMissing) return res;
      const { formatId } = DPCMDecoder._resolveFrameFormat(rawByte5, fallbackFormatId);
      const physCh = channelMode === CH_MONO ? 1 : 2;
      payloadBytes = calcFramePayloadBytes(inSampleCount, physCh, formatId);
    }

    const resolved = DPCMDecoder._resolveFrameFormat(rawByte5, fallbackFormatId);
    const formatId = isMdctStream ? FORMAT_MDCT : resolved.formatId;
    const bytesPerSample = resolved.bytesPerSample;
    const totalFrameBytes = frameHdrSize + payloadBytes;

    if (offset + totalFrameBytes > availableBytes) {
      res.incomplete = true;
      res.totalFrameBytes = totalFrameBytes;
      return res;
    }

    if (storedCrc16 !== 0) {
      const frameBytes = new Uint8Array(view.buffer, view.byteOffset + offset, totalFrameBytes);
      if (computeFrameCRC16(frameBytes, totalFrameBytes, is24BitRate) !== storedCrc16) {
        return res;
      }
    }

    res.valid = true;
    res.totalFrameBytes = totalFrameBytes;
    res.activeSampleRate = activeSampleRate;
    res.channelMode = channelMode;
    res.formatId = formatId;
    res.bytesPerSample = bytesPerSample;
    res.inSampleCount = inSampleCount;
    res.missingSamples = isMdctStream ? (missingSamples & 0xFFFF) : missingSamples;
    res.overlapSamples = overlapSamples;
    return res;
  }

  _scanForNextValidFrame(view, startOffset, availableBytes, baseSampleRate, fallbackFormatId, is24BitRate = this.headerInfo.is24BitRate) {
    const frameHdrSize = is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const maxScan = availableBytes - frameHdrSize;
    for (let pos = startOffset + 1; pos <= maxScan; pos++) {
      if (view.getUint8(pos) === 0x55 && view.getUint8(pos + 1) === 0xAA) {
        const chk = this._validateFrameHeader(view, pos, availableBytes, baseSampleRate, fallbackFormatId, is24BitRate);
        if (chk.valid || chk.incomplete) {
          return pos;
        }
      }
    }
    return -1;
  }

  parseGlobalHeader(view) {
    if (view.byteLength < GLOBAL_HEADER_SIZE_16) {
      throw new Error('Invalid DPCM file: truncated global header.');
    }
    const magic = view.getUint32(0, false);
    if (magic !== DPCM_MAGIC) {
      throw new Error(`Invalid DPCM magic number: 0x${magic.toString(16)}`);
    }

    const version = view.getUint8(4);
    if (version !== DPCM_VERSION) {
      throw new Error(`Unsupported DPCM version: ${version} (expected ${DPCM_VERSION})`);
    }

    const fmt = DPCMDecoder._decodeFormatByte(view.getUint8(5));
    const is24 = fmt.is24BitRate;
    const globalHdrSize = is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    const frameHdrSize = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const infoPayloadSize = is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    const rateBytes = is24 ? 3 : 2;

    if (view.byteLength < globalHdrSize) {
      throw new Error('Invalid DPCM file: truncated global header.');
    }

    const h = this.headerInfo;
    h.version = version;
    h.is24BitRate = is24;
    h.globalHeaderSize = globalHdrSize;
    h.frameHeaderSize = frameHdrSize;
    h.bitDepth = fmt.bitDepth;
    h.isFloat = fmt.isFloat;
    h.autoBitDepth = fmt.autoBitDepth;
    h.formatId = fmt.formatId;
    h.sampleFormat = fmt.sampleFormat;
    h.bytesPerSample = fmt.bytesPerSample;
    this.mdctSkipInitialSamples = fmt.formatId === FORMAT_MDCT ? -1 : 0;

    h.baseSampleRate = readSampleRate(view, 6, is24);
    h.totalFrames = view.getUint32(6 + rateBytes, true);
    h.isLiveStream = h.totalFrames === LIVE_STREAM_FRAME_COUNT;
    h.hasInfoFrame = false;
    h.hasMetadata = false;
    h.metaByteOffset = 0;
    h.metaFrameBytes = 0;
    h.audioStartByteOffset = globalHdrSize;
    h.audioFrameCount = h.totalFrames;
    h.totalOutputSamples = 0;
    h.exactDurationSec = 0;

    let ptr = globalHdrSize;
    while (ptr + frameHdrSize <= view.byteLength) {
      const fSync = view.getUint16(ptr, true);
      const fRate = readSampleRate(view, ptr + 2, is24);
      const fCh = view.getUint8(ptr + 2 + rateBytes) & 0x0F;
      const fPayloadLen = view.getUint32(ptr + 3 + rateBytes, true);
      const payloadOffset = ptr + frameHdrSize;
      const frameEnd = payloadOffset + fPayloadLen;

      if (fSync !== FRAME_SYNC || fRate !== 0 || frameEnd > view.byteLength) {
        break;
      }

      if (fCh === CH_INFO && fPayloadLen >= infoPayloadSize && view.getUint32(payloadOffset, false) === INFO_MAGIC) {
        h.hasInfoFrame = true;
        h.audioFrameCount = view.getUint32(payloadOffset + 8, true);
        h.totalOutputSamples = view.getUint32(payloadOffset + 12, true);
        h.exactDurationSec = view.getFloat64(payloadOffset + 20, true);
        h.audioStartByteOffset = frameEnd;
        ptr = frameEnd;
        continue;
      }

      if (fCh === CH_META && fPayloadLen >= 16 && view.getUint32(payloadOffset, false) === META_MAGIC) {
        h.hasMetadata = true;
        h.metaByteOffset = ptr;
        h.metaFrameBytes = frameHdrSize + fPayloadLen;
        h.audioStartByteOffset = frameEnd;
        ptr = frameEnd;
        continue;
      }

      break;
    }

    return h;
  }

  getMetadata(dpcmInput) {
    if (typeof DPCMMetadata === 'undefined') return null;
    return DPCMMetadata.read(dpcmInput);
  }

  buildSeekTable(dpcmInput) {
    const buffer = dpcmInput instanceof Uint8Array ? dpcmInput.buffer : dpcmInput;
    const baseOffset = dpcmInput instanceof Uint8Array ? dpcmInput.byteOffset : 0;
    const byteLength = dpcmInput instanceof Uint8Array ? dpcmInput.byteLength : dpcmInput.byteLength;

    const view = new DataView(buffer, baseOffset, byteLength);
    const info = this.parseGlobalHeader(view);
    const baseSampleRate = info.baseSampleRate;
    const fallbackFormatId = info.formatId;
    const frameHdrSize = info.frameHeaderSize;
    const is24 = info.is24BitRate;
    const maxIndexable = info.isLiveStream
      ? this.maxSeekFrames
      : Math.min(info.audioFrameCount, this.maxSeekFrames);

    let readPtr = info.audioStartByteOffset;
    let cumulativeOutSamples = 0;
    let mdctExactOutCursor = 0.0;
    let mdctSegFrameIdx = 0;
    let mdctSegPrevRate = -1;
    let indexedCount = 0;

    while (indexedCount < maxIndexable && readPtr + frameHdrSize <= byteLength) {
      const chk = this._validateFrameHeader(view, readPtr, byteLength, baseSampleRate, fallbackFormatId, is24);
      if (!chk.valid) {
        if (chk.incomplete) break;
        const nextSync = this._scanForNextValidFrame(view, readPtr, byteLength, baseSampleRate, fallbackFormatId, is24);
        if (nextSync < 0) break;
        readPtr = nextSync;
        continue;
      }

      if (chk.isSystemFrame) {
        readPtr += chk.totalFrameBytes;
        continue;
      }

      this.seekByteOffsets[indexedCount] = readPtr;
      this.seekStartSamples[indexedCount] = cumulativeOutSamples;

      if (chk.formatId === FORMAT_MDCT) {
        if (mdctSegFrameIdx === 0 || chk.activeSampleRate !== mdctSegPrevRate) {
          mdctExactOutCursor = 0.0;
          mdctSegFrameIdx = 1;
          mdctSegPrevRate = chk.activeSampleRate;
        } else {
          const nextExact = mdctExactOutCursor + (chk.inSampleCount * baseSampleRate) / chk.activeSampleRate;
          const netMdctSamples = Math.round(nextExact) - Math.round(mdctExactOutCursor);
          mdctExactOutCursor = nextExact;
          cumulativeOutSamples += netMdctSamples;
          mdctSegFrameIdx++;
        }
      } else {
        mdctSegFrameIdx = 0;
        mdctSegPrevRate = -1;
        const stepRatio = chk.activeSampleRate / baseSampleRate;
        const baseDecoded = chk.activeSampleRate === baseSampleRate
          ? chk.inSampleCount
          : Math.max(1, Math.round(chk.inSampleCount / stepRatio));
        const fullDecodedLen = Math.max(1, baseDecoded + chk.missingSamples);
        const netFrameSamples = Math.max(1, fullDecodedLen - chk.overlapSamples);
        cumulativeOutSamples += netFrameSamples;
      }

      readPtr += chk.totalFrameBytes;
      indexedCount++;
    }

    if (info.hasInfoFrame && info.totalOutputSamples > 0 && cumulativeOutSamples > info.totalOutputSamples) {
      cumulativeOutSamples = info.totalOutputSamples;
    }

    this.seekTableCount = indexedCount;
    this.totalIndexedOutputSamples = cumulativeOutSamples;
    this.indexedBaseSampleRate = baseSampleRate;
    return indexedCount;
  }

  _readStereoPairFromFrame(view, ptr, chMode, fmtId, bps) {
    if (chMode === CH_MONO) {
      const s = DPCMDecoder._readSample(view, ptr, fmtId);
      return [s, s];
    }
    const c0 = DPCMDecoder._readSample(view, ptr, fmtId);
    const c1 = DPCMDecoder._readSample(view, ptr + bps, fmtId);
    if (chMode === CH_JOINT_MS) {
      return [c0 + c1, c0 - c1];
    }
    return [c0, c1];
  }

  primeHistoryForFrame(view, targetFrameIndex, restoreOverlapTail = false) {
    this.noiseEnvL = 0.0;
    this.noiseEnvR = 0.0;
    
    const fallbackFmtId = this.headerInfo.formatId;
    const is24 = this.headerInfo.is24BitRate;
    const frameHdrSize = this.headerInfo.frameHeaderSize;
    const rateBytes = is24 ? 3 : 2;

    const targetOffset = this.seekByteOffsets[targetFrameIndex];
    const targetRawB5 = view.getUint8(targetOffset + 2 + rateBytes);
    const targetFmtId = DPCMDecoder._resolveFrameFormat(targetRawB5, fallbackFmtId).formatId;

    let prevFmtId = FORMAT_AUTO;
    if (targetFrameIndex > 0) {
      const prevOff = this.seekByteOffsets[targetFrameIndex - 1];
      prevFmtId = DPCMDecoder._resolveFrameFormat(view.getUint8(prevOff + 2 + rateBytes), fallbackFmtId).formatId;
    }

    this.pcmBridgeTailLen = 0;
    this.hasMdctLastOut = false;

    if (targetFmtId === FORMAT_MDCT) {
      this.prevTailL.fill(0);
      this.prevTailR.fill(0);
      this.hasMdctHist = false;

      this.mdctDelayCount = 0;
      this.mdctDelayL.fill(0);
      this.mdctDelayR.fill(0);
      this.mdctNoiseCounter = targetFrameIndex;

      if (targetFrameIndex <= 0 || prevFmtId !== FORMAT_MDCT) {
        this.hasPrevTail = false;
        this.prevOverlapLen = 0;
        this.prevFormatId = prevFmtId;
        this.mdctExactOutCursor = 0.0;
        this.mdctSkipInitialSamples = -1;
        return;
      }

      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
      this.prevFormatId = FORMAT_MDCT;
      this.mdctSkipInitialSamples = 0;
      const prevOffset = this.seekByteOffsets[targetFrameIndex - 1];
      this.decodeFrame(view, prevOffset, this.headerInfo.baseSampleRate, this.decOutL, this.decOutR, 0, fallbackFmtId);
      this.hasPrevTail = true;
      this.mdctExactOutCursor = this.seekStartSamples[targetFrameIndex];
      return;
    }

    if (targetFrameIndex <= 0) {
      const f0Offset = this.seekByteOffsets[0];
      const rawB5 = view.getUint8(f0Offset + 2 + rateBytes);
      const ch0 = rawB5 & 0x0F;
      const { formatId, bytesPerSample } = DPCMDecoder._resolveFrameFormat(rawB5, fallbackFmtId);
      const p0 = f0Offset + frameHdrSize;

      let sL, sR;
      if (formatId === FORMAT_ADPCM4 || formatId === FORMAT_ADPCM3) {
        const c0 = view.getInt16(p0, true) * INV_32768;
        const c1 = ch0 === CH_MONO ? c0 : view.getInt16(p0 + 4, true) * INV_32768;
        [sL, sR] = ch0 === CH_JOINT_MS ? [c0 + c1, c0 - c1] : [c0, c1];
      } else {
        [sL, sR] = this._readStereoPairFromFrame(view, p0, ch0, formatId, bytesPerSample);
      }

      this.prevActiveSampleRate = 0;
      this.prevOverlapLen = 0;
      this.hasPrevTail = false;
      this.prevFormatId = FORMAT_AUTO;
      this.histL.fill(sL);
      this.histR.fill(sR);
      return;
    }

    const prevOffset = this.seekByteOffsets[targetFrameIndex - 1];
    if (prevFmtId === FORMAT_MDCT) {
      this.prevTailL.fill(0);
      this.prevTailR.fill(0);
      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
      this.mdctDelayCount = 0;
      this.prevFormatId = FORMAT_MDCT;
      this.decodeFrame(view, prevOffset, this.headerInfo.baseSampleRate, this.decOutL, this.decOutR, 0, fallbackFmtId);
      if (this.hasMdctLastOut) {
        this.histL.set(this.mdctLastOutL);
        this.histR.set(this.mdctLastOutR);
        this.hasPrevTail = true;
      } else {
        this.hasPrevTail = false;
      }
      this.prevOverlapLen = 0;
      return;
    }

    if (restoreOverlapTail) {
      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
      this.prevFormatId = prevFmtId;
      this.decodeFrame(view, prevOffset, this.headerInfo.baseSampleRate, this.decOutL, this.decOutR, 0, fallbackFmtId);
      return;
    }

    this.prevActiveSampleRate = readSampleRate(view, prevOffset + 2, is24);
    this.prevOverlapLen = 0;
    this.hasPrevTail = false;
    this.prevFormatId = prevFmtId;
    const rawPrevB5 = view.getUint8(prevOffset + 2 + rateBytes);
    const prevCh = rawPrevB5 & 0x0F;
    const { bytesPerSample: bps } = DPCMDecoder._resolveFrameFormat(rawPrevB5, fallbackFmtId);
    const prevSamples = view.getUint32(prevOffset + 3 + rateBytes, true);
    const prevPayloadStart = prevOffset + frameHdrSize;

    if (prevFmtId === FORMAT_ADPCM4 || prevFmtId === FORMAT_ADPCM3) {
      DPCMDecoder._decodeAdpcmBlock(
        view,
        prevPayloadStart,
        this.frameInL,
        this.frameInR,
        prevSamples,
        prevCh,
        prevFmtId === FORMAT_ADPCM3
      );
      const take = Math.min(8, prevSamples);
      for (let k = 0; k < 8 - take; k++) {
        this.histL[k] = this.frameInL[8];
        this.histR[k] = this.frameInR[8];
      }
      for (let k = 0; k < take; k++) {
        const idx = 8 + prevSamples - take + k;
        this.histL[8 - take + k] = this.frameInL[idx];
        this.histR[8 - take + k] = this.frameInR[idx];
      }
      return;
    }

    const physCh = prevCh === CH_MONO ? 1 : 2;
    const frameStride = physCh * bps;

    const take = Math.min(8, prevSamples);
    const [firstL, firstR] = this._readStereoPairFromFrame(
      view,
      prevPayloadStart + Math.max(0, prevSamples - take) * frameStride,
      prevCh,
      prevFmtId,
      bps
    );
    for (let k = 0; k < 8 - take; k++) {
      this.histL[k] = firstL;
      this.histR[k] = firstR;
    }
    for (let k = 0; k < take; k++) {
      const idx = prevSamples - take + k;
      const [l, r] = this._readStereoPairFromFrame(view, prevPayloadStart + idx * frameStride, prevCh, prevFmtId, bps);
      this.histL[8 - take + k] = l;
      this.histR[8 - take + k] = r;
    }
  }

  seekToSample(dpcmInput, targetSample, isActivelyPlaying = false) {
    if (this.seekTableCount === 0) {
      this.buildSeekTable(dpcmInput);
    }

    const buffer = dpcmInput instanceof Uint8Array ? dpcmInput.buffer : dpcmInput;
    const baseOffset = dpcmInput instanceof Uint8Array ? dpcmInput.byteOffset : 0;
    const byteLength = dpcmInput instanceof Uint8Array ? dpcmInput.byteLength : dpcmInput.byteLength;
    const view = new DataView(buffer, baseOffset, byteLength);

    if (this.seekTableCount === 0) {
      this.seekResult.frameIndex = 0;
      this.seekResult.byteOffset = this.headerInfo.audioStartByteOffset;
      this.seekResult.frameStartSample = 0;
      this.seekResult.subFrameSampleOffset = 0;
      return this.seekResult;
    }

    const maxSample = Math.max(0, this.totalIndexedOutputSamples - 1);
    const clampedTarget = targetSample < 0 ? 0 : targetSample > maxSample ? maxSample : (targetSample | 0);

    let low = 0;
    let high = this.seekTableCount - 1;
    let foundIndex = 0;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const frameStart = this.seekStartSamples[mid];
      if (frameStart <= clampedTarget) {
        foundIndex = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    this.primeHistoryForFrame(view, foundIndex, isActivelyPlaying);

    const rateBytes = this.headerInfo.is24BitRate ? 3 : 2;
    const targetRawB5 = view.getUint8(this.seekByteOffsets[foundIndex] + 2 + rateBytes);
    const targetFmtId = DPCMDecoder._resolveFrameFormat(targetRawB5, this.headerInfo.formatId).formatId;

    if (!isActivelyPlaying && targetFmtId !== FORMAT_MDCT) {
      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
    }

    const frameStartSample = this.seekStartSamples[foundIndex];
    this.seekResult.frameIndex = foundIndex;
    this.seekResult.byteOffset = this.seekByteOffsets[foundIndex];
    this.seekResult.frameStartSample = frameStartSample;
    this.seekResult.subFrameSampleOffset = clampedTarget - frameStartSample;

    return this.seekResult;
  }

    decodeFrame(srcView, srcByteOffset, baseSampleRate, dstL, dstR, dstSampleOffset, fallbackFormatId = this.headerInfo.formatId) {
    const chk = this._validateFrameHeader(
      srcView,
      srcByteOffset,
      srcView.byteLength,
      baseSampleRate,
      fallbackFormatId
    );

    if (!chk.valid) {
      if (chk.incomplete) {
        this.lastBytesConsumed = 0;
        this.lastSamplesProduced = 0;
        return 0;
      }
      const nextPos = this._scanForNextValidFrame(
        srcView,
        srcByteOffset,
        srcView.byteLength,
        baseSampleRate,
        fallbackFormatId
      );
      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
      this.pcmBridgeTailLen = 0;
      if (nextPos > srcByteOffset) {
        this.skippedCorruptedBytes += (nextPos - srcByteOffset);
        this.recoveredFrames++;
        this.lastBytesConsumed = nextPos - srcByteOffset;
      } else {
        this.skippedCorruptedBytes += (srcView.byteLength - srcByteOffset);
        this.lastBytesConsumed = srcView.byteLength - srcByteOffset;
      }
      this.lastSamplesProduced = 0;
      return 0;
    }

    if (chk.isSystemFrame) {
      this.lastBytesConsumed = chk.totalFrameBytes;
      this.lastSamplesProduced = 0;
      this.lastMissingSamples = 0;
      this.lastOverlapSamples = 0;
      return 0;
    }

    const activeSampleRate = chk.activeSampleRate;
    const channelMode = chk.channelMode;
    const formatId = chk.formatId;
    const bps = chk.bytesPerSample;
    const inSampleCount = chk.inSampleCount;
    const missingSamples = chk.missingSamples;
    const overlapSamples = chk.overlapSamples;

    this.lastBytesConsumed = chk.totalFrameBytes;
    this.lastMissingSamples = missingSamples;
    this.lastOverlapSamples = overlapSamples;
    this.lastActiveSampleRate = activeSampleRate;
    this.lastChannelMode = channelMode;
    this.lastFrameFormatId = formatId;

    const frameInL = this.frameInL;
    const frameInR = this.frameInR;
    const sincTable = this.sincTable;
    const isJointMS = channelMode === CH_JOINT_MS;

    // Cross-format bridge handling (PCM/ADPCM <-> MDCT)
    const wasMdct = this.prevFormatId === FORMAT_MDCT;
    const nowMdct = formatId === FORMAT_MDCT;
    let flushedBeforePcm = 0;
    
    if (!wasMdct && nowMdct) {
      this.pcmBridgeTailLen = (this.hasPrevTail && this.prevOverlapLen > 0) ? this.prevOverlapLen : 0;
      if (this.pcmBridgeTailLen > 0) {
        this.pcmBridgeTailL.set(this.prevTailL.subarray(0, this.pcmBridgeTailLen));
        this.pcmBridgeTailR.set(this.prevTailR.subarray(0, this.pcmBridgeTailLen));
      }
      this.hasPrevTail = false;
      this.prevOverlapLen = 0;
      this.mdctDelayCount = 0;
      this.hasMdctHist = false;
      this.mdctExactOutCursor = 0.0;
    } else if (wasMdct && !nowMdct) {
      flushedBeforePcm = this._flushMdctDelay(baseSampleRate, dstL, dstR, dstSampleOffset);
      dstSampleOffset += flushedBeforePcm;
      this.hasPrevTail = this.hasMdctLastOut;
      this.prevOverlapLen = 0;
      this.mdctDelayCount = 0;
      if (this.hasMdctLastOut) {
        this.histL.set(this.mdctLastOutL);
        this.histR.set(this.mdctLastOutR);
      }
    }

    let payloadPtr = srcByteOffset + this.headerInfo.frameHeaderSize;
    if (formatId === FORMAT_MDCT) {
      let flushedRateChange = 0;
      if (this.mdctLastSampleRate !== -1 && this.mdctLastSampleRate !== activeSampleRate) {
        flushedRateChange = this._flushMdctDelay(baseSampleRate, dstL, dstR, dstSampleOffset, this.mdctLastSampleRate);
        dstSampleOffset += flushedRateChange;
        if (this.prevTailL) this.prevTailL.fill(0);
        if (this.prevTailR) this.prevTailR.fill(0);
        this.hasPrevTail = false;
        this.prevOverlapLen = 0;
        this.mdctDelayCount = 0;
        this.hasMdctHist = false;
        this.mdctExactOutCursor = 0.0;
        this.mdctPrevBandRmsL.fill(0);
        this.mdctPrevBandRmsR.fill(0);
        this.mdctHadPrevIS = false;
      }
      this.mdctLastSampleRate = activeSampleRate;

      const N = inSampleCount;
      if (!this.mdctCore || this.mdctCore.N !== N) {
        this._initMdctDecoderState(N);
      }
      if (!this.mdctRangeCoder) {
        this.mdctRangeCoder = new DPCMRangeCoder();
        this.mdctQuantL = new Int16Array(N);
        this.mdctQuantR = new Int16Array(N);
      } else if (this.mdctQuantL.length !== N) {
        this.mdctQuantL = new Int16Array(N);
        this.mdctQuantR = new Int16Array(N);
      }

      const mdctExtByte = chk.overlapSamples;
      const hasExtMeta = mdctExtByte !== 0;
      const allowLongZeroRun = (mdctExtByte & 0x20) !== 0;
      const mdctExtInfo = hasExtMeta
        ? {
            hasExtMeta: true,
            tonality: (mdctExtByte & 0x07) / 7.0,
            hfRestoreMode: (mdctExtByte >>> 3) & 0x03,
            stereoWidthBoost: (mdctExtByte & 0x40) !== 0,
            postDeRing: (mdctExtByte & 0x80) !== 0,
          }
        : null;

      const srcBytes = new Uint8Array(srcView.buffer, srcView.byteOffset);
      const { blockType, gainL, gainR, noiseLevel, weightMode, isStartBand } = this.mdctCore.decodeBlockBitstream(
        srcView,
        srcBytes,
        payloadPtr,
        payloadPtr + chk.missingSamples,
        this.mdctQuantL,
        this.mdctQuantR,
        this.mdctSfbL,
        this.mdctSfbR,
        channelMode,
        this.mdctRangeCoder,
        allowLongZeroRun,
        this.mdctIsPan
      );

      this.mdctNoiseCounter = (this.mdctNoiseCounter + 1) >>> 0;
      const noiseSeed = (this.mdctNoiseCounter * 2654435761) >>> 0;
      const isNativeRate = activeSampleRate === baseSampleRate;

      const applyBridgeAndRecordMdctTail = (outCount) => {
        if (outCount <= 0) return;
        if (this.pcmBridgeTailLen > 0) {
          const cfLen = this.pcmBridgeTailLen < outCount ? this.pcmBridgeTailLen : outCount;
          this._ensureRaisedCosineLUT(cfLen);
          for (let n = 0; n < cfLen; n++) {
            const wOut = this.fadeOutLUT[n];
            const wIn = this.fadeInLUT[n];
            dstL[dstSampleOffset + n] = this.pcmBridgeTailL[n] * wOut + dstL[dstSampleOffset + n] * wIn;
            dstR[dstSampleOffset + n] = this.pcmBridgeTailR[n] * wOut + dstR[dstSampleOffset + n] * wIn;
          }
          this.pcmBridgeTailLen = 0;
        }

        if (outCount >= 8) {
          const tailStart = dstSampleOffset + outCount - 8;
          for (let g = 0; g < 8; g++) {
            this.mdctLastOutL[g] = dstL[tailStart + g];
            this.mdctLastOutR[g] = dstR[tailStart + g];
          }
          this.hasMdctLastOut = true;
        } else {
          const keep = 8 - outCount;
          this.mdctLastOutL.copyWithin(0, outCount, 8);
          this.mdctLastOutR.copyWithin(0, outCount, 8);
          for (let g = 0; g < outCount; g++) {
            this.mdctLastOutL[keep + g] = dstL[dstSampleOffset + g];
            this.mdctLastOutR[keep + g] = dstR[dstSampleOffset + g];
          }
          this.hasMdctLastOut = true;
        }
      };

      if (isNativeRate) {
        const produced = this._reconstructMdctBlock(
          this.mdctQuantL,
          this.mdctQuantR,
          gainL,
          gainR,
          blockType,
          channelMode,
          dstL,
          dstR,
          dstSampleOffset,
          noiseLevel,
          noiseSeed,
          weightMode,
          mdctExtInfo,
          isStartBand
        );

        if (produced > 0) {
          this.mdctExactOutCursor += produced;
          applyBridgeAndRecordMdctTail(produced);
        }
        this.prevFormatId = formatId;
        this.lastSamplesProduced = flushedRateChange + produced;
        return this.lastSamplesProduced;
      }

      const produced = this._reconstructMdctBlock(
        this.mdctQuantL,
        this.mdctQuantR,
        gainL,
        gainR,
        blockType,
        channelMode,
        this.decOutL,
        this.decOutR,
        0,
        noiseLevel,
        noiseSeed,
        weightMode,
        mdctExtInfo,
        isStartBand
      );

      if (produced <= 0) {
        this.prevFormatId = formatId;
        this.lastSamplesProduced = 0;
        return flushedRateChange;
      }

      const rawL = this.decOutL;
      const rawR = this.decOutR;
      const N_mdct = produced;
      let validCount = 0;

      if (!this.hasMdctHist) {
        validCount = N_mdct - 8;
        for (let i = 0; i < N_mdct; i++) {
          frameInL[8 + i] = rawL[i];
          frameInR[8 + i] = rawR[i];
        }
        const firstL = frameInL[8];
        const firstR = frameInR[8];
        const lastRawIdx = 7 + N_mdct;
        for (let g = 1; g <= 8; g++) {
          const mirrorLeftIdx = Math.min(lastRawIdx, 8 + g);
          frameInL[8 - g] = 2.0 * firstL - frameInL[mirrorLeftIdx];
          frameInR[8 - g] = 2.0 * firstR - frameInR[mirrorLeftIdx];
        }
        this.hasMdctHist = true;
      } else {
        validCount = N_mdct;
        for (let g = 0; g < 8; g++) {
          frameInL[g] = this.histL[g];
          frameInR[g] = this.histR[g];
          frameInL[8 + g] = this.mdctDelayL[g];
          frameInR[8 + g] = this.mdctDelayR[g];
        }
        for (let i = 0; i < N_mdct; i++) {
          frameInL[16 + i] = rawL[i];
          frameInR[16 + i] = rawR[i];
        }
      }

      if (N_mdct >= 16) {
        for (let g = 0; g < 8; g++) {
          this.histL[g] = rawL[N_mdct - 16 + g];
          this.histR[g] = rawR[N_mdct - 16 + g];
          this.mdctDelayL[g] = rawL[N_mdct - 8 + g];
          this.mdctDelayR[g] = rawR[N_mdct - 8 + g];
        }
        this.mdctDelayCount = 8;
      }

      if (validCount <= 0) {
        this.prevFormatId = formatId;
        this.lastSamplesProduced = 0;
        return 0;
      }

      const prevExact = this.mdctExactOutCursor;
      const nextExact = prevExact + (validCount * baseSampleRate) / activeSampleRate;
      const startOutSample = Math.round(prevExact);
      const endOutSample = Math.round(nextExact);
      const upsampledCount = Math.max(1, endOutSample - startOutSample);
      this.mdctExactOutCursor = nextExact;

      const phaseOffset = startOutSample - prevExact;
      const exactInStep = activeSampleRate / baseSampleRate;
      const maxSrcPos = validCount + 7.49999;

      for (let n = 0; n < upsampledCount; n++) {
        const rawPos = (n + 0.5 + phaseOffset) * exactInStep - 0.5;
        // Clamp minimum -1.0 agar base = i0 + 1 selalu >= 0
        const srcPos = rawPos < -1.0 ? -1.0 : rawPos > maxSrcPos ? maxSrcPos : rawPos;
        const i0 = Math.floor(srcPos);
        const mu = srcPos - i0;
        const phaseIdx = ((mu * 1024.0) | 0) & 1023;
        const tOff = phaseIdx << 4;
        const base = i0 + 1;

        const sL =
          frameInL[base]      * sincTable[tOff]      +
          frameInL[base + 1]  * sincTable[tOff + 1]  +
          frameInL[base + 2]  * sincTable[tOff + 2]  +
          frameInL[base + 3]  * sincTable[tOff + 3]  +
          frameInL[base + 4]  * sincTable[tOff + 4]  +
          frameInL[base + 5]  * sincTable[tOff + 5]  +
          frameInL[base + 6]  * sincTable[tOff + 6]  +
          frameInL[base + 7]  * sincTable[tOff + 7]  +
          frameInL[base + 8]  * sincTable[tOff + 8]  +
          frameInL[base + 9]  * sincTable[tOff + 9]  +
          frameInL[base + 10] * sincTable[tOff + 10] +
          frameInL[base + 11] * sincTable[tOff + 11] +
          frameInL[base + 12] * sincTable[tOff + 12] +
          frameInL[base + 13] * sincTable[tOff + 13] +
          frameInL[base + 14] * sincTable[tOff + 14] +
          frameInL[base + 15] * sincTable[tOff + 15];
        dstL[dstSampleOffset + n] = (sL === sL && sL !== Infinity && sL !== -Infinity) ? sL : 0.0;

        const sR =
          frameInR[base]      * sincTable[tOff]      +
          frameInR[base + 1]  * sincTable[tOff + 1]  +
          frameInR[base + 2]  * sincTable[tOff + 2]  +
          frameInR[base + 3]  * sincTable[tOff + 3]  +
          frameInR[base + 4]  * sincTable[tOff + 4]  +
          frameInR[base + 5]  * sincTable[tOff + 5]  +
          frameInR[base + 6]  * sincTable[tOff + 6]  +
          frameInR[base + 7]  * sincTable[tOff + 7]  +
          frameInR[base + 8]  * sincTable[tOff + 8]  +
          frameInR[base + 9]  * sincTable[tOff + 9]  +
          frameInR[base + 10] * sincTable[tOff + 10] +
          frameInR[base + 11] * sincTable[tOff + 11] +
          frameInR[base + 12] * sincTable[tOff + 12] +
          frameInR[base + 13] * sincTable[tOff + 13] +
          frameInR[base + 14] * sincTable[tOff + 14] +
          frameInR[base + 15] * sincTable[tOff + 15];
        dstR[dstSampleOffset + n] = (sR === sR && sR !== Infinity && sR !== -Infinity) ? sR : 0.0;
      }

      applyBridgeAndRecordMdctTail(upsampledCount);
      this.prevFormatId = formatId;
      this.lastSamplesProduced = flushedRateChange + upsampledCount;
      return this.lastSamplesProduced;
    } else if (formatId === FORMAT_ADPCM4 || formatId === FORMAT_ADPCM3) {
      DPCMDecoder._decodeAdpcmBlock(
        srcView,
        payloadPtr,
        frameInL,
        frameInR,
        inSampleCount,
        channelMode,
        formatId === FORMAT_ADPCM3
      );
    } else if (formatId === FORMAT_INT16) {
      if (channelMode === CH_MONO) {
        for (let i = 0; i < inSampleCount; i++) {
          const s = srcView.getInt16(payloadPtr, true) * INV_32768;
          payloadPtr += 2;
          frameInL[i + 8] = s;
          frameInR[i + 8] = s;
        }
      } else if (isJointMS) {
        for (let i = 0; i < inSampleCount; i++) {
          const mid = srcView.getInt16(payloadPtr, true) * INV_32768;
          const side = srcView.getInt16(payloadPtr + 2, true) * INV_32768;
          payloadPtr += 4;
          frameInL[i + 8] = mid + side;
          frameInR[i + 8] = mid - side;
        }
      } else {
        for (let i = 0; i < inSampleCount; i++) {
          frameInL[i + 8] = srcView.getInt16(payloadPtr, true) * INV_32768;
          frameInR[i + 8] = srcView.getInt16(payloadPtr + 2, true) * INV_32768;
          payloadPtr += 4;
        }
      }
    } else if (formatId === FORMAT_FLOAT32) {
      if (channelMode === CH_MONO) {
        for (let i = 0; i < inSampleCount; i++) {
          const raw = srcView.getFloat32(payloadPtr, true);
          const s = (raw === raw && raw !== Infinity && raw !== -Infinity) ? raw : 0.0;
          payloadPtr += 4;
          frameInL[i + 8] = s;
          frameInR[i + 8] = s;
        }
      } else if (isJointMS) {
        for (let i = 0; i < inSampleCount; i++) {
          const rM = srcView.getFloat32(payloadPtr, true);
          const rS = srcView.getFloat32(payloadPtr + 4, true);
          const mid = (rM === rM && rM !== Infinity && rM !== -Infinity) ? rM : 0.0;
          const side = (rS === rS && rS !== Infinity && rS !== -Infinity) ? rS : 0.0;
          payloadPtr += 8;
          frameInL[i + 8] = mid + side;
          frameInR[i + 8] = mid - side;
        }
      } else {
        for (let i = 0; i < inSampleCount; i++) {
          const rL = srcView.getFloat32(payloadPtr, true);
          const rR = srcView.getFloat32(payloadPtr + 4, true);
          frameInL[i + 8] = (rL === rL && rL !== Infinity && rL !== -Infinity) ? rL : 0.0;
          frameInR[i + 8] = (rR === rR && rR !== Infinity && rR !== -Infinity) ? rR : 0.0;
          payloadPtr += 8;
        }
      }
    } else {
      if (channelMode === CH_MONO) {
        for (let i = 0; i < inSampleCount; i++) {
          const s = DPCMDecoder._readSample(srcView, payloadPtr, formatId);
          payloadPtr += bps;
          frameInL[i + 8] = s;
          frameInR[i + 8] = s;
        }
      } else if (isJointMS) {
        for (let i = 0; i < inSampleCount; i++) {
          const mid = DPCMDecoder._readSample(srcView, payloadPtr, formatId);
          const side = DPCMDecoder._readSample(srcView, payloadPtr + bps, formatId);
          payloadPtr += bps * 2;
          frameInL[i + 8] = mid + side;
          frameInR[i + 8] = mid - side;
        }
      } else {
        for (let i = 0; i < inSampleCount; i++) {
          frameInL[i + 8] = DPCMDecoder._readSample(srcView, payloadPtr, formatId);
          frameInR[i + 8] = DPCMDecoder._readSample(srcView, payloadPtr + bps, formatId);
          payloadPtr += bps * 2;
        }
      }
    }
    
    if (formatId !== FORMAT_MDCT) {
      this.hasMdctHist = false;
      this.mdctDelayCount = 0;
      this.mdctExactOutCursor = 0;
    }

    const isNativeRate = activeSampleRate === baseSampleRate;
    const stepRatio = activeSampleRate / baseSampleRate;
    const baseDecodedCount = isNativeRate
      ? inSampleCount
      : Math.max(1, Math.round(inSampleCount / stepRatio));
    const fullDecodedLen = Math.max(1, baseDecodedCount + missingSamples);
    const netOutSamples = Math.max(1, fullDecodedLen - overlapSamples);

    const lastIdx = inSampleCount + 7;

    if (this.hasPrevTail) {
      for (let g = 0; g < 8; g++) {
        frameInL[g] = this.histL[g];
        frameInR[g] = this.histR[g];
      }
    } else {
      const firstL = frameInL[8];
      const firstR = frameInR[8];
      for (let g = 1; g <= 8; g++) {
        const mirrorLeftIdx = Math.min(lastIdx, 8 + g);
        frameInL[8 - g] = firstL + 0.5 * (firstL - frameInL[mirrorLeftIdx]);
        frameInR[8 - g] = firstR + 0.5 * (firstR - frameInR[mirrorLeftIdx]);
      }
    }

    const lastL = frameInL[lastIdx];
    const lastR = frameInR[lastIdx];
    for (let g = 1; g <= 8; g++) {
      const mirrorRightIdx = Math.max(8, lastIdx - g);
      frameInL[lastIdx + g] = lastL + 0.5 * (lastL - frameInL[mirrorRightIdx]);
      frameInR[lastIdx + g] = lastR + 0.5 * (lastR - frameInR[mirrorRightIdx]);
    }

    const cutInPos = overlapSamples > 0
      ? Math.max(1, Math.min(inSampleCount, Math.round((netOutSamples * inSampleCount) / fullDecodedLen)))
      : inSampleCount;
    for (let g = 0; g < 8; g++) {
      const histIdx = Math.max(8, Math.min(lastIdx, 8 + cutInPos - 8 + g));
      this.histL[g] = frameInL[histIdx];
      this.histR[g] = frameInR[histIdx];
    }

    const decOutL = this.decOutL;
    const decOutR = this.decOutR;

    if (isNativeRate && fullDecodedLen === inSampleCount) {
      for (let n = 0; n < fullDecodedLen; n++) {
        decOutL[n] = frameInL[n + 8];
        decOutR[n] = frameInR[n + 8];
      }
    } else {
      const maxSrcPos = inSampleCount - 0.50001;
      const sampleScale = inSampleCount / fullDecodedLen;

      for (let n = 0; n < fullDecodedLen; n++) {
        const rawPos = (n + 0.5) * sampleScale - 0.5;
        const srcPos = rawPos < -0.5 ? -0.5 : rawPos > maxSrcPos ? maxSrcPos : rawPos;
        const i0 = Math.floor(srcPos);
        const mu = srcPos - i0;
        const phaseIdx = ((mu * 1024.0) | 0) & 1023;
        const tOff = phaseIdx << 4;
        const base = i0 + 1;

        const sL =
          frameInL[base]      * sincTable[tOff]      +
          frameInL[base + 1]  * sincTable[tOff + 1]  +
          frameInL[base + 2]  * sincTable[tOff + 2]  +
          frameInL[base + 3]  * sincTable[tOff + 3]  +
          frameInL[base + 4]  * sincTable[tOff + 4]  +
          frameInL[base + 5]  * sincTable[tOff + 5]  +
          frameInL[base + 6]  * sincTable[tOff + 6]  +
          frameInL[base + 7]  * sincTable[tOff + 7]  +
          frameInL[base + 8]  * sincTable[tOff + 8]  +
          frameInL[base + 9]  * sincTable[tOff + 9]  +
          frameInL[base + 10] * sincTable[tOff + 10] +
          frameInL[base + 11] * sincTable[tOff + 11] +
          frameInL[base + 12] * sincTable[tOff + 12] +
          frameInL[base + 13] * sincTable[tOff + 13] +
          frameInL[base + 14] * sincTable[tOff + 14] +
          frameInL[base + 15] * sincTable[tOff + 15];
        decOutL[n] = (sL === sL && sL !== Infinity && sL !== -Infinity) ? sL : 0.0;

        const sR =
          frameInR[base]      * sincTable[tOff]      +
          frameInR[base + 1]  * sincTable[tOff + 1]  +
          frameInR[base + 2]  * sincTable[tOff + 2]  +
          frameInR[base + 3]  * sincTable[tOff + 3]  +
          frameInR[base + 4]  * sincTable[tOff + 4]  +
          frameInR[base + 5]  * sincTable[tOff + 5]  +
          frameInR[base + 6]  * sincTable[tOff + 6]  +
          frameInR[base + 7]  * sincTable[tOff + 7]  +
          frameInR[base + 8]  * sincTable[tOff + 8]  +
          frameInR[base + 9]  * sincTable[tOff + 9]  +
          frameInR[base + 10] * sincTable[tOff + 10] +
          frameInR[base + 11] * sincTable[tOff + 11] +
          frameInR[base + 12] * sincTable[tOff + 12] +
          frameInR[base + 13] * sincTable[tOff + 13] +
          frameInR[base + 14] * sincTable[tOff + 14] +
          frameInR[base + 15] * sincTable[tOff + 15];
        decOutR[n] = (sR === sR && sR !== Infinity && sR !== -Infinity) ? sR : 0.0;
      }
    }

    if (this.hasPrevTail && this.prevOverlapLen > 0) {
      const cfLen = this.prevOverlapLen < fullDecodedLen ? this.prevOverlapLen : fullDecodedLen;
      this._ensureRaisedCosineLUT(cfLen);
      const fadeInLUT = this.fadeInLUT;
      const fadeOutLUT = this.fadeOutLUT;
      const tailL = this.prevTailL;
      const tailR = this.prevTailR;

      for (let n = 0; n < cfLen; n++) {
        const wOut = fadeOutLUT[n];
        const wIn = fadeInLUT[n];
        decOutL[n] = tailL[n] * wOut + decOutL[n] * wIn;
        decOutR[n] = tailR[n] * wOut + decOutR[n] * wIn;
      }
    }

        for (let n = 0; n < netOutSamples; n++) {
      dstL[dstSampleOffset + n] = decOutL[n];
      dstR[dstSampleOffset + n] = decOutR[n];
    }

    if (
      this.suppressNoise &&
      (formatId === FORMAT_ADPCM3 || formatId === FORMAT_ADPCM4 || formatId === FORMAT_UINT8)
    ) {
      this._applyLowBitNoiseSuppression(dstL, dstR, dstSampleOffset, netOutSamples, baseSampleRate, formatId);
    }

    const savedTail = fullDecodedLen - netOutSamples;
    if (savedTail > 0) {
      const copyTail = savedTail < this.maxOverlapSamples ? savedTail : this.maxOverlapSamples;
      for (let t = 0; t < copyTail; t++) {
        this.prevTailL[t] = decOutL[netOutSamples + t];
        this.prevTailR[t] = decOutR[netOutSamples + t];
      }
      this.prevOverlapLen = copyTail;
      this.hasPrevTail = true;
    } else {
      this.prevOverlapLen = 0;
      this.hasPrevTail = true;
    }

    this.prevActiveSampleRate = activeSampleRate;
    this.prevFormatId = formatId;
    this.lastSamplesProduced = flushedBeforePcm + netOutSamples;
    return this.lastSamplesProduced;
  }

  // ==========================================================================
  // LIVE STREAMING INCREMENTAL DECODER API (With Auto-Resync Error Recovery)
  // ==========================================================================

  decodeStreamChunk(chunkInput) {
    const incoming = chunkInput instanceof Uint8Array
      ? chunkInput
      : new Uint8Array(chunkInput);

    if (incoming.byteLength > 0) {
      const requiredLen = this.streamPendingLen + incoming.byteLength;
      if (requiredLen > this.streamPendingCap) {
        let newCap = this.streamPendingCap * 2;
        while (newCap < requiredLen) newCap *= 2;
        const expanded = new Uint8Array(newCap);
        expanded.set(this.streamPendingBytes.subarray(0, this.streamPendingLen));
        this.streamPendingBytes = expanded;
        this.streamPendingView = new DataView(expanded.buffer);
        this.streamPendingCap = newCap;
      }
      this.streamPendingBytes.set(incoming, this.streamPendingLen);
      this.streamPendingLen += incoming.byteLength;
    }

    let readPtr = 0;
    if (!this.streamHeaderParsed) {
      if (this.streamPendingLen < GLOBAL_HEADER_SIZE_16) {
        return {
          left: this.outL.subarray(0, 0),
          right: this.outR.subarray(0, 0),
          sampleRate: this.headerInfo.baseSampleRate,
          framesDecoded: 0,
          recoveredFrames: this.recoveredFrames,
          skippedCorruptedBytes: this.skippedCorruptedBytes,
        };
      }
      const needGlobal = is24BitGlobalByte5(this.streamPendingBytes[5])
        ? GLOBAL_HEADER_SIZE_24
        : GLOBAL_HEADER_SIZE_16;
      if (this.streamPendingLen < needGlobal) {
        return {
          left: this.outL.subarray(0, 0),
          right: this.outR.subarray(0, 0),
          sampleRate: this.headerInfo.baseSampleRate,
          framesDecoded: 0,
          recoveredFrames: this.recoveredFrames,
          skippedCorruptedBytes: this.skippedCorruptedBytes,
        };
      }
      const hdrView = new DataView(
        this.streamPendingBytes.buffer,
        0,
        this.streamPendingLen
      );
      this.parseGlobalHeader(hdrView);
      this.streamHeaderParsed = true;
      readPtr = this.headerInfo.globalHeaderSize;
    }

    const baseRate = this.headerInfo.baseSampleRate;
    const fallbackFmtId = this.headerInfo.formatId;
    const frameHdrSize = this.headerInfo.frameHeaderSize;
    const is24 = this.headerInfo.is24BitRate;
    let writeSampleCursor = 0;
    let framesInChunk = 0;

    while (readPtr + frameHdrSize <= this.streamPendingLen) {
      const chk = this._validateFrameHeader(
        this.streamPendingView,
        readPtr,
        this.streamPendingLen,
        baseRate,
        fallbackFmtId,
        is24
      );

      if (!chk.valid) {
        if (chk.incomplete) {
          break;
        }
        const nextPos = this._scanForNextValidFrame(
          this.streamPendingView,
          readPtr,
          this.streamPendingLen,
          baseRate,
          fallbackFmtId,
          is24
        );
        this.hasPrevTail = false;
        this.prevOverlapLen = 0;

        if (nextPos > readPtr) {
          this.skippedCorruptedBytes += (nextPos - readPtr);
          this.recoveredFrames++;
          readPtr = nextPos;
          continue;
        } else {
          const safeDiscard = Math.max(0, this.streamPendingLen - (frameHdrSize - 1));
          if (safeDiscard > readPtr) {
            this.skippedCorruptedBytes += (safeDiscard - readPtr);
            readPtr = safeDiscard;
          }
          break;
        }
      }

      const produced = this.decodeFrame(
        this.streamPendingView,
        readPtr,
        baseRate,
        this.outL,
        this.outR,
        writeSampleCursor,
        fallbackFmtId
      );

      readPtr += this.lastBytesConsumed;
      writeSampleCursor += produced;
      if (produced > 0) {
        framesInChunk++;
        this.streamFramesDecoded++;
      }
    }

    if (readPtr > 0) {
      const leftover = this.streamPendingLen - readPtr;
      if (leftover > 0) {
        this.streamPendingBytes.copyWithin(0, readPtr, this.streamPendingLen);
      }
      this.streamPendingLen = leftover;
    }

    return {
      left: this.outL.subarray(0, writeSampleCursor),
      right: this.outR.subarray(0, writeSampleCursor),
      sampleRate: baseRate,
      framesDecoded: framesInChunk,
      recoveredFrames: this.recoveredFrames,
      skippedCorruptedBytes: this.skippedCorruptedBytes,
    };
  }

  // ==========================================================================
  // BATCH FILE DECODER API (With Corrupt Frame Auto-Resync & Metadata Extraction)
  // ==========================================================================
  
  _ensureOutputCapacity(requiredSamples) {
    if (requiredSamples <= this.outL.length) return;
    let newLen = this.outL.length * 2;
    while (newLen < requiredSamples) newLen *= 2;
    this.outL = new Float32Array(newLen);
    this.outR = new Float32Array(newLen);
  }
  
  decode(dpcmInput) {
    this.reset();

    const buffer = dpcmInput instanceof Uint8Array ? dpcmInput.buffer : dpcmInput;
    const byteOffset = dpcmInput instanceof Uint8Array ? dpcmInput.byteOffset : 0;
    const byteLength = dpcmInput instanceof Uint8Array ? dpcmInput.byteLength : dpcmInput.byteLength;

    const view = new DataView(buffer, byteOffset, byteLength);
    const info = this.parseGlobalHeader(view);

    const estimatedSamples = info.totalOutputSamples > 0
      ? info.totalOutputSamples + 4096
      : Math.ceil((byteLength / 2) * (info.baseSampleRate / 8000));
    this._ensureOutputCapacity(estimatedSamples);

    const metadata = info.hasMetadata ? this.getMetadata(dpcmInput) : null;

    let readPtr = info.audioStartByteOffset;
    let writeSampleCursor = 0;
    let decodedFrames = 0;

    while (readPtr + info.frameHeaderSize <= byteLength) {
      this._ensureOutputCapacity(writeSampleCursor + Math.max(4096, info.baseSampleRate));
      const produced = this.decodeFrame(
        view,
        readPtr,
        info.baseSampleRate,
        this.outL,
        this.outR,
        writeSampleCursor,
        info.formatId
      );

      if (this.lastBytesConsumed === 0) break;
      readPtr += this.lastBytesConsumed;
      writeSampleCursor += produced;
      if (produced > 0) decodedFrames++;
    }

    if (this.hasMdctHist && this.mdctDelayCount > 0) {
      this._ensureOutputCapacity(writeSampleCursor + 256);
      writeSampleCursor += this._flushMdctDelay(info.baseSampleRate, this.outL, this.outR, writeSampleCursor);
    }

    const finalSampleCount = (info.hasInfoFrame && info.totalOutputSamples > 0)
      ? Math.min(writeSampleCursor, info.totalOutputSamples)
      : writeSampleCursor;

    return {
      left: this.outL.subarray(0, finalSampleCount),
      right: this.outR.subarray(0, finalSampleCount),
      sampleRate: info.baseSampleRate,
      bitDepth: info.autoBitDepth ? 'auto' : info.bitDepth,
      sampleFormat: info.sampleFormat,
      totalFrames: decodedFrames,
      recoveredFrames: this.recoveredFrames,
      skippedCorruptedBytes: this.skippedCorruptedBytes,
      hasInfoFrame: info.hasInfoFrame,
      hasMetadata: info.hasMetadata,
      metadata,
    };
  }
}

// ============================================================================
// 3. DPCM INSPECTOR (With Corrupt Recovery, Overlap & ID3v2.4 Metadata Metrics)
// ============================================================================
class DPCMInspector {
  constructor() {
    this.rateBucketFrames = new Uint32Array(5);
    this.rateBucketSeconds = new Float64Array(5);
    this.bitDepthFrames = new Uint32Array(9);
    this.bitDepthSeconds = new Float64Array(9);

    this.report = {
      valid: false,
      error: null,
      fileSizeBytes: 0,
      header: {
        version: 0,
        bitDepth: 0,
        isFloat: false,
        autoBitDepth: false,
        sampleFormat: 'int16',
        baseSampleRate: 0,
        declaredFrames: 0,
        isLiveStream: false,
      },
      infoFrame: {
        present: false,
        version: 0,
        frameMode: 'unknown',
        hasCRC32: false,
        hasFrameCRC16: false,
        hasMetadata: false,
        expectedCRC32: 0,
        encoderTag: '',
        psychoacoustic: false,
      },
      metadata: null,
      stream: {
        audioFrames: 0,
        corruptedFrames: 0,
        recoveredFrames: 0,
        skippedCorruptedBytes: 0,
        truncated: false,
        durationSec: 0,
        totalOutputSamples: 0,
        totalStoredSamples: 0,
        totalOverlapSamples: 0,
        netMissingSamplesCompensated: 0,
      },
      sampleRate: {
        minHz: 0,
        maxHz: 0,
        timeWeightedAvgHz: 0,
        distributionPct: {
          low_under_12k: 0,
          mid_12k_24k: 0,
          high_24k_40k: 0,
          full_40k_48k: 0,
          hires_48k_plus: 0
        },
      },
      bitDepthDistributionPct: {
        adpcm3: 0,
        adpcm4: 0,
        uint8: 0,
        int16: 0,
        int24: 0,
        int32: 0,
        float32: 0,
        mdct: 0
      },
      channels: {
        monoFrames: 0,
        lrStereoFrames: 0,
        jointStereoFrames: 0,
        stereoFrames: 0,
        monoTimePct: 0,
        lrStereoTimePct: 0,
        jointStereoTimePct: 0,
        stereoTimePct: 0,
      },
      bitrate: {
        avgKbps: 0,
        minInstantKbps: 0,
        maxInstantKbps: 0,
        uncompressedStereoKbps: 0,
        spaceSavingsPct: 0,
      },
    };
  }

  resetReport() {
    this.rateBucketFrames.fill(0);
    this.rateBucketSeconds.fill(0);
    this.bitDepthFrames.fill(0);
    this.bitDepthSeconds.fill(0);

    const r = this.report;
    r.valid = false;
    r.error = null;
    r.fileSizeBytes = 0;

    r.header.version = 0;
    r.header.bitDepth = 0;
    r.header.isFloat = false;
    r.header.autoBitDepth = false;
    r.header.sampleFormat = 'int16';
    r.header.baseSampleRate = 0;
    r.header.declaredFrames = 0;
    r.header.isLiveStream = false;

    r.infoFrame.present = false;
    r.infoFrame.version = 0;
    r.infoFrame.frameMode = 'unknown';
    r.infoFrame.hasCRC32 = false;
    r.infoFrame.hasFrameCRC16 = false;
    r.infoFrame.hasMetadata = false;
    r.infoFrame.expectedCRC32 = 0;
    r.infoFrame.encoderTag = '';
    r.infoFrame.psychoacoustic = false;

    r.metadata = null;

    r.stream.audioFrames = 0;
    r.stream.corruptedFrames = 0;
    r.stream.recoveredFrames = 0;
    r.stream.skippedCorruptedBytes = 0;
    r.stream.truncated = false;
    r.stream.durationSec = 0;
    r.stream.totalOutputSamples = 0;
    r.stream.totalStoredSamples = 0;
    r.stream.totalOverlapSamples = 0;
    r.stream.netMissingSamplesCompensated = 0;

    r.sampleRate.minHz = 0;
    r.sampleRate.maxHz = 0;
    r.sampleRate.timeWeightedAvgHz = 0;
    r.sampleRate.distributionPct.low_under_12k = 0;
    r.sampleRate.distributionPct.mid_12k_24k = 0;
    r.sampleRate.distributionPct.high_24k_40k = 0;
    r.sampleRate.distributionPct.full_40k_48k = 0;
    r.sampleRate.distributionPct.hires_48k_plus = 0;

    r.bitDepthDistributionPct.adpcm3 = 0;
    r.bitDepthDistributionPct.adpcm4 = 0;
    r.bitDepthDistributionPct.uint8 = 0;
    r.bitDepthDistributionPct.int16 = 0;
    r.bitDepthDistributionPct.int24 = 0;
    r.bitDepthDistributionPct.int32 = 0;
    r.bitDepthDistributionPct.float32 = 0;
    r.bitDepthDistributionPct.mdct = 0;

    r.channels.monoFrames = 0;
    r.channels.lrStereoFrames = 0;
    r.channels.jointStereoFrames = 0;
    r.channels.stereoFrames = 0;
    r.channels.monoTimePct = 0;
    r.channels.lrStereoTimePct = 0;
    r.channels.jointStereoTimePct = 0;
    r.channels.stereoTimePct = 0;

    r.bitrate.avgKbps = 0;
    r.bitrate.minInstantKbps = 0;
    r.bitrate.maxInstantKbps = 0;
    r.bitrate.uncompressedStereoKbps = 0;
    r.bitrate.spaceSavingsPct = 0;
  }

  _checkFrameAt(view, ptr, byteLength, baseSampleRate, fallbackFmtId, is24BitRate = false) {
    const frameHdrSize = is24BitRate ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const infoPayloadSize = is24BitRate ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    const rateBytes = is24BitRate ? 3 : 2;

    if (ptr + frameHdrSize > byteLength) return null;

    const sync = view.getUint16(ptr, true);
    if (sync !== FRAME_SYNC) return null;

    const activeSampleRate = readSampleRate(view, ptr + 2, is24BitRate);
    const rawByte5 = view.getUint8(ptr + 2 + rateBytes);
    const upperFmt = (rawByte5 >>> 4) & 0x0F;
    const channelMode = rawByte5 & 0x0F;
    const sampleCount = view.getUint32(ptr + 3 + rateBytes, true);
    const missingSamples = view.getInt16(ptr + 7 + rateBytes, true);
    const overlapSamples = view.getUint8(ptr + 9 + rateBytes);
    const storedCrc16 = view.getUint16(ptr + 10 + rateBytes, true);

    if (activeSampleRate === 0 && channelMode === CH_INFO) {
      if (sampleCount < infoPayloadSize || sampleCount > 4096 || ptr + frameHdrSize + sampleCount > byteLength) return null;
      if (view.getUint32(ptr + frameHdrSize, false) !== INFO_MAGIC) return null;
      return { isSystem: true, isInfo: true, isMeta: false, totalBytes: frameHdrSize + sampleCount };
    }

    if (activeSampleRate === 0 && channelMode === CH_META) {
      const totalBytes = frameHdrSize + sampleCount;
      if (sampleCount < 16 || sampleCount > 67108864 || ptr + totalBytes > byteLength) return null;
      if (view.getUint32(ptr + frameHdrSize, false) !== META_MAGIC) return null;
      if (storedCrc16 !== 0) {
        const frameBytes = new Uint8Array(view.buffer, view.byteOffset + ptr, totalBytes);
        if (computeFrameCRC16(frameBytes, totalBytes, is24BitRate) !== storedCrc16) return null;
      }
      return { isSystem: true, isInfo: false, isMeta: true, totalBytes };
    }

    if (activeSampleRate < 256 || activeSampleRate > baseSampleRate) return null;
    if (channelMode !== CH_MONO && channelMode !== CH_STEREO_LR && channelMode !== CH_JOINT_MS) return null;
    if (upperFmt > FORMAT_MDCT || sampleCount === 0 || sampleCount > 16384) return null;

    const isMdctStream =
      upperFmt === FORMAT_MDCT ||
      (upperFmt === FORMAT_AUTO && fallbackFmtId === FORMAT_MDCT);
    let payloadBytes = 0;

    if (isMdctStream) {
      if (sampleCount < 128 || sampleCount > 4096 || (sampleCount & (sampleCount - 1)) !== 0) {
        return null;
      }
      const rangePayloadLen = view.getUint16(ptr + 7 + rateBytes, true);
      if (rangePayloadLen < 6) return null;
      payloadBytes = rangePayloadLen;
    } else {
      const maxAllowedMissing = Math.max(64, Math.ceil(baseSampleRate / activeSampleRate) + 2);
      if (Math.abs(missingSamples) > maxAllowedMissing) return null;
      const { formatId } = DPCMDecoder._resolveFrameFormat(rawByte5, fallbackFmtId);
      const physCh = channelMode === CH_MONO ? 1 : 2;
      payloadBytes = calcFramePayloadBytes(sampleCount, physCh, formatId);
    }

    const resolved = DPCMDecoder._resolveFrameFormat(rawByte5, fallbackFmtId);
    const formatId = isMdctStream ? FORMAT_MDCT : resolved.formatId;
    const totalBytes = frameHdrSize + payloadBytes;
    if (ptr + totalBytes > byteLength) return null;

    if (storedCrc16 !== 0) {
      const frameBytes = new Uint8Array(view.buffer, view.byteOffset + ptr, totalBytes);
      if (computeFrameCRC16(frameBytes, totalBytes, is24BitRate) !== storedCrc16) return null;
    }

    return {
      isSystem: false,
      isInfo: false,
      isMeta: false,
      totalBytes,
      activeSampleRate,
      channelMode,
      formatId,
      sampleCount,
      missingSamples: isMdctStream ? 0 : missingSamples,
      overlapSamples,
      hasCrc16: storedCrc16 !== 0,
    };
  }

  inspect(dpcmInput, deepScan = true) {
    this.resetReport();
    const r = this.report;

    const buffer = dpcmInput instanceof Uint8Array ? dpcmInput.buffer : dpcmInput;
    const baseOffset = dpcmInput instanceof Uint8Array ? dpcmInput.byteOffset : 0;
    const byteLength = dpcmInput instanceof Uint8Array ? dpcmInput.byteLength : dpcmInput.byteLength;
    r.fileSizeBytes = byteLength;

    if (byteLength < GLOBAL_HEADER_SIZE_16) {
      r.error = 'File size smaller than 12-byte DPCM Global Header.';
      return r;
    }

    const view = new DataView(buffer, baseOffset, byteLength);
    const magic = view.getUint32(0, false);
    if (magic !== DPCM_MAGIC) {
      r.error = `Invalid Magic Number: expected 0x4450434D ("DPCM"), got 0x${magic.toString(16)}`;
      return r;
    }

    const version = view.getUint8(4);
    if (version !== DPCM_VERSION) {
      r.error = `Unsupported DPCM version: ${version} (expected ${DPCM_VERSION})`;
      return r;
    }

    const fmt = parseHeaderByte5(view.getUint8(5));
    const is24 = fmt.is24BitRate;
    const globalHdrSize = is24 ? GLOBAL_HEADER_SIZE_24 : GLOBAL_HEADER_SIZE_16;
    const frameHdrSize = is24 ? FRAME_HEADER_SIZE_24 : FRAME_HEADER_SIZE_16;
    const infoPayloadSize = is24 ? INFO_PAYLOAD_SIZE_24 : INFO_PAYLOAD_SIZE_16;
    const rateBytes = is24 ? 3 : 2;

    if (byteLength < globalHdrSize) {
      r.error = `File size smaller than ${globalHdrSize}-byte DPCM Global Header.`;
      return r;
    }

    const isAutoBitDepth = fmt.formatId === FORMAT_AUTO;
    const refPcmBitDepth = (isAutoBitDepth || fmt.isAdpcm) ? 16 : fmt.bitDepth;
    const baseSampleRate = readSampleRate(view, 6, is24);
    const declaredFrames = view.getUint32(6 + rateBytes, true);
    const isLiveStream = declaredFrames === LIVE_STREAM_FRAME_COUNT;

    r.header.version = version;
    r.header.is24BitRate = is24;
    r.header.bitDepth = isAutoBitDepth ? 'auto' : fmt.bitDepth;
    r.header.isFloat = fmt.isFloat;
    r.header.isAdpcm = fmt.isAdpcm;
    r.header.autoBitDepth = isAutoBitDepth;
    r.header.sampleFormat = fmt.sampleFormat;
    r.header.baseSampleRate = baseSampleRate;
    r.header.declaredFrames = declaredFrames;
    r.header.isLiveStream = isLiveStream;

    let audioStartOffset = globalHdrSize;
    let expectedAudioFrames = isLiveStream ? 0x7FFFFFFF : declaredFrames;
    let metaFrameCount = 0;

    // 1. Scan Leading System Frames (INFO & ID3v2.4-style META)
    let sysPtr = globalHdrSize;
    while (sysPtr + frameHdrSize <= byteLength) {
      const fSync = view.getUint16(sysPtr, true);
      const fRate = readSampleRate(view, sysPtr + 2, is24);
      const fCh = view.getUint8(sysPtr + 2 + rateBytes) & 0x0F;
      const fPayloadLen = view.getUint32(sysPtr + 3 + rateBytes, true);
      const p = sysPtr + frameHdrSize;
      const frameEnd = p + fPayloadLen;

      if (fSync !== FRAME_SYNC || fRate !== 0 || frameEnd > byteLength) break;

      if (fCh === CH_INFO && fPayloadLen >= infoPayloadSize && view.getUint32(p, false) === INFO_MAGIC) {
        r.infoFrame.present = true;
        r.infoFrame.version = view.getUint16(p + 4, true);
        const flags = view.getUint16(p + 6, true);
        r.infoFrame.frameMode = (flags & 1) ? 'auto' : 'fixed';
        r.infoFrame.hasCRC32 = (flags & 2) !== 0;
        r.infoFrame.hasFrameCRC16 = (flags & 0x20) !== 0;
        r.infoFrame.hasMetadata = (flags & 0x40) !== 0;
        r.infoFrame.psychoacoustic = (flags & 0x80) !== 0;

        expectedAudioFrames = view.getUint32(p + 8, true);
        r.stream.audioFrames = expectedAudioFrames;
        r.stream.totalOutputSamples = view.getUint32(p + 12, true);
        r.stream.totalStoredSamples = view.getUint32(p + 16, true);
        r.stream.durationSec = view.getFloat64(p + 20, true);

        r.sampleRate.minHz = readSampleRate(view, p + 28, is24);
        r.sampleRate.maxHz = readSampleRate(view, p + 28 + rateBytes, is24);
        r.sampleRate.timeWeightedAvgHz = readSampleRate(view, p + 28 + rateBytes * 2, is24);

        const tail = p + 28 + rateBytes * 3;
        r.channels.monoFrames = view.getUint32(tail, true);
        r.channels.stereoFrames = view.getUint32(tail + 4, true);
        r.infoFrame.expectedCRC32 = view.getUint32(tail + 12, true);

        let tagStr = '';
        for (let i = 0; i < 14; i++) {
          const ch = view.getUint8(tail + 16 + i);
          if (ch === 0) break;
          tagStr += String.fromCharCode(ch);
        }
        r.infoFrame.encoderTag = tagStr;

        audioStartOffset = frameEnd;
        sysPtr = frameEnd;
        continue;
      }

      if (fCh === CH_META && fPayloadLen >= 16 && view.getUint32(p, false) === META_MAGIC) {
        r.infoFrame.hasMetadata = true;
        metaFrameCount++;
        const payloadBytes = new Uint8Array(buffer, baseOffset + p, fPayloadLen);
        r.metadata = DPCMMetadata.decodePayload(payloadBytes);
        audioStartOffset = frameEnd;
        sysPtr = frameEnd;
        continue;
      }

      break;
    }

    if (!r.infoFrame.present && !isLiveStream && metaFrameCount > 0) {
      expectedAudioFrames = Math.max(0, declaredFrames - metaFrameCount);
    }

    if (r.infoFrame.present && !deepScan) {
      r.valid = true;
      if (r.stream.durationSec > 0) {
        const avgKbps = (byteLength * 8.0) / (r.stream.durationSec * 1000.0);
        const uncompressedStereoKbps = (baseSampleRate * 2 * refPcmBitDepth) / 1000.0;
        r.bitrate.avgKbps = +avgKbps.toFixed(2);
        r.bitrate.uncompressedStereoKbps = +uncompressedStereoKbps.toFixed(2);
        r.bitrate.spaceSavingsPct = +((1.0 - avgKbps / uncompressedStereoKbps) * 100.0).toFixed(2);
      }
      return r;
    }

    // 2. Full Audio Frame Scan with Auto-Resync Recovery Reporting
    let ptr = audioStartOffset;
    let parsedFrames = 0;
    let corruptedFrames = 0;
    let recoveredFrames = 0;
    let skippedCorruptedBytes = 0;
    let totalDurationSec = 0.0;
    let totalStoredSamples = 0;
    let totalExactOutSamples = 0;
    let totalOverlapSamples = 0;
    let netMissingCompensated = 0;
    let mdctExactOutCursor = 0.0;
    let mdctSegFrameIdx = 0;
    let mdctSegPrevRate = -1;
    let mdctSegFrames = 0;
    let monoFrames = 0;
    let lrStereoFrames = 0;
    let jointStereoFrames = 0;
    let monoDurationSec = 0.0;
    let lrStereoDurationSec = 0.0;
    let jointStereoDurationSec = 0.0;

    let minHz = Infinity;
    let maxHz = 0;
    let sumHzTimeWeighted = 0.0;
    let minInstantKbps = Infinity;
    let maxInstantKbps = 0;

    while (ptr + frameHdrSize <= byteLength) {
      const fInfo = this._checkFrameAt(view, ptr, byteLength, baseSampleRate, fmt.formatId, is24);
      if (!fInfo) {
        corruptedFrames++;
        if (!r.error) {
          r.error = `Corrupted frame detected at byte offset ${ptr}`;
        }
        let foundNext = -1;
        const maxScan = byteLength - frameHdrSize;
        for (let scan = ptr + 1; scan <= maxScan; scan++) {
          if (view.getUint8(scan) === 0x55 && view.getUint8(scan + 1) === 0xAA) {
            if (this._checkFrameAt(view, scan, byteLength, baseSampleRate, fmt.formatId, is24)) {
              foundNext = scan;
              break;
            }
          }
        }
        if (foundNext > ptr) {
          skippedCorruptedBytes += (foundNext - ptr);
          recoveredFrames++;
          ptr = foundNext;
          continue;
        } else {
          skippedCorruptedBytes += (byteLength - ptr);
          break;
        }
      }

      if (fInfo.isSystem) {
        if (fInfo.isMeta && !r.metadata) {
          r.infoFrame.hasMetadata = true;
          const pBytes = new Uint8Array(buffer, baseOffset + ptr + frameHdrSize, fInfo.totalBytes - frameHdrSize);
          r.metadata = DPCMMetadata.decodePayload(pBytes);
        }
        ptr += fInfo.totalBytes;
        continue;
      }

      if (fInfo.hasCrc16) {
        r.infoFrame.hasFrameCRC16 = true;
      }

      const activeSampleRate = fInfo.activeSampleRate;
      const channelMode = fInfo.channelMode;
      const sampleCount = fInfo.sampleCount;
      const missingSamples = fInfo.missingSamples;
      const overlapSamples = fInfo.overlapSamples;
      const frameTotalBytes = fInfo.totalBytes;

      const stepRatio = activeSampleRate / baseSampleRate;
      const baseDecoded = activeSampleRate === baseSampleRate
        ? sampleCount
        : Math.max(1, Math.round(sampleCount / stepRatio));
      const fullDecodedLen = Math.max(1, baseDecoded + missingSamples);

      let exactFrameOutSamples;
      let effectiveOverlap = overlapSamples;
      if (fInfo.formatId === FORMAT_MDCT) {
        effectiveOverlap = Math.round((sampleCount * baseSampleRate) / activeSampleRate);
        if (mdctSegFrames === 0) {
          mdctExactOutCursor = 0.0;
          exactFrameOutSamples = 0;
        } else {
          const nextExact = mdctExactOutCursor + (sampleCount * baseSampleRate) / activeSampleRate;
          const frameBaseSamples = Math.round(nextExact) - Math.round(mdctExactOutCursor);
          mdctExactOutCursor = nextExact;
          if (r.infoFrame.present && r.stream.totalOutputSamples > 0) {
            const remSamples = Math.max(0, r.stream.totalOutputSamples - totalExactOutSamples);
            exactFrameOutSamples = Math.min(frameBaseSamples, remSamples);
          } else {
            exactFrameOutSamples = frameBaseSamples;
          }
        }
        mdctSegFrames++;
      } else {
        mdctSegFrames = 0;
        exactFrameOutSamples = Math.max(1, fullDecodedLen - overlapSamples);
      }

      const frameDurationSec = exactFrameOutSamples / baseSampleRate;

      totalDurationSec += frameDurationSec;
      totalStoredSamples += sampleCount;
      totalExactOutSamples += exactFrameOutSamples;
      totalOverlapSamples += effectiveOverlap;
      netMissingCompensated += missingSamples;

      if (activeSampleRate < minHz) minHz = activeSampleRate;
      if (activeSampleRate > maxHz) maxHz = activeSampleRate;
      sumHzTimeWeighted += activeSampleRate * frameDurationSec;

      if (frameDurationSec > 0) {
        const effectiveKbpsDurationSec = fInfo.formatId === FORMAT_MDCT
          ? (sampleCount / activeSampleRate)
          : frameDurationSec;
        const instantKbps = (frameTotalBytes * 8.0) / (effectiveKbpsDurationSec * 1000.0);
        if (instantKbps < minInstantKbps) minInstantKbps = instantKbps;
        if (instantKbps > maxInstantKbps) maxInstantKbps = instantKbps;
      }

      if (fInfo.formatId >= 1 && fInfo.formatId <= 8) {
        this.bitDepthFrames[fInfo.formatId]++;
        this.bitDepthSeconds[fInfo.formatId] += frameDurationSec;
      }

      if (channelMode === CH_MONO) {
        monoFrames++;
        monoDurationSec += frameDurationSec;
      } else if (channelMode === CH_JOINT_MS) {
        jointStereoFrames++;
        jointStereoDurationSec += frameDurationSec;
      } else {
        lrStereoFrames++;
        lrStereoDurationSec += frameDurationSec;
      }

      const bucket =
        activeSampleRate < 12000 ? 0 :
        activeSampleRate < 24000 ? 1 :
        activeSampleRate < 40000 ? 2 :
        activeSampleRate <= 48000 ? 3 : 4;

      this.rateBucketFrames[bucket]++;
      this.rateBucketSeconds[bucket] += frameDurationSec;

      ptr += frameTotalBytes;
      parsedFrames++;
    }

    if (!isLiveStream && parsedFrames < expectedAudioFrames && !r.error) {
      r.stream.truncated = true;
      r.error = `Expected ${expectedAudioFrames} audio frames, EOF reached at ${parsedFrames}`;
    }

    r.valid = corruptedFrames === 0 && !r.stream.truncated && (parsedFrames > 0 || isLiveStream);
    r.stream.audioFrames = parsedFrames;
    r.stream.corruptedFrames = corruptedFrames;
    r.stream.recoveredFrames = recoveredFrames;
    r.stream.skippedCorruptedBytes = skippedCorruptedBytes;
    r.stream.durationSec = totalDurationSec;
    r.stream.totalOutputSamples = totalExactOutSamples;
    r.stream.totalStoredSamples = totalStoredSamples;
    r.stream.totalOverlapSamples = totalOverlapSamples;
    r.stream.netMissingSamplesCompensated = netMissingCompensated;

    if (parsedFrames > 0 && totalDurationSec > 0) {
      r.sampleRate.minHz = minHz;
      r.sampleRate.maxHz = maxHz;
      r.sampleRate.timeWeightedAvgHz = Math.round(sumHzTimeWeighted / totalDurationSec);

      const invDurPct = 100.0 / totalDurationSec;
      r.sampleRate.distributionPct.low_under_12k = +(this.rateBucketSeconds[0] * invDurPct).toFixed(2);
      r.sampleRate.distributionPct.mid_12k_24k = +(this.rateBucketSeconds[1] * invDurPct).toFixed(2);
      r.sampleRate.distributionPct.high_24k_40k = +(this.rateBucketSeconds[2] * invDurPct).toFixed(2);
      r.sampleRate.distributionPct.full_40k_48k = +(this.rateBucketSeconds[3] * invDurPct).toFixed(2);
      r.sampleRate.distributionPct.hires_48k_plus = +(this.rateBucketSeconds[4] * invDurPct).toFixed(2);

      r.bitDepthDistributionPct.adpcm3 = +(this.bitDepthSeconds[FORMAT_ADPCM3] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.adpcm4 = +(this.bitDepthSeconds[FORMAT_ADPCM4] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.uint8 = +(this.bitDepthSeconds[FORMAT_UINT8] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.int16 = +(this.bitDepthSeconds[FORMAT_INT16] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.int24 = +(this.bitDepthSeconds[FORMAT_INT24] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.int32 = +(this.bitDepthSeconds[FORMAT_INT32] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.float32 = +(this.bitDepthSeconds[FORMAT_FLOAT32] * invDurPct).toFixed(2);
      r.bitDepthDistributionPct.mdct = +(this.bitDepthSeconds[FORMAT_MDCT] * invDurPct).toFixed(2);

      r.channels.monoFrames = monoFrames;
      r.channels.lrStereoFrames = lrStereoFrames;
      r.channels.jointStereoFrames = jointStereoFrames;
      r.channels.stereoFrames = lrStereoFrames + jointStereoFrames;
      r.channels.monoTimePct = +(monoDurationSec * invDurPct).toFixed(2);
      r.channels.lrStereoTimePct = +(lrStereoDurationSec * invDurPct).toFixed(2);
      r.channels.jointStereoTimePct = +(jointStereoDurationSec * invDurPct).toFixed(2);
      r.channels.stereoTimePct = +((lrStereoDurationSec + jointStereoDurationSec) * invDurPct).toFixed(2);

      const avgKbps = (byteLength * 8.0) / (totalDurationSec * 1000.0);
      const uncompressedStereoKbps = (baseSampleRate * 2 * refPcmBitDepth) / 1000.0;

      r.bitrate.avgKbps = +avgKbps.toFixed(2);
      r.bitrate.minInstantKbps = +(minInstantKbps === Infinity ? 0 : minInstantKbps).toFixed(2);
      r.bitrate.maxInstantKbps = +maxInstantKbps.toFixed(2);
      r.bitrate.uncompressedStereoKbps = +uncompressedStereoKbps.toFixed(2);
      r.bitrate.spaceSavingsPct = +((1.0 - avgKbps / uncompressedStereoKbps) * 100.0).toFixed(2);
    }

    return r;
  }

  formatSummary(dpcmInput, deepScan = true) {
    const info = this.inspect(dpcmInput, deepScan);
    // Round the TOTAL duration to milliseconds first, then split — rounding
    // only the seconds remainder yields "60.000" (e.g. "1:60.000").
    const totalMs = Math.round(info.stream.durationSec * 1000);
    const mins = Math.floor(totalMs / 60000);
    const secs = ((totalMs % 60000) / 1000).toFixed(3).padStart(6, '0');
    const bd = info.bitDepthDistributionPct;
    const fmtLabel = info.header.sampleFormat === 'mdct'
      ? `Pure MDCT (Dynamic Sample Rate, Dynamic SFB Quantizer, & Bit Reservoir)`
      : info.header.autoBitDepth
        ? `AUTO Bit-Depth (3a:${bd.adpcm3}% | 4a:${bd.adpcm4}% | 8u:${bd.uint8}% | 16s:${bd.int16}% | 24s:${bd.int24}% | 32s:${bd.int32}% | 32f:${bd.float32}% | mdct:${bd.mdct}%)`
        : `${info.header.bitDepth}-bit ${info.header.sampleFormat.startsWith('adpcm') ? 'IMA ADPCM' : (info.header.isFloat ? 'floating-point' : (info.header.bitDepth === 8 ? 'unsigned' : 'signed'))} (${info.header.sampleFormat})`;

    const statusLine = info.valid
      ? 'VALID'
      : `RECOVERABLE / INVALID (${info.error} | recovered=${info.stream.recoveredFrames}f, skipped=${info.stream.skippedCorruptedBytes}B)`;

    const lines = [
      `=== .DPCM STREAM METADATA ===`,
      `Status          : ${statusLine}`,
      `Format          : DPCM v${info.header.version} | ${fmtLabel} | Base ${info.header.baseSampleRate} Hz`,
      `Stream Mode     : ${info.header.isLiveStream ? 'LIVE STREAM (Unbounded)' : (info.infoFrame.present ? `FILE (${info.infoFrame.encoderTag} | mode=${info.infoFrame.frameMode} | CRC32=0x${info.infoFrame.expectedCRC32.toString(16).toUpperCase()} | CRC16=${info.infoFrame.hasFrameCRC16 ? 'ON' : 'OFF'} | ID3Meta=${info.infoFrame.hasMetadata ? 'YES' : 'NO'})` : 'LEGACY STREAM')}`,
      `Duration        : ${mins}:${secs} (${info.stream.durationSec.toFixed(3)}s | ${info.stream.totalOutputSamples} out samples | overlap=${info.stream.totalOverlapSamples} | delta=${info.stream.netMissingSamplesCompensated})`,
      `Audio Frames    : ${info.stream.audioFrames} valid frames | ${info.stream.recoveredFrames} recovered (${info.stream.skippedCorruptedBytes} corrupt bytes skipped)`,
      `Dynamic Rate    : Min ${info.sampleRate.minHz} Hz | Avg ${info.sampleRate.timeWeightedAvgHz} Hz | Max ${info.sampleRate.maxHz} Hz`,
      `Channel Folding : Mono ${info.channels.monoTimePct}% (${info.channels.monoFrames}f) | Joint M/S ${info.channels.jointStereoTimePct}% (${info.channels.jointStereoFrames}f) | L/R ${info.channels.lrStereoTimePct}% (${info.channels.lrStereoFrames}f)`,
      `Bitrate         : Avg ${info.bitrate.avgKbps} kbps (${info.bitrate.spaceSavingsPct}% saved vs ${info.bitrate.uncompressedStereoKbps} kbps Stereo PCM)`,
    ];

    if (info.metadata) {
      const m = info.metadata;
      const tagParts = [];
      if (m.title) tagParts.push(`Title="${m.title}"`);
      if (m.artist) tagParts.push(`Artist="${m.artist}"`);
      if (m.album) tagParts.push(`Album="${m.album}"`);
      if (m.track) tagParts.push(`Track=${m.track}`);
      if (m.date) tagParts.push(`Date=${m.date}`);
      if (m.genre) tagParts.push(`Genre="${m.genre}"`);
      if (m.bpm) tagParts.push(`BPM=${m.bpm}`);
      if (m.initialKey) tagParts.push(`Key=${m.initialKey}`);
      if (m.pictures && m.pictures.length > 0) {
        tagParts.push(`CoverArt=${m.pictures.length} (${m.pictures[0].mimeType}, ${m.pictures[0].byteLength}B)`);
      }
      if (m.chapters && m.chapters.length > 0) {
        tagParts.push(`Chapters=${m.chapters.length}`);
      }
      lines.push(`ID3v2.4 Tags    : ${tagParts.join(' | ') || `${m.rawFrames.length} raw frames`}`);
    }

    return lines.join('\n');
  }
}

// ============================================================================
// 4. DPCM PLAYER (AudioWorklet with Underrun Fade-Out, Corrupt Resilience & Tags)
// ============================================================================
// Playback volume / rate sanitizers. These are also interpolated into the
// worklet source below (the worklet cannot see this scope), so keep them
// free of external references. Volume is a linear gain with NO ceiling:
// any finite value >= 0 is accepted (0 = silent). Only NaN (ignored, falls
// back to 1.0) and +Infinity are remapped, the latter to a huge finite
// gain so sample arithmetic stays finite. Playback rate is a signed
// float clamped to [-16, 16] (negative = reverse).
function sanitizePlayerVolume(v) {
  const n = Number(v);
  if (Number.isNaN(n)) return 1.0;
  if (n < 0) return 0;
  return Number.isFinite(n) ? n : 1e9;
}
function sanitizePlayerRate(v) {
  // Signed varispeed float (negative = reverse playback), clamped to
  // [-16, 16] to bound the interpolation work per quantum. Rate 0 is
  // invalid (no direction of travel) and falls back to 1.0; out-of-range
  // values clamp (including +/-Infinity).
  const n = Number(v);
  if (Number.isNaN(n) || n === 0) return 1.0;
  if (n > 16) return 16;
  if (n < -16) return -16;
  return n;
}
function applyPlayerGain(sample, gain) {
  const g = sample * gain;
  if (Number.isFinite(g)) return g;
  if (sample === 0 || gain === 0) return 0;
  return sample > 0 ? 1e30 : -1e30;
}

class DPCMPlayer {
  constructor(options = {}) {
    this.externalContext = options.audioContext || null;
    this.ctx = options.audioContext || null;
    this.maxDurationSec = options.maxDurationSec || 600;
    this.initialVolume = sanitizePlayerVolume(options.volume ?? 1.0);
    this.playbackRate = sanitizePlayerRate(options.playbackRate ?? 1.0);
    this.suppressNoise = options.suppressNoise ?? true;

    this.workletNode = null;
    this.gainNode = null;
    this.workletRegistered = false;

    this.inspector = typeof DPCMInspector !== 'undefined' ? new DPCMInspector() : null;
    this.metadata = null;
    this.tags = null;
    this.dpcmBuffer = null;

    this.isLoaded = false;
    this.isPlaying = false;
    this.isLiveStream = false;
    this.durationSec = 0;
    this.totalSamples = 0;
    this.baseSampleRate = 48000;
    this.currentSample = 0;

    this.telemetry = {
      currentTimeSec: 0,
      currentSample: 0,
      activeSampleRate: 0,
      channelMode: CH_STEREO_LR,
      frameFormatId: FORMAT_INT16,
      instantKbps: 0,
      bufferHealthSamples: 0,
      recoveredFrames: 0,
      skippedCorruptedBytes: 0,
      playbackRate: this.playbackRate,
      volume: this.initialVolume,
    };

    this.onLoad = null;
    this.onTimeUpdate = null;
    this.onPlay = null;
    this.onPause = null;
    this.onEnded = null;
    this.onError = null;
  }

  _buildWorkletBlobURL() {
    if (typeof DPCMDecoder === 'undefined') {
      throw new Error('DPCMDecoder not found. Ensure dpcm.js is loaded before DPCMPlayer.');
    }

    const workletSource = `
      const DPCM_MAGIC = 0x4450434D;
      const INFO_MAGIC = 0x494E464F;
      const META_MAGIC = 0x4D455441;
      const DPCM_VERSION = 1;
      const FRAME_SYNC = 0xAA55;
      const LIVE_STREAM_FRAME_COUNT = 0xFFFFFFFF;
      const GLOBAL_HEADER_SIZE_16 = 12;
      const GLOBAL_HEADER_SIZE_24 = 13;
      const FRAME_HEADER_SIZE_16 = 14;
      const FRAME_HEADER_SIZE_24 = 15;
      const INFO_PAYLOAD_SIZE_16 = 64;
      const INFO_PAYLOAD_SIZE_24 = 67;
      const RATE_24BIT_MASK = 0xC0;

      const FORMAT_AUTO = 0;
      const FORMAT_UINT8 = 1;
      const FORMAT_INT16 = 2;
      const FORMAT_INT24 = 3;
      const FORMAT_INT32 = 4;
      const FORMAT_FLOAT32 = 5;
      const FORMAT_ADPCM4 = 6;
      const FORMAT_ADPCM3 = 7;
      const FORMAT_MDCT = 8;
      const FORMAT_META_BY_ID = ${JSON.stringify(FORMAT_META_BY_ID)};
      const IMA_INDEX_TABLE_4 = new Int8Array([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);
      const IMA_INDEX_TABLE_3 = new Int8Array([-1, -1, 1, 2, -1, -1, 1, 2]);
      const IMA_STEP_TABLE = new Int16Array([${IMA_STEP_TABLE.join(',')}]);

      const CRC16_TABLE = new Uint16Array(256);
      for (let i = 0; i < 256; i++) {
        let crc = i << 8;
        for (let k = 0; k < 8; k++) {
          crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
        }
        CRC16_TABLE[i] = crc & 0xFFFF;
      }

      ${is24BitGlobalByte5.toString()}
      ${readUint24LE.toString()}
      ${writeUint24LE.toString()}
      ${readSampleRate.toString()}
      ${writeSampleRate.toString()}
      ${computeFrameCRC16.toString()}
      ${calcFramePayloadBytes.toString()}
      
      const MDCT_BLOCK_LONG = 0;
      const MDCT_BLOCK_START = 1;
      const MDCT_BLOCK_SHORT = 2;
      const MDCT_BLOCK_STOP = 3;
      
      const MDCT_SFB_RATIOS = new Float32Array([${MDCT_SFB_RATIOS.join(',')}]);
      const MDCT_SF_SCALE_TABLE = new Float64Array([${MDCT_SF_SCALE_TABLE.join(',')}]);
      const MDCT_INV_SF_SCALE_TABLE = new Float64Array([${MDCT_INV_SF_SCALE_TABLE.join(',')}]);
      const MDCT_GAIN_STEP_TABLE = new Float64Array([${MDCT_GAIN_STEP_TABLE.join(',')}]);
      const MDCT_INV_GAIN_STEP_TABLE = new Float64Array([${MDCT_INV_GAIN_STEP_TABLE.join(',')}]);
      const MDCT_QUANT34_LUT = new Uint16Array([${MDCT_QUANT34_LUT.join(',')}]);
      const MDCT_QUANT34_TRANSIENT_LUT = new Uint16Array([${MDCT_QUANT34_TRANSIENT_LUT.join(',')}]);
      const MDCT_QUANT34_HIFI_LUT = new Uint16Array([${MDCT_QUANT34_HIFI_LUT.join(',')}]);
      const MDCT_QUANT34_NOISE_LUT = new Uint16Array([${MDCT_QUANT34_NOISE_LUT.join(',')}]);

      ${getMdctBitsForFormat.toString()}
      ${calcMdctPayloadBytes.toString()}
      ${DPCMRangeCoder.toString()}
      ${FastDCT4.toString()}
      ${PureMDCTCore.toString()}

      const CH_INFO = 0;
      const CH_MONO = 1;
      const CH_STEREO_LR = 2;
      const CH_JOINT_MS = 3;
      const CH_META = 4;

      const INV_128 = 1.0 / 128.0;
      const INV_32768 = 1.0 / 32768.0;
      const INV_8388608 = 1.0 / 8388608.0;
      const INV_2147483648 = 1.0 / 2147483648.0;

      ${DPCMDecoder.toString()}

      ${sanitizePlayerVolume.toString()}
      ${sanitizePlayerRate.toString()}
      ${applyPlayerGain.toString()}

      class DPCMWorkletProcessor extends AudioWorkletProcessor {
        constructor(options) {
          super();
          const opts = (options && options.processorOptions) || {};
          const maxDur = opts.maxDurationSec || 600;

          this.decoder = new DPCMDecoder({
            maxOutputDurationSec: maxDur,
            defaultSampleRate: sampleRate,
            suppressNoise: opts.suppressNoise ?? true,
          });

          // Playback gain / varispeed, applied inside process() below.
          this.volume = sanitizePlayerVolume(opts.volume ?? 1.0);
          this.playbackRate = sanitizePlayerRate(opts.playbackRate ?? 1.0);
          // Absolute source-sample position of the next output sample
          // (fractional) and of the ring read head (this._ringBaseAbs).
          this._posAbs = 0;
          this._ringBaseAbs = 0;
          // History of already-consumed source samples (absolute-indexed,
          // circular), so a negative playback rate can read backwards
          // behind the ring read head. Bounded to 2^18 samples.
          this._histSize = 1 << 18;
          this._histMask = this._histSize - 1;
          this._histL = new Float32Array(this._histSize);
          this._histR = new Float32Array(this._histSize);
          this._histBaseAbs = 0;  // absolute index of oldest retained sample
          this._histCount = 0;
          this._fetchOut = [0, 0];

          this.ringSize = 65536;
          this.maxRingSize = 262144;
          this.ringMask = this.ringSize - 1;
          this.ringL = new Float32Array(this.ringSize);
          this.ringR = new Float32Array(this.ringSize);
          this.ringReadIdx = 0;
          this.ringWriteIdx = 0;
          this.ringAvailable = 0;
          this.prebufferTarget = Math.max(2048, Math.round(sampleRate * 0.12)); // ~120ms jitter buffer
          this.isBuffering = true;

          this.tempFrameL = new Float32Array(65536);
          this.tempFrameR = new Float32Array(65536);

          this.mode = 'idle';
          this.dpcmBytes = null;
          this.dpcmView = null;
          this.headerInfo = null;

          this.readByteOffset = GLOBAL_HEADER_SIZE_16;
          this.framesDecoded = 0;
          this.playing = false;
          this.ended = false;
          this.streamEnded = false;
          this.currentSample = 0;

          this.lastEmittedL = 0.0;
          this.lastEmittedR = 0.0;

          this.activeSampleRate = sampleRate;
          this.channelMode = CH_STEREO_LR;
          this.frameFormatId = FORMAT_INT16;
          this.instantKbps = 0;
          this.quantumCounter = 0;

          this.telemetryMsg = {
            type: 'telemetry',
            currentSample: 0,
            activeSampleRate: 0,
            channelMode: CH_STEREO_LR,
            frameFormatId: FORMAT_INT16,
            instantKbps: 0,
            bufferHealthSamples: 0,
            recoveredFrames: 0,
            skippedCorruptedBytes: 0,
            playbackRate: this.playbackRate,
            volume: this.volume,
          };

          this.port.onmessage = (e) => this._handleMessage(e.data);
        }

        _handleMessage(msg) {
          if (!msg) return;

          if (msg.type === 'load') {
            this.mode = 'file';
            this.dpcmBytes = new Uint8Array(msg.buffer);
            this.dpcmView = new DataView(
              this.dpcmBytes.buffer,
              this.dpcmBytes.byteOffset,
              this.dpcmBytes.byteLength
            );
            this.decoder.reset();
            this.headerInfo = this.decoder.parseGlobalHeader(this.dpcmView);
            this.decoder.buildSeekTable(this.dpcmBytes);

            this._flushRing();
            this.readByteOffset = this.headerInfo.audioStartByteOffset;
            this.framesDecoded = 0;
            this.currentSample = 0;
            this.lastEmittedL = 0.0;
            this.lastEmittedR = 0.0;
            this.ended = false;
            this.streamEnded = false;
            this.playing = Boolean(msg.autoPlay);
            if (msg.volume !== undefined) this.volume = sanitizePlayerVolume(msg.volume);
            if (msg.playbackRate !== undefined) this.playbackRate = sanitizePlayerRate(msg.playbackRate);

            const rateScale = this.headerInfo.baseSampleRate > 0
              ? (sampleRate / this.headerInfo.baseSampleRate)
               : 1;
            this._totalPushedSamples = 0;
            this._maxStreamSamples = (this.headerInfo.hasInfoFrame && this.headerInfo.totalOutputSamples > 0)
              ? Math.round(this.headerInfo.totalOutputSamples * rateScale)
              : Infinity;
            this._fillRingBuffer(0);
            if (this.playbackRate < 0) {
              // Reverse playback of a freshly loaded track starts at its end.
              const total = Math.round(this.decoder.totalIndexedOutputSamples * rateScale);
              if (total > 0) this._seekInternal(total - 1, false);
            }
            this.port.postMessage({
              type: 'ready',
              totalSamples: Math.round(this.decoder.totalIndexedOutputSamples * rateScale),
              baseSampleRate: sampleRate,
              isLiveStream: false,
            });
          } else if (msg.type === 'startStream') {
            this.mode = 'stream';
            this.dpcmBytes = null;
            this.dpcmView = null;
            this.headerInfo = null;
            this.decoder.reset();
            this._flushRing();
            this.framesDecoded = 0;
            this.currentSample = 0;
            this.lastEmittedL = 0.0;
            this.lastEmittedR = 0.0;
            this.ended = false;
            this.streamEnded = false;
            this.playing = Boolean(msg.autoPlay);
            this._totalPushedSamples = 0;
            this._maxStreamSamples = Infinity;
            if (msg.volume !== undefined) this.volume = sanitizePlayerVolume(msg.volume);
            if (msg.playbackRate !== undefined) this.playbackRate = sanitizePlayerRate(msg.playbackRate);

            this.port.postMessage({
              type: 'ready',
              totalSamples: 0,
              baseSampleRate: sampleRate,
              isLiveStream: true,
            });
          } else if (msg.type === 'feedStream') {
            if (this.mode !== 'stream' || !msg.buffer) return;
            const chunk = new Uint8Array(msg.buffer);
            const res = this.decoder.decodeStreamChunk(chunk);

            if (!this.headerInfo && this.decoder.streamHeaderParsed) {
              this.headerInfo = this.decoder.headerInfo;
            }

            if (res.framesDecoded > 0) {
              this.activeSampleRate = this.decoder.lastActiveSampleRate;
              this.channelMode = this.decoder.lastChannelMode;
              this.frameFormatId = this.decoder.lastFrameFormatId;
              const baseRate = res.sampleRate || sampleRate;
              const durSec = res.left.length / baseRate;
              if (durSec > 0) {
                this.instantKbps = (res.bytesConsumed * 8.0) / (durSec * 1000.0);
              }
              this._pushSamplesToRing(res.left, res.right, res.left.length);
            }
          } else if (msg.type === 'endStream') {
            const tailRes = this.decoder.flushStream();
            if (tailRes.left.length > 0) {
              this._pushSamplesToRing(tailRes.left, tailRes.right, tailRes.left.length);
            }
            this.streamEnded = true;
          } else if (msg.type === 'play') {
            if (this.mode === 'file' && this.ended && this.dpcmBytes) {
              this._seekInternal(0, false);
            }
            this.playing = true;
            this.ended = false;
          } else if (msg.type === 'pause') {
            this.playing = false;
          } else if (msg.type === 'stop') {
            this.playing = false;
            this.lastEmittedL = 0.0;
            this.lastEmittedR = 0.0;
            if (this.mode === 'file' && this.dpcmBytes) {
              this._seekInternal(0, false);
            } else if (this.mode === 'stream') {
              this._flushRing();
              this.currentSample = 0;
            }
          } else if (msg.type === 'seek') {
            if (this.mode === 'file' && this.dpcmBytes) {
              this._seekInternal(msg.targetSample, this.playing);
            }
          } else if (msg.type === 'setSuppressNoise') {
            this.decoder.setSuppressNoise(msg.suppressNoise);
          } else if (msg.type === 'setVolume') {
            this.volume = sanitizePlayerVolume(msg.volume);
          } else if (msg.type === 'setPlaybackRate') {
            this.playbackRate = sanitizePlayerRate(msg.playbackRate);
          }
        }

        _flushRing() {
          this.ringReadIdx = 0;
          this.ringWriteIdx = 0;
          this.ringAvailable = 0;
          this.isBuffering = true;
          this._posAbs = 0;
          this._ringBaseAbs = 0;
          this._histBaseAbs = 0;
          this._histCount = 0;
        }

        // Record one source sample (absolute index abs) in the history
        // window used for reverse playback. Slots are abs & histMask.
        _storeHistory(abs, l, r) {
          const slot = abs & this._histMask;
          this._histL[slot] = l;
          this._histR[slot] = r;
          if (this._histCount === 0) {
            this._histBaseAbs = abs;
            this._histCount = 1;
            return;
          }
          const endAbs = this._histBaseAbs + this._histCount;
          if (abs < this._histBaseAbs || abs > endAbs) {
            // Discontinuity (e.g. after a seek): restart the window.
            this._histBaseAbs = abs;
            this._histCount = 1;
          } else if (abs === endAbs) {
            this._histCount++;
            if (this._histCount > this._histSize) {
              this._histBaseAbs++;
              this._histCount = this._histSize;
            }
          }
          // abs inside the window: slot overwritten, window unchanged.
        }

        // Fetch source sample at absolute index abs into this._fetchOut.
        // Searches the ring window [ringBaseAbs, ringBaseAbs+avail) first
        // (readIdx/avail passed in because process() keeps them in locals
        // during a quantum), then the history window behind it.
        _fetchAt(abs, readIdx, avail) {
          if (abs >= this._ringBaseAbs) {
            const off = abs - this._ringBaseAbs;
            if (off < avail) {
              const idx = (readIdx + off) & this.ringMask;
              this._fetchOut[0] = this.ringL[idx];
              this._fetchOut[1] = this.ringR[idx];
              return true;
            }
            return false;
          }
          const off = abs - this._histBaseAbs;
          if (this._histCount > 0 && off >= 0 && off < this._histCount) {
            const idx = abs & this._histMask;
            this._fetchOut[0] = this._histL[idx];
            this._fetchOut[1] = this._histR[idx];
            return true;
          }
          return false;
        }

        _ensureRingCapacity(additionalSamples) {
          const needed = this.ringAvailable + additionalSamples;
          if (needed <= this.ringSize) return true;
          if (needed > this.maxRingSize) return false;
        
          let nextSize = this.ringSize * 2;
          while (nextSize < needed && nextSize < this.maxRingSize) nextSize *= 2;
          nextSize = Math.min(nextSize, this.maxRingSize);
        
          const nextL = new Float32Array(nextSize);
          const nextR = new Float32Array(nextSize);
          const mask = this.ringMask;
          let rIdx = this.ringReadIdx;
        
          for (let i = 0; i < this.ringAvailable; i++) {
            nextL[i] = this.ringL[rIdx];
            nextR[i] = this.ringR[rIdx];
            rIdx = (rIdx + 1) & mask;
          }
        
          this.ringL = nextL;
          this.ringR = nextR;
          this.ringSize = nextSize;
          this.ringMask = nextSize - 1;
          this.ringReadIdx = 0;
          this.ringWriteIdx = this.ringAvailable;
          return true;
        }
        
        _pushSamplesToRing(srcL, srcR, count) {
          if (count <= 0) return;
          if (!this._ensureRingCapacity(count)) {
            const drop = Math.min(this.ringAvailable, (this.ringAvailable + count) - this.ringSize);
            for (let k = 0; k < drop; k++) {
              const sIdx = (this.ringReadIdx + k) & this.ringMask;
              this._storeHistory(this._ringBaseAbs + k, this.ringL[sIdx], this.ringR[sIdx]);
            }
            this.ringReadIdx = (this.ringReadIdx + drop) & this.ringMask;
            this.ringAvailable -= drop;
            this._ringBaseAbs += drop;
            if (this._posAbs < this._ringBaseAbs) this._posAbs = this._ringBaseAbs;
            if (count > this.ringSize) {
              const skip = count - this.ringSize;
              srcL = srcL.subarray(skip);
              srcR = srcR.subarray(skip);
              count = this.ringSize;
            }
          }

          const mask = this.ringMask;
          let wIdx = this.ringWriteIdx;
          const ringL = this.ringL;
          const ringR = this.ringR;

          for (let i = 0; i < count; i++) {
            const l = srcL[i];
            const r = srcR[i];
            ringL[wIdx] = (l === l && l !== Infinity && l !== -Infinity) ? l : 0.0;
            ringR[wIdx] = (r === r && r !== Infinity && r !== -Infinity) ? r : 0.0;
            wIdx = (wIdx + 1) & mask;
          }

          this.ringWriteIdx = wIdx;
          this.ringAvailable += count;

          if (this.isBuffering && this.ringAvailable >= this.prebufferTarget) {
            this.isBuffering = false;
          }
        }

        _seekInternal(targetSample, keepTailForCrossfade) {
          const seekRes = this.decoder.seekToSample(
            this.dpcmBytes,
            targetSample,
            keepTailForCrossfade
          );

          this._flushRing();
          this.readByteOffset = seekRes.byteOffset;
          this.framesDecoded = seekRes.frameIndex;
          this.currentSample = seekRes.frameStartSample + seekRes.subFrameSampleOffset;
          this._ringBaseAbs = this.currentSample;
          this._posAbs = this.currentSample;
          this._histBaseAbs = this.currentSample;
          this._histCount = 0;
          const rateScale = this.headerInfo.baseSampleRate > 0
            ? (sampleRate / this.headerInfo.baseSampleRate)
            : 1;
          this._totalPushedSamples = Math.round((seekRes.frameStartSample + seekRes.subFrameSampleOffset) * rateScale);
          this.ended = false;
          
          this._fillRingBuffer(seekRes.subFrameSampleOffset);
        }

        _fillRingBuffer(skipInitialSamples, minAvailable) {
          if (this.mode !== 'file' || !this.dpcmView || !this.headerInfo) return;
          const baseRate = this.headerInfo.baseSampleRate;
          const fmtId = this.headerInfo.formatId;
          const hdrSize = this.headerInfo.frameHeaderSize;
          let skip = skipInitialSamples | 0;
          
          const pushDecodedSpan = (producedCount) => {
            const startIdx = skip < producedCount ? skip : producedCount;
            skip = skip > producedCount ? skip - producedCount : 0;
        
            let endIdx = producedCount;
            if (Number.isFinite(this._maxStreamSamples)) {
              const remAllowed = Math.max(0, this._maxStreamSamples - this._totalPushedSamples);
              if (endIdx - startIdx > remAllowed) {
                endIdx = startIdx + remAllowed;
              }
            }
        
            const mask = this.ringMask;
            let wIdx = this.ringWriteIdx;
            const ringL = this.ringL;
            const ringR = this.ringR;
            const srcL = this.tempFrameL;
            const srcR = this.tempFrameR;
        
            for (let i = startIdx; i < endIdx; i++) {
              ringL[wIdx] = srcL[i];
              ringR[wIdx] = srcR[i];
              wIdx = (wIdx + 1) & mask;
            }
        
            const written = Math.max(0, endIdx - startIdx);
            this.ringWriteIdx = wIdx;
            this.ringAvailable += written;
            this._totalPushedSamples += written;
          };

          // Keep enough buffered source samples for the current varispeed
          // (one 128-frame quantum consumes ~128*|rate| source samples).
          // minAvailable overrides the target (reverse seek-back refill).
          const fillTarget = minAvailable !== undefined
            ? minAvailable
            : Math.max(4096, Math.min(16384, Math.ceil(Math.abs(this.playbackRate) * 128) + 1024));
          while (this.ringAvailable < fillTarget && this.readByteOffset + hdrSize <= this.dpcmView.byteLength) {
            const produced = this.decoder.decodeFrame(
              this.dpcmView,
              this.readByteOffset,
              sampleRate,
              this.tempFrameL,
              this.tempFrameR,
              0,
              fmtId
            );

            const consumedBytes = this.decoder.lastBytesConsumed;
            if (consumedBytes === 0) break;
            this.readByteOffset += consumedBytes;

            if (produced > 0) {
              this.framesDecoded++;
              this.activeSampleRate = this.decoder.lastActiveSampleRate;
              this.channelMode = this.decoder.lastChannelMode;
              this.frameFormatId = this.decoder.lastFrameFormatId;
              const durSec = produced / sampleRate;
              this.instantKbps = (consumedBytes * 8.0) / (durSec * 1000.0);
            }

            pushDecodedSpan(produced);
          }
          
          if (this.readByteOffset + hdrSize > this.dpcmView.byteLength &&
            this.decoder.hasMdctHist && this.decoder.mdctDelayCount > 0) {
            const flushed = this.decoder._flushMdctDelay(sampleRate, this.tempFrameL, this.tempFrameR, 0);
            if (flushed > 0) {
              pushDecodedSpan(flushed);
            }
          }
        }

        process(inputs, outputs) {
          const out = outputs[0];
          if (!out || out.length === 0) return true;

          const outL = out[0];
          const outR = out.length > 1 ? out[1] : out[0];
          const quantumLen = outL.length;
          const vol = sanitizePlayerVolume(this.volume);
          const rate = sanitizePlayerRate(this.playbackRate);

          if (!this.playing) {
            let tailL = this.lastEmittedL;
            let tailR = this.lastEmittedR;
            for (let i = 0; i < quantumLen; i++) {
              tailL *= 0.90;
              tailR *= 0.90;
              outL[i] = applyPlayerGain(tailL, vol);
              if (outR !== outL) outR[i] = applyPlayerGain(tailR, vol);
            }
            this.lastEmittedL = Math.abs(tailL) < 1e-6 ? 0.0 : tailL;
            this.lastEmittedR = Math.abs(tailR) < 1e-6 ? 0.0 : tailR;
            return true;
          }

          if (this.mode === 'file' && this.dpcmView) {
            const hdrSize = this.headerInfo.frameHeaderSize;
            const fillTarget = Math.max(4096, Math.min(16384, Math.ceil(Math.abs(rate) * 128) + 1024));
            if (this.ringAvailable < fillTarget && this.readByteOffset + hdrSize <= this.dpcmView.byteLength) {
              this._fillRingBuffer(0);
            }
          }
          
          if (this.mode === 'stream' && this.isBuffering && !this.streamEnded) {
            if (this.ringAvailable < this.prebufferTarget) {
              outL.fill(0);
              if (outR !== outL) outR.fill(0);
              return true;
            }
            this.isBuffering = false;
          }

          // Signed varispeed + gain, applied directly in process(): the
          // ring holds source samples ahead of the read head, the history
          // window holds consumed samples behind it, and _posAbs is the
          // fractional absolute source position of the next output sample.
          // Interpolation is linear between the neighbouring source
          // samples. With rate=1 and vol=1 the output is bit-identical to
          // the source samples. Volume is a linear gain with no ceiling
          // (0..unlimited); the rate is a signed float in [-16, 16]
          // (negative = reverse playback, clamped by sanitizePlayerRate).
          if (rate < 0 && this.mode === 'file' && this.dpcmView && this._posAbs > 0) {
            // Reversing past the oldest retained sample: seek the decoder
            // back and refill so the needed window is in the ring again.
            const oldestAbs = this._histCount > 0 && this._histBaseAbs < this._ringBaseAbs
              ? this._histBaseAbs : this._ringBaseAbs;
            if (this._posAbs + rate * quantumLen < oldestAbs && oldestAbs > 0) {
              const savedPos = this._posAbs;
              this._seekInternal(Math.max(0, Math.floor(savedPos) - 16384), false);
              this._posAbs = savedPos;
              const needAvail = Math.min(
                this.ringSize - 4096,
                Math.ceil(savedPos - this._ringBaseAbs) + 4096
              );
              if (needAvail > this.ringAvailable) this._fillRingBuffer(0, needAvail);
            }
          }

          const mask = this.ringMask;
          let rIdx = this.ringReadIdx;
          let avail = this.ringAvailable;
          const ringL = this.ringL;
          const ringR = this.ringR;
          let produced = 0;

          for (let i = 0; i < quantumLen; i++) {
            if (rate > 0 && this._posAbs < 0) this._posAbs = 0;
            // Forward consumption: move whole source samples the cursor
            // has passed from the ring into the history window.
            if (rate > 0) {
              const ahead = this._posAbs - this._ringBaseAbs;
              if (ahead >= 1 && avail > 0) {
                const adv = Math.floor(ahead);
                const drop = adv < avail ? adv : avail;
                for (let k = 0; k < drop; k++) {
                  const sIdx = (rIdx + k) & mask;
                  this._storeHistory(this._ringBaseAbs + k, ringL[sIdx], ringR[sIdx]);
                }
                rIdx = (rIdx + drop) & mask;
                this._ringBaseAbs += drop;
                avail -= drop;
              }
            }
            const idx = Math.floor(this._posAbs);
            if (!this._fetchAt(idx, rIdx, avail)) break;
            let l = this._fetchOut[0];
            let r = this._fetchOut[1];
            const frac = this._posAbs - idx;
            if (this._fetchAt(idx + 1, rIdx, avail)) {
              l += (this._fetchOut[0] - l) * frac;
              r += (this._fetchOut[1] - r) * frac;
            }
            outL[i] = applyPlayerGain(l, vol);
            if (outR !== outL) outR[i] = applyPlayerGain(r, vol);
            this.lastEmittedL = l;
            this.lastEmittedR = r;
            this._posAbs += rate;
            produced++;
            if (rate < 0 && this._posAbs < 0) {
              // Reached the stream start while reversing.
              this._posAbs = -1;
              break;
            }
          }
          const toRead = produced;

          if (toRead < quantumLen) {
            let fadeL = this.lastEmittedL;
            let fadeR = this.lastEmittedR;
            for (let i = toRead; i < quantumLen; i++) {
              fadeL *= 0.92;
              fadeR *= 0.92;
              outL[i] = applyPlayerGain(fadeL, vol);
              if (outR !== outL) outR[i] = applyPlayerGain(fadeR, vol);
            }
            this.lastEmittedL = Math.abs(fadeL) < 1e-6 ? 0.0 : fadeL;
            this.lastEmittedR = Math.abs(fadeR) < 1e-6 ? 0.0 : fadeR;
          }

          this.ringReadIdx = rIdx;
          this.ringAvailable = avail;
          this.currentSample = this._posAbs;

          this.quantumCounter++;
          if (this.quantumCounter >= 10) {
            this.quantumCounter = 0;
            const msg = this.telemetryMsg;
            msg.currentSample = Math.floor(this.currentSample);
            msg.activeSampleRate = this.activeSampleRate;
            msg.channelMode = this.channelMode;
            msg.frameFormatId = this.frameFormatId;
            msg.instantKbps = this.instantKbps;
            msg.bufferHealthSamples = this.ringAvailable;
            msg.recoveredFrames = this.decoder.recoveredFrames;
            msg.skippedCorruptedBytes = this.decoder.skippedCorruptedBytes;
            msg.playbackRate = rate;
            msg.volume = vol;
            this.port.postMessage(msg);
          }
          
          if (this.mode === 'stream' && toRead === 0 && !this.streamEnded) { this.isBuffering = true; } 

          if (this.mode === 'file' && this.headerInfo && this.dpcmView) {
            const hdrSize = this.headerInfo.frameHeaderSize;
            if ((rate < 0 && this._posAbs < 0) ||
                (this.ringAvailable === 0 && this.readByteOffset + hdrSize > this.dpcmView.byteLength)) {
              this.playing = false;
              this.ended = true;
              this.port.postMessage({ type: 'ended', currentSample: this.currentSample });
            }
          } else if (this.mode === 'stream' && this.streamEnded && this.ringAvailable === 0) {
            this.playing = false;
            this.ended = true;
            this.port.postMessage({ type: 'ended', currentSample: this.currentSample });
          }

          return true;
        }
      }

      registerProcessor('dpcm-worklet-processor', DPCMWorkletProcessor);
    `;

    const blob = new Blob([workletSource], { type: 'application/javascript' });
    return URL.createObjectURL(blob);
  }

  async init(targetSampleRate = 44100) {
    if (this.ctx && !this.externalContext && this.ctx.sampleRate !== targetSampleRate) {
      if (this.workletNode) {
        this.workletNode.disconnect();
        this.workletNode = null;
      }
      if (this.gainNode) {
        this.gainNode.disconnect();
        this.gainNode = null;
      }
      await this.ctx.close();
      this.ctx = null;
      this.workletRegistered = false;
    }
  
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      try {
        this.ctx = new AudioCtx({ sampleRate: targetSampleRate });
      } catch (_) {
        this.ctx = new AudioCtx();
      }
    }

    if (!this.workletRegistered) {
      const blobUrl = this._buildWorkletBlobURL();
      try {
        await this.ctx.audioWorklet.addModule(blobUrl);
        this.workletRegistered = true;
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    }

    if (!this.workletNode) {
      this.workletNode = new AudioWorkletNode(this.ctx, 'dpcm-worklet-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          maxDurationSec: this.maxDurationSec,
          suppressNoise: this.suppressNoise,
          playbackRate: this.playbackRate,
          volume: this.initialVolume,
        },
      });

      this.gainNode = this.ctx.createGain();
      // Unity gain: playback volume is applied inside the worklet's
      // process() (see setVolume), so this node is only a pass-through.
      this.gainNode.gain.value = 1.0;

      this.workletNode.connect(this.gainNode);
      this.gainNode.connect(this.ctx.destination);

      this.workletNode.port.onmessage = (e) => this._onWorkletMessage(e.data);
    }
  }

  _onWorkletMessage(msg) {
    if (!msg) return;

    if (msg.type === 'ready') {
      this.isLiveStream = Boolean(msg.isLiveStream);
      this.totalSamples = msg.totalSamples;
      this.baseSampleRate = msg.baseSampleRate;
      this.durationSec = this.isLiveStream
        ? Infinity
        : (this.baseSampleRate > 0 ? this.totalSamples / this.baseSampleRate : 0);
      this.isLoaded = true;
      if (typeof this.onLoad === 'function') {
        this.onLoad(this.metadata, this.durationSec, this.tags);
      }
    } else if (msg.type === 'telemetry') {
      this.currentSample = msg.currentSample;
      this.telemetry.currentSample = msg.currentSample;
      this.telemetry.currentTimeSec =
        this.baseSampleRate > 0 ? msg.currentSample / this.baseSampleRate : 0;
      this.telemetry.activeSampleRate = msg.activeSampleRate;
      this.telemetry.channelMode = msg.channelMode;
      this.telemetry.frameFormatId = msg.frameFormatId;
      this.telemetry.instantKbps = msg.instantKbps;
      this.telemetry.bufferHealthSamples = msg.bufferHealthSamples ?? 0;
      this.telemetry.recoveredFrames = msg.recoveredFrames ?? 0;
      this.telemetry.skippedCorruptedBytes = msg.skippedCorruptedBytes ?? 0;
      this.telemetry.playbackRate = msg.playbackRate ?? this.playbackRate;
      this.telemetry.volume = msg.volume ?? this.initialVolume;

      if (typeof this.onTimeUpdate === 'function') {
        this.onTimeUpdate(this.telemetry);
      }
    } else if (msg.type === 'ended') {
      this.isPlaying = false;
      this.currentSample = msg.currentSample;
      if (typeof this.onEnded === 'function') {
        this.onEnded();
      }
    }
  }

  getMetadata() {
    return this.tags;
  }
  
  setSuppressNoise(enabled) {
    this.suppressNoise = Boolean(enabled);
    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'setSuppressNoise',
        suppressNoise: this.suppressNoise,
      });
    }
  }

  async startStream(options = {}) {
    const sampleRate = options.sampleRate || 48000;
    const autoPlay = options.autoPlay ?? true;

    await this.init(sampleRate);
    if (autoPlay && this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.baseSampleRate = sampleRate;
    this.isLiveStream = true;
    this.currentSample = 0;
    this.tags = null;

    this.workletNode.port.postMessage({
      type: 'startStream',
      autoPlay,
      playbackRate: this.playbackRate,
      volume: this.initialVolume,
    });
    this.isPlaying = Boolean(autoPlay);
    if (autoPlay && typeof this.onPlay === 'function') {
      this.onPlay();
    }
  }

  feedStream(chunk) {
    if (!this.workletNode || !chunk) return;
    
    const viewBytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    
    let transferable;
    if (chunk instanceof Uint8Array) {
      if (!this.tags && chunk.byteLength > GLOBAL_HEADER_SIZE_16) {
        this.tags = DPCMMetadata.read(chunk);
      }
      transferable = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    } else if (chunk instanceof ArrayBuffer) {
      if (!this.tags && chunk.byteLength > GLOBAL_HEADER_SIZE_16) {
        this.tags = DPCMMetadata.read(chunk);
      }
      transferable = chunk.slice(0);
    } else {
      return;
    }

    if (transferable.byteLength === 0) return;

    this.workletNode.port.postMessage(
      { type: 'feedStream', buffer: transferable },
      [transferable]
    );
  }

  endStream() {
    if (!this.workletNode) return;
    this.workletNode.port.postMessage({ type: 'endStream' });
  }

  async loadStream(source, options = {}) {
    const readable = typeof Response !== 'undefined' && source instanceof Response
      ? source.body
      : source;
    if (!readable || typeof readable.getReader !== 'function') {
      throw new Error('Expected a Fetch Response or ReadableStream for loadStream().');
    }

    await this.startStream(options);
    const reader = readable.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          this.endStream();
          break;
        }
        if (value && value.byteLength > 0) {
          this.feedStream(value);
        }
      }
    } catch (err) {
      if (typeof this.onError === 'function') this.onError(err);
      else throw err;
    }
  }

  async load(source, autoPlay = false) {
    try {
      let arrayBuffer;
      if (typeof source === 'string') {
        const res = await fetch(source);
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${source}`);
        arrayBuffer = await res.arrayBuffer();
      } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
        arrayBuffer = await source.arrayBuffer();
      } else if (source instanceof Uint8Array) {
        arrayBuffer = source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
      } else if (source instanceof ArrayBuffer) {
        arrayBuffer = source.slice(0);
      } else {
        throw new Error('Unsupported .dpcm input source.');
      }

      this.dpcmBuffer = arrayBuffer;
      this.tags = DPCMMetadata.read(arrayBuffer);

      if (this.inspector) {
        this.metadata = this.inspector.inspect(arrayBuffer, true);
        if (!this.metadata.valid && this.metadata.stream.audioFrames === 0) {
          throw new Error(this.metadata.error || 'Invalid .dpcm file.');
        }
        this.baseSampleRate = this.metadata.header.baseSampleRate;
        this.durationSec = this.metadata.stream.durationSec;
      }

      await this.init(this.baseSampleRate);
      if (autoPlay && this.ctx.state === 'suspended') {
        await this.ctx.resume();
      }

      const transferable = arrayBuffer.slice(0);
      this.workletNode.port.postMessage(
        {
          type: 'load',
          buffer: transferable,
          autoPlay,
          playbackRate: this.playbackRate,
          volume: this.initialVolume,
        },
        [transferable]
      );

      this.isPlaying = Boolean(autoPlay);
      if (autoPlay && typeof this.onPlay === 'function') {
        this.onPlay();
      }
    } catch (err) {
      if (typeof this.onError === 'function') {
        this.onError(err);
      } else {
        throw err;
      }
    }
  }

  async play() {
    if (!this.isLoaded || !this.workletNode) return;
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    this.workletNode.port.postMessage({ type: 'play' });
    this.isPlaying = true;
    if (typeof this.onPlay === 'function') this.onPlay();
  }

  pause() {
    if (!this.isLoaded || !this.workletNode) return;
    this.workletNode.port.postMessage({ type: 'pause' });
    this.isPlaying = false;
    if (typeof this.onPause === 'function') this.onPause();
  }

  stop() {
    if (!this.isLoaded || !this.workletNode) return;
    this.workletNode.port.postMessage({ type: 'stop' });
    this.isPlaying = false;
    this.currentSample = 0;
    this.telemetry.currentSample = 0;
    this.telemetry.currentTimeSec = 0;
    if (typeof this.onPause === 'function') this.onPause();
  }

  seek(timeSec) {
    if (!this.isLoaded || !this.workletNode || this.isLiveStream) return;
    const clampedSec = Math.max(0, Math.min(this.durationSec, timeSec));
    const targetSample = Math.floor(clampedSec * this.baseSampleRate);
    this.seekToSample(targetSample);
  }

  seekToSample(targetSample) {
    if (!this.isLoaded || !this.workletNode || this.isLiveStream) return;
    const clamped = Math.max(0, Math.min(this.totalSamples - 1, targetSample | 0));
    this.currentSample = clamped;
    this.telemetry.currentSample = clamped;
    this.telemetry.currentTimeSec = clamped / this.baseSampleRate;
    this.workletNode.port.postMessage({ type: 'seek', targetSample: clamped });
  }

  // Linear playback gain, applied inside the worklet's process() (not via
  // the GainNode, which stays at unity). Range: 0..unlimited — any finite
  // value >= 0 (0 = silent, 1 = unity, 2.5 = +8 dB, 10 = +20 dB, ...).
  setVolume(value) {
    this.initialVolume = sanitizePlayerVolume(value);
    this.telemetry.volume = this.initialVolume;
    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'setVolume',
        volume: this.initialVolume,
      });
    }
  }

  getVolume() {
    return this.initialVolume;
  }

  // Signed varispeed playback rate, applied inside the worklet's
  // process() by linearly interpolating the decoded source samples
  // (pitch follows speed, like a tape deck). Range: float in [-16, 16]
  // (clamped); 0.5 = half speed, 2 = double speed, -1 = reverse at
  // normal speed, -2 = reverse at double speed. Rate 0 is invalid and
  // falls back to 1.0.
  setPlaybackRate(rate) {
    this.playbackRate = sanitizePlayerRate(rate);
    this.telemetry.playbackRate = this.playbackRate;
    if (this.workletNode) {
      this.workletNode.port.postMessage({
        type: 'setPlaybackRate',
        playbackRate: this.playbackRate,
      });
    }
  }

  getPlaybackRate() {
    return this.playbackRate;
  }

  getCurrentTime() {
    return this.baseSampleRate > 0 ? this.currentSample / this.baseSampleRate : 0;
  }

  getDuration() {
    return this.durationSec;
  }

  destroy() {
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'stop' });
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.gainNode) {
      this.gainNode.disconnect();
      this.gainNode = null;
    }
    if (this.ctx && !this.externalContext) {
      this.ctx.close();
      this.ctx = null;
    }
    this.dpcmBuffer = null;
    this.tags = null;
    this.isLoaded = false;
    this.isPlaying = false;
  }
}

// ============================================================================
// UNIVERSAL EXPORT (Classic <script src>, AudioWorklet, CommonJS, & Node ESM)
// ============================================================================
if (typeof globalThis !== 'undefined') {
  globalThis.DPCMMetadata = DPCMMetadata;
  globalThis.DPCMLrcHelper = DPCMLrcHelper;
  globalThis.DPCMEncoder = DPCMEncoder;
  globalThis.DPCMDecoder = DPCMDecoder;
  globalThis.DPCMInspector = DPCMInspector;
  globalThis.DPCMPlayer = DPCMPlayer;
  globalThis.DPCM = { DPCMMetadata, DPCMLrcHelper, DPCMEncoder, DPCMDecoder, DPCMInspector, DPCMPlayer };
}

if (typeof module !== 'undefined' && module.exports) {
  exports.DPCMMetadata = DPCMMetadata;
  exports.DPCMLrcHelper = DPCMLrcHelper;
  exports.DPCMEncoder = DPCMEncoder;
  exports.DPCMDecoder = DPCMDecoder;
  exports.DPCMInspector = DPCMInspector;
  exports.DPCMPlayer = DPCMPlayer;
  module.exports = { DPCMMetadata, DPCMLrcHelper, DPCMEncoder, DPCMDecoder, DPCMInspector, DPCMPlayer };
}