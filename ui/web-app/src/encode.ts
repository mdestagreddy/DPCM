// Encode tab — mirror of DPCMEncoder options (dpcm.js) / native CLI enc.

import { createJobUI, fileRow } from "./job-ui";
import { createMetadataForm, type MetadataForm } from "./metadata-form";
import { encodeFile, errText, pickOpen, pickSave, probeWav } from "./tauri";
import type { EncodeOptions } from "./types";
import { baseName, el, fmtBytes, fmtDurationLong, intVal, newJobId, num, replaceExt, setStatus } from "./util";

const FORMAT_OPTIONS: [string, string][] = [
  ["int16", "16-bit signed (default)"],
  ["auto", "Auto bit-depth (per-frame)"],
  ["mdct", "Pure MDCT (psychoacoustic)"],
  ["uint8", "8-bit unsigned"],
  ["int24", "24-bit signed"],
  ["int32", "32-bit signed"],
  ["float32", "32-bit float"],
  ["adpcm4", "4-bit IMA ADPCM"],
  ["adpcm3", "3-bit IMA ADPCM"],
  ["adpcm", "ADPCM auto (3a/4a)"],
];

export interface EncodeTabHandle {
  setInputWav(path: string): Promise<void>;
  focusOutput(): void;
}

export function mountEncode(page: HTMLElement, opts: { onEncoded(path: string): void }): EncodeTabHandle {
  let inputPath = "";
  let outputPath = "";

  const inputRow = fileRow("Input WAV (PCM 8/16/24/32 or float32)", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose input WAV",
      filters: [{ name: "WAV audio", extensions: ["wav"] }],
    });
    if (typeof p === "string") await setInput(p);
  });
  const outputRow = fileRow("Output .dpcm", "No output selected…", async () => {
    const p = await pickSave({
      title: "Save encoded .dpcm",
      defaultPath: inputPath ? replaceExt(baseName(inputPath), ".dpcm") : "output.dpcm",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (p) {
      outputPath = p;
      outputRow.setPath(p);
    }
  });
  const probeInfo = el("p", { class: "hint" }, "");

  async function setInput(p: string): Promise<void> {
    inputPath = p;
    inputRow.setPath(p);
    if (!outputPath) {
      outputPath = replaceExt(p, ".dpcm");
      outputRow.setPath(outputPath);
    }
    try {
      const info = await probeWav(p);
      const fmtName =
        info.audioFormat === 3 ? "IEEE float" : info.audioFormat === 1 ? "PCM" : `format ${info.audioFormat}`;
      probeInfo.textContent =
        `${info.sampleRate} Hz · ${info.channels === 1 ? "mono" : info.channels === 2 ? "stereo" : info.channels + " ch"} · ` +
        `${info.bitsPerSample}-bit ${fmtName} · ${fmtDurationLong(info.durationSec)} · ${fmtBytes(info.fileBytes)}`;
    } catch (e) {
      probeInfo.textContent = `⚠ ${errText(e)}`;
    }
  }

  // --- encoder options ---
  const opt = (name: string) => page.querySelector<HTMLInputElement>(`[data-enc="${name}"]`)!;
  const field = (label: string, name: string, type: string, def = "", step?: string, hint = "") => {
    const w = el("label", { class: "field" });
    w.appendChild(el("span", {}, label));
    const i = document.createElement("input");
    i.type = type;
    i.dataset.enc = name;
    i.value = def;
    if (step) i.step = step;
    if (hint) i.title = hint;
    w.appendChild(i);
    return w;
  };
  const check = (label: string, name: string, def: boolean, hint = "") => {
    const w = el("label", { class: "check-field" });
    const i = document.createElement("input");
    i.type = "checkbox";
    i.dataset.enc = name;
    i.checked = def;
    if (hint) i.title = hint;
    w.append(i, el("span", {}, label));
    return w;
  };
  const select = (label: string, name: string, options: [string, string][], def: string) => {
    const w = el("label", { class: "field" });
    w.appendChild(el("span", {}, label));
    const s = document.createElement("select");
    s.dataset.enc = name;
    for (const [v, t] of options) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      if (v === def) o.selected = true;
      s.appendChild(o);
    }
    w.appendChild(s);
    return w;
  };

  const fmtSelect = select("Sample format", "sampleFormat", FORMAT_OPTIONS, "int16");
  const stereoSelect = select(
    "Stereo mode",
    "stereoMode",
    [
      ["auto", "Auto (mono / joint M-S / L-R)"],
      ["joint", "Joint (mid/side)"],
      ["lr", "L/R (dual)"],
    ],
    "auto",
  );
  const frameSelect = select(
    "Frame mode",
    "frameMode",
    [
      ["auto", "Auto (dynamic size)"],
      ["fixed", "Fixed size"],
    ],
    "auto",
  );

  const grid = el("div", { class: "form-grid" });
  grid.append(
    fmtSelect,
    field("Max bitrate (kbps, 0 = unlimited)", "maxBitrateKbps", "number", "", "any"),
    stereoSelect,
    frameSelect,
    field("Fixed frame size", "fixedFrameSize", "number", "", "1", "Used in fixed frame mode (default 1024)"),
    field("Min frame size", "minFrameSize", "number", "", "1", "Default 256"),
    field("Max frame size", "maxFrameSize", "number", "", "1", "Default 2048"),
    field("Overlap samples", "overlapSamples", "number", "", "1", "Micro-overlap crossfade (default 64)"),
    field("Min sample rate (Hz)", "minSampleRate", "number", "", "1", "Default 1000"),
    field("Nyquist headroom", "nyquistHeadroom", "number", "", "any", "Spectral f-max tracking (default 2.22)"),
    field("Release time (ms)", "releaseTimeMs", "number", "", "1", "Default 65"),
    field("Stereo threshold", "stereoThreshold", "number", "", "any", "Joint-stereo decision threshold (default 0.015)"),
    field("MDCT block size (0 = auto)", "mdctBlockSize", "number", "", "1"),
    field("Min bit depth (auto mode)", "minBitDepth", "number", "", "1"),
    field("Max bit depth (auto mode)", "maxBitDepth", "number", "", "1"),
    field("Encoder tag (≤14 chars)", "encoderTag", "text", "", undefined, "INFO frame tag, default DPCM v1.1"),
  );
  const checks = el("div", { class: "check-grid" });
  checks.append(
    check("Frame CRC16", "enableCrc16", true),
    check("Psychoacoustic model (MDCT)", "psychoacoustic", true),
    check("Intensity stereo (MDCT)", "intensityStereo", true),
    check("Bit reservoir (MDCT)", "bitReservoir", true),
    check("Allow format switch", "allowFormatSwitch", false, "Live PCM/ADPCM ↔ MDCT switching"),
    check("Allow float32 frames (auto)", "allowFloat32", true),
  );

  const presets = el("div", { class: "btn-row" });
  const mkPreset = (label: string, apply: () => void) => {
    const b = el("button", { class: "btn small", type: "button" }, label);
    b.addEventListener("click", apply);
    return b;
  };
  presets.append(
    mkPreset("Lossless PCM16", () => {
      (fmtSelect.querySelector("select") as HTMLSelectElement).value = "int16";
      opt("maxBitrateKbps").value = "";
    }),
    mkPreset("MDCT ~128 kbps psycho", () => {
      const s = fmtSelect.querySelector("select") as HTMLSelectElement;
      s.value = "mdct";
      opt("maxBitrateKbps").value = "128";
      opt("psychoacoustic").checked = true;
      opt("intensityStereo").checked = true;
      opt("bitReservoir").checked = true;
    }),
    mkPreset("ADPCM3 tiny", () => {
      (fmtSelect.querySelector("select") as HTMLSelectElement).value = "adpcm3";
      opt("maxBitrateKbps").value = "";
    }),
    mkPreset("32f lossless float", () => {
      (fmtSelect.querySelector("select") as HTMLSelectElement).value = "float32";
    }),
    mkPreset("Auto smart", () => {
      (fmtSelect.querySelector("select") as HTMLSelectElement).value = "auto";
      opt("maxBitrateKbps").value = "";
    }),
  );

  const metaDetails = document.createElement("details");
  metaDetails.className = "meta-details";
  const summary = document.createElement("summary");
  summary.textContent = "Metadata tags (optional — embedded as META frame)";
  metaDetails.appendChild(summary);
  const metaBox = el("div", {});
  metaDetails.appendChild(metaBox);
  const metaForm: MetadataForm = createMetadataForm(metaBox);

  const jobUI = createJobUI();
  const startBtn = el("button", { class: "btn primary", type: "button" }, "▶ Encode");
  const actionRow = el("div", { class: "btn-row" });
  actionRow.append(startBtn);
  const resultBox = el("div", { class: "result-box hidden" });

  page.append(
    el("h2", {}, "Encode WAV → .dpcm"),
    inputRow.wrap,
    probeInfo,
    outputRow.wrap,
    presets,
    grid,
    checks,
    jobUI.box,
    actionRow,
    resultBox,
    metaDetails,
  );

  function collectOptions(): EncodeOptions {
    const sel = (name: string) =>
      page.querySelector<HTMLSelectElement>(`[data-enc="${name}"]`)?.value;
    const o: EncodeOptions = {};
    const fmt = sel("sampleFormat");
    if (fmt && fmt !== "int16") o.sampleFormat = fmt;
    else if (fmt) o.sampleFormat = fmt;
    const sm = sel("stereoMode");
    if (sm && sm !== "auto") o.stereoMode = sm;
    const fm = sel("frameMode");
    if (fm && fm !== "auto") o.frameMode = fm;
    const mb = num(opt("maxBitrateKbps").value);
    if (mb !== undefined) o.maxBitrateKbps = mb;
    const ff = intVal(opt("fixedFrameSize").value);
    if (ff !== undefined) o.fixedFrameSize = ff;
    const mn = intVal(opt("minFrameSize").value);
    if (mn !== undefined) o.minFrameSize = mn;
    const mx = intVal(opt("maxFrameSize").value);
    if (mx !== undefined) o.maxFrameSize = mx;
    const ov = intVal(opt("overlapSamples").value);
    if (ov !== undefined) o.overlapSamples = ov;
    const msr = intVal(opt("minSampleRate").value);
    if (msr !== undefined) o.minSampleRate = msr;
    const nh = num(opt("nyquistHeadroom").value);
    if (nh !== undefined) o.nyquistHeadroom = nh;
    const rt = intVal(opt("releaseTimeMs").value);
    if (rt !== undefined) o.releaseTimeMs = rt;
    const st = num(opt("stereoThreshold").value);
    if (st !== undefined) o.stereoThreshold = st;
    const mb2 = intVal(opt("mdctBlockSize").value);
    if (mb2 !== undefined) o.mdctBlockSize = mb2;
    const bd1 = intVal(opt("minBitDepth").value);
    if (bd1 !== undefined) o.minBitDepth = bd1;
    const bd2 = intVal(opt("maxBitDepth").value);
    if (bd2 !== undefined) o.maxBitDepth = bd2;
    const tag = opt("encoderTag").value.trim();
    if (tag) o.encoderTag = tag.slice(0, 14);
    if (!opt("enableCrc16").checked) o.enableCrc16 = false;
    if (!opt("psychoacoustic").checked) o.psychoacoustic = false;
    if (!opt("intensityStereo").checked) o.intensityStereo = false;
    if (!opt("bitReservoir").checked) o.bitReservoir = false;
    if (opt("allowFormatSwitch").checked) o.allowFormatSwitch = true;
    if (!opt("allowFloat32").checked) o.allowFloat32 = false;
    return o;
  }

  startBtn.addEventListener("click", async () => {
    if (!inputPath) {
      setStatus("Choose an input WAV first.", "error");
      return;
    }
    if (!outputPath) {
      setStatus("Choose an output .dpcm path first.", "error");
      return;
    }
    const jobId = newJobId("enc");
    startBtn.disabled = true;
    resultBox.classList.add("hidden");
    jobUI.setBusy(true, "encoding…");
    await jobUI.watch(jobId);
    setStatus(`Encoding ${baseName(inputPath)}…`, "busy");
    try {
      const meta = metaForm.collect();
      const hasMeta = Object.keys(meta).length > 0;
      const res = await encodeFile(jobId, inputPath, outputPath, collectOptions(), hasMeta ? meta : null);
      jobUI.setBusy(false);
      setStatus(
        `Encoded → ${baseName(res.outputPath)} (${fmtBytes(res.outputBytes)}, ${fmtDurationLong(res.inputSamples / res.sampleRate)}, ratio ${(res.outputBytes > 0 ? ((res.inputSamples * res.channels * 2) / res.outputBytes).toFixed(1) : "—")}× vs PCM16)`,
        "ok",
      );
      resultBox.classList.remove("hidden");
      resultBox.innerHTML = "";
      const line = el(
        "p",
        {},
        `✔ ${res.outputPath} · ${fmtBytes(res.outputBytes)} · ${res.sampleRate} Hz · ${res.channels} ch · ${res.inputSamples.toLocaleString()} samples`,
      );
      const btnRow = el("div", { class: "btn-row" });
      const inspectBtn = el("button", { class: "btn small", type: "button" }, "Inspect");
      inspectBtn.addEventListener("click", () => opts.onEncoded(res.outputPath));
      btnRow.appendChild(inspectBtn);
      resultBox.append(line, btnRow);
    } catch (e) {
      const msg = errText(e);
      jobUI.setBusy(false);
      setStatus(msg === "cancelled" ? "Encode cancelled." : `Encode failed: ${msg}`, "error");
    } finally {
      jobUI.unwatch(jobId);
      startBtn.disabled = false;
    }
  });

  return {
    setInputWav: setInput,
    focusOutput() {
      outputRow.browse.focus();
    },
  };
}
