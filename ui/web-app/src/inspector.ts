// Inspector tab — DPCMInspector report renderer (deep scan via Rust backend,
// which mirrors JS inspect() frame-by-frame).

import { fileRow } from "./job-ui";
import { metaSummaryText } from "./metadata-form";
import { errText, inspectFile, pickOpen } from "./tauri";
import type { InspectorReport } from "./types";
import { el, fmtBytes, fmtDurationLong, setStatus } from "./util";

export interface InspectorHandle {
  setFile(path: string): Promise<void>;
  run(): Promise<void>;
}

export function barRow(label: string, pct: number): HTMLElement {
  const row = el("div", { class: "bar-row" });
  const fillWrap = el("div", { class: "bar-track" });
  const fill = el("div", { class: "bar-fill" });
  fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  fillWrap.appendChild(fill);
  row.append(el("span", { class: "bar-label" }, label), fillWrap, el("span", { class: "bar-val" }, `${(pct ?? 0).toFixed(1)}%`));
  return row;
}

export function kvTable(rows: [string, string][]): HTMLElement {
  const t = el("table", { class: "kv-table" });
  const tb = document.createElement("tbody");
  for (const [k, v] of rows) {
    const tr = document.createElement("tr");
    tr.append(el("th", {}, k), el("td", {}, v));
    tb.appendChild(tr);
  }
  t.appendChild(tb);
  return t;
}

export function mountInspector(page: HTMLElement): InspectorHandle {
  let path = "";
  const resultBox = el("div", { class: "inspector-result" });
  resultBox.appendChild(
    el("p", { class: "hint" }, "Pick a .dpcm file and run an inspection. Deep scan walks every audio frame (corruption recovery included); shallow scan trusts the INFO frame."),
  );

  const inputRow = fileRow("Input .dpcm", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose .dpcm to inspect",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (typeof p === "string") await setFile(p);
  });

  const deepWrap = el("label", { class: "check-field" });
  const deepChk = document.createElement("input");
  deepChk.type = "checkbox";
  deepChk.checked = true;
  deepWrap.append(deepChk, el("span", {}, "Deep scan (walk all frames)"));
  const runBtn = el("button", { class: "btn primary", type: "button" }, "Inspect");
  const actions = el("div", { class: "btn-row" });
  actions.append(runBtn, deepWrap);

  async function setFile(p: string): Promise<void> {
    path = p;
    inputRow.setPath(p);
    await run();
  }

  async function run(): Promise<void> {
    if (!path) {
      setStatus("Choose a .dpcm file to inspect first.", "error");
      return;
    }
    runBtn.disabled = true;
    setStatus(`Inspecting ${path.split(/[\\/]/).pop()}…`, "busy");
    try {
      const r = await inspectFile(path, deepChk.checked);
      render(r);
      setStatus(
        r.valid
          ? `Inspection OK — ${fmtDurationLong(r.stream.durationSec)}, ${r.bitrate.avgKbps} kbps avg`
          : `Inspection: ${r.error ?? "invalid stream"} (recoverable frames: ${r.stream.recoveredFrames})`,
        r.valid ? "ok" : "error",
      );
    } catch (e) {
      setStatus(`Inspect failed: ${errText(e)}`, "error");
    } finally {
      runBtn.disabled = false;
    }
  }
  runBtn.addEventListener("click", () => void run());

  function render(r: InspectorReport): void {
    resultBox.innerHTML = "";
    if (r.error) {
      const alert = el("div", { class: "alert error" }, `⚠ ${r.error}`);
      resultBox.appendChild(alert);
    }

    const cards = el("div", { class: "stat-cards" });
    const card = (label: string, value: string, sub = "") => {
      const c = el("div", { class: "stat-card" });
      c.append(el("span", { class: "stat-label" }, label), el("strong", {}, value));
      if (sub) c.appendChild(el("span", { class: "stat-sub" }, sub));
      return c;
    };
    cards.append(
      card(r.valid ? "● VALID" : "● INVALID / RECOVERABLE", fmtBytes(r.fileSizeBytes), `${r.header.sampleFormat} · ${r.header.baseSampleRate} Hz`),
      card("Duration", fmtDurationLong(r.stream.durationSec), `${r.stream.totalOutputSamples.toLocaleString()} out samples`),
      card("Audio frames", r.stream.audioFrames.toLocaleString(), `${r.stream.corruptedFrames} corrupt · ${r.stream.recoveredFrames} recovered`),
      card("Avg bitrate", `${r.bitrate.avgKbps} kbps`, `${r.bitrate.spaceSavingsPct}% saved vs PCM`),
    );
    resultBox.appendChild(cards);

    const dist = el("div", { class: "dist-grid" });
    const distCard = (title: string, rows: HTMLElement[]) => {
      const c = el("div", { class: "card" });
      c.appendChild(el("h3", {}, title));
      for (const row of rows) c.appendChild(row);
      return c;
    };
    const d = r.sampleRate.distributionPct;
    dist.append(
      distCard("Sample-rate distribution (time %)", [
        barRow("< 12 kHz", d.lowUnder12k),
        barRow("12–24 kHz", d.mid12k24k),
        barRow("24–40 kHz", d.high24k40k),
        barRow("40–48 kHz", d.full40k48k),
        barRow("> 48 kHz (hi-res)", d.hires48kPlus),
      ]),
      distCard("Bit-depth distribution (time %)", [
        barRow("MDCT", r.bitDepthDistributionPct.mdct),
        barRow("float32", r.bitDepthDistributionPct.float32),
        barRow("int32", r.bitDepthDistributionPct.int32),
        barRow("int24", r.bitDepthDistributionPct.int24),
        barRow("int16", r.bitDepthDistributionPct.int16),
        barRow("uint8", r.bitDepthDistributionPct.uint8),
        barRow("ADPCM4", r.bitDepthDistributionPct.adpcm4),
        barRow("ADPCM3", r.bitDepthDistributionPct.adpcm3),
      ]),
      distCard("Channel folding (time %)", [
        barRow("Mono", r.channels.monoTimePct),
        barRow("Joint M/S", r.channels.jointStereoTimePct),
        barRow("L/R stereo", r.channels.lrStereoTimePct),
      ]),
    );
    resultBox.appendChild(dist);

    const tables = el("div", { class: "dist-grid" });
    const hdr = r.header;
    const info = r.infoFrame;
    const st = r.stream;
    const mkCard = (title: string, rows: [string, string][]) => {
      const c = el("div", { class: "card" });
      c.append(el("h3", {}, title), kvTable(rows));
      return c;
    };
    tables.append(
      mkCard("Global header", [
        ["Version", String(hdr.version)],
        ["Format", hdr.sampleFormat],
        ["Bit depth", String(hdr.bitDepth)],
        ["Base sample rate", `${hdr.baseSampleRate} Hz`],
        ["Rate field", hdr.is24BitRate ? "24-bit" : "16-bit"],
        ["Declared frames", hdr.isLiveStream ? "LIVE_STREAM (unbounded)" : String(hdr.declaredFrames)],
      ]),
      mkCard("INFO frame", info.present
        ? [
            ["Mode", info.frameMode],
            ["Encoder tag", info.encoderTag || "—"],
            ["CRC32 expected", `0x${info.expectedCrc32.toString(16).toUpperCase()}`],
            ["Frame CRC16", info.hasFrameCrc16 ? "ON" : "OFF"],
            ["Has metadata", info.hasMetadata ? "YES" : "NO"],
            ["Psychoacoustic", info.psychoacoustic ? "YES" : "NO"],
          ]
        : [["Present", "NO (legacy/live stream)"]]),
      mkCard("Stream stats", [
        ["Duration", `${fmtDurationLong(st.durationSec)} (${st.durationSec.toFixed(3)} s)`],
        ["Stored samples", st.totalStoredSamples.toLocaleString()],
        ["Overlap samples", st.totalOverlapSamples.toLocaleString()],
        ["Missing compensated", st.netMissingSamplesCompensated.toLocaleString()],
        ["Skipped corrupt bytes", st.skippedCorruptedBytes.toLocaleString()],
        ["Truncated", st.truncated ? "YES" : "no"],
      ]),
      mkCard("Rates, channels & bitrate", [
        ["Rate min / avg / max", `${r.sampleRate.minHz} / ${r.sampleRate.timeWeightedAvgHz} / ${r.sampleRate.maxHz} Hz`],
        ["Mono frames", `${r.channels.monoFrames} (${r.channels.monoTimePct}%)`],
        ["Joint M/S frames", `${r.channels.jointStereoFrames} (${r.channels.jointStereoTimePct}%)`],
        ["L/R frames", `${r.channels.lrStereoFrames} (${r.channels.lrStereoTimePct}%)`],
        ["Bitrate min / avg / max", `${r.bitrate.minInstantKbps} / ${r.bitrate.avgKbps} / ${r.bitrate.maxInstantKbps} kbps`],
        ["Uncompressed stereo", `${r.bitrate.uncompressedStereoKbps} kbps`],
      ]),
    );
    resultBox.appendChild(tables);

    if (r.metadata) {
      const mc = el("div", { class: "card" });
      mc.appendChild(el("h3", {}, "Embedded metadata (META)"));
      mc.appendChild(el("p", {}, metaSummaryText(r.metadata)));
      const extra: [string, string][] = [];
      if (r.metadata.schemaVersion !== undefined) extra.push(["Schema version", String(r.metadata.schemaVersion)]);
      if (r.metadata.crcValid !== undefined) extra.push(["META CRC32 valid", r.metadata.crcValid ? "YES" : "NO"]);
      if (extra.length) mc.appendChild(kvTable(extra));
      resultBox.appendChild(mc);
    }

    const sumCard = el("div", { class: "card" });
    sumCard.appendChild(el("h3", {}, "formatSummary()"));
    const pre = el("pre", { class: "summary-pre mono" }, r.summary);
    sumCard.appendChild(pre);
    resultBox.appendChild(sumCard);
  }

  page.append(el("h2", {}, "Inspector"), inputRow.wrap, actions, resultBox);
  return { setFile, run };
}

