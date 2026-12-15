// Shared DOM/formatting helpers.

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) {
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[u]}`;
}

export function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const cs = Math.floor((sec % 1) * 100);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

export function fmtDurationLong(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "0:00.000";
  // Round the TOTAL to milliseconds first, then split into mins/secs.
  // Rounding only the seconds remainder turns 59.9999… into "60.000",
  // producing broken labels like "1:60.000" for an exact 2-minute duration.
  const totalMs = Math.round(sec * 1000);
  const mins = Math.floor(totalMs / 60000);
  const secs = ((totalMs % 60000) / 1000).toFixed(3).padStart(6, "0");
  return `${mins}:${secs}`;
}

export function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function replaceExt(p: string, ext: string): string {
  return p.replace(/\.[^./\\]+$/, "") + ext;
}

export function newJobId(prefix = "job"): string {
  const rnd =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 13)
      : Math.random().toString(36).slice(2, 15);
  return `${prefix}-${Date.now().toString(36)}-${rnd}`;
}

export function setStatus(text: string, kind: "idle" | "busy" | "error" | "ok" = "idle"): void {
  const dot = document.getElementById("status-dot");
  const txt = document.getElementById("status-text");
  if (dot) dot.className = kind;
  if (txt) txt.textContent = text;
}

export function setStatusRight(text: string): void {
  const t = document.getElementById("status-right");
  if (t) t.textContent = text;
}

/** Parse a numeric input; returns undefined when empty/invalid. */
export function num(v: string): number | undefined {
  const t = v.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

export function intVal(v: string): number | undefined {
  const n = num(v);
  return n === undefined ? undefined : Math.trunc(n);
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function downloadText(filename: string, text: string): void {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
