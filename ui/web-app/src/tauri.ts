// Thin wrappers over Tauri commands / plugins.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { setStatus } from "./util";
import type {
  DecodeOptions,
  DecodeResult,
  EncodeOptions,
  EncodeResult,
  GetMetadataResult,
  InspectorReport,
  MetadataData,
  PatchResult,
  ProgressEvent,
  WavInfo,
} from "./types";

export async function pickOpen(opts: {
  title?: string;
  filters?: { name: string; extensions: string[] }[];
  multiple?: boolean;
}): Promise<string | string[] | null> {
  try {
    const r = await open({
      title: opts.title,
      filters: opts.filters,
      multiple: opts.multiple ?? false,
    });
    return r as string | string[] | null;
  } catch (e) {
    setStatus(`File dialog gagal: ${errText(e)}`, "error");
    return null;
  }
}

export async function pickSave(opts: {
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
}): Promise<string | null> {
  try {
    const r = await save({
      title: opts.title,
      defaultPath: opts.defaultPath,
      filters: opts.filters,
    });
    return r as string | null;
  } catch (e) {
    setStatus(`File dialog gagal: ${errText(e)}`, "error");
    return null;
  }
}

export function encodeFile(
  jobId: string,
  inputPath: string,
  outputPath: string,
  options: EncodeOptions,
  metadata: MetadataData | null,
): Promise<EncodeResult> {
  return invoke("encode_file", {
    jobId,
    inputPath,
    outputPath,
    options,
    metadata,
  });
}

export function decodeFile(
  jobId: string,
  inputPath: string,
  outputPath: string,
  options: DecodeOptions,
): Promise<DecodeResult> {
  return invoke("decode_file", { jobId, inputPath, outputPath, options });
}

export function decodeForPlayer(
  jobId: string,
  inputPath: string,
  suppressNoise: boolean,
): Promise<DecodeResult> {
  return invoke("decode_for_player", { jobId, inputPath, suppressNoise });
}

export function cancelJob(jobId: string): Promise<void> {
  return invoke("cancel_job", { jobId });
}

export function inspectFile(path: string, deepScan: boolean): Promise<InspectorReport> {
  return invoke("inspect_file", { path, deepScan });
}

export function getMetadata(path: string): Promise<GetMetadataResult> {
  return invoke("get_metadata", { path });
}

export function patchMetadata(
  path: string,
  mode: "write" | "update" | "remove",
  metadata: MetadataData | null,
  enableCrc16?: boolean,
): Promise<PatchResult> {
  return invoke("patch_metadata", { path, mode, metadata, enableCrc16 });
}

export function probeWav(path: string): Promise<WavInfo> {
  return invoke("probe_wav", { path });
}

export function readFileBase64(path: string): Promise<string> {
  return invoke("read_file_base64", { path });
}

export function readTextFile(path: string): Promise<string> {
  return invoke("read_text_file", { path });
}

export function writeTextFile(path: string, text: string): Promise<void> {
  return invoke("write_text_file", { path, text });
}

export async function onProgress(cb: (ev: ProgressEvent) => void): Promise<UnlistenFn> {
  return listen<ProgressEvent>("dpcm://progress", (e) => cb(e.payload));
}

/** File opened via the OS .dpcm association at cold start (consumed once). */
export function takePendingOpenFile(): Promise<string | null> {
  return invoke("take_pending_open_file");
}

/** File opened via the OS association while the app was already running
 * (forwarded by the single-instance plugin / macOS Opened event). */
export async function onOpenFile(cb: (path: string) => void): Promise<UnlistenFn> {
  return listen<string>("dpcm://open-file", (e) => cb(e.payload));
}

export async function onFileDrop(cb: (paths: string[]) => void): Promise<UnlistenFn> {
  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
  return getCurrentWebview().onDragDropEvent((e) => {
    if (e.payload.type === "drop") cb(e.payload.paths);
  });
}

/** Open the project repository in the user's default browser (Rust-side
 * spawn, so the WebView itself never navigates away from the app). */
export function openProjectRepo(): Promise<void> {
  return invoke("open_project_repo");
}

export interface MediaStatePayload {
  playing: boolean;
  title: string;
  artist: string;
  album: string;
  position: number;
  duration: number;
  rate: number;
}

/** Report Player state to the OS media session (tray + SMTC). */
export function setMediaState(payload: MediaStatePayload): Promise<void> {
  return invoke("set_media_state", { payload });
}

/** OS media commands: tray menu, SMTC buttons, hardware media keys. */
export async function onMediaCommand(cb: (action: string) => void): Promise<UnlistenFn> {
  return listen<string>("media-command", (e) => cb(e.payload));
}

/** SMTC timeline scrub position (seconds). */
export async function onMediaSeek(cb: (seconds: number) => void): Promise<UnlistenFn> {
  return listen<number>("media-seek", (e) => cb(e.payload));
}

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
