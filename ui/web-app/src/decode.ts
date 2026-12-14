// Decode tab — mirror of DPCMDecoder options / native CLI dec.

import { createJobUI, fileRow } from "./job-ui";
import { decodeFile, errText, getMetadata, pickOpen, pickSave } from "./tauri";
import { baseName, el, fmtBytes, fmtDurationLong, newJobId, num, replaceExt, setStatus } from "./util";

export interface DecodeTabHandle {
  setInputDpcm(path: string): Promise<void>;
}

export function mountDecode(
  page: HTMLElement,
  opts: { onDecoded(path: string): void },
): DecodeTabHandle {
  let inputPath = "";
  let outputPath = "";

  const infoLine = el("p", { class: "hint" }, "");
  const inputRow = fileRow("Input .dpcm", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose .dpcm to decode",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (typeof p === "string") await setInput(p);
  });
  const outputRow = fileRow("Output WAV", "No output selected…", async () => {
    const p = await pickSave({
      title: "Save decoded WAV",
      defaultPath: inputPath ? replaceExt(baseName(inputPath), ".wav") : "output.wav",
      filters: [{ name: "WAV audio", extensions: ["wav"] }],
    });
    if (p) {
      outputPath = p;
      outputRow.setPath(p);
    }
  });

  async function setInput(p: string): Promise<void> {
    inputPath = p;
    inputRow.setPath(p);
    if (!outputPath) {
      outputPath = replaceExt(p, ".wav");
      outputRow.setPath(outputPath);
    }
    try {
      const r = await getMetadata(p);
      const dur =
        r.info.totalOutputSamples !== undefined && r.info.baseRate > 0
          ? r.info.totalOutputSamples / r.info.baseRate
          : 0;
      infoLine.textContent =
        `${r.info.baseRate} Hz · ${r.info.sampleFormat ?? "?"} · ${r.info.is24 ? "24-bit rate field" : "16-bit rate field"}` +
        (r.info.hasInfo
          ? ` · ${r.info.audioFrames ?? "?"} frames · ${r.info.totalOutputSamples?.toLocaleString() ?? "?"} samples (${fmtDurationLong(dur)}) · tag “${r.info.encoderTag}”`
          : " · live/legacy stream (no INFO frame)");
    } catch (e) {
      infoLine.textContent = `⚠ ${errText(e)}`;
    }
  }

  const grid = el("div", { class: "form-grid" });
  const fmtWrap = el("label", { class: "field" });
  fmtWrap.appendChild(el("span", {}, "WAV format"));
  const fmtSel = document.createElement("select");
  for (const [v, t] of [
    ["pcm16", "16-bit PCM (default)"],
    ["float32", "32-bit float"],
  ] as [string, string][]) {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = t;
    fmtSel.appendChild(o);
  }
  fmtWrap.appendChild(fmtSel);
  const startWrap = el("label", { class: "field" });
  startWrap.appendChild(el("span", {}, "Start at (seconds, sample-accurate seek)"));
  const startInput = document.createElement("input");
  startInput.type = "number";
  startInput.step = "any";
  startInput.min = "0";
  startInput.placeholder = "0";
  startWrap.appendChild(startInput);
  grid.append(fmtWrap, startWrap);

  const checkWrap = el("label", { class: "check-field" });
  const noiseChk = document.createElement("input");
  noiseChk.type = "checkbox";
  noiseChk.checked = true;
  checkWrap.append(noiseChk, el("span", {}, "Suppress low-bit / MDCT spectral noise (DPCMDecoder.suppressNoise)"));

  const jobUI = createJobUI();
  const startBtn = el("button", { class: "btn primary", type: "button" }, "▶ Decode");
  const actions = el("div", { class: "btn-row" });
  actions.appendChild(startBtn);
  const resultBox = el("div", { class: "result-box hidden" });

  page.append(
    el("h2", {}, "Decode .dpcm → WAV"),
    inputRow.wrap,
    infoLine,
    outputRow.wrap,
    grid,
    checkWrap,
    jobUI.box,
    actions,
    resultBox,
  );

  startBtn.addEventListener("click", async () => {
    if (!inputPath) {
      setStatus("Choose an input .dpcm first.", "error");
      return;
    }
    if (!outputPath) {
      setStatus("Choose an output WAV path first.", "error");
      return;
    }
    const jobId = newJobId("dec");
    startBtn.disabled = true;
    resultBox.classList.add("hidden");
    jobUI.setBusy(true, "decoding…");
    await jobUI.watch(jobId);
    setStatus(`Decoding ${baseName(inputPath)}…`, "busy");
    try {
      const res = await decodeFile(jobId, inputPath, outputPath, {
        suppressNoise: noiseChk.checked,
        wavFormat: fmtSel.value,
        startSeconds: num(startInput.value) ?? 0,
      });
      jobUI.setBusy(false);
      setStatus(
        `Decoded → ${baseName(res.outputPath)} (${fmtBytes(res.outputBytes)}, ${fmtDurationLong(res.outputSamples / res.sampleRate)})`,
        "ok",
      );
      resultBox.classList.remove("hidden");
      resultBox.innerHTML = "";
      resultBox.appendChild(
        el(
          "p",
          {},
          `✔ ${res.outputPath} · ${fmtBytes(res.outputBytes)} · ${res.sampleRate} Hz · ${res.outputSamples.toLocaleString()} samples`,
        ),
      );
      const btnRow = el("div", { class: "btn-row" });
      const playBtn = el("button", { class: "btn small", type: "button" }, "Open in Player");
      playBtn.addEventListener("click", () => opts.onDecoded(inputPath));
      btnRow.appendChild(playBtn);
      resultBox.appendChild(btnRow);
    } catch (e) {
      const msg = errText(e);
      jobUI.setBusy(false);
      setStatus(msg === "cancelled" ? "Decode cancelled." : `Decode failed: ${msg}`, "error");
    } finally {
      jobUI.unwatch(jobId);
      startBtn.disabled = false;
    }
  });

  return { setInputDpcm: setInput };
}
