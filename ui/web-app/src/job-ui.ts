// Shared job progress UI: progress bar + cancel, fed by the Rust
// `dpcm://progress` events (one job at a time per tab).

import { cancelJob, onProgress } from "./tauri";
import type { ProgressEvent } from "./types";
import { el, fmtBytes } from "./util";

const handlers = new Map<string, (ev: ProgressEvent) => void>();
let listening = false;

async function ensureListener(): Promise<void> {
  if (listening) return;
  listening = true;
  await onProgress((ev) => handlers.get(ev.jobId)?.(ev));
}

export interface JobUI {
  box: HTMLElement;
  setBusy(busy: boolean, label?: string): void;
  watch(jobId: string): void;
  unwatch(jobId: string): void;
}

export function createJobUI(cancelLabel = "Cancel"): JobUI {
  const box = el("div", { class: "job-box hidden" });
  const barWrap = el("div", { class: "progress" });
  const bar = el("div", { class: "progress-fill" });
  barWrap.appendChild(bar);
  const label = el("span", { class: "job-label" }, "");
  const cancelBtn = el("button", { class: "btn small danger", type: "button" }, cancelLabel);
  let currentJob: string | null = null;
  cancelBtn.addEventListener("click", () => {
    if (currentJob) void cancelJob(currentJob);
  });
  box.append(barWrap, label, cancelBtn);

  const onEv = (ev: ProgressEvent) => {
    if (ev.percent !== undefined && ev.percent >= 0) {
      bar.style.width = `${Math.min(100, ev.percent).toFixed(1)}%`;
    } else {
      bar.style.width = "45%";
    }
    const parts = [ev.phase];
    if (ev.total > 0) parts.push(`${ev.done.toLocaleString()} / ${ev.total.toLocaleString()} samples`);
    else if (ev.done > 0) parts.push(`${ev.done.toLocaleString()} samples`);
    if (ev.bytesIn > 0) parts.push(`in ${fmtBytes(ev.bytesIn)}`);
    if (ev.bytesOut > 0) parts.push(`out ${fmtBytes(ev.bytesOut)}`);
    label.textContent = parts.join(" · ");
  };

  return {
    box,
    setBusy(busy, text) {
      box.classList.toggle("hidden", !busy);
      if (text !== undefined) label.textContent = text;
      if (!busy) bar.style.width = "0%";
    },
    async watch(jobId) {
      await ensureListener();
      currentJob = jobId;
      handlers.set(jobId, onEv);
    },
    unwatch(jobId) {
      handlers.delete(jobId);
      if (currentJob === jobId) currentJob = null;
    },
  };
}

/** File picker row: label + read-only path display + Browse button. */
export function fileRow(
  label: string,
  placeholder: string,
  onPick: () => Promise<void>,
): { wrap: HTMLElement; pathEl: HTMLElement; browse: HTMLButtonElement; setPath(p: string): void } {
  const wrap = el("label", { class: "field wide" });
  wrap.appendChild(el("span", {}, label));
  const row = el("div", { class: "file-row" });
  const pathEl = el("span", { class: "file-path" }, placeholder);
  const browse = el("button", { class: "btn small", type: "button" }, "Browse…");
  browse.addEventListener("click", (e) => {
    e.preventDefault();
    void onPick();
  });
  row.append(pathEl, browse);
  wrap.appendChild(row);
  return {
    wrap,
    pathEl,
    browse,
    setPath(p: string) {
      pathEl.textContent = p || placeholder;
      pathEl.title = p;
    },
  };
}
