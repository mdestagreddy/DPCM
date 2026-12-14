import "./style.css";
import { mountDecode } from "./decode";
import { mountEncode } from "./encode";
import { mountInspector } from "./inspector";
import { mountMetadata } from "./metadata";
import { mountPlayer } from "./player";
import { onFileDrop, errText } from "./tauri";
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

// Drag & drop: .wav → Encode input, .dpcm → Player (also seeds other tabs).
void onFileDrop((paths) => {
  if (!paths.length) return;
  const p = paths[0];
  const lower = p.toLowerCase();
  if (lower.endsWith(".wav")) {
    switchTab("encode");
    void encode.setInputWav(p);
    setStatus(`Dropped WAV → Encode: ${baseName(p)}`, "ok");
  } else if (lower.endsWith(".dpcm")) {
    switchTab("player");
    void player.load(p).catch((e) => setStatus(`Drop load: ${errText(e)}`, "error"));
    void decode.setInputDpcm(p);
    void metadata.setFile(p);
    void inspector.setFile(p).catch(() => undefined);
    setStatus(`Dropped .dpcm → Player: ${baseName(p)}`, "ok");
  } else {
    setStatus(`Unsupported file type: ${baseName(p)} (drop a .wav or .dpcm)`, "error");
  }
}).catch(() => {
  // drag-drop unavailable in this environment; file pickers still work
});

setStatus("Ready — codec core: native C (byte-compatible with dpcm.js)");
