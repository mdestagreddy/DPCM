import "./style.css";
import { mountDecode } from "./decode";
import { mountEncode } from "./encode";
import { mountInspector } from "./inspector";
import { mountMetadata } from "./metadata";
import { createOpenFileChooser } from "./open-file";
import { mountPlayer } from "./player";
import { onFileDrop, onOpenFile, openProjectRepo, takePendingOpenFile, errText } from "./tauri";
import { baseName, setStatus } from "./util";

type TabName = "encode" | "decode" | "player" | "inspector" | "metadata";

const pages: Record<TabName, HTMLElement> = {
  encode: document.getElementById("page-encode")!,
  decode: document.getElementById("page-decode")!,
  player: document.getElementById("page-player")!,
  inspector: document.getElementById("page-inspector")!,
  metadata: document.getElementById("page-metadata")!,
};

const inspector = mountInspector(pages.inspector);
const player = mountPlayer(pages.player);
const encode = mountEncode(pages.encode, {
  onEncoded: (path) => {
    switchTab("inspector");
    void inspector.setFile(path);
  },
});
const decode = mountDecode(pages.decode, {
  onDecoded: (path) => {
    switchTab("player");
    void player.load(path);
  },
});
const metadata = mountMetadata(pages.metadata);

function switchTab(name: TabName): void {
  document.querySelectorAll<HTMLButtonElement>("#tabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === name);
  });
  (Object.entries(pages) as [TabName, HTMLElement][]).forEach(([k, el]) => {
    el.classList.toggle("active", k === name);
  });
}
document.querySelectorAll<HTMLButtonElement>("#tabs button").forEach((b) => {
  b.addEventListener("click", () => switchTab(b.dataset.tab as TabName));
});

// OS file association: double-clicked .dpcm (cold start via argv, or a
// second launch forwarded by the single-instance plugin / macOS Opened
// event) asks what to do with the file.
const openChooser = createOpenFileChooser({
  decode: (p) => {
    switchTab("decode");
    void decode.setInputDpcm(p);
  },
  play: (p) => {
    switchTab("player");
    // autoPlay: resume happens synchronously in this click's call stack
    void player.load(p, true);
  },
  inspect: (p) => {
    switchTab("inspector");
    void inspector.setFile(p);
  },
  metadata: (p) => {
    switchTab("metadata");
    void metadata.setFile(p);
  },
});
void takePendingOpenFile()
  .then((p) => {
    if (p) openChooser.show(p);
  })
  .catch(() => undefined);
void onOpenFile((p) => openChooser.show(p)).catch(() => undefined);

// Drag & drop: .wav → Encode input, .dpcm → Player playlist (also seeds
// the other tabs with the first dropped .dpcm).
void onFileDrop((paths) => {
  if (!paths.length) return;
  const dpcmPaths = paths.filter((x) => x.toLowerCase().endsWith(".dpcm"));
  const p = paths[0];
  const lower = p.toLowerCase();
  if (dpcmPaths.length) {
    switchTab("player");
    void player.addPaths(dpcmPaths).catch((e) => setStatus(`Drop load: ${errText(e)}`, "error"));
    void decode.setInputDpcm(dpcmPaths[0]);
    void metadata.setFile(dpcmPaths[0]);
    void inspector.setFile(dpcmPaths[0]).catch(() => undefined);
    setStatus(
      dpcmPaths.length > 1
        ? `Dropped ${dpcmPaths.length} .dpcm → Player playlist: ${baseName(dpcmPaths[0])} …`
        : `Dropped .dpcm → Player: ${baseName(dpcmPaths[0])}`,
      "ok",
    );
  } else if (lower.endsWith(".wav")) {
    switchTab("encode");
    void encode.setInputWav(p);
    setStatus(`Dropped WAV → Encode: ${baseName(p)}`, "ok");
  } else {
    setStatus(`Unsupported file type: ${baseName(p)} (drop a .wav or .dpcm)`, "error");
  }
}).catch(() => {
  // drag-drop unavailable in this environment; file pickers still work
});

// Footer repo link: open in the system browser, never navigate the WebView.
document.getElementById("repo-link")?.addEventListener("click", (e) => {
  e.preventDefault();
  void openProjectRepo().catch((err) =>
    setStatus(`Cannot open browser: ${errText(err)}`, "error"),
  );
});

setStatus("Ready — codec core: native C (byte-compatible with dpcm.js)");
