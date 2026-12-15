// "Open .dpcm file" chooser shown when the user double-clicks a .dpcm file
// in Explorer/Finder/the file manager (OS file association) — routes the
// file to Decode, Player, Inspector or the Metadata editor.

import { el, baseName } from "./util";

export interface OpenFileHandlers {
  decode(path: string): void;
  play(path: string): void;
  inspect(path: string): void;
  metadata(path: string): void;
}

interface ActionDef {
  key: keyof OpenFileHandlers;
  title: string;
  desc: string;
  icon: string;
}

const ACTIONS: ActionDef[] = [
  { key: "decode", title: "Decode", desc: "Convert to WAV (native decoder)", icon: "⇄" },
  { key: "play", title: "Play Audio", desc: "Play with DPCMPlayer + inspect report", icon: "▶" },
  { key: "inspect", title: "Inspect", desc: "Deep-scan stream statistics", icon: "🔍" },
  { key: "metadata", title: "Edit Metadata", desc: "Tags, chapters, cover art, lyrics", icon: "✎" },
];

export function createOpenFileChooser(handlers: OpenFileHandlers): {
  show(path: string): void;
  hide(): void;
} {
  let currentPath: string | null = null;

  const backdrop = el("div", { class: "modal-backdrop hidden", role: "dialog", "aria-modal": "true" });
  const card = el("div", { class: "modal-card" });
  const pathEl = el("p", { class: "open-path mono" }, "");
  const grid = el("div", { class: "open-actions" });
  const cancelBtn = el("button", { class: "btn", type: "button" }, "Cancel");

  const close = () => {
    backdrop.classList.add("hidden");
    currentPath = null;
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };

  for (const a of ACTIONS) {
    const btn = el("button", { class: "open-action", type: "button", "data-action": a.key });
    btn.append(
      el("span", { class: "open-action-icon" }, a.icon),
      el("span", { class: "open-action-title" }, a.title),
      el("span", { class: "open-action-desc" }, a.desc),
    );
    btn.addEventListener("click", () => {
      const p = currentPath;
      close();
      if (p) handlers[a.key](p);
    });
    grid.appendChild(btn);
  }
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });

  card.append(
    el("h2", { class: "modal-title" }, "Open .dpcm file"),
    el("p", { class: "modal-sub" }, "What do you want to do with this file?"),
    pathEl,
    grid,
    el("div", { class: "btn-row modal-foot" }, cancelBtn),
  );
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  return {
    show(path: string) {
      currentPath = path;
      pathEl.textContent = baseName(path);
      pathEl.title = path;
      backdrop.classList.remove("hidden");
      document.addEventListener("keydown", onKey);
      (grid.querySelector<HTMLElement>("[data-action='play']") ?? cancelBtn).focus();
    },
    hide: close,
  };
}
