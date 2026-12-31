// Shared protocol contract for LensLink desktop studio, mobile PWA, server hub, and native Android client.

export type SourceKind = "mobile-web" | "android-native" | "droidcam-legacy" | "simulator";

export type FacingMode = "environment" | "user";

export type RotationDegrees = 0 | 90 | 180 | 270;

export type VideoCodec = "jpeg" | "h264" | "vp8" | "webm";

export type ResolutionPreset = "480p" | "720p" | "1080p" | "1440p" | "4k";

export interface ResolutionDimensions {
  width: number;
  height: number;
}

export const RESOLUTION_MAP: Record<ResolutionPreset, ResolutionDimensions> = {
  "480p": { width: 854, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  "4k": { width: 3840, height: 2160 },
};

export interface CameraControls {
  resolution: ResolutionPreset;
  fps: number; // 15 | 24 | 30 | 60
  bitrateMbps: number; // 2 .. 50 Mbps target for hardware H.264 encoder
  quality: number; // 0.3 .. 0.98 for JPEG fallback / encoder quality scalar
  facing: FacingMode;
  deviceId?: string;
  zoom: number; // 1.0 .. 10.0
  exposureCompensation: number; // -2.0 .. 2.0
  focusMode: "continuous" | "manual";
  focusDistance: number; // 0.0 .. 1.0
  whiteBalanceMode: "auto" | "manual";
  colorTemperature: number; // 2800 .. 7500 K
  torch: boolean;
  mirrorX: boolean;
  flipY: boolean;
  rotation: RotationDegrees;
  brightness: number; // -1.0 .. 1.0
  contrast: number; // 0.5 .. 2.0
  saturation: number; // 0.0 .. 2.0
  sharpness: number; // 0.0 .. 2.0
  lowLightBoost: boolean;
  blackoutScreen: boolean; // Dims mobile screen to save battery while streaming
  gridOverlay: boolean;
  audioEnabled: boolean;
  audioGain: number; // 0.0 .. 2.0
  audioMuted: boolean;
  noiseSuppression: boolean;
}

export const DEFAULT_CAMERA_CONTROLS: CameraControls = {
  resolution: "1080p",
  fps: 60,
  bitrateMbps: 16,
  quality: 0.78,
  facing: "environment",
  zoom: 1.0,
  exposureCompensation: 0,
  focusMode: "continuous",
  focusDistance: 0.5,
  whiteBalanceMode: "auto",
  colorTemperature: 5200,
  torch: false,
  mirrorX: false,
  flipY: false,
  rotation: 0,
  brightness: 0,
  contrast: 1.0,
  saturation: 1.0,
  sharpness: 0,
  lowLightBoost: false,
  blackoutScreen: false,
  gridOverlay: false,
  audioEnabled: true,
  audioGain: 1.0,
  audioMuted: false,
  noiseSuppression: true,
};

export interface CameraCapabilities {
  lenses: Array<{ deviceId: string; label: string; facing: FacingMode }>;
  zoomMin: number;
  zoomMax: number;
  torchSupported: boolean;
  exposureSupported: boolean;
  focusSupported: boolean;
  whiteBalanceSupported: boolean;
}

export interface StreamTelemetry {
  sourceId: string | null;
  fps: number;
  bitrateKbps: number;
  latencyMs: number;
  width: number;
  height: number;
  codec: VideoCodec;
  framesReceived: number;
  framesDropped: number;
  audioLevel: number; // 0..1 RMS level
  audioSampleRate: number;
  uptimeSec: number;
  updatedAt: number;
}

export interface CameraSourceInfo {
  id: string;
  name: string;
  kind: SourceKind;
  connected: boolean;
  active: boolean;
  ip?: string;
  transport: "usb-adb" | "wifi-https" | "wifi-http" | "local";
  width: number;
  height: number;
  fps: number;
  capabilities?: CameraCapabilities;
  connectedAt: number;
}

export interface AdbDeviceInfo {
  serial: string;
  state: "device" | "unauthorized" | "offline" | "unknown";
  model?: string;
  reverseActive: boolean;
  reversePort: number;
}

export interface V4l2DeviceInfo {
  path: string; // e.g. /dev/video10
  label: string;
  driver: string;
  isLoopback: boolean;
  busy: boolean;
}

export interface VirtualCamStatus {
  active: boolean;
  devicePath: string | null;
  width: number;
  height: number;
  fps: number;
  pixelFormat: "yuyv422" | "yuv420p";
  loopbackLoaded: boolean;
  devices: V4l2DeviceInfo[];
  lastError: string | null;
  setupCommand: string;
}

export interface VirtualMicStatus {
  active: boolean;
  backend: "pipewire" | "pulseaudio" | "none";
  sourceName: string | null;
  sampleRate: number;
  channels: number;
  muted: boolean;
  gain: number;
  noiseSuppression: boolean;
  lastError: string | null;
}

export interface RecordingStatus {
  active: boolean;
  filePath: string | null;
  startedAt: number | null;
  durationSec: number;
  bytesWritten: number;
  format: "mp4" | "webm";
}

export interface SnapshotInfo {
  id: string;
  filePath: string;
  url: string;
  width: number;
  height: number;
  createdAt: number;
}

export interface CameraPreset {
  id: string;
  name: string;
  description: string;
  controls: CameraControls;
  builtIn?: boolean;
  updatedAt: number;
}

export interface ConnectionInfo {
  httpPort: number;
  httpsPort: number | null;
  tlsEnabled: boolean;
  lanIps: string[];
  primaryUrl: string;
  usbUrl: string;
  qrSvg: string;
  pairingPin: string;
  pinRequired: boolean;
}

export interface DroidCamConnectRequest {
  host: string;
  port: number; // default 4747
  resolution?: ResolutionPreset;
  includeAudio?: boolean;
  name?: string;
}

export interface StudioStateSnapshot {
  sources: CameraSourceInfo[];
  activeSourceId: string | null;
  controls: CameraControls;
  telemetry: StreamTelemetry;
  adbDevices: AdbDeviceInfo[];
  virtualCam: VirtualCamStatus;
  virtualMic: VirtualMicStatus;
  recording: RecordingStatus;
  recentSnapshots: SnapshotInfo[];
  presets: CameraPreset[];
  connection: ConnectionInfo;
}

// Binary WebSocket frame framing:
// Byte 0: FrameType (0x01 = JPEG video frame, 0x02 = PCM16LE mono/stereo audio chunk, 0x03 = H264 Annex-B NAL unit)
// Byte 1..8: Float64 big-endian timestamp (ms since epoch)
// Byte 9..10: Uint16 big-endian width (video) or sampleRate / 100 (audio, e.g. 480 for 48000Hz)
// Byte 11..12: Uint16 big-endian height (video) or channels (audio, 1 or 2)
// Byte 13..end: payload bytes
export const BINARY_HEADER_BYTES = 13;

export const enum BinaryFrameType {
  VideoJpeg = 0x01,
  AudioPcm16 = 0x02,
  VideoH264 = 0x03,
}

export interface DecodedBinaryFrame {
  type: BinaryFrameType;
  timestampMs: number;
  metaA: number; // width or sampleRate/100
  metaB: number; // height or channels
  payload: Uint8Array;
}

export function encodeBinaryFrame(
  type: BinaryFrameType,
  timestampMs: number,
  metaA: number,
  metaB: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, type);
  view.setFloat64(1, timestampMs, false);
  view.setUint16(9, metaA & 0xffff, false);
  view.setUint16(11, metaB & 0xffff, false);
  out.set(payload, BINARY_HEADER_BYTES);
  return out;
}

export function decodeBinaryFrame(buf: Uint8Array): DecodedBinaryFrame | null {
  if (buf.byteLength < BINARY_HEADER_BYTES) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const type = view.getUint8(0) as BinaryFrameType;
  if (
    type !== BinaryFrameType.VideoJpeg &&
    type !== BinaryFrameType.AudioPcm16 &&
    type !== BinaryFrameType.VideoH264
  ) {
    return null;
  }
  const timestampMs = view.getFloat64(1, false);
  const metaA = view.getUint16(9, false);
  const metaB = view.getUint16(11, false);
  const payload = buf.subarray(BINARY_HEADER_BYTES);
  return { type, timestampMs, metaA, metaB, payload };
}

// JSON WebSocket signaling / control messages
export type ClientRole = "studio" | "camera";

export type WsMessage =
  | {
      type: "hello";
      role: ClientRole;
      name?: string;
      kind?: SourceKind;
      pin?: string;
      capabilities?: CameraCapabilities;
    }
  | {
      type: "welcome";
      clientId: string;
      state: StudioStateSnapshot;
    }
  | {
      type: "state";
      state: StudioStateSnapshot;
    }
  | {
      type: "telemetry";
      telemetry: StreamTelemetry;
    }
  | {
      type: "controls:update";
      patch: Partial<CameraControls>;
    }
  | {
      type: "source:select";
      sourceId: string | null;
    }
  | {
      type: "capabilities";
      capabilities: CameraCapabilities;
    }
  | {
      type: "keyframe:request";
    }
  | {
      type: "ping";
      ts: number;
    }
  | {
      type: "pong";
      ts: number;
    }
  | {
      type: "error";
      message: string;
    };
