// Player tab — DPCMPlayer equivalent: the Rust backend decodes the .dpcm to
// a cached WAV (asset protocol) and the WebView plays it with custom
// controls, waveform seek, chapters and synced-lyrics highlighting.

import { convertFileSrc } from "@tauri-apps/api/core";
import { createJobUI, fileRow } from "./job-ui";
import { parseLrc, type LrcLine } from "./lrc";
import {
  decodeFile,
  decodeForPlayer,
  errText,
  getMetadata,
  pickOpen,
  pickSave,
  writeTextFile,
} from "./tauri";
import type { MetadataData } from "./types";
import {
  baseName,
  el,
  fmtDurationLong,
  fmtTime,
  newJobId,
  replaceExt,
  setStatus,
} from "./util";

export interface PlayerHandle {
  load(path: string): Promise<void>;
}

interface LoadedMeta {
  metadata: MetadataData | null;
  baseRate: number;
  sampleFormat: string;
  encoderTag: string;
  totalSamples: number;
}

export function mountPlayer(page: HTMLElement): PlayerHandle {
  let currentPath = "";
  let meta: LoadedMeta | null = null;
  let lyricLines: LrcLine[] = [];
  let activeLyric = -1;
  let peaks: Float32Array | null = null;

  const audio = document.createElement("audio");
  audio.preload = "auto";
  audio.className = "hidden";

  const infoLine = el("p", { class: "hint" }, "No file loaded.");
  const inputRow = fileRow("Input .dpcm", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose .dpcm to play",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (typeof p === "string") await load(p);
  });

  // Waveform canvas (click = seek)
  const waveWrap = el("div", { class: "wave-wrap" });
  const canvas = document.createElement("canvas");
  canvas.className = "waveform";
  canvas.width = 1200;
  canvas.height = 140;
  waveWrap.appendChild(canvas);

  const drawWave = (progressRatio = 0): void => {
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
      ctx.fillText("Load a .dpcm file to see its waveform", W / 2, H / 2 + 10);
      return;
    }
    const n = peaks.length;
    const playedX = Math.floor(progressRatio * W);
    for (let x = 0; x < W; x++) {
      const idx = Math.floor((x / W) * n);
      const v = Math.min(1, peaks[idx] || 0);
      const h = Math.max(2, v * (H - 12));
      ctx.fillStyle = x < playedX ? "#4dabf7" : "#748ffc";
      ctx.fillRect(x, (H - h) / 2, 1, h);
    }
  };
  canvas.addEventListener("click", (e) => {
    if (!audio.duration || !Number.isFinite(audio.duration)) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = (e.clientX - rect.left) / rect.width;
    audio.currentTime = Math.min(1, Math.max(0, ratio)) * audio.duration;
  });

  // Transport controls
  const playBtn = el("button", { class: "btn primary transport", type: "button" }, "▶ Play");
  const stopBtn = el("button", { class: "btn transport", type: "button" }, "■ Stop");
  const timeLabel = el("span", { class: "time-label" }, "00:00.00 / 00:00.00");
  const seek = document.createElement("input");
  seek.type = "range";
  seek.min = "0";
  seek.max = "1000";
  seek.value = "0";
  seek.className = "seek";
  seek.addEventListener("input", () => {
    if (audio.duration && Number.isFinite(audio.duration)) {
      audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
    }
  });
  const volWrap = el("label", { class: "vol" });
  volWrap.appendChild(el("span", {}, "Volume"));
  const vol = document.createElement("input");
  vol.type = "range";
  vol.min = "0";
  vol.max = "100";
  vol.value = "100";
  volWrap.appendChild(vol);
  vol.addEventListener("input", () => {
    audio.volume = Number(vol.value) / 100;
  });
  const loopWrap = el("label", { class: "check-field" });
  const loopChk = document.createElement("input");
  loopChk.type = "checkbox";
  loopChk.addEventListener("change", () => {
    audio.loop = loopChk.checked;
  });
  loopWrap.append(loopChk, el("span", {}, "Loop"));
  const noiseWrap = el("label", { class: "check-field" });
  const noiseChk = document.createElement("input");
  noiseChk.type = "checkbox";
  noiseChk.checked = true;
  noiseWrap.append(noiseChk, el("span", {}, "Suppress noise (re-decodes)"));
  noiseChk.addEventListener("change", () => {
    if (currentPath) {
      setStatus("Noise suppression changed — re-decoding…", "busy");
      void load(currentPath, audio.currentTime || 0);
    }
  });

  playBtn.addEventListener("click", () => {
    if (!audio.src) {
      setStatus("Load a .dpcm file first.", "error");
      return;
    }
    if (audio.paused) void audio.play();
    else audio.pause();
  });
  stopBtn.addEventListener("click", () => {
    audio.pause();
    audio.currentTime = 0;
  });
  audio.addEventListener("play", () => (playBtn.textContent = "❚❚ Pause"));
  audio.addEventListener("pause", () => (playBtn.textContent = "▶ Play"));
  audio.addEventListener("timeupdate", () => {
    const t = audio.currentTime || 0;
    const d = audio.duration || 0;
    timeLabel.textContent = `${fmtTime(t)} / ${fmtTime(d)}`;
    if (d > 0 && document.activeElement !== seek) {
      seek.value = String(Math.round((t / d) * 1000));
    }
    drawWave(d > 0 ? t / d : 0);
    updateLyrics(t);
    updateChapters(t);
  });
  audio.addEventListener("loadedmetadata", () => {
    timeLabel.textContent = `${fmtTime(audio.currentTime || 0)} / ${fmtTime(audio.duration || 0)}`;
  });
  audio.addEventListener("error", () => {
    if (audio.src) setStatus("Playback error in the WebView media engine.", "error");
  });

  // Right column: cover + tags + chapters + lyrics
  const coverImg = document.createElement("img");
  coverImg.className = "cover hidden";
  coverImg.alt = "Cover art";
  const tagsBox = el("div", { class: "tags-box" }, el("p", { class: "hint" }, "No tags loaded."));
  const chaptersBox = el("div", { class: "chapters-box" });
  const lyricsBox = el("div", { class: "lyrics-box" }, el("p", { class: "hint" }, "No synced lyrics."));

  const exportLrcBtn = el("button", { class: "btn small", type: "button" }, "Export .lrc");
  exportLrcBtn.addEventListener("click", async () => {
    const text = meta?.metadata?.syncedLyricsLrc ?? "";
    if (!text.trim()) {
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
      await writeTextFile(p, text.endsWith("\n") ? text : text + "\n");
      setStatus(`Exported LRC → ${p}`, "ok");
    } catch (e) {
      setStatus(`LRC export: ${errText(e)}`, "error");
    }
  });
  const exportWavBtn = el("button", { class: "btn small", type: "button" }, "Export WAV…");
  const playerJob = createJobUI();
  exportWavBtn.addEventListener("click", async () => {
    if (!currentPath) return;
    const p = await pickSave({
      title: "Export decoded WAV",
      defaultPath: replaceExt(baseName(currentPath), ".wav"),
      filters: [{ name: "WAV audio", extensions: ["wav"] }],
    });
    if (!p) return;
    const jobId = newJobId("dec");
    await playerJob.watch(jobId);
    playerJob.setBusy(true, "decoding WAV…");
    try {
      await decodeFile(jobId, currentPath, p, {
        suppressNoise: noiseChk.checked,
        wavFormat: "pcm16",
      });
      setStatus(`Exported WAV → ${p}`, "ok");
    } catch (e) {
      setStatus(`WAV export: ${errText(e)}`, "error");
    } finally {
      playerJob.unwatch(jobId);
      playerJob.setBusy(false);
    }
  });

  function updateLyrics(t: number): void {
    if (!lyricLines.length) return;
    let idx = -1;
    for (let i = 0; i < lyricLines.length; i++) {
      if (lyricLines[i].timeMs / 1000 <= t) idx = i;
      else break;
    }
    if (idx === activeLyric) return;
    activeLyric = idx;
    lyricsBox.querySelectorAll<HTMLElement>(".lyric-line").forEach((n, i) => {
      n.classList.toggle("active", i === idx);
    });
    const act = lyricsBox.querySelector<HTMLElement>(".lyric-line.active");
    act?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function updateChapters(t: number): void {
    const rows = chaptersBox.querySelectorAll<HTMLElement>("[data-chapter]");
    rows.forEach((n) => {
      const s = Number(n.dataset.start ?? 0) / 1000;
      const e = Number(n.dataset.end ?? 0) / 1000;
      n.classList.toggle("active", t >= s && (e === 0 || t < e));
    });
  }

  function renderMeta(mdata: LoadedMeta): void {
    const m = mdata.metadata;
    tagsBox.innerHTML = "";
    const rows: [string, string][] = [];
    const push = (k: string, v?: string | number) => {
      if (v !== undefined && v !== "") rows.push([k, String(v)]);
    };
    push("Title", m?.title);
    push("Artist", m?.artist);
    push("Album", m?.album);
    push("Album artist", m?.albumArtist);
    push("Track", m?.trackNumber !== undefined ? `${m.trackNumber}${m.trackTotal ? "/" + m.trackTotal : ""}` : m?.track);
    push("Date", m?.date ?? m?.year);
    push("Genre", m?.genre);
    push("BPM", m?.bpm);
    push("Key", m?.initialKey);
    rows.push(["Format", `${mdata.sampleFormat} · base ${mdata.baseRate} Hz${mdata.encoderTag ? ` · “${mdata.encoderTag}”` : ""}`]);
    if (mdata.totalSamples > 0) rows.push(["Duration", fmtDurationLong(mdata.totalSamples / mdata.baseRate)]);
    const table = el("table", { class: "kv-table" });
    const tbody = document.createElement("tbody");
    for (const [k, v] of rows) {
      const tr = document.createElement("tr");
      tr.append(el("th", {}, k), el("td", {}, v));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tagsBox.appendChild(table);

    // cover
    coverImg.classList.add("hidden");
    const pic = m?.pictures?.find((p) => p.pictureType === 3) ?? m?.pictures?.[0];
    if (pic) {
      coverImg.src = `data:${pic.mimeType || "image/jpeg"};base64,${pic.dataBase64}`;
      coverImg.classList.remove("hidden");
    }

    // chapters
    chaptersBox.innerHTML = "";
    chaptersBox.appendChild(el("h4", {}, "Chapters"));
    if (m?.chapters?.length) {
      for (const ch of m.chapters) {
        const row = el(
          "button",
          { class: "chapter-row", type: "button", "data-start": String(ch.startTimeMs), "data-end": String(ch.endTimeMs) },
          `${fmtTime(ch.startTimeMs / 1000)} — ${ch.title || "(untitled)"}`,
        );
        row.addEventListener("click", () => {
          audio.currentTime = ch.startTimeMs / 1000;
          void audio.play();
        });
        chaptersBox.appendChild(row);
      }
    } else {
      chaptersBox.appendChild(el("p", { class: "hint" }, "No chapters."));
    }

    // lyrics
    lyricLines = m?.syncedLyricsLrc ? parseLrc(m.syncedLyricsLrc).syncedLyrics.lines : [];
    activeLyric = -1;
    lyricsBox.innerHTML = "";
    lyricsBox.appendChild(el("h4", {}, "Synced lyrics"));
    if (m?.unsyncedLyrics && !lyricLines.length) {
      lyricsBox.appendChild(el("pre", { class: "plain-lyrics" }, m.unsyncedLyrics));
    } else if (lyricLines.length) {
      const list = el("div", { class: "lyric-lines" });
      lyricLines.forEach((l, i) => {
        const line = el("div", { class: "lyric-line" + (i === 0 ? " first" : "") }, l.text || "♪");
        line.dataset.idx = String(i);
        line.addEventListener("click", () => {
          audio.currentTime = l.timeMs / 1000;
          void audio.play();
        });
        list.appendChild(line);
      });
      lyricsBox.appendChild(list);
    } else {
      lyricsBox.appendChild(el("p", { class: "hint" }, "No synced lyrics."));
    }
  }

  async function computePeaks(src: string): Promise<void> {
    peaks = null;
    drawWave(0);
    try {
      const resp = await fetch(src);
      const buf = await resp.arrayBuffer();
      const AC = window.AudioContext;
      const ctx = new AC();
      const decoded = await ctx.decodeAudioData(buf);
      void ctx.close();
      const ch0 = decoded.getChannelData(0);
      const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : ch0;
      const buckets = 600;
      peaks = new Float32Array(buckets);
      const step = Math.max(1, Math.floor(ch0.length / buckets));
      for (let i = 0; i < buckets; i++) {
        let peak = 0;
        const base = i * step;
        for (let j = 0; j < step; j += 16) {
          const v = Math.max(Math.abs(ch0[base + j] || 0), Math.abs(ch1[base + j] || 0));
          if (v > peak) peak = v;
        }
        peaks[i] = peak;
      }
      drawWave(audio.duration ? (audio.currentTime || 0) / audio.duration : 0);
    } catch {
      // waveform is decorative; playback continues without it
    }
  }

  const jobUI = createJobUI();
  async function load(path: string, seekTo = 0): Promise<void> {
    currentPath = path;
    inputRow.setPath(path);
    audio.pause();
    audio.removeAttribute("src");
    peaks = null;
    drawWave(0);
    infoLine.textContent = `Loading ${baseName(path)}…`;
    const jobId = newJobId("play");
    jobUI.setBusy(true, "decoding for playback…");
    await jobUI.watch(jobId);
    try {
      const [metaRes, dec] = await Promise.all([
        getMetadata(path).catch(() => null),
        decodeForPlayer(jobId, path, noiseChk.checked),
      ]);
      if (metaRes) {
        meta = {
          metadata: metaRes.metadata ?? null,
          baseRate: metaRes.info.baseRate,
          sampleFormat: metaRes.info.sampleFormat ?? "?",
          encoderTag: metaRes.info.encoderTag,
          totalSamples: metaRes.info.totalOutputSamples ?? dec.outputSamples,
        };
        renderMeta(meta);
      }
      const src = convertFileSrc(dec.outputPath);
      audio.src = src;
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        audio.addEventListener("loadedmetadata", done, { once: true });
        audio.addEventListener("error", done, { once: true });
        setTimeout(done, 4000);
      });
      if (seekTo > 0) audio.currentTime = seekTo;
      infoLine.textContent = `${baseName(path)} · ${dec.sampleRate} Hz · ${fmtDurationLong(dec.outputSamples / dec.sampleRate)} · decoded preview WAV in app cache`;
      setStatus(`Loaded ${baseName(path)} — press Play.`, "ok");
      void computePeaks(src);
    } catch (e) {
      infoLine.textContent = `⚠ ${errText(e)}`;
      setStatus(`Player load failed: ${errText(e)}`, "error");
    } finally {
      jobUI.unwatch(jobId);
      jobUI.setBusy(false);
    }
  }

  const transport = el("div", { class: "transport-row" });
  transport.append(playBtn, stopBtn, seek, timeLabel, volWrap, loopWrap, noiseWrap);

  const mainCol = el("div", { class: "player-main" });
  mainCol.append(waveWrap, transport, jobUI.box, playerJob.box);
  const sideCol = el("div", { class: "player-side" });
  const sideActions = el("div", { class: "btn-row" });
  sideActions.append(exportLrcBtn, exportWavBtn);
  sideCol.append(coverImg, tagsBox, chaptersBox, lyricsBox, sideActions);
  const layout = el("div", { class: "player-layout" });
  layout.append(mainCol, sideCol);

  page.append(el("h2", {}, "Player"), inputRow.wrap, infoLine, layout, audio);
  drawWave(0);

  return { load };
}
