// Reusable ID3v2.4-style metadata editor (mirror of DPCMMetadata fields in
// dpcm.js). Used by the Encode tab (tag while encoding) and the Metadata tab
// (in-place write/update/remove without re-encoding).

import { pickOpen, pickSave, readFileBase64, readTextFile, writeTextFile, errText } from "./tauri";
import type { ChapterData, MetadataData, PictureData } from "./types";
import { el, escapeHtml, intVal, num, setStatus } from "./util";
import { parseLrc } from "./lrc";

interface FieldDef {
  name: string;
  label: string;
  wide?: boolean;
  placeholder?: string;
}

const BASIC_FIELDS: FieldDef[] = [
  { name: "title", label: "Title", wide: true },
  { name: "subtitle", label: "Subtitle" },
  { name: "artist", label: "Artist" },
  { name: "album", label: "Album" },
  { name: "albumArtist", label: "Album artist" },
  { name: "composer", label: "Composer" },
  { name: "genre", label: "Genre" },
  { name: "date", label: "Date (TDRC)", placeholder: "2024-05-01" },
  { name: "year", label: "Year", placeholder: "2024" },
  { name: "releaseDate", label: "Release date", placeholder: "2024-05-01" },
  { name: "originalYear", label: "Original year" },
  { name: "bpm", label: "BPM" },
  { name: "initialKey", label: "Initial key", placeholder: "8A" },
  { name: "isrc", label: "ISRC" },
  { name: "copyright", label: "Copyright" },
  { name: "publisher", label: "Publisher / label" },
  { name: "encodedBy", label: "Encoded by" },
  { name: "grouping", label: "Grouping" },
  { name: "conductor", label: "Conductor" },
  { name: "lyricist", label: "Lyricist" },
  { name: "remixer", label: "Remixer" },
  { name: "language", label: "Language", placeholder: "eng" },
  { name: "mood", label: "Mood" },
  { name: "mediaType", label: "Media type" },
  { name: "compilation", label: "Compilation (1/0)" },
  { name: "movement", label: "Movement" },
  { name: "movementIndex", label: "Movement index" },
  { name: "encoderSettings", label: "Encoder settings" },
];

const SORT_URL_FIELDS: FieldDef[] = [
  { name: "titleSort", label: "Title sort" },
  { name: "artistSort", label: "Artist sort" },
  { name: "albumSort", label: "Album sort" },
  { name: "albumArtistSort", label: "Album artist sort" },
  { name: "composerSort", label: "Composer sort" },
  { name: "artistUrl", label: "Artist URL" },
  { name: "audioSourceUrl", label: "Audio source URL" },
  { name: "publisherUrl", label: "Publisher URL" },
  { name: "copyrightUrl", label: "Copyright URL" },
  { name: "url", label: "URL (WXXX)" },
];

const SCALAR_NAMES = [
  ...BASIC_FIELDS.map((f) => f.name),
  ...SORT_URL_FIELDS.map((f) => f.name),
  "trackNumber", "trackTotal", "discNumber", "discTotal",
  "comment", "unsyncedLyrics", "syncedLyricsLrc",
  "trackGain", "trackPeak", "albumGain", "albumPeak",
  "rating", "playCount", "popmEmail",
];
const NUMERIC_SCALARS = new Set([
  "trackNumber", "trackTotal", "discNumber", "discTotal",
  "trackGain", "trackPeak", "albumGain", "albumPeak", "rating", "playCount",
]);

export interface MetadataForm {
  fill(data: MetadataData | null): void;
  collect(): MetadataData;
  collectPatch(): MetadataData;
  resetDirty(): void;
  setSyncedLrc(lrc: string): void;
  getSyncedLrc(): string;
  markAllDirty(): void;
}

function detectMimeFromBase64(b64: string): string {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("iVBOR")) return "image/png";
  if (b64.startsWith("R0lGOD")) return "image/gif";
  if (b64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

export function createMetadataForm(container: HTMLElement): MetadataForm {
  const dirty = new Set<string>();
  const dirtySections = new Set<string>();
  let preservedPrivate: MetadataData["privateFrames"] = undefined;
  let preservedRaw: MetadataData["rawFrames"] = undefined;
  let pics: PictureData[] = [];

  const fieldInput = (def: FieldDef, section: string): HTMLElement => {
    const wrap = el("label", { class: "field" + (def.wide ? " wide" : "") });
    wrap.appendChild(el("span", {}, def.label));
    const input = document.createElement("input");
    input.type = "text";
    input.dataset.field = def.name;
    input.dataset.section = section;
    if (def.placeholder) input.placeholder = def.placeholder;
    wrap.appendChild(input);
    return wrap;
  };

  const numField = (name: string, label: string, step = "1"): HTMLElement => {
    const wrap = el("label", { class: "field" });
    wrap.appendChild(el("span", {}, label));
    const input = document.createElement("input");
    input.type = "number";
    input.step = step;
    input.dataset.field = name;
    input.dataset.section = "numbers";
    wrap.appendChild(input);
    return wrap;
  };

  const get = (name: string): HTMLInputElement | HTMLTextAreaElement | null =>
    container.querySelector(`[data-field="${name}"]`);

  // ---- build sections ----
  const basicGrid = el("div", { class: "form-grid" });
  for (const f of BASIC_FIELDS) basicGrid.appendChild(fieldInput(f, "basic"));

  const numGrid = el("div", { class: "form-grid" });
  numGrid.append(
    numField("trackNumber", "Track #"),
    numField("trackTotal", "Track total"),
    numField("discNumber", "Disc #"),
    numField("discTotal", "Disc total"),
  );
  const sortGrid = el("div", { class: "form-grid" });
  for (const f of SORT_URL_FIELDS) sortGrid.appendChild(fieldInput(f, "sort"));

  const commentTa = document.createElement("textarea");
  commentTa.rows = 2;
  commentTa.dataset.field = "comment";
  commentTa.dataset.section = "text";
  const lyricsTa = document.createElement("textarea");
  lyricsTa.rows = 4;
  lyricsTa.dataset.field = "unsyncedLyrics";
  lyricsTa.dataset.section = "text";
  const syncedTa = document.createElement("textarea");
  syncedTa.rows = 6;
  syncedTa.className = "mono";
  syncedTa.dataset.field = "syncedLyricsLrc";
  syncedTa.dataset.section = "text";
  syncedTa.placeholder = "[00:12.34]Lyric line…";

  const lrcButtons = el("div", { class: "btn-row" });
  const importBtn = el("button", { class: "btn small", type: "button" }, "Import .lrc…");
  const exportBtn = el("button", { class: "btn small", type: "button" }, "Export .lrc…");
  lrcButtons.append(importBtn, exportBtn);

  const rgGrid = el("div", { class: "form-grid" });
  rgGrid.append(
    numField("trackGain", "RG track gain (dB)", "any"),
    numField("trackPeak", "RG track peak", "any"),
    numField("albumGain", "RG album gain (dB)", "any"),
    numField("albumPeak", "RG album peak", "any"),
    numField("rating", "POPM rating (0–255)"),
    numField("playCount", "Play count"),
  );
  const emailWrap = el("label", { class: "field wide" });
  emailWrap.appendChild(el("span", {}, "POPM email"));
  const emailInput = document.createElement("input");
  emailInput.type = "text";
  emailInput.dataset.field = "popmEmail";
  emailInput.dataset.section = "popularimeter";
  emailWrap.appendChild(emailInput);
  rgGrid.appendChild(emailWrap);
  const starsSpan = el("span", { class: "hint", id: "popm-stars" }, "");
  rgGrid.appendChild(starsSpan);

  // USER TEXT rows
  const userTextBox = el("div", { class: "dyn-list", "data-section-box": "userText" });
  const addUserTextRow = (k = "", v = ""): void => {
    const row = el("div", { class: "dyn-row" });
    const ki = document.createElement("input");
    ki.type = "text";
    ki.className = "grow";
    ki.placeholder = "Key (TXXX description)";
    ki.value = k;
    ki.dataset.utKey = "1";
    const vi = document.createElement("input");
    vi.type = "text";
    vi.className = "grow";
    vi.placeholder = "Value";
    vi.value = v;
    vi.dataset.utVal = "1";
    const rm = el("button", { class: "btn small danger", type: "button" }, "✕");
    rm.addEventListener("click", () => {
      row.remove();
      dirtySections.add("userText");
    });
    row.append(ki, vi, rm);
    userTextBox.appendChild(row);
  };
  const addUtBtn = el("button", { class: "btn small", type: "button" }, "+ Add custom field");

  // CHAPTERS rows
  const chaptersBox = el("div", { class: "dyn-list", "data-section-box": "chapters" });
  const addChapterRow = (ch?: ChapterData): void => {
    const row = el("div", { class: "dyn-row chapters" });
    const mk = (ph: string, val: string, cls = "", type = "text", step?: string) => {
      const i = document.createElement("input");
      i.type = type;
      if (step) i.step = step;
      i.placeholder = ph;
      i.value = val;
      i.className = cls;
      return i;
    };
    const start = mk("Start ms", ch ? String(ch.startTimeMs) : "", "num-sm", "number");
    const end = mk("End ms", ch ? String(ch.endTimeMs) : "", "num-sm", "number");
    const title = mk("Title", ch?.title ?? "", "grow");
    const sub = mk("Subtitle", ch?.subtitle ?? "", "grow");
    const url = mk("URL", ch?.url ?? "", "grow");
    const id = mk("ID", ch?.id ?? "", "num-sm");
    start.dataset.chStart = "1"; end.dataset.chEnd = "1";
    title.dataset.chTitle = "1"; sub.dataset.chSub = "1";
    url.dataset.chUrl = "1"; id.dataset.chId = "1";
    row.dataset.chapterRow = "1";
    const rm = el("button", { class: "btn small danger", type: "button" }, "✕");
    rm.addEventListener("click", () => {
      row.remove();
      dirtySections.add("chapters");
    });
    row.append(start, end, title, sub, url, id, rm);
    chaptersBox.appendChild(row);
  };
  const addChBtn = el("button", { class: "btn small", type: "button" }, "+ Add chapter");

  // PICTURES
  const picsBox = el("div", { class: "pic-list", "data-section-box": "pictures" });
  const renderPics = (): void => {
    picsBox.innerHTML = "";
    pics.forEach((p, idx) => {
      const card = el("div", { class: "pic-card" });
      const img = document.createElement("img");
      img.alt = "cover";
      img.src = `data:${p.mimeType || detectMimeFromBase64(p.dataBase64)};base64,${p.dataBase64}`;
      const meta = el("div", { class: "pic-meta" });
      const typeSel = document.createElement("select");
      [3, 4, 0, 1, 2, 5, 6, 7, 8, 11, 17, 18].forEach((t) => {
        const o = document.createElement("option");
        o.value = String(t);
        o.textContent = `Type ${t}`;
        typeSel.appendChild(o);
      });
      typeSel.value = String(p.pictureType ?? 3);
      typeSel.addEventListener("change", () => {
        pics[idx].pictureType = Number(typeSel.value);
        dirtySections.add("pictures");
      });
      const desc = document.createElement("input");
      desc.type = "text";
      desc.placeholder = "Description";
      desc.value = p.description ?? "";
      desc.addEventListener("input", () => {
        pics[idx].description = desc.value;
        dirtySections.add("pictures");
      });
      const info = el("span", { class: "hint" }, `${p.mimeType || detectMimeFromBase64(p.dataBase64)} · ${p.byteLength ?? Math.floor((p.dataBase64.length * 3) / 4)} B`);
      const rm = el("button", { class: "btn small danger", type: "button" }, "Remove");
      rm.addEventListener("click", () => {
        pics.splice(idx, 1);
        dirtySections.add("pictures");
        renderPics();
      });
      meta.append(typeSel, desc, info, rm);
      card.append(img, meta);
      picsBox.appendChild(card);
    });
    if (pics.length === 0) {
      picsBox.appendChild(el("p", { class: "hint" }, "No cover art."));
    }
  };
  const addPicBtn = el("button", { class: "btn small", type: "button" }, "+ Add cover image…");

  const preservedInfo = el("p", { class: "hint" }, "");

  const section = (title: string, ...nodes: HTMLElement[]) => {
    const s = el("div", { class: "card" });
    s.appendChild(el("h3", {}, title));
    for (const n of nodes) s.appendChild(n);
    return s;
  };

  const textBlock = (label: string, ta: HTMLTextAreaElement) => {
    const w = el("label", { class: "field" });
    w.appendChild(el("span", {}, label));
    w.appendChild(ta);
    return w;
  };

  container.append(
    section("Basic tags (ID3v2.4 text frames)", basicGrid),
    section("Track / disc numbers", numGrid),
    section("Sort fields & URLs", sortGrid),
    section(
      "Comment & lyrics",
      textBlock("Comment (COMM)", commentTa),
      textBlock("Unsynced lyrics (USLT)", lyricsTa),
    ),
    section("Synced lyrics (SYLT ← LRC)", syncedTa, lrcButtons),
    section("ReplayGain & POPM", rgGrid),
    section("Custom fields (TXXX)", userTextBox, addUtBtn),
    section("Chapters (CHAP)", chaptersBox, addChBtn),
    section("Pictures (APIC)", picsBox, addPicBtn, preservedInfo),
  );

  // ---- events ----
  container.addEventListener("input", (e) => {
    const t = e.target as HTMLElement;
    const f = t.dataset.field;
    if (f) dirty.add(f);
    if (t.dataset.section) dirtySections.add(t.dataset.section);
    if ("utKey" in t.dataset || "utVal" in t.dataset) dirtySections.add("userText");
    if (Object.keys(t.dataset).some((k) => k.startsWith("ch"))) dirtySections.add("chapters");
    if (t.dataset.field === "rating") updateStars();
  });
  addUserTextRow();
  addUtBtn.addEventListener("click", () => addUserTextRow());
  addChBtn.addEventListener("click", () => {
    addChapterRow();
    dirtySections.add("chapters");
  });
  addPicBtn.addEventListener("click", async () => {
    try {
      const p = await pickOpen({
        title: "Choose cover image",
        filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }],
      });
      if (!p || Array.isArray(p)) return;
      const b64 = await readFileBase64(p);
      pics.push({
        mimeType: detectMimeFromBase64(b64),
        pictureType: 3,
        description: "",
        dataBase64: b64,
      });
      dirtySections.add("pictures");
      renderPics();
    } catch (err) {
      setStatus(`Cover: ${errText(err)}`, "error");
    }
  });
  importBtn.addEventListener("click", async () => {
    try {
      const p = await pickOpen({
        title: "Import LRC lyrics",
        filters: [{ name: "LRC lyrics", extensions: ["lrc", "txt"] }],
      });
      if (!p || Array.isArray(p)) return;
      const text = await readTextFile(p);
      const parsed = parseLrc(text);
      syncedTa.value = text;
      dirty.add("syncedLyricsLrc");
      dirtySections.add("text");
      const n = parsed.syncedLyrics.lines.length;
      setStatus(`Imported ${n} synced lyric line${n === 1 ? "" : "s"} from ${p.split(/[\\/]/).pop()}`, "ok");
    } catch (err) {
      setStatus(`LRC import: ${errText(err)}`, "error");
    }
  });
  exportBtn.addEventListener("click", async () => {
    const text = syncedTa.value.trim();
    if (!text) {
      setStatus("No synced lyrics to export (SYLT/LRC field is empty).", "error");
      return;
    }
    try {
      const p = await pickSave({
        title: "Export .lrc",
        defaultPath: "lyrics.lrc",
        filters: [{ name: "LRC lyrics", extensions: ["lrc"] }],
      });
      if (!p) return;
      await writeTextFile(p, text.endsWith("\n") ? text : text + "\n");
      setStatus(`Exported LRC → ${p}`, "ok");
    } catch (err) {
      setStatus(`LRC export: ${errText(err)}`, "error");
    }
  });

  function updateStars(): void {
    const span = container.querySelector<HTMLElement>("#popm-stars");
    if (!span) return;
    const v = num((get("rating") as HTMLInputElement | null)?.value ?? "");
    span.textContent = v === undefined ? "" : `≈ ${(v / 51).toFixed(2)} / 5 stars`;
  }

  function setField(name: string, value: string): void {
    const n = get(name);
    if (n) (n as HTMLInputElement).value = value;
  }
  function fieldVal(name: string): string {
    const n = get(name);
    return n ? (n as HTMLInputElement).value.trim() : "";
  }

  function collectChapters(): ChapterData[] {
    const out: ChapterData[] = [];
    chaptersBox.querySelectorAll<HTMLElement>("[data-chapter-row]").forEach((row) => {
      const q = (sel: string) =>
        (row.querySelector<HTMLInputElement>(sel)?.value ?? "").trim();
      const title = q("[data-ch-title]");
      const startMs = intVal(q("[data-ch-start]")) ?? 0;
      const endMs = intVal(q("[data-ch-end]")) ?? 0;
      if (!title && !q("[data-ch-id]") && startMs === 0 && endMs === 0) return;
      out.push({
        id: q("[data-ch-id]") || undefined,
        title,
        subtitle: q("[data-ch-sub]") || undefined,
        url: q("[data-ch-url]") || undefined,
        startTimeMs: startMs,
        endTimeMs: endMs,
      });
    });
    return out;
  }

  function collectUserText(): Record<string, string> {
    const out: Record<string, string> = {};
    userTextBox.querySelectorAll<HTMLElement>(".dyn-row").forEach((row) => {
      const k = row.querySelector<HTMLInputElement>("[data-ut-key]")?.value.trim() ?? "";
      const v = row.querySelector<HTMLInputElement>("[data-ut-val]")?.value ?? "";
      if (k) out[k] = v;
    });
    return out;
  }

  function collectCommon(patchOnly: boolean): MetadataData {
    const data: MetadataData = {};
    const include = (name: string) => !patchOnly || dirty.has(name);
    for (const name of SCALAR_NAMES) {
      if (!include(name)) continue;
      const raw = fieldVal(name);
      if (!raw) continue;
      if (name === "trackGain" || name === "trackPeak" || name === "albumGain" || name === "albumPeak") {
        const rg = (data.replayGain ??= {});
        const v = num(raw);
        if (v !== undefined) rg[name] = v;
      } else if (name === "rating" || name === "playCount" || name === "popmEmail") {
        const pop = (data.popularimeter ??= {});
        if (name === "rating") {
          const v = num(raw);
          if (v !== undefined) {
            pop.rating = Math.round(v);
            pop.stars = Math.round((v / 51) * 100) / 100;
          }
        } else if (name === "playCount") {
          const v = intVal(raw);
          if (v !== undefined) pop.playCount = v;
        } else pop.email = raw;
      } else if (NUMERIC_SCALARS.has(name)) {
        const v = intVal(raw);
        if (v !== undefined) (data as Record<string, unknown>)[name] = v;
      } else {
        (data as Record<string, unknown>)[name] = raw;
      }
    }
    if (!patchOnly || dirtySections.has("userText")) {
      const ut = collectUserText();
      if (Object.keys(ut).length) data.userText = ut;
    }
    if (!patchOnly || dirtySections.has("chapters")) {
      const ch = collectChapters();
      if (ch.length) data.chapters = ch;
    }
    if (!patchOnly || dirtySections.has("pictures")) {
      if (pics.length) data.pictures = [...pics];
    }
    return data;
  }

  return {
    fill(data) {
      for (const name of SCALAR_NAMES) setField(name, "");
      userTextBox.innerHTML = "";
      chaptersBox.innerHTML = "";
      pics = [];
      preservedPrivate = data?.privateFrames;
      preservedRaw = data?.rawFrames;
      if (data) {
        for (const name of SCALAR_NAMES) {
          if (name === "trackGain" || name === "trackPeak" || name === "albumGain" || name === "albumPeak") {
            const v = data.replayGain?.[name];
            if (v !== undefined) setField(name, String(v));
          } else if (name === "rating") {
            if (data.popularimeter?.rating !== undefined) setField(name, String(data.popularimeter.rating));
          } else if (name === "playCount") {
            if (data.popularimeter?.playCount !== undefined) setField(name, String(data.popularimeter.playCount));
          } else if (name === "popmEmail") {
            if (data.popularimeter?.email) setField(name, data.popularimeter.email);
          } else if (name === "trackNumber" || name === "trackTotal" || name === "discNumber" || name === "discTotal") {
            const v = (data as Record<string, unknown>)[name];
            if (typeof v === "number") setField(name, String(v));
          } else {
            const v = (data as Record<string, unknown>)[name];
            if (typeof v === "string") setField(name, v);
          }
        }
        if (data.userText) {
          for (const [k, v] of Object.entries(data.userText)) addUserTextRow(k, v);
        }
        if (data.chapters) for (const ch of data.chapters) addChapterRow(ch);
        if (data.pictures) pics = data.pictures.map((p) => ({ ...p }));
        const bits: string[] = [];
        if (preservedPrivate?.length) bits.push(`${preservedPrivate.length} PRIV frame(s) preserved`);
        if (preservedRaw && Object.keys(preservedRaw).length)
          bits.push(`${Object.keys(preservedRaw).length} raw frame(s) preserved`);
        preservedInfo.textContent = bits.length
          ? `ℹ ${bits.join(" · ")} — kept when writing back.`
          : "";
      }
      if (!userTextBox.children.length) addUserTextRow();
      renderPics();
      updateStars();
      dirty.clear();
      dirtySections.clear();
    },
    collect() {
      const d = collectCommon(false);
      if (preservedPrivate?.length) d.privateFrames = preservedPrivate;
      if (preservedRaw && Object.keys(preservedRaw).length) d.rawFrames = preservedRaw;
      return d;
    },
    collectPatch() {
      const d = collectCommon(true);
      const clearFields: string[] = [];
      for (const name of dirty) {
        if (!fieldVal(name)) clearFields.push(name);
      }
      if (clearFields.length) d.clearFields = clearFields;
      return d;
    },
    resetDirty() {
      dirty.clear();
      dirtySections.clear();
    },
    markAllDirty() {
      for (const n of SCALAR_NAMES) dirty.add(n);
      dirtySections.add("userText");
      dirtySections.add("chapters");
      dirtySections.add("pictures");
    },
    setSyncedLrc(lrc) {
      syncedTa.value = lrc;
      dirty.add("syncedLyricsLrc");
      dirtySections.add("text");
    },
    getSyncedLrc() {
      return syncedTa.value;
    },
  };
}

export function metaSummaryText(m: MetadataData): string {
  const parts: string[] = [];
  const p = (label: string, v?: string) => {
    if (v) parts.push(`${label}=${v}`);
  };
  p("Title", m.title);
  p("Artist", m.artist);
  p("Album", m.album);
  if (m.trackNumber !== undefined) parts.push(`Track=${m.trackNumber}${m.trackTotal ? `/${m.trackTotal}` : ""}`);
  p("Date", m.date);
  p("Genre", m.genre);
  p("BPM", m.bpm);
  p("Key", m.initialKey);
  if (m.pictures?.length) parts.push(`CoverArt=${m.pictures.length}`);
  if (m.chapters?.length) parts.push(`Chapters=${m.chapters.length}`);
  return parts.join(" | ") || `${escapeHtml(JSON.stringify(m).slice(0, 120))}…`;
}
