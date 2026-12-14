// DPCMLrcHelper port (javascript/dpcm.js:2827) — parseLrc / toLrc.
// Kept behavior-identical: timestamps [mm:ss.xx], header tags
// [ti|ar|al|au|by|re|ve|offset:...], offset shifting, chronological sort.

export interface LrcLine {
  timeMs: number;
  text: string;
}

export interface ParsedLrc {
  title?: string;
  artist?: string;
  album?: string;
  lyricist?: string;
  unsyncedLyrics: string;
  syncedLyrics: {
    language: string;
    description: string;
    lines: LrcLine[];
  };
}

export function parseLrc(lrcText: string, defaultLang = "en"): ParsedLrc {
  const lines: LrcLine[] = [];
  const meta: { title?: string; artist?: string; album?: string; lyricist?: string } = {};
  const rawLines = String(lrcText || "").split(/\r?\n/);
  const timeRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  const tagRegex = /^\[(ti|ar|al|au|by|re|ve|offset):([^\]]*)\]$/i;
  let offsetMs = 0;

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const tagMatch = trimmed.match(tagRegex);
    if (tagMatch && !/\[\d{1,3}:\d{2}/.test(trimmed)) {
      const key = tagMatch[1].toLowerCase();
      const val = tagMatch[2].trim();
      if (key === "ti") meta.title = val;
      else if (key === "ar") meta.artist = val;
      else if (key === "al") meta.album = val;
      else if (key === "au") meta.lyricist = val;
      else if (key === "offset") offsetMs = parseInt(val, 10) || 0;
      continue;
    }
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    timeRegex.lastIndex = 0;
    while ((match = timeRegex.exec(trimmed)) !== null) {
      const mins = parseInt(match[1], 10);
      const secs = parseInt(match[2], 10);
      const fracStr = match[3] || "0";
      const millis = parseInt(fracStr.padEnd(3, "0").slice(0, 3), 10);
      timestamps.push(mins * 60000 + secs * 1000 + millis);
    }
    if (timestamps.length > 0) {
      const lyricText = trimmed.replace(timeRegex, "").trim();
      for (const t of timestamps) {
        lines.push({ timeMs: Math.max(0, t + offsetMs), text: lyricText });
      }
    }
  }
  lines.sort((a, b) => a.timeMs - b.timeMs);
  return {
    ...meta,
    unsyncedLyrics: lines.map((l) => l.text).filter(Boolean).join("\n"),
    syncedLyrics: { language: defaultLang, description: "Imported LRC", lines },
  };
}

export interface LrcExportTags {
  title?: string;
  artist?: string;
  album?: string;
  syncedLyrics?: { lines: LrcLine[] } | null;
}

export function toLrc(tags: LrcExportTags): string {
  if (!tags || !tags.syncedLyrics || !Array.isArray(tags.syncedLyrics.lines)) {
    return "";
  }
  const out: string[] = [];
  if (tags.title) out.push(`[ti:${tags.title}]`);
  if (tags.artist) out.push(`[ar:${tags.artist}]`);
  if (tags.album) out.push(`[al:${tags.album}]`);
  if (out.length > 0) out.push("");
  for (const line of tags.syncedLyrics.lines) {
    const totalMs = Math.max(0, Math.round(line.timeMs || 0));
    const mins = Math.floor(totalMs / 60000);
    const secs = Math.floor((totalMs % 60000) / 1000);
    const hundredths = Math.floor((totalMs % 1000) / 10);
    const mm = String(mins).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    const xx = String(hundredths).padStart(2, "0");
    out.push(`[${mm}:${ss}.${xx}]${line.text || ""}`);
  }
  return out.join("\n");
}
