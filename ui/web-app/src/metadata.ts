// Metadata tab — DPCMMetadata.read / write / update / remove without
// re-encoding audio (patch applied in-place by the Rust backend; only the
// leading META frame + global totalFrames change, audio bytes untouched).

import { fileRow } from "./job-ui";
import { createMetadataForm, type MetadataForm } from "./metadata-form";
import { errText, getMetadata, patchMetadata, pickOpen } from "./tauri";
import { el, fmtBytes, fmtDurationLong, setStatus } from "./util";

export interface MetadataHandle {
  setFile(path: string): Promise<void>;
}

export function mountMetadata(page: HTMLElement): MetadataHandle {
  let path = "";
  const infoLine = el("p", { class: "hint" }, "No file loaded.");
  const inputRow = fileRow("Target .dpcm (patched in place — audio is never re-encoded)", "No file selected…", async () => {
    const p = await pickOpen({
      title: "Choose .dpcm to tag",
      filters: [{ name: "DPCM audio", extensions: ["dpcm"] }],
    });
    if (typeof p === "string") await setFile(p);
  });

  const formBox = el("div", {});
  const form: MetadataForm = createMetadataForm(formBox);

  const writeBtn = el("button", { class: "btn primary", type: "button" }, "Write (replace tags)");
  const updateBtn = el("button", { class: "btn", type: "button" }, "Update (merge touched fields)");
  const removeBtn = el("button", { class: "btn danger", type: "button" }, "Remove all tags");
  const reloadBtn = el("button", { class: "btn", type: "button" }, "Reload from file");
  const actions = el("div", { class: "btn-row" });
  actions.append(writeBtn, updateBtn, reloadBtn, removeBtn);
  const help = el(
    "p",
    { class: "hint" },
    "Write replaces the whole META frame with the form above. Update merges only fields you changed (clear a field's text to delete it) and keeps everything else, including cover art and chapters. Remove strips the META frame entirely. All three patch the file in place without touching audio frames.",
  );

  page.append(el("h2", {}, "Metadata editor"), inputRow.wrap, infoLine, actions, help, formBox);

  async function setFile(p: string): Promise<void> {
    path = p;
    inputRow.setPath(p);
    await reload();
  }

  async function reload(): Promise<void> {
    if (!path) return;
    try {
      const r = await getMetadata(path);
      form.fill(r.metadata ?? null);
      const m = r.metadata;
      const dur =
        r.info.totalOutputSamples !== undefined && r.info.baseRate > 0
          ? r.info.totalOutputSamples / r.info.baseRate
          : 0;
      const bits = [
        `${r.info.baseRate} Hz`,
        `${r.info.sampleFormat ?? "?"}`,
        r.info.hasInfo
          ? `${r.info.audioFrames ?? "?"} frames · ${fmtDurationLong(dur)} · tag “${r.info.encoderTag}”`
          : "live/legacy stream",
        m?.schemaVersion !== undefined ? `META schema v${m.schemaVersion}` : "no META frame",
        m?.crcValid !== undefined ? `META CRC ${m.crcValid ? "valid" : "INVALID"}` : null,
        m?.hasCoverArt ? "cover art" : null,
        m?.hasChapters ? "chapters" : null,
        m?.hasSyncedLyrics ? "synced lyrics" : null,
      ].filter(Boolean);
      infoLine.textContent = bits.join(" · ");
    } catch (e) {
      infoLine.textContent = `⚠ ${errText(e)}`;
      setStatus(`Load failed: ${errText(e)}`, "error");
    }
  }
  reloadBtn.addEventListener("click", () => void reload());

  async function apply(mode: "write" | "update" | "remove"): Promise<void> {
    if (!path) {
      setStatus("Load a .dpcm file first.", "error");
      return;
    }
    const label =
      mode === "write"
        ? "Replace ALL tags with the form contents?"
        : mode === "update"
          ? "Merge the touched fields into the existing tags?"
          : "Remove ALL metadata from this file?";
    if (!window.confirm(label)) return;
    const btn = mode === "write" ? writeBtn : mode === "update" ? updateBtn : removeBtn;
    btn.disabled = true;
    try {
      const meta =
        mode === "remove" ? null : mode === "write" ? form.collect() : form.collectPatch();
      const res = await patchMetadata(path, mode, meta);
      setStatus(
        `${mode === "remove" ? "Stripped" : mode === "write" ? "Wrote" : "Updated"} tags → ${path.split(/[\\/]/).pop()} (${fmtBytes(res.outputBytes)}${res.hasMetadata ? ", META present" : ", no META"})`,
        "ok",
      );
      await reload();
    } catch (e) {
      setStatus(`Patch failed: ${errText(e)}`, "error");
    } finally {
      btn.disabled = false;
    }
  }
  writeBtn.addEventListener("click", () => void apply("write"));
  updateBtn.addEventListener("click", () => void apply("update"));
  removeBtn.addEventListener("click", () => void apply("remove"));

  return { setFile };
}
