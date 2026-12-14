// Mirrors src-tauri/src/model.rs (serde camelCase).

export interface ChapterData {
  id?: string;
  title: string;
  subtitle?: string;
  url?: string;
  startTimeMs: number;
  endTimeMs: number;
}

export interface PictureData {
  mimeType?: string;
  pictureType?: number;
  pictureTypeLabel?: string;
  description?: string;
  byteLength?: number;
  dataBase64: string;
}

export interface ReplayGain {
  trackGain?: number;
  trackPeak?: number;
  albumGain?: number;
  albumPeak?: number;
}

export interface Popularimeter {
  email?: string;
  rating?: number;
  stars?: number;
  playCount?: number;
}

export interface CommentData {
  language: string;
  description: string;
  text: string;
}

export interface UrlData {
  description: string;
  url: string;
}

export interface PrivateFrameData {
  owner: string;
  dataHex: string;
}

export interface MetadataData {
  title?: string;
  subtitle?: string;
  grouping?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  composer?: string;
  lyricist?: string;
  conductor?: string;
  remixer?: string;
  genre?: string;
  date?: string;
  year?: string;
  releaseDate?: string;
  originalYear?: string;
  bpm?: string;
  initialKey?: string;
  isrc?: string;
  copyright?: string;
  publisher?: string;
  encodedBy?: string;
  encoderSettings?: string;
  language?: string;
  mood?: string;
  mediaType?: string;
  compilation?: string;
  movement?: string;
  movementIndex?: string;
  titleSort?: string;
  artistSort?: string;
  albumSort?: string;
  albumArtistSort?: string;
  composerSort?: string;
  artistUrl?: string;
  audioSourceUrl?: string;
  publisherUrl?: string;
  copyrightUrl?: string;
  track?: string;
  trackNumber?: number;
  trackTotal?: number;
  disc?: string;
  discNumber?: number;
  discTotal?: number;
  comment?: string;
  unsyncedLyrics?: string;
  syncedLyricsLrc?: string;
  url?: string;
  comments?: CommentData[];
  lyricsEntries?: CommentData[];
  urls?: UrlData[];
  userText?: Record<string, string>;
  replayGain?: ReplayGain;
  popularimeter?: Popularimeter;
  chapters?: ChapterData[];
  pictures?: PictureData[];
  privateFrames?: PrivateFrameData[];
  rawFrames?: Record<string, string>;
  schemaVersion?: number;
  crcValid?: boolean;
  hasCoverArt?: boolean;
  hasChapters?: boolean;
  hasSyncedLyrics?: boolean;
  clearFields?: string[];
}

export interface EncodeOptions {
  sampleFormat?: string;
  maxBitrateKbps?: number;
  frameMode?: string;
  fixedFrameSize?: number;
  minFrameSize?: number;
  maxFrameSize?: number;
  overlapSamples?: number;
  enableCrc16?: boolean;
  minSampleRate?: number;
  nyquistHeadroom?: number;
  releaseTimeMs?: number;
  stereoMode?: string;
  stereoThreshold?: number;
  psychoacoustic?: boolean;
  intensityStereo?: boolean;
  allowFormatSwitch?: boolean;
  bitReservoir?: boolean;
  mdctBlockSize?: number;
  minBitDepth?: number;
  maxBitDepth?: number;
  allowFloat32?: boolean;
  encoderTag?: string;
}

export interface DecodeOptions {
  suppressNoise?: boolean;
  wavFormat?: string;
  startSeconds?: number;
}

export interface ProgressEvent {
  jobId: string;
  phase: string;
  done: number;
  total: number;
  percent?: number;
  bytesIn: number;
  bytesOut: number;
}

export interface EncodeResult {
  jobId: string;
  outputPath: string;
  outputBytes: number;
  inputSamples: number;
  sampleRate: number;
  channels: number;
}

export interface DecodeResult {
  jobId: string;
  outputPath: string;
  outputBytes: number;
  outputSamples: number;
  sampleRate: number;
  startSeconds: number;
}

export interface WavInfo {
  path: string;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  audioFormat: number;
  dataBytes: number;
  durationSec: number;
  fileBytes: number;
}

export interface FileInfoBasic {
  baseRate: number;
  is24: boolean;
  frameHeaderSize: number;
  globalFormatId: number;
  sampleFormat?: string;
  hasInfo: boolean;
  audioFrames?: number;
  totalOutputSamples?: number;
  encoderTag: string;
}

export interface GetMetadataResult {
  path: string;
  info: FileInfoBasic;
  metadata?: MetadataData;
}

export interface PatchResult {
  outputPath: string;
  outputBytes: number;
  hasMetadata: boolean;
}

export interface InspectorReport {
  valid: boolean;
  error?: string;
  fileSizeBytes: number;
  header: {
    version: number;
    bitDepth: number | string;
    isFloat: boolean;
    isAdpcm: boolean;
    autoBitDepth: boolean;
    is24BitRate: boolean;
    sampleFormat: string;
    baseSampleRate: number;
    declaredFrames: number;
    isLiveStream: boolean;
  };
  infoFrame: {
    present: boolean;
    version: number;
    frameMode: string;
    hasCrc32: boolean;
    hasFrameCrc16: boolean;
    hasMetadata: boolean;
    expectedCrc32: number;
    encoderTag: string;
    psychoacoustic: boolean;
  };
  metadata?: MetadataData;
  stream: {
    audioFrames: number;
    corruptedFrames: number;
    recoveredFrames: number;
    skippedCorruptedBytes: number;
    truncated: boolean;
    durationSec: number;
    totalOutputSamples: number;
    totalStoredSamples: number;
    totalOverlapSamples: number;
    netMissingSamplesCompensated: number;
  };
  sampleRate: {
    minHz: number;
    maxHz: number;
    timeWeightedAvgHz: number;
    distributionPct: {
      lowUnder12k: number;
      mid12k24k: number;
      high24k40k: number;
      full40k48k: number;
      hires48kPlus: number;
    };
  };
  bitDepthDistributionPct: Record<"adpcm3" | "adpcm4" | "uint8" | "int16" | "int24" | "int32" | "float32" | "mdct", number>;
  channels: {
    monoFrames: number;
    lrStereoFrames: number;
    jointStereoFrames: number;
    stereoFrames: number;
    monoTimePct: number;
    lrStereoTimePct: number;
    jointStereoTimePct: number;
    stereoTimePct: number;
  };
  bitrate: {
    avgKbps: number;
    minInstantKbps: number;
    maxInstantKbps: number;
    uncompressedStereoKbps: number;
    spaceSavingsPct: number;
  };
  summary: string;
}
