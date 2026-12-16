// Player tab — uses the real DPCMPlayer class from javascript/dpcm.js
// (loaded as a classic script from public/dpcm.js — see index.html —
// sync via `npm run sync-js`; classes land on globalThis).
//
// DPCMPlayer is an AudioWorklet-based streaming player: load() internally
// runs DPCMMetadata.read() for tags and DPCMInspector.inspect(bytes, deep)
// for the stream report (`player.metadata`), then decodes in the worklet
// thread. This tab drives it through its public API (play/pause/stop/seek/
// setVolume/setSuppressNoise), renders its tags + deep-inspect report, and
// adds waveform peaks (computed with the JS DPCMDecoder), chapters and
// synced-lyrics highlighting on top of the player callbacks/telemetry.
import { createJobUI, fileRow } from "./job-ui";
import { barRow, kvTable } from "./inspector";
import { toLrc } from "./lrc";
import {
  decodeFile,
  errText,
  onMediaCommand,
  onMediaSeek,
  pickOpen,
  pickSave,
  readFileBase64,
  setMediaState,
  writeTextFile,
} from "./tauri";
import type { InspectorReport } from "./types";
import {
  baseName,
  el,
  fmtBytes,
  fmtDurationLong,
  fmtTime,
  newJobId,
  replaceExt,
  setStatus,
} from "./util";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const G: any = globalThis as any;

interface JsLyricLine {
  timeMs: number;
  text: string;
}

interface JsTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  composer?: string;
  genre?: string;
  date?: string;
  year?: string;
  bpm?: string;
  initialKey?: string;
  track?: string;
  trackNumber?: number;
  trackTotal?: number;
  unsyncedLyrics?: string;
  lyrics?: { language: string; description: string; text: string }[];
  syncedLyrics?: { language: string; description: string; lines: JsLyricLine[] } | null;
  chapters?: { id: string; startTimeMs: number; endTimeMs: number; title: string; subtitle: string; url: string }[];
  pictures?: { mimeType: string; pictureType: number; description: string; byteLength: number; data: Uint8Array }[];
  replayGain?: { trackGain?: number; trackPeak?: number; albumGain?: number; albumPeak?: number };
  popularimeter?: { email: string; rating: number; stars: number; playCount: number };
  userText?: Record<string, string>;
  comment?: string;
  url?: string;
}

interface Telemetry {
  currentTimeSec: number;
  currentSample: number;
  activeSampleRate: number;
  channelMode: number;
  frameFormatId: number;
  instantKbps: number;
  bufferHealthSamples: number;
  recoveredFrames: number;
  skippedCorruptedBytes: number;
}

export interface PlayerHandle {
  load(path: string, autoPlay?: boolean): Promise<void>;
  addPaths(paths: string[], autoPlay?: boolean): Promise<void>;
}

const RATE_PRESETS = [-16, -8, -4, -2, -1, -0.5, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 8, 16];

/** Signed varispeed float clamped to [-16, 16]; 0/NaN fall back to 1. */
function sanitizeRate(v: number): number {
  if (Number.isNaN(v) || v === 0) return 1;
  return Math.max(-16, Math.min(16, v));
}

/** Linear gain, 0..unlimited (no ceiling). */
function sanitizeVolume(v: number): number {
  if (Number.isNaN(v)) return 1;
  if (v < 0) return 0;
  return Number.isFinite(v) ? v : 1e9;
}

function trimNum(v: number): string {
  return String(Math.round(v * 1000) / 1000);
}

const FORMAT_NAMES = ["auto", "uint8", "int16", "int24", "int32", "float32", "adpcm4", "adpcm3", "mdct"];
const CHANNEL_NAMES = ["INFO", "mono", "stereo L/R", "joint M/S"];

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  const CHUNK = 0x8000;
  for (let i = 0; i < bin.length; i += CHUNK) {
    const slice = bin.slice(i, i + CHUNK);
    for (let j = 0; j < slice.length; j++) out[i + j] = slice.charCodeAt(j);
  }
  return out;
}

/** Port of DPCMInspector.formatSummary()'s rendering, fed with the report
 * DPCMPlayer already computed during load() (no second deep scan). */
function summaryFromReport(r: InspectorReport): string {
  const bd = r.bitDepthDistributionPct;
  const fmtLabel =
    r.header.sampleFormat === "mdct"
      ? "Pure MDCT (Dynamic Sample Rate, Dynamic SFB Quantizer, & Bit Reservoir)"
      : r.header.autoBitDepth
        ? `AUTO Bit-Depth (3a:${bd.adpcm3}% | 4a:${bd.adpcm4}% | 8u:${bd.uint8}% | 16s:${bd.int16}% | 24s:${bd.int24}% | 32s:${bd.int32}% | 32f:${bd.float32}% | mdct:${bd.mdct}%)`
        : `${r.header.bitDepth}-bit ${
            r.header.sampleFormat.startsWith("adpcm")
              ? "IMA ADPCM"
              : r.header.isFloat
                ? "floating-point"
                : r.header.bitDepth === 8
                  ? "unsigned"
                  : "signed"
          } (${r.header.sampleFormat})`;
  const statusLine = r.valid
    ? "VALID"
    : `RECOVERABLE / INVALID (${r.error ?? ""} | recovered=${r.stream.recoveredFrames}f, skipped=${r.stream.skippedCorruptedBytes}B)`;
  const lines = [
    `=== .DPCM STREAM METADATA ===`,
    `Status          : ${statusLine}`,
    `Format          : DPCM v${r.header.version} | ${fmtLabel} | Base ${r.header.baseSampleRate} Hz`,
    `Stream Mode     : ${
      r.header.isLiveStream
        ? "LIVE STREAM (Unbounded)"
        : r.infoFrame.present
          ? `FILE (${r.infoFrame.encoderTag} | mode=${r.infoFrame.frameMode} | CRC32=0x${(((r.infoFrame as unknown as Record<string, number>).expectedCRC32 ?? r.infoFrame.expectedCrc32 ?? 0) >>> 0).toString(16).toUpperCase()} | CRC16=${((r.infoFrame as unknown as Record<string, boolean>).hasFrameCRC16 ?? r.infoFrame.hasFrameCrc16) ? "ON" : "OFF"} | ID3Meta=${r.infoFrame.hasMetadata ? "YES" : "NO"})`
          : "LEGACY STREAM"
    }`,
    `Duration        : ${fmtDurationLong(r.stream.durationSec)} (${r.stream.durationSec.toFixed(3)}s | ${r.stream.totalOutputSamples} out samples | overlap=${r.stream.totalOverlapSamples} | delta=${r.stream.netMissingSamplesCompensated})`,
    `Audio Frames    : ${r.stream.audioFrames} valid frames | ${r.stream.recoveredFrames} recovered (${r.stream.skippedCorruptedBytes} corrupt bytes skipped)`,
    `Dynamic Rate    : Min ${r.sampleRate.minHz} Hz | Avg ${r.sampleRate.timeWeightedAvgHz} Hz | Max ${r.sampleRate.maxHz} Hz`,
    `Channel Folding : Mono ${r.channels.monoTimePct}% (${r.channels.monoFrames}f) | Joint M/S ${r.channels.jointStereoTimePct}% (${r.channels.jointStereoFrames}f) | L/R ${r.channels.lrStereoTimePct}% (${r.channels.lrStereoFrames}f)`,
    `Bitrate         : Avg ${r.bitrate.avgKbps} kbps (${r.bitrate.spaceSavingsPct}% saved vs ${r.bitrate.uncompressedStereoKbps} kbps Stereo PCM)`,
  ];
  const m = (r.metadata ?? null) as unknown as JsTags | null;
  if (m) {
    const parts: string[] = [];
    const push = (label: string, v?: string) => {
      if (v) parts.push(`${label}="${v}"`);
    };
    push("Title", m.title);
    push("Artist", m.artist);
    push("Album", m.album);
    if (m.track) parts.push(`Track=${m.track}`);
    push("Date", m.date);
    push("Genre", m.genre);
    push("BPM", m.bpm);
    push("Key", m.initialKey);
    if (m.pictures?.length)
      parts.push(`CoverArt=${m.pictures.length} (${m.pictures[0].mimeType}, ${m.pictures[0].byteLength}B)`);
    if (m.chapters?.length) parts.push(`Chapters=${m.chapters.length}`);
    lines.push(`ID3v2.4 Tags    : ${parts.join(" | ") || "0 raw frames"}`);
  }
  return lines.join("\n");
}

export function mountPlayer(page: HTMLElement): PlayerHandle {
  let currentPath = "";
  let currentBytes: Uint8Array | null = null;
  let tags: JsTags | null = null;
  let coverUrl: string | null = null;
  let peaks: Float32Array | null = null;
  let activeLyric = -1;
  let isScrubbing = false;

  // ---- playlist + playback settings (persisted in localStorage) ----
  const PL_KEY = "dpcm-studio-playlist";
  const PL_IDX_KEY = "dpcm-studio-playlist-index";
  const VOL_KEY = "dpcm-studio-volume";
  const RATE_KEY = "dpcm-studio-playback-rate";
  const SHUFFLE_KEY = "dpcm-studio-playlist-shuffle";
  const REPEAT_KEY = "dpcm-studio-playlist-repeat-all";
  const loadNumber = (key: string, fallback: number): number => {
    try {
      const v = Number(localStorage.getItem(key));
      return Number.isFinite(v) && localStorage.getItem(key) !== null ? v : fallback;
    } catch {
      return fallback;
    }
  };
  let playlist: string[] = [];
  try {
    const raw = JSON.parse(localStorage.getItem(PL_KEY) ?? "[]") as unknown;
    if (Array.isArray(raw)) playlist = raw.filter((p): p is string => typeof p === "string" && p.length > 0);
  } catch {
    playlist = [];
  }
  let currentIndex = Math.trunc(loadNumber(PL_IDX_KEY, -1));
  if (currentIndex >= playlist.length) currentIndex = playlist.length - 1;
  let shuffle = false;
  let repeatAll = false;
  try {
    shuffle = localStorage.getItem(SHUFFLE_KEY) === "1";
    repeatAll = localStorage.getItem(REPEAT_KEY) === "1";
  } catch {
    /* storage unavailable */
  }
  let volumeState = sanitizeVolume(loadNumber(VOL_KEY, 1));
  let rateState = sanitizeRate(loadNumber(RATE_KEY, 1));
  let savedVolume = volumeState > 0 ? volumeState : 1;
  const storePlaylist = (): void => {
    try {
      localStorage.setItem(PL_KEY, JSON.stringify(playlist));
      localStorage.setItem(PL_IDX_KEY, String(currentIndex));
      localStorage.setItem(SHUFFLE_KEY, shuffle ? "1" : "0");
      localStorage.setItem(REPEAT_KEY, repeatAll ? "1" : "0");
    } catch {
      /* storage unavailable */
    }
  };
  const storeVolumeRate = (): void => {
    try {
      localStorage.setItem(VOL_KEY, String(volumeState));
      localStorage.setItem(RATE_KEY, String(rateState));
    } catch {
      /* storage unavailable */
    }
  };

  // Shared external AudioContext: lets the "Play Audio" chooser action
  // resume() synchronously inside the click gesture (before the async file
  // read + deep inspect in load()), which autoplay policies require.
  const sharedCtx: AudioContext = new AudioContext();
  const player = new G.DPCMPlayer({
    audioContext: sharedCtx,
    suppressNoise: true,
    volume: volumeState,
    playbackRate: rateState,
    maxDurationSec: 7200,
  });
  // Exposed for debugging / automated verification.
  G.__dpcmPlayer = player;

  const infoLine = el("p", { class: "hint" }, "No file loaded — DPCMPlayer (AudioWorklet) ready.");
  const inputRow = fileRow("Input .dpcm", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose .dpcm to play (DPCMPlayer)",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (typeof p === "string") await load(p);
  });

  // ---- waveform (peaks computed with the JS DPCMDecoder) ----
  const waveWrap = el("div", { class: "wave-wrap" });
  const canvas = document.createElement("canvas");
  canvas.className = "waveform";
  canvas.width = 1200;
  canvas.height = 140;
  waveWrap.appendChild(canvas);

  const drawWave = (ratio = 0): void => {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = "rgba(255,255,255,0.04)";
    ctx.fillRect(0, 0, W, H);
    if (!peaks) {
      ctx.fillStyle = "#5b6b82";
      ctx.font = "28px system-ui";
      ctx.textAlign = "center";
      ctx.fillText("Waveform appears after analysis decode", W / 2, H / 2 + 10);
      return;
    }
    const n = peaks.length;
    const playedX = Math.floor(ratio * W);
    for (let x = 0; x < W; x++) {
      const v = Math.min(1, peaks[Math.floor((x / W) * n)] || 0);
      const h = Math.max(2, v * (H - 12));
      ctx.fillStyle = x < playedX ? "#4dabf7" : "#748ffc";
      ctx.fillRect(x, (H - h) / 2, 1, h);
    }
  };
  canvas.addEventListener("click", (e) => {
    const dur = player.getDuration();
    if (!dur || !Number.isFinite(dur)) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    player.seek(Math.min(1, Math.max(0, ratio)) * dur);
  });

  function computePeaks(bytes: Uint8Array): void {
    peaks = null;
    drawWave(0);
    setTimeout(() => {
      try {
        const dec = new G.DPCMDecoder();
        const { left, right } = dec.decode(bytes) as {
          left: Float32Array;
          right: Float32Array;
        };
        const buckets = 600;
        peaks = new Float32Array(buckets);
        const step = Math.max(1, Math.floor(left.length / buckets));
        for (let i = 0; i < buckets; i++) {
          let peak = 0;
          const base = i * step;
          for (let j = 0; j < step; j += 16) {
            const v = Math.max(Math.abs(left[base + j] || 0), Math.abs(right[base + j] || 0));
            if (v > peak) peak = v;
          }
          peaks[i] = peak;
        }
        const dur = player.getDuration();
        drawWave(dur > 0 ? player.getCurrentTime() / dur : 0);
      } catch {
        // waveform is decorative; playback continues without it
      }
    }, 60);
  }

  // ---- transport controls (drive DPCMPlayer) ----
  const prevBtn = el("button", { class: "btn transport", type: "button", title: "Previous track (or restart if >3s in)" }, "⏮ Prev");
  const playBtn = el("button", { class: "btn primary transport", type: "button" }, "▶ Play");
  const nextBtn = el("button", { class: "btn transport", type: "button", title: "Next track" }, "Next ⏭");
  const stopBtn = el("button", { class: "btn transport", type: "button" }, "■ Stop");
  const timeLabel = el("span", { class: "time-label" }, "00:00.00 / 00:00.00");
  const seekSlider = document.createElement("input");
  seekSlider.type = "range";
  seekSlider.min = "0";
  seekSlider.max = "1000";
  seekSlider.value = "0";
  seekSlider.className = "seek";
  seekSlider.addEventListener("pointerdown", () => (isScrubbing = true));
  seekSlider.addEventListener("pointerup", () => (isScrubbing = false));
  seekSlider.addEventListener("input", () => {
    const dur = player.getDuration();
    if (dur > 0 && Number.isFinite(dur)) {
      player.seek((Number(seekSlider.value) / 1000) * dur);
    }
  });
  const volWrap = el("label", { class: "vol" });
  volWrap.appendChild(el("span", {}, "Volume"));
  const vol = document.createElement("input");
  vol.type = "range";
  vol.min = "0";
  vol.max = "200"; // slider covers 0..2.0x; the number box allows unlimited gain
  vol.value = "100";
  vol.addEventListener("input", () => setVolumeUI(Number(vol.value) / 100));
  volWrap.appendChild(vol);
  const volNum = document.createElement("input");
  volNum.type = "number";
  volNum.className = "vol-num";
  volNum.min = "0";
  volNum.step = "0.1";
  volNum.title = "Linear gain, 0..unlimited (1 = unity, 2.5 ≈ +8 dB)";
  volNum.addEventListener("change", () => {
    const v = Number(volNum.value);
    setVolumeUI(Number.isFinite(v) ? sanitizeVolume(v) : volumeState);
  });
  volWrap.append(volNum, el("span", {}, "×"));

  const rateWrap = el("label", { class: "vol" });
  rateWrap.appendChild(el("span", {}, "Speed"));
  const rateSel = document.createElement("select");
  rateSel.className = "rate-sel";
  rateSel.title = "Playback rate preset (negative = reverse)";
  for (const r of RATE_PRESETS) {
    const opt = document.createElement("option");
    opt.value = String(r);
    opt.textContent = `${trimNum(r)}×`;
    rateSel.appendChild(opt);
  }
  rateSel.addEventListener("change", () => setRateUI(Number(rateSel.value)));
  rateWrap.appendChild(rateSel);
  const rateNum = document.createElement("input");
  rateNum.type = "number";
  rateNum.className = "vol-num";
  rateNum.step = "0.05";
  rateNum.title = "Signed playback rate in [-16, 16] (negative = reverse, 0 invalid)";
  rateNum.addEventListener("change", () => {
    const v = Number(rateNum.value);
    setRateUI(Number.isNaN(v) ? rateState : sanitizeRate(v));
  });
  rateWrap.append(rateNum, el("span", {}, "×"));

  function setVolumeUI(v: number): void {
    volumeState = sanitizeVolume(v);
    if (volumeState > 0) savedVolume = volumeState;
    player.setVolume(volumeState);
    vol.value = String(Math.round(Math.min(200, Math.max(0, volumeState * 100))));
    volNum.value = trimNum(volumeState);
    storeVolumeRate();
  }

  function setRateUI(v: number): void {
    rateState = sanitizeRate(v);
    player.setPlaybackRate?.(rateState);
    rateNum.value = trimNum(rateState);
    rateSel.value = RATE_PRESETS.includes(rateState) ? String(rateState) : "";
    storeVolumeRate();
  }

  /** Keyboard/UI rate step: x1.25 magnitude, sign preserved, crossing
   * zero snaps to -/+0.25 (rate 0 is invalid). */
  function rateStep(up: boolean): void {
    let r = rateState;
    if (up) {
      if (r < 0) { r *= 0.8; if (r > -0.1) r = 0.25; }
      else r *= 1.25;
    } else {
      if (r > 0) { r *= 0.8; if (r < 0.1) r = -0.25; }
      else r *= 1.25;
    }
    setRateUI(r);
  }

  const loopWrap = el("label", { class: "check-field" });
  const loopChk = document.createElement("input");
  loopChk.type = "checkbox";
  loopWrap.append(loopChk, el("span", {}, "Loop"));
  const noiseWrap = el("label", { class: "check-field" });
  const noiseChk = document.createElement("input");
  noiseChk.type = "checkbox";
  noiseChk.checked = true;
  noiseWrap.append(noiseChk, el("span", {}, "Suppress noise (DPCMPlayer.setSuppressNoise)"));
  noiseChk.addEventListener("change", () => player.setSuppressNoise(noiseChk.checked));

  function togglePlay(): void {
    if (!player.isLoaded) {
      setStatus("Load a .dpcm file first.", "error");
      return;
    }
    if (player.isPlaying) player.pause();
    else void player.play();
  }
  playBtn.addEventListener("click", togglePlay);
  stopBtn.addEventListener("click", () => player.stop());
  function doNext(): void {
    const n = nextIndexValue();
    if (n < 0) setStatus("No next track in the playlist.", "error");
    else void playIndex(n);
  }
  function doPrev(): void {
    if (player.isLoaded && player.getCurrentTime() > 3) {
      player.seek(0);
      return;
    }
    const p = prevIndexValue();
    if (p < 0) setStatus("No previous track in the playlist.", "error");
    else void playIndex(p);
  }
  nextBtn.addEventListener("click", doNext);
  prevBtn.addEventListener("click", doPrev);

  // Keyboard shortcuts (Player tab only; ignored while typing in fields).
  document.addEventListener("keydown", (e) => {
    if (!page.classList.contains("active") || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (t instanceof HTMLInputElement && t.type !== "range") return;
    // Let focused buttons handle Space/Enter natively (click on keyup),
    // and range sliders handle arrows natively (input event follows).
    if (t instanceof HTMLButtonElement && (e.key === " " || e.key === "Enter")) return;
    if (t instanceof HTMLInputElement && t.type === "range" && e.key.startsWith("Arrow")) return;
    if (e.key === " ") {
      e.preventDefault();
      togglePlay();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      player.seek(player.getCurrentTime() + 10);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      player.seek(player.getCurrentTime() - 10);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setVolumeUI(volumeState + 0.1);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setVolumeUI(volumeState - 0.1);
    } else if (e.key === "]") {
      rateStep(true);
    } else if (e.key === "[") {
      rateStep(false);
    } else if (e.key === "r" || e.key === "R") {
      setRateUI(1);
    } else if (e.key === "m" || e.key === "M") {
      setVolumeUI(volumeState > 0 ? 0 : savedVolume);
    }
  });

  const telemetryLine = el("p", { class: "hint telemetry-line mono" }, "telemetry: —");
  const engineLine = el(
    "p",
    { class: "hint" },
    "Engine: DPCMPlayer (AudioWorklet, JS decode in worklet thread) · deep inspect on load via DPCMInspector · tags via DPCMMetadata.read()",
  );

  // ---- side panels ----
  const coverImg = document.createElement("img");
  coverImg.className = "cover hidden";
  coverImg.alt = "Cover art";
  const tagsBox = el("div", { class: "tags-box" }, el("p", { class: "hint" }, "No tags loaded."));
  const chaptersBox = el("div", { class: "chapters-box" });
  const lyricsBox = el("div", { class: "lyrics-box" }, el("p", { class: "hint" }, "No synced lyrics."));
  const inspectBox = el("div", { class: "inspect-box" });

  const exportLrcBtn = el("button", { class: "btn small", type: "button" }, "Export .lrc");
  exportLrcBtn.addEventListener("click", async () => {
    const lines = tags?.syncedLyrics?.lines;
    if (!lines?.length) {
      setStatus("This file has no synced lyrics (SYLT).", "error");
      return;
    }
    const p = await pickSave({
      title: "Export .lrc",
      defaultPath: replaceExt(baseName(currentPath || "lyrics.dpcm"), ".lrc"),
      filters: [{ name: "LRC lyrics", extensions: ["lrc"] }],
    });
    if (!p) return;
    try {
      const text = toLrc({ title: tags?.title, artist: tags?.artist, album: tags?.album, syncedLyrics: { lines } });
      await writeTextFile(p, text.endsWith("\n") ? text : text + "\n");
      setStatus(`Exported LRC → ${p}`, "ok");
    } catch (e) {
      setStatus(`LRC export: ${errText(e)}`, "error");
    }
  });
  const exportWavBtn = el("button", { class: "btn small", type: "button" }, "Export WAV (native decode)…");
  const exportJob = createJobUI();
  exportWavBtn.addEventListener("click", async () => {
    if (!currentPath) return;
    const p = await pickSave({
      title: "Export decoded WAV",
      defaultPath: replaceExt(baseName(currentPath), ".wav"),
      filters: [{ name: "WAV audio", extensions: ["wav"] }],
    });
    if (!p) return;
    const jobId = newJobId("dec");
    await exportJob.watch(jobId);
    exportJob.setBusy(true, "decoding WAV…");
    try {
      await decodeFile(jobId, currentPath, p, { suppressNoise: noiseChk.checked, wavFormat: "pcm16" });
      setStatus(`Exported WAV → ${p}`, "ok");
    } catch (e) {
      setStatus(`WAV export: ${errText(e)}`, "error");
    } finally {
      exportJob.unwatch(jobId);
      exportJob.setBusy(false);
    }
  });

  function updateLyrics(t: number): void {
    const lines = tags?.syncedLyrics?.lines;
    if (!lines?.length) return;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].timeMs / 1000 <= t) idx = i;
      else break;
    }
    if (idx === activeLyric) return;
    activeLyric = idx;
    lyricsBox.querySelectorAll<HTMLElement>(".lyric-line").forEach((n, i) => {
      n.classList.toggle("active", i === idx);
    });
    lyricsBox.querySelector<HTMLElement>(".lyric-line.active")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function updateChapters(t: number): void {
    chaptersBox.querySelectorAll<HTMLElement>("[data-chapter]").forEach((n) => {
      const s = Number(n.dataset.start ?? 0) / 1000;
      const e = Number(n.dataset.end ?? 0) / 1000;
      n.classList.toggle("active", t >= s && (e === 0 || t < e));
    });
  }

  function renderTags(): void {
    tagsBox.innerHTML = "";
    const rows: [string, string][] = [];
    const push = (k: string, v?: string | number) => {
      if (v !== undefined && v !== "") rows.push([k, String(v)]);
    };
    push("Title", tags?.title);
    push("Artist", tags?.artist);
    push("Album", tags?.album);
    push("Album artist", tags?.albumArtist);
    push("Track", tags?.trackNumber !== undefined ? `${tags.trackNumber}${tags.trackTotal ? "/" + tags.trackTotal : ""}` : tags?.track);
    push("Date", tags?.date ?? tags?.year);
    push("Genre", tags?.genre);
    push("BPM", tags?.bpm);
    push("Key", tags?.initialKey);
    push("Comment", tags?.comment);
    push("URL", tags?.url);
    if (tags?.replayGain) {
      const rg = tags.replayGain;
      const parts = [
        rg.trackGain !== undefined ? `track gain ${rg.trackGain} dB` : "",
        rg.trackPeak !== undefined ? `track peak ${rg.trackPeak}` : "",
        rg.albumGain !== undefined ? `album gain ${rg.albumGain} dB` : "",
        rg.albumPeak !== undefined ? `album peak ${rg.albumPeak}` : "",
      ].filter(Boolean);
      if (parts.length) rows.push(["ReplayGain", parts.join(" · ")]);
    }
    if (tags?.popularimeter) {
      rows.push(["Rating", `${tags.popularimeter.stars} ★ (${tags.popularimeter.rating}/255, ${tags.popularimeter.playCount} plays)`]);
    }
    const utCount = tags?.userText ? Object.keys(tags.userText).length : 0;
    if (utCount) rows.push(["Custom (TXXX)", `${utCount} field(s)`]);
    tagsBox.appendChild(kvTable(rows.length ? rows : [["Tags", "(none)"]]));
  }

  function renderChaptersLyrics(): void {
    if (coverUrl) {
      URL.revokeObjectURL(coverUrl);
      coverUrl = null;
    }
    coverImg.classList.add("hidden");
    const pic = tags?.pictures?.find((p) => p.pictureType === 3) ?? tags?.pictures?.[0];
    if (pic?.data?.length) {
      coverUrl = URL.createObjectURL(new Blob([pic.data as BlobPart], { type: pic.mimeType || "image/jpeg" }));
      coverImg.src = coverUrl;
      coverImg.classList.remove("hidden");
    }

    chaptersBox.innerHTML = "";
    chaptersBox.appendChild(el("h4", {}, "Chapters"));
    if (tags?.chapters?.length) {
      for (const ch of tags.chapters) {
        const row = el(
          "button",
          { class: "chapter-row", type: "button", "data-start": String(ch.startTimeMs), "data-end": String(ch.endTimeMs) },
          `${fmtTime(ch.startTimeMs / 1000)} — ${ch.title || "(untitled)"}`,
        );
        row.addEventListener("click", () => {
          player.seek(ch.startTimeMs / 1000);
          void player.play();
        });
        chaptersBox.appendChild(row);
      }
    } else {
      chaptersBox.appendChild(el("p", { class: "hint" }, "No chapters."));
    }

    activeLyric = -1;
    lyricsBox.innerHTML = "";
    lyricsBox.appendChild(el("h4", {}, "Synced lyrics"));
    const lines = tags?.syncedLyrics?.lines;
    if (lines?.length) {
      const list = el("div", { class: "lyric-lines" });
      lines.forEach((l, i) => {
        const line = el("div", { class: "lyric-line" + (i === 0 ? " first" : "") }, l.text || "♪");
        line.addEventListener("click", () => {
          player.seek(l.timeMs / 1000);
          void player.play();
        });
        list.appendChild(line);
      });
      lyricsBox.appendChild(list);
    } else if (tags?.unsyncedLyrics || tags?.lyrics?.length) {
      lyricsBox.appendChild(el("pre", { class: "plain-lyrics" }, tags.unsyncedLyrics || tags.lyrics![0].text));
    } else {
      lyricsBox.appendChild(el("p", { class: "hint" }, "No synced lyrics."));
    }
  }

  function renderInspect(report: InspectorReport | null): void {
    inspectBox.innerHTML = "";
    inspectBox.appendChild(el("h4", {}, "Stream inspect (DPCMInspector, deep scan on load)"));
    if (!report) {
      inspectBox.appendChild(el("p", { class: "hint" }, "No report yet — load a file."));
      return;
    }
    if (report.error) {
      inspectBox.appendChild(el("div", { class: "alert error" }, `⚠ ${report.error}`));
    }
    const cards = el("div", { class: "stat-cards" });
    const card = (label: string, value: string, sub = "") => {
      const c = el("div", { class: "stat-card" });
      c.append(el("span", { class: "stat-label" }, label), el("strong", {}, value));
      if (sub) c.appendChild(el("span", { class: "stat-sub" }, sub));
      return c;
    };
    cards.append(
      card(report.valid ? "● VALID" : "● RECOVERABLE / INVALID", fmtBytes(currentBytes?.byteLength ?? 0), `${report.header.sampleFormat} · ${report.header.baseSampleRate} Hz`),
      card("Duration", fmtDurationLong(report.stream.durationSec), `${report.stream.totalOutputSamples.toLocaleString()} out samples`),
      card("Audio frames", report.stream.audioFrames.toLocaleString(), `${report.stream.corruptedFrames} corrupt · ${report.stream.recoveredFrames} recovered`),
      card("Avg bitrate", `${report.bitrate.avgKbps} kbps`, `${report.bitrate.spaceSavingsPct}% saved vs PCM`),
    );
    inspectBox.appendChild(cards);

    // NOTE: the JS inspector report uses snake_case distribution keys
    // (low_under_12k, …) unlike the Rust backend's camelCase serialization.
    const d = report.sampleRate.distributionPct as unknown as Record<string, number>;
    const dist = el("div", { class: "dist-grid" });
    const distCard = (title: string, rows: HTMLElement[]) => {
      const c = el("div", { class: "card" });
      c.appendChild(el("h3", {}, title));
      for (const row of rows) c.appendChild(row);
      return c;
    };
    dist.append(
      distCard("Sample-rate distribution (time %)", [
        barRow("< 12 kHz", d.low_under_12k ?? 0),
        barRow("12–24 kHz", d.mid_12k_24k ?? 0),
        barRow("24–40 kHz", d.high_24k_40k ?? 0),
        barRow("40–48 kHz", d.full_40k_48k ?? 0),
        barRow("> 48 kHz (hi-res)", d.hires_48k_plus ?? 0),
      ]),
      distCard("Bit-depth distribution (time %)", [
        barRow("MDCT", report.bitDepthDistributionPct.mdct),
        barRow("float32", report.bitDepthDistributionPct.float32),
        barRow("int32", report.bitDepthDistributionPct.int32),
        barRow("int24", report.bitDepthDistributionPct.int24),
        barRow("int16", report.bitDepthDistributionPct.int16),
        barRow("uint8", report.bitDepthDistributionPct.uint8),
        barRow("ADPCM4", report.bitDepthDistributionPct.adpcm4),
        barRow("ADPCM3", report.bitDepthDistributionPct.adpcm3),
      ]),
      distCard("Channel folding (time %)", [
        barRow("Mono", report.channels.monoTimePct),
        barRow("Joint M/S", report.channels.jointStereoTimePct),
        barRow("L/R stereo", report.channels.lrStereoTimePct),
      ]),
    );
    inspectBox.appendChild(dist);

    const sumCard = el("div", { class: "card" });
    sumCard.appendChild(el("h3", {}, "formatSummary()"));
    sumCard.appendChild(el("pre", { class: "summary-pre mono" }, summaryFromReport(report)));
    inspectBox.appendChild(sumCard);
  }

  // ---- OS media session (tray / SMTC / media keys) reporting ----
  let lastMediaReportMs = 0;
  let lastMediaPlaying: boolean | null = null;
  function reportMediaState(force = false): void {
    const playing = player.isPlaying;
    const now = performance.now();
    if (!force && playing === lastMediaPlaying && now - lastMediaReportMs < 1000) return;
    lastMediaReportMs = now;
    lastMediaPlaying = playing;
    void setMediaState({
      playing,
      title: tags?.title || baseName(currentPath),
      artist: tags?.artist ?? "",
      album: tags?.album ?? "",
      position: player.isLoaded ? player.getCurrentTime() : 0,
      duration: player.isLoaded ? player.getDuration() : 0,
      rate: rateState,
    }).catch(() => undefined);
  }

  // ---- DPCMPlayer callbacks ----
  player.onLoad = (_meta: unknown, _duration: number, jsTags: JsTags | null) => {
    tags = jsTags;
    const report = (player.metadata ?? null) as InspectorReport | null;
    renderTags();
    renderChaptersLyrics();
    renderInspect(report);
    const dur = player.getDuration();
    timeLabel.textContent = `${fmtTime(0)} / ${fmtTime(dur)}`;
    infoLine.textContent =
      `${baseName(currentPath)} · ${report?.header.baseSampleRate ?? "?"} Hz · ${fmtDurationLong(dur)} · ` +
      `${report?.header.sampleFormat ?? "?"} · ${report?.stream.audioFrames ?? "?"} frames` +
      (report && !report.valid ? ` · ⚠ ${report.error ?? "recoverable errors"}` : "");
    setStatus(
      player.isPlaying
        ? `▶ Playing ${baseName(currentPath)} (DPCMPlayer)`
        : `DPCMPlayer loaded ${baseName(currentPath)} — press Play.`,
      "ok",
    );
    if (currentBytes) computePeaks(currentBytes);
    reportMediaState(true);
  };
  player.onTimeUpdate = (t: Telemetry) => {
    const dur = player.getDuration();
    timeLabel.textContent = `${fmtTime(t.currentTimeSec)} / ${fmtTime(dur)}`;
    if (dur > 0 && Number.isFinite(dur) && !isScrubbing && document.activeElement !== seekSlider) {
      seekSlider.value = String(Math.round((t.currentTimeSec / dur) * 1000));
    }
    if (dur > 0) drawWave(t.currentTimeSec / dur);
    updateLyrics(t.currentTimeSec);
    updateChapters(t.currentTimeSec);
    telemetryLine.textContent =
      `telemetry: ${t.activeSampleRate} Hz · ${FORMAT_NAMES[t.frameFormatId] ?? t.frameFormatId} · ` +
      `${CHANNEL_NAMES[t.channelMode] ?? t.channelMode} · ${t.instantKbps.toFixed(1)} kbps · ` +
      `buffer ${t.bufferHealthSamples} smp · recovered ${t.recoveredFrames}f · skipped ${t.skippedCorruptedBytes}B`;
    reportMediaState();
  };
  player.onPlay = () => {
    playBtn.textContent = "❚❚ Pause";
    reportMediaState(true);
  };
  player.onPause = () => {
    playBtn.textContent = "▶ Play";
    reportMediaState(true);
  };
  player.onEnded = () => {
    playBtn.textContent = "▶ Play";
    reportMediaState(true);
    if (loopChk.checked) {
      // Repeat current track. With a negative rate "ended" also fires at
      // the stream start; seek(0) then restarts reverse from sample 0,
      // which ends again immediately — guard by only looping forward.
      if (rateState > 0) {
        player.seek(0);
        void player.play();
      }
      return;
    }
    const n = nextIndexValue();
    if (n >= 0) void playIndex(n);
  };
  player.onError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    infoLine.textContent = `⚠ ${msg}`;
    setStatus(`DPCMPlayer: ${msg}`, "error");
  };

  // ---- OS media commands (tray menu / SMTC buttons / media keys) ----
  void onMediaCommand((action) => {
    if (action === "toggle") togglePlay();
    else if (action === "play") {
      if (player.isLoaded && !player.isPlaying) void player.play();
    } else if (action === "pause") {
      if (player.isPlaying) player.pause();
    } else if (action === "stop") player.stop();
    else if (action === "next") doNext();
    else if (action === "previous") doPrev();
  }).catch(() => undefined);
  void onMediaSeek((seconds) => {
    if (player.isLoaded && Number.isFinite(seconds)) player.seek(seconds);
  }).catch(() => undefined);

  async function load(path: string, autoPlay = false): Promise<void> {
    // Synchronous resume while still inside the user's click activation —
    // must run before any await below (file read + deep inspect take time).
    if (autoPlay && sharedCtx.state !== "running") {
      void sharedCtx.resume();
    }
    currentPath = path;
    {
      const idx = playlist.indexOf(path);
      if (idx >= 0) currentIndex = idx;
      else {
        playlist.push(path);
        currentIndex = playlist.length - 1;
      }
      storePlaylist();
      renderPlaylist();
    }
    inputRow.setPath(path);
    infoLine.textContent = `Loading ${baseName(path)}… (DPCMPlayer: tags + deep inspect + worklet decode)`;
    setStatus(`Loading ${baseName(path)} in DPCMPlayer…`, "busy");
    tags = null;
    peaks = null;
    drawWave(0);
    try {
      const b64 = await readFileBase64(path);
      const bytes = base64ToBytes(b64);
      currentBytes = bytes;
      // let the status line paint before the synchronous deep inspect in load()
      await new Promise((r) => setTimeout(r, 30));
      await player.load(bytes, autoPlay);
      if (autoPlay && sharedCtx.state !== "running") {
        // Autoplay was blocked despite the gesture (rare) — tell the user.
        setStatus("Autoplay diblokir WebView — tekan tombol Play.", "error");
      }
    } catch (e) {
      infoLine.textContent = `⚠ ${errText(e)}`;
      setStatus(`Player load failed: ${errText(e)}`, "error");
    }
  }

  // ---- playlist ----
  const plList = el("div", { class: "playlist-list" });
  const addPlBtn = el("button", { class: "btn small", type: "button" }, "Add …");
  addPlBtn.addEventListener("click", async () => {
    const p = await pickOpen({
      title: "Add .dpcm files to the playlist",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
      multiple: true,
    });
    if (Array.isArray(p) && p.length) await addPaths(p);
    else if (typeof p === "string") await addPaths([p]);
  });
  const clearPlBtn = el("button", { class: "btn small", type: "button" }, "Clear");
  clearPlBtn.addEventListener("click", () => {
    playlist = [];
    currentIndex = -1;
    storePlaylist();
    renderPlaylist();
  });
  const shuffleWrap = el("label", { class: "check-field" });
  const shuffleChk = document.createElement("input");
  shuffleChk.type = "checkbox";
  shuffleChk.checked = shuffle;
  shuffleChk.addEventListener("change", () => {
    shuffle = shuffleChk.checked;
    storePlaylist();
  });
  shuffleWrap.append(shuffleChk, el("span", {}, "Shuffle"));
  const repeatWrap = el("label", { class: "check-field" });
  const repeatChk = document.createElement("input");
  repeatChk.type = "checkbox";
  repeatChk.checked = repeatAll;
  repeatChk.addEventListener("change", () => {
    repeatAll = repeatChk.checked;
    storePlaylist();
  });
  repeatWrap.append(repeatChk, el("span", {}, "Repeat playlist"));

  const plActions = el("div", { class: "btn-row playlist-actions" });
  plActions.append(addPlBtn, clearPlBtn, shuffleWrap, repeatWrap);
  const playlistBox = el("div", { class: "playlist-box" });
  playlistBox.append(el("h4", {}, "Playlist"), plActions, plList);

  function renderPlaylist(): void {
    plList.innerHTML = "";
    if (!playlist.length) {
      plList.appendChild(
        el("p", { class: "hint" }, "Empty — use Add… or drop several .dpcm files at once."),
      );
      return;
    }
    playlist.forEach((p, i) => {
      const row = el("div", { class: "playlist-row" + (i === currentIndex ? " active" : "") });
      const main = el(
        "button",
        { class: "playlist-main", type: "button", title: p },
        `${i + 1}. ${baseName(p)}`,
      );
      main.addEventListener("click", () => void playIndex(i));
      const rm = el("button", { class: "btn small playlist-remove", type: "button", title: "Remove from playlist" }, "✕");
      rm.addEventListener("click", () => {
        playlist.splice(i, 1);
        if (i < currentIndex) currentIndex--;
        else if (i === currentIndex) currentIndex = -1;
        storePlaylist();
        renderPlaylist();
      });
      row.append(main, rm);
      plList.appendChild(row);
    });
  }

  function nextIndexValue(): number {
    if (!playlist.length) return -1;
    if (shuffle && playlist.length > 1) {
      let n = currentIndex;
      while (n === currentIndex) n = Math.floor(Math.random() * playlist.length);
      return n;
    }
    const n = currentIndex + 1;
    if (n < playlist.length) return n;
    return repeatAll ? 0 : -1;
  }

  function prevIndexValue(): number {
    if (!playlist.length) return -1;
    if (shuffle && playlist.length > 1) {
      let n = currentIndex;
      while (n === currentIndex) n = Math.floor(Math.random() * playlist.length);
      return n;
    }
    if (currentIndex > 0) return currentIndex - 1;
    return repeatAll ? playlist.length - 1 : -1;
  }

  async function playIndex(i: number): Promise<void> {
    if (i < 0 || i >= playlist.length) return;
    currentIndex = i;
    storePlaylist();
    renderPlaylist();
    await load(playlist[i], true);
  }

  async function addPaths(paths: string[], autoPlay = false): Promise<void> {
    let added = 0;
    for (const p of paths) {
      if (typeof p !== "string" || !p) continue;
      if (!playlist.includes(p)) {
        playlist.push(p);
        added++;
      }
    }
    if (!added) return;
    storePlaylist();
    renderPlaylist();
    if (currentIndex < 0 && playlist.length) {
      currentIndex = Math.max(0, playlist.length - added);
      storePlaylist();
      renderPlaylist();
      await load(playlist[currentIndex], autoPlay);
    }
  }

  const transport = el("div", { class: "transport-row" });
  transport.append(prevBtn, playBtn, nextBtn, stopBtn, seekSlider, timeLabel, volWrap, rateWrap, loopWrap, noiseWrap);

  const mainCol = el("div", { class: "player-main" });
  mainCol.append(waveWrap, transport, playlistBox, telemetryLine, engineLine, exportJob.box);
  const sideCol = el("div", { class: "player-side" });
  const sideActions = el("div", { class: "btn-row" });
  sideActions.append(exportLrcBtn, exportWavBtn);
  sideCol.append(coverImg, tagsBox, chaptersBox, lyricsBox, sideActions);
  const layout = el("div", { class: "player-layout" });
  layout.append(mainCol, sideCol);

  page.append(el("h2", {}, "Player (DPCMPlayer)"), inputRow.wrap, infoLine, layout, inspectBox, exportJob.box);
  renderInspect(null);
  drawWave(0);
  setVolumeUI(volumeState);
  setRateUI(rateState);
  renderPlaylist();

  return { load, addPaths };
}
