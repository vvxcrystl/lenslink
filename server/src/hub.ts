import { randomBytes } from "node:crypto";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import {
  BinaryFrameType,
  DEFAULT_CAMERA_CONTROLS,
  decodeBinaryFrame,
  encodeBinaryFrame,
  type AdbDeviceInfo,
  type CameraCapabilities,
  type CameraControls,
  type CameraPreset,
  type CameraSourceInfo,
  type ClientRole,
  type ConnectionInfo,
  type DroidCamConnectRequest,
  type RecordingStatus,
  type SnapshotInfo,
  type SourceKind,
  type StreamTelemetry,
  type StudioStateSnapshot,
  type VirtualCamStatus,
  type VirtualMicStatus,
  type WsMessage,
} from "@lenslink/shared";
import { AdbBridge } from "./adb";
import { VirtualMic } from "./audio";
import { buildConnectionInfo, generatePairingPin, getLanIps } from "./discovery";
import { DroidCamBridge } from "./droidcam";
import { MediaRecorderService } from "./recorder";
import { CameraSimulator } from "./simulator";
import { PresetStore } from "./store";
import { V4l2VirtualCam } from "./v4l2";

export interface WsClientData {
  id: string;
  role: ClientRole | null;
  sourceId: string | null;
  ip: string;
  isHttps: boolean;
  authenticated: boolean;
}

export interface LensLinkHubOptions {
  httpPort: number;
  httpsPort: number | null;
  tlsEnabled: boolean;
  dataDir: string;
  recordingsDir: string;
  snapshotsDir: string;
  enableAdbPolling?: boolean;
}

const SIMULATOR_SOURCE_ID = "simulator-testsrc";

export class LensLinkHub {
  readonly adb: AdbBridge;
  readonly v4l2: V4l2VirtualCam;
  readonly mic: VirtualMic;
  readonly droidcam: DroidCamBridge;
  readonly recorder: MediaRecorderService;
  readonly presets: PresetStore;
  readonly simulator: CameraSimulator;

  private readonly httpPort: number;
  private readonly httpsPort: number | null;
  private readonly tlsEnabled: boolean;
  private readonly enableAdbPolling: boolean;

  private studioClients = new Set<ServerWebSocket<WsClientData>>();
  private cameraSockets = new Map<string, ServerWebSocket<WsClientData>>();
  private sources = new Map<string, CameraSourceInfo>();
  private activeSourceId: string | null = null;
  private controls: CameraControls = { ...DEFAULT_CAMERA_CONTROLS };

  private pairingPin: string = generatePairingPin();
  private pinRequired = false;
  private connectionInfo: ConnectionInfo;

  private lastFrameJpeg: Uint8Array | null = null;
  private lastH264Keyframe: Uint8Array | null = null;
  private lastFrameWidth = 0;
  private lastFrameHeight = 0;
  private activeCodec: "jpeg" | "h264" = "jpeg";
  private userDisabledVirtualCam = false;
  private v4l2InputCodec: "mjpeg" | "h264" | null = "mjpeg";
  private v4l2SwitchingCodec = false;

  // Telemetry accumulators (reset every 1s window)
  private windowFrames = 0;
  private windowAudioFrames = 0;
  private windowBytes = 0;
  private windowLatencySum = 0;
  private windowLatencyCount = 0;
  private totalFramesReceived = 0;
  private totalFramesDropped = 0;
  private streamStartedAt: number | null = null;
  private telemetry: StreamTelemetry;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: LensLinkHubOptions) {
    this.httpPort = opts.httpPort;
    this.httpsPort = opts.httpsPort;
    this.tlsEnabled = opts.tlsEnabled;
    this.enableAdbPolling = opts.enableAdbPolling ?? true;

    this.adb = new AdbBridge({
      port: opts.httpPort,
      onDevicesChange: () => {
        this.broadcastState();
      },
    });

    this.v4l2 = new V4l2VirtualCam();
    this.mic = new VirtualMic();
    this.recorder = new MediaRecorderService({
      recordingsDir: opts.recordingsDir,
      snapshotsDir: opts.snapshotsDir,
    });
    this.presets = new PresetStore(path.join(opts.dataDir, "presets.json"));

    this.droidcam = new DroidCamBridge({
      onFrame: (sourceId, jpeg, width, height) => {
        this.handleIncomingVideoFrame(sourceId, jpeg, width, height, Date.now());
      },
      onDisconnect: (sourceId) => {
        this.removeSource(sourceId);
      },
    });

    this.simulator = new CameraSimulator({
      onFrame: (jpeg, width, height) => {
        this.handleIncomingVideoFrame(SIMULATOR_SOURCE_ID, jpeg, width, height, Date.now());
      },
    });

    this.telemetry = this.makeEmptyTelemetry();
    this.connectionInfo = {
      httpPort: opts.httpPort,
      httpsPort: opts.httpsPort,
      tlsEnabled: opts.tlsEnabled,
      lanIps: getLanIps(),
      primaryUrl: `http://127.0.0.1:${opts.httpPort}/cam/`,
      usbUrl: `http://127.0.0.1:${opts.httpPort}/cam/`,
      qrSvg: "",
      pairingPin: this.pairingPin,
      pinRequired: this.pinRequired,
    };
  }

  async init(): Promise<void> {
    await Promise.all([
      this.presets.load(),
      this.v4l2.detect(),
      this.mic.detectBackend(),
      this.refreshConnectionInfo(),
    ]);

    if (this.enableAdbPolling) {
      await this.adb.refresh().catch(() => []);
      this.adb.startPolling();
    }

    this.telemetryTimer = setInterval(() => {
      this.flushTelemetryWindow();
    }, 1000);
  }

  async shutdown(): Promise<void> {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    this.adb.stopPolling();
    this.droidcam.disconnectAll();
    await this.simulator.stop().catch(() => {});
    if (this.recorder.getRecordingStatus().active) {
      await this.recorder.stopRecording().catch(() => {});
    }
    await this.v4l2.stop().catch(() => {});
    await this.mic.stop().catch(() => {});
  }

  private makeEmptyTelemetry(): StreamTelemetry {
    return {
      sourceId: this.activeSourceId,
      fps: 0,
      bitrateKbps: 0,
      latencyMs: 0,
      width: 0,
      height: 0,
      codec: "jpeg",
      framesReceived: this.totalFramesReceived,
      framesDropped: this.totalFramesDropped,
      audioLevel: 0,
      audioSampleRate: 48000,
      uptimeSec: 0,
      updatedAt: Date.now(),
    };
  }

  private flushTelemetryWindow(): void {
    const now = Date.now();
    const fps = this.windowFrames;
    const bitrateKbps = Math.round((this.windowBytes * 8) / 1000);
    const latencyMs =
      this.windowLatencyCount > 0
        ? Math.max(0, Math.round(this.windowLatencySum / this.windowLatencyCount))
        : 0;
    const uptimeSec =
      this.activeSourceId && this.streamStartedAt
        ? Math.max(0, Math.floor((now - this.streamStartedAt) / 1000))
        : 0;

    const audioLevel = this.windowAudioFrames > 0 ? this.telemetry.audioLevel : 0;

    this.telemetry = {
      ...this.telemetry,
      sourceId: this.activeSourceId,
      fps,
      bitrateKbps,
      latencyMs,
      width: this.lastFrameWidth,
      height: this.lastFrameHeight,
      codec: this.activeCodec,
      framesReceived: this.totalFramesReceived,
      framesDropped: this.totalFramesDropped,
      audioLevel,
      uptimeSec,
      updatedAt: now,
    };

    if (this.activeSourceId) {
      const src = this.sources.get(this.activeSourceId);
      if (src) {
        src.fps = fps;
        if (this.lastFrameWidth > 0) src.width = this.lastFrameWidth;
        if (this.lastFrameHeight > 0) src.height = this.lastFrameHeight;
      }
    }

    this.windowFrames = 0;
    this.windowAudioFrames = 0;
    this.windowBytes = 0;
    this.windowLatencySum = 0;
    this.windowLatencyCount = 0;

    this.broadcastToStudios({ type: "telemetry", telemetry: this.telemetry });
  }

  async refreshConnectionInfo(): Promise<ConnectionInfo> {
    this.connectionInfo = await buildConnectionInfo({
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      tlsEnabled: this.tlsEnabled,
      pairingPin: this.pairingPin,
      pinRequired: this.pinRequired,
    });
    return this.connectionInfo;
  }

  async updatePairingPin(opts: {
    pinRequired?: boolean;
    regenerate?: boolean;
  }): Promise<ConnectionInfo> {
    if (typeof opts.pinRequired === "boolean") {
      this.pinRequired = opts.pinRequired;
    }
    if (opts.regenerate) {
      this.pairingPin = generatePairingPin();
    }
    const info = await this.refreshConnectionInfo();
    this.broadcastState();
    return info;
  }

  getStateSnapshot(): StudioStateSnapshot {
    const sources = Array.from(this.sources.values()).map((s) => ({
      ...s,
      active: s.id === this.activeSourceId,
    }));
    return {
      sources,
      activeSourceId: this.activeSourceId,
      controls: { ...this.controls },
      telemetry: { ...this.telemetry },
      adbDevices: this.adb.getDevices(),
      virtualCam: this.v4l2.getStatus(),
      virtualMic: this.mic.getStatus(),
      recording: this.recorder.getRecordingStatus(),
      recentSnapshots: this.recorder.getRecentSnapshots(),
      presets: this.presets.list(),
      connection: { ...this.connectionInfo },
    };
  }

  private sendJson(ws: ServerWebSocket<WsClientData>, msg: WsMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Ignore closed sockets
    }
  }

  private broadcastToStudios(msg: WsMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.studioClients) {
      try {
        ws.send(payload);
      } catch {
        this.studioClients.delete(ws);
      }
    }
  }

  private requestActiveCameraKeyframe(): void {
    if (!this.activeSourceId) return;
    const ws = this.cameraSockets.get(this.activeSourceId);
    if (!ws) return;
    this.sendJson(ws, { type: "keyframe:request" });
  }

  broadcastState(): void {
    this.broadcastToStudios({ type: "state", state: this.getStateSnapshot() });
  }

  async updateControls(patch: Partial<CameraControls>): Promise<StudioStateSnapshot> {
    this.controls = { ...this.controls, ...patch };
    this.mic.updateSettings({
      muted: this.controls.audioMuted || !this.controls.audioEnabled,
      gain: this.controls.audioGain,
      noiseSuppression: this.controls.noiseSuppression,
    });
    await this.v4l2.updateControls(this.controls).catch(() => {});

    // Forward controls to active camera socket (or all connected camera sockets)
    const updateMsg = JSON.stringify({ type: "controls:update", patch } satisfies WsMessage);
    for (const ws of this.cameraSockets.values()) {
      try {
        ws.send(updateMsg);
      } catch {
        // Ignore closed socket
      }
    }

    this.broadcastState();
    return this.getStateSnapshot();
  }

  private clearFrameCache(): void {
    this.lastFrameJpeg = null;
    this.lastH264Keyframe = null;
    this.lastFrameWidth = 0;
    this.lastFrameHeight = 0;
    this.activeCodec = "jpeg";
    this.telemetry.audioLevel = 0;
    this.windowAudioFrames = 0;
  }

  selectSource(sourceId: string | null): StudioStateSnapshot {
    if (sourceId === null) {
      this.activeSourceId = null;
      this.streamStartedAt = null;
      this.clearFrameCache();
    } else if (this.sources.has(sourceId)) {
      if (this.activeSourceId !== sourceId) {
        this.clearFrameCache();
      }
      this.activeSourceId = sourceId;
      this.streamStartedAt = Date.now();
    }
    this.broadcastState();
    return this.getStateSnapshot();
  }

  private addSource(info: CameraSourceInfo): void {
    this.sources.set(info.id, info);
    if (!this.activeSourceId) {
      this.activeSourceId = info.id;
      this.streamStartedAt = Date.now();
      this.clearFrameCache();
    }
    this.broadcastState();

    // Auto-start Linux V4L2 virtual webcam if v4l2loopback is loaded and user didn't turn it off
    if (!this.userDisabledVirtualCam && !this.v4l2.getStatus().active) {
      void this.v4l2
        .detect()
        .then((status) => {
          if (
            status.loopbackLoaded &&
            status.devices.some((d) => d.isLoopback) &&
            !this.v4l2.getStatus().active &&
            !this.userDisabledVirtualCam
          ) {
            return this.startVirtualCam();
          }
        })
        .catch(() => {});
    }
  }

  private removeSource(sourceId: string): void {
    if (!this.sources.has(sourceId)) return;
    this.sources.delete(sourceId);
    this.cameraSockets.delete(sourceId);
    if (this.activeSourceId === sourceId) {
      const next = this.sources.keys().next().value ?? null;
      this.activeSourceId = next;
      this.streamStartedAt = next ? Date.now() : null;
      this.clearFrameCache();
    }
    this.broadcastState();

    // Stop the virtual camera when the last source disconnects so ffmpeg does not
    // hold /dev/video10 open and stall consumer apps. Keep userDisabledVirtualCam
    // untouched so reconnecting a phone auto-starts it again.
    if (this.sources.size === 0 && this.v4l2.getStatus().active) {
      this.v4l2InputCodec = "mjpeg";
      this.v4l2SwitchingCodec = false;
      void Promise.resolve(this.v4l2.stop())
        .then(() => this.broadcastState())
        .catch(() => {});
    }
  }

  private isH264KeyFrame(data: Uint8Array): boolean {
    for (let i = 0; i < data.byteLength - 4; i++) {
      if (data[i] === 0 && data[i + 1] === 0) {
        let nalIndex = -1;
        if (data[i + 2] === 1) nalIndex = i + 3;
        else if (data[i + 2] === 0 && data[i + 3] === 1) nalIndex = i + 4;
        if (nalIndex >= 0 && nalIndex < data.byteLength) {
          const nalType = data[nalIndex]! & 0x1f;
          if (nalType === 5 || nalType === 7) return true;
        }
      }
    }
    return false;
  }

  private handleIncomingVideoFrame(
    sourceId: string,
    payload: Uint8Array,
    width: number,
    height: number,
    timestampMs: number,
    codec: "jpeg" | "h264" = "jpeg",
    rawPacket?: Uint8Array,
  ): void {
    if (sourceId !== this.activeSourceId) return;

    this.activeCodec = codec;
    if (codec === "jpeg") {
      this.lastFrameJpeg = payload;
    } else if (this.isH264KeyFrame(payload)) {
      this.lastH264Keyframe = payload;
    }

    const dimsChanged =
      (width > 0 && width !== this.lastFrameWidth) ||
      (height > 0 && height !== this.lastFrameHeight);
    if (width > 0) this.lastFrameWidth = width;
    if (height > 0) this.lastFrameHeight = height;

    if (dimsChanged) {
      const src = this.sources.get(sourceId);
      if (src) {
        src.width = this.lastFrameWidth;
        src.height = this.lastFrameHeight;
        this.broadcastState();
      }
      if (this.lastFrameWidth > 0 && this.lastFrameHeight > 0) {
        const v4l2WithDims = this.v4l2 as V4l2VirtualCam & {
          setSourceDimensions?: (w: number, h: number) => Promise<void> | void;
        };
        try {
          void Promise.resolve(
            v4l2WithDims.setSourceDimensions?.(this.lastFrameWidth, this.lastFrameHeight),
          ).catch(() => {});
        } catch {
          // Optional dimension sync hook; ignore if unsupported.
        }
      }
    }

    this.totalFramesReceived++;
    this.windowFrames++;
    this.windowBytes += payload.byteLength;

    const now = Date.now();
    const delta = now - timestampMs;
    if (Number.isFinite(delta) && delta >= 0 && delta < 10_000) {
      this.windowLatencySum += delta;
      this.windowLatencyCount++;
    }

    // Feed Linux V4L2 virtual camera if active (auto-matching mjpeg vs h264 input)
    if (this.v4l2.getStatus().active) {
      const targetInputCodec = codec === "h264" ? "h264" : "mjpeg";
      if (this.v4l2InputCodec !== targetInputCodec) {
        this.v4l2InputCodec = targetInputCodec;
        this.v4l2SwitchingCodec = true;
        this.totalFramesDropped++;
        void Promise.resolve(this.v4l2.setInputCodec(targetInputCodec))
          .then(() => {
            this.v4l2SwitchingCodec = false;
            if (targetInputCodec === "h264" && this.v4l2.getStatus().active) {
              this.requestActiveCameraKeyframe();
            }
          })
          .catch(() => {
            this.v4l2SwitchingCodec = false;
            if (this.v4l2InputCodec === targetInputCodec) this.v4l2InputCodec = null;
          });
      } else if (this.v4l2SwitchingCodec) {
        this.totalFramesDropped++;
      } else {
        const ok = this.v4l2.writeFrame(payload);
        if (!ok) this.totalFramesDropped++;
      }
    }

    // Feed local recorder if active (JPEG or H.264, matching the codec chosen at start)
    if (this.recorder.getRecordingStatus().active) {
      this.recorder.writeFrame(payload);
    }

    // Relay binary frame to connected desktop studio clients. Camera WS packets
    // already carry the binary header, so forward the original buffer untouched.
    if (this.studioClients.size > 0) {
      const frameType =
        codec === "h264" ? BinaryFrameType.VideoH264 : BinaryFrameType.VideoJpeg;
      const packet =
        rawPacket ??
        encodeBinaryFrame(
          frameType,
          timestampMs,
          this.lastFrameWidth,
          this.lastFrameHeight,
          payload,
        );
      for (const ws of this.studioClients) {
        try {
          ws.send(packet);
        } catch {
          this.studioClients.delete(ws);
        }
      }
    }
  }

  private handleIncomingAudioFrame(
    sourceId: string,
    pcm: Uint8Array,
    sampleRate: number,
    channels: number,
  ): void {
    if (sourceId !== this.activeSourceId) return;
    const rms = this.mic.writeAudio(pcm, sampleRate, channels);
    this.windowAudioFrames++;
    this.telemetry.audioLevel = rms;
    this.telemetry.audioSampleRate = sampleRate;
  }

  // Simulator controls
  async startSimulator(opts?: {
    width?: number;
    height?: number;
    fps?: number;
  }): Promise<StudioStateSnapshot> {
    if (this.simulator.isRunning()) {
      await this.simulator.stop();
    }
    await this.simulator.start(opts);
    const dims = this.simulator.getDimensions();
    this.addSource({
      id: SIMULATOR_SOURCE_ID,
      name: "Test Pattern Simulator",
      kind: "simulator",
      connected: true,
      active: true,
      transport: "local",
      width: dims.width,
      height: dims.height,
      fps: dims.fps,
      connectedAt: Date.now(),
    });
    this.selectSource(SIMULATOR_SOURCE_ID);
    return this.getStateSnapshot();
  }

  async stopSimulator(): Promise<StudioStateSnapshot> {
    await this.simulator.stop();
    this.removeSource(SIMULATOR_SOURCE_ID);
    return this.getStateSnapshot();
  }

  // Legacy DroidCam controls
  async connectDroidCam(req: DroidCamConnectRequest): Promise<StudioStateSnapshot> {
    const info = await this.droidcam.connect(req);
    this.addSource({
      id: info.sourceId,
      name: info.name,
      kind: "droidcam-legacy",
      connected: true,
      active: true,
      ip: info.host,
      transport: "wifi-http",
      width: info.width,
      height: info.height,
      fps: 30,
      connectedAt: Date.now(),
    });
    this.selectSource(info.sourceId);
    return this.getStateSnapshot();
  }

  disconnectDroidCam(sourceId: string): StudioStateSnapshot {
    this.droidcam.disconnect(sourceId);
    this.removeSource(sourceId);
    return this.getStateSnapshot();
  }

  // Virtual Cam / Mic / Recording / Snapshots / Presets / ADB
  async startVirtualCam(opts?: {
    devicePath?: string;
    pixelFormat?: "yuyv422" | "yuv420p";
  }): Promise<VirtualCamStatus> {
    this.userDisabledVirtualCam = false;
    const inputCodec = this.activeCodec === "h264" ? "h264" : "mjpeg";
    const status = await this.v4l2.start({
      devicePath: opts?.devicePath,
      pixelFormat: opts?.pixelFormat,
      controls: this.controls,
      inputCodec,
    });
    this.v4l2InputCodec = inputCodec;
    this.v4l2SwitchingCodec = false;
    this.requestActiveCameraKeyframe();
    this.broadcastState();
    return status;
  }

  async stopVirtualCam(): Promise<VirtualCamStatus> {
    this.userDisabledVirtualCam = true;
    this.v4l2InputCodec = "mjpeg";
    this.v4l2SwitchingCodec = false;
    const status = await this.v4l2.stop();
    this.broadcastState();
    return status;
  }

  async refreshVirtualCam(): Promise<VirtualCamStatus> {
    const status = await this.v4l2.detect();
    this.broadcastState();
    return status;
  }

  async startVirtualMic(): Promise<VirtualMicStatus> {
    const status = await this.mic.start({ sampleRate: 48000, channels: 1 });
    this.broadcastState();
    return status;
  }

  async stopVirtualMic(): Promise<VirtualMicStatus> {
    const status = await this.mic.stop();
    this.broadcastState();
    return status;
  }

  async startRecording(opts?: { format?: "mp4" | "webm" }): Promise<RecordingStatus> {
    const activeSource = this.activeSourceId ? this.sources.get(this.activeSourceId) : undefined;
    const effectiveFps =
      this.telemetry.fps > 0
        ? this.telemetry.fps
        : activeSource && activeSource.fps > 0
          ? activeSource.fps
          : this.controls.fps;
    const startOpts: {
      format: "mp4" | "webm";
      fps: number;
      inputCodec: "mjpeg" | "h264";
    } = {
      format: opts?.format ?? "mp4",
      fps: Math.max(1, Math.min(120, Math.round(effectiveFps))),
      inputCodec: this.activeCodec === "h264" ? "h264" : "mjpeg",
    };
    const status = await this.recorder.startRecording(startOpts);
    this.broadcastState();
    return status;
  }

  async stopRecording(): Promise<RecordingStatus> {
    const status = await this.recorder.stopRecording();
    this.broadcastState();
    return status;
  }

  async takeSnapshot(): Promise<SnapshotInfo> {
    if (!this.lastFrameJpeg || this.lastFrameJpeg.byteLength === 0) {
      throw new Error("No video frame available yet to capture a snapshot");
    }
    const info = await this.recorder.saveSnapshot(
      this.lastFrameJpeg,
      this.lastFrameWidth || 1280,
      this.lastFrameHeight || 720,
    );
    this.broadcastState();
    return info;
  }

  async savePreset(input: {
    name: string;
    description?: string;
    controls: CameraControls;
  }): Promise<CameraPreset> {
    const preset = await this.presets.save(input);
    this.broadcastState();
    return preset;
  }

  async deletePreset(id: string): Promise<boolean> {
    const ok = await this.presets.remove(id);
    this.broadcastState();
    return ok;
  }

  async refreshAdb(): Promise<AdbDeviceInfo[]> {
    const devices = await this.adb.refresh();
    this.broadcastState();
    return devices;
  }

  async openUsbOnPhone(serial?: string): Promise<{ ok: boolean; serial: string; url: string }> {
    const devices = await this.adb.refresh();
    const target = serial
      ? devices.find((d) => d.serial === serial && d.state === "device")
      : devices.find((d) => d.state === "device");
    if (!target) {
      throw new Error("No authorized Android USB device found. Enable USB debugging and accept the prompt.");
    }
    const url = this.connectionInfo.usbUrl;
    const res = await this.adb.openUrlOnDevice(target.serial, url);
    if (!res.ok) {
      throw new Error(res.error ?? "Failed to open camera page on phone");
    }
    this.broadcastState();
    return { ok: true, serial: target.serial, url };
  }

  // WebSocket lifecycle handlers
  onWsOpen(_ws: ServerWebSocket<WsClientData>): void {
    // Wait for hello handshake
  }

  onWsMessage(ws: ServerWebSocket<WsClientData>, message: string | Buffer | Uint8Array): void {
    if (typeof message === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(message);
      } catch {
        this.sendJson(ws, { type: "error", message: "Invalid JSON message" });
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.sendJson(ws, { type: "error", message: "Invalid JSON message object" });
        ws.close(1008, "Invalid message");
        return;
      }
      try {
        this.handleWsJson(ws, parsed as WsMessage);
      } catch {
        this.sendJson(ws, { type: "error", message: "Malformed WebSocket message" });
        ws.close(1008, "Malformed message");
      }
      return;
    }

    // Binary video/audio frame from camera client
    if (!ws.data.authenticated || ws.data.role !== "camera" || !ws.data.sourceId) return;
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
    const decoded = decodeBinaryFrame(bytes);
    if (!decoded) return;

    if (decoded.type === BinaryFrameType.VideoJpeg) {
      this.handleIncomingVideoFrame(
        ws.data.sourceId,
        decoded.payload,
        decoded.metaA,
        decoded.metaB,
        decoded.timestampMs,
        "jpeg",
        bytes,
      );
    } else if (decoded.type === BinaryFrameType.VideoH264) {
      this.handleIncomingVideoFrame(
        ws.data.sourceId,
        decoded.payload,
        decoded.metaA,
        decoded.metaB,
        decoded.timestampMs,
        "h264",
        bytes,
      );
    } else if (decoded.type === BinaryFrameType.AudioPcm16) {
      const sampleRate = decoded.metaA > 0 ? decoded.metaA * 100 : 48000;
      const channels = decoded.metaB > 0 ? decoded.metaB : 1;
      this.handleIncomingAudioFrame(ws.data.sourceId, decoded.payload, sampleRate, channels);
    }
  }

  private isLoopbackAddress(ip: string): boolean {
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  }

  private getSanitizedCameraState(): StudioStateSnapshot {
    const snap = this.getStateSnapshot();
    return {
      ...snap,
      connection: {
        ...snap.connection,
        pairingPin: "",
      },
    };
  }

  private handleWsJson(ws: ServerWebSocket<WsClientData>, msg: WsMessage): void {
    switch (msg.type) {
      case "hello": {
        if (ws.data.role !== null) {
          this.sendJson(ws, { type: "error", message: "Already authenticated on this connection" });
          return;
        }

        if (msg.role === "studio") {
          if (!this.isLoopbackAddress(ws.data.ip)) {
            this.sendJson(ws, {
              type: "error",
              message: "Studio control connections are restricted to localhost",
            });
            ws.close(1008, "Studio forbidden");
            return;
          }
          ws.data.role = "studio";
          ws.data.authenticated = true;
          this.studioClients.add(ws);
          this.sendJson(ws, {
            type: "welcome",
            clientId: ws.data.id,
            state: this.getStateSnapshot(),
          });
          if (this.activeCodec === "h264" && this.lastH264Keyframe) {
            try {
              ws.send(
                encodeBinaryFrame(
                  BinaryFrameType.VideoH264,
                  Date.now(),
                  this.lastFrameWidth,
                  this.lastFrameHeight,
                  this.lastH264Keyframe,
                ),
              );
            } catch {
              // ignore
            }
          }
          if (this.activeCodec === "h264") {
            // Ask the camera for a fresh IDR immediately instead of waiting for
            // the next periodic keyframe interval.
            this.requestActiveCameraKeyframe();
          }
          return;
        }

        if (msg.role === "camera") {
          const pin = typeof msg.pin === "string" ? msg.pin : "";
          if (this.pinRequired && pin !== this.pairingPin) {
            this.sendJson(ws, {
              type: "error",
              message: "Invalid or missing pairing PIN",
            });
            ws.close(1008, "Invalid PIN");
            return;
          }
          const sourceId = `cam-${randomBytes(4).toString("hex")}`;
          ws.data.role = "camera";
          ws.data.sourceId = sourceId;
          ws.data.authenticated = true;
          this.cameraSockets.set(sourceId, ws);

          const isLocalhost = this.isLoopbackAddress(ws.data.ip);
          const transport: CameraSourceInfo["transport"] = isLocalhost
            ? "usb-adb"
            : ws.data.isHttps
              ? "wifi-https"
              : "wifi-http";
          const allowedKinds: ReadonlySet<string> = new Set([
            "mobile-web",
            "android-native",
            "droidcam-legacy",
            "simulator",
          ]);
          const kind: SourceKind =
            typeof msg.kind === "string" && allowedKinds.has(msg.kind)
              ? (msg.kind as SourceKind)
              : "mobile-web";
          const rawName = typeof msg.name === "string" ? msg.name.trim().slice(0, 80) : "";

          this.addSource({
            id: sourceId,
            name: rawName || (isLocalhost ? "USB Phone Camera" : "Phone Camera"),
            kind,
            connected: true,
            active: this.activeSourceId === null,
            ip: ws.data.ip,
            transport,
            width: 0,
            height: 0,
            fps: 0,
            capabilities: msg.capabilities,
            connectedAt: Date.now(),
          });

          this.sendJson(ws, {
            type: "welcome",
            clientId: sourceId,
            state: this.getSanitizedCameraState(),
          });
          this.sendJson(ws, {
            type: "controls:update",
            patch: this.controls,
          });
        }
        return;
      }

      case "controls:update": {
        if (!ws.data.authenticated || ws.data.role !== "studio") {
          this.sendJson(ws, { type: "error", message: "Studio role required" });
          return;
        }
        if (!msg.patch || typeof msg.patch !== "object" || Array.isArray(msg.patch)) return;
        void this.updateControls(msg.patch);
        return;
      }

      case "source:select": {
        if (!ws.data.authenticated || ws.data.role !== "studio") {
          this.sendJson(ws, { type: "error", message: "Studio role required" });
          return;
        }
        const sourceId = typeof msg.sourceId === "string" ? msg.sourceId : null;
        this.selectSource(sourceId);
        return;
      }

      case "capabilities": {
        if (ws.data.authenticated && ws.data.role === "camera" && ws.data.sourceId) {
          const src = this.sources.get(ws.data.sourceId);
          if (src && msg.capabilities && typeof msg.capabilities === "object") {
            src.capabilities = msg.capabilities;
            this.broadcastState();
          }
        }
        return;
      }

      case "ping": {
        this.sendJson(ws, { type: "pong", ts: typeof msg.ts === "number" ? msg.ts : Date.now() });
        return;
      }

      default:
        return;
    }
  }

  onWsClose(ws: ServerWebSocket<WsClientData>): void {
    if (ws.data.role === "studio") {
      this.studioClients.delete(ws);
    } else if (ws.data.role === "camera" && ws.data.sourceId) {
      this.removeSource(ws.data.sourceId);
    }
  }
}
