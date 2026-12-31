import { existsSync } from "node:fs";
import {
  DEFAULT_CAMERA_CONTROLS,
  RESOLUTION_MAP,
  type CameraControls,
  type VirtualCamStatus,
  type V4l2DeviceInfo,
} from "@lenslink/shared";

export type PixelFormat = "yuyv422" | "yuv420p";
export type InputCodec = "mjpeg" | "h264";

export const V4L2_SETUP_COMMAND =
  'sudo modprobe v4l2loopback devices=1 video_nr=10 card_label="slopCam" exclusive_caps=1';

export const V4L2_LOOPBACK_SYSFS_PATH = "/sys/module/v4l2loopback";

export const LOW_LIGHT_BOOST_LIFT = 0.12;

const MAX_STDIN_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_STOP_TIMEOUT_MS = 1500;
const LOOPBACK_NAME_PATTERN = /v4l2loopback|slopcam|lenslink|droidcam|dummy video device/i;

export interface VideoStdin {
  write(chunk: Uint8Array): number | boolean | Promise<number | boolean> | void;
  flush?: () => number | Promise<number> | void;
  end?: () => number | Promise<number> | void;
  writableNeedDrain?: boolean;
  writableLength?: number;
  writableEnded?: boolean;
  destroyed?: boolean;
}

export interface VideoProcess {
  stdin: VideoStdin | null;
  exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
  stderr?: ReadableStream<Uint8Array> | null;
}

export type VideoProcessSpawner = (command: string, args: string[]) => VideoProcess;

export interface V4l2VirtualCamOptions {
  spawn?: VideoProcessSpawner;
  listDevices?: () => Promise<string>;
  pathExists?: (path: string) => boolean | Promise<boolean>;
  stopTimeoutMs?: number;
}

export interface VideoDimensions {
  width: number;
  height: number;
}

export interface StartVirtualCamOptions {
  devicePath?: string;
  pixelFormat?: PixelFormat;
  controls?: CameraControls;
  inputCodec?: InputCodec;
  sourceWidth?: number;
  sourceHeight?: number;
}

interface Pipeline {
  proc: VideoProcess;
  devicePath: string;
  controls: CameraControls;
  width: number;
  height: number;
  fps: number;
  pixelFormat: PixelFormat;
  inputCodec: InputCodec;
  filterGraph: string | null;
  stopping: boolean;
  backpressured: boolean;
  writeError: string | null;
  done: Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultSpawner(command: string, args: string[]): VideoProcess {
  const proc = Bun.spawn([command, ...args], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  return {
    stdin: (proc.stdin ?? null) as unknown as VideoStdin | null,
    exited: proc.exited,
    kill: (signal) => proc.kill(signal as NodeJS.Signals | number | undefined),
    stderr: proc.stderr ?? null,
  };
}

async function defaultListDevices(): Promise<string> {
  const proc = Bun.spawn(["v4l2-ctl", "--list-devices"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `v4l2-ctl exited with code ${exitCode}`);
  }
  return stdout;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function normalizeSourceDimensions(
  width: number | undefined,
  height: number | undefined,
): VideoDimensions | null {
  if (typeof width !== "number" || typeof height !== "number") return null;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const normalizedWidth = Math.round(width);
  const normalizedHeight = Math.round(height);
  if (normalizedWidth <= 0 || normalizedHeight <= 0) return null;
  return { width: normalizedWidth, height: normalizedHeight };
}

function normalizeControls(controls: CameraControls) {
  const rawBrightness = Number.isFinite(controls.brightness) ? controls.brightness : 0;
  const rawContrast = Number.isFinite(controls.contrast) ? controls.contrast : 1;
  const rawSaturation = Number.isFinite(controls.saturation) ? controls.saturation : 1;
  const rawSharpness = Number.isFinite(controls.sharpness) ? controls.sharpness : 0;
  const lift = controls.lowLightBoost ? LOW_LIGHT_BOOST_LIFT : 0;
  return {
    brightness: clamp(rawBrightness + lift, -1, 1),
    contrast: clamp(rawContrast, 0.5, 2),
    saturation: clamp(rawSaturation, 0, 2),
    sharpness: clamp(rawSharpness, 0, 2),
  };
}

function hasActiveRotation(controls: CameraControls): boolean {
  return controls.rotation === 90 || controls.rotation === 180 || controls.rotation === 270;
}

export function buildVideoFilterGraph(
  controls: CameraControls,
  width: number,
  height: number,
): string {
  const filters: string[] = [];

  if (controls.mirrorX) filters.push("hflip");
  if (controls.flipY) filters.push("vflip");

  switch (controls.rotation) {
    case 90:
      filters.push("transpose=1");
      break;
    case 180:
      filters.push("hflip", "vflip");
      break;
    case 270:
      filters.push("transpose=2");
      break;
    default:
      break;
  }

  const { brightness, contrast, saturation, sharpness } = normalizeControls(controls);
  if (brightness !== 0 || contrast !== 1 || saturation !== 1) {
    filters.push(
      `eq=brightness=${formatNumber(brightness)}:contrast=${formatNumber(contrast)}:saturation=${formatNumber(saturation)}`,
    );
  }

  if (sharpness > 0) {
    filters.push(`unsharp=5:5:${formatNumber(sharpness)}:5:5:0`);
  }

  const targetWidth = Math.max(1, Math.round(Number.isFinite(width) ? width : 1920));
  const targetHeight = Math.max(1, Math.round(Number.isFinite(height) ? height : 1080));
  filters.push(
    `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:flags=fast_bilinear`,
    `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2`,
  );

  return filters.join(",");
}

export function buildOptionalVideoFilterGraph(
  controls: CameraControls,
  width: number,
  height: number,
  sourceDims?: Partial<VideoDimensions> | null,
): string | null {
  const targetWidth = Math.max(1, Math.round(Number.isFinite(width) ? width : 1920));
  const targetHeight = Math.max(1, Math.round(Number.isFinite(height) ? height : 1080));
  const source = normalizeSourceDimensions(sourceDims?.width, sourceDims?.height);
  const { brightness, contrast, saturation, sharpness } = normalizeControls(controls);
  const needsFilter =
    controls.mirrorX ||
    controls.flipY ||
    hasActiveRotation(controls) ||
    brightness !== 0 ||
    contrast !== 1 ||
    saturation !== 1 ||
    sharpness > 0 ||
    source === null ||
    source.width !== targetWidth ||
    source.height !== targetHeight;

  if (!needsFilter) return null;
  return buildVideoFilterGraph(controls, width, height);
}

export function parseV4l2Devices(listOutput: string): V4l2DeviceInfo[] {
  const devices: V4l2DeviceInfo[] = [];
  const seenPaths = new Set<string>();
  let current: { label: string; driver: string; isLoopback: boolean } | null = null;

  for (const rawLine of listOutput.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      current = null;
      continue;
    }

    const deviceMatch = trimmed.match(/^(\/dev\/video\d+)(?:\s|$)/);
    if (deviceMatch) {
      const path = deviceMatch[1];
      if (!current || seenPaths.has(path)) continue;
      seenPaths.add(path);
      devices.push({
        path,
        label: current.label,
        driver: current.driver,
        isLoopback: current.isLoopback,
        busy: false,
      });
      continue;
    }

    if (!/^\s/.test(rawLine)) {
      const header = trimmed;
      const withDriver = header.match(/^(.*)\s+\(([^()]*)\):\s*$/);
      let label: string;
      let driver: string;
      if (withDriver) {
        label = withDriver[1].trim();
        driver = withDriver[2].trim();
      } else {
        label = header.replace(/:\s*$/, "").trim();
        driver = "unknown";
      }
      current = {
        label,
        driver,
        isLoopback: LOOPBACK_NAME_PATTERN.test(`${label} ${driver}`),
      };
    }
  }

  return devices;
}

function waitForDone(done: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    done.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

function buildFfmpegArgs(
  controls: CameraControls,
  filterGraph: string | null,
  pixelFormat: PixelFormat,
  devicePath: string,
  inputCodec: InputCodec = "mjpeg",
): string[] {
  const inputArgs =
    inputCodec === "h264"
      ? [
          "-probesize",
          "32768",
          "-analyzeduration",
          "0",
          "-f",
          "h264",
          "-i",
          "pipe:0",
          "-fps_mode",
          "passthrough",
        ]
      : [
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "-r",
          String(controls.fps),
          "-i",
          "pipe:0",
        ];

  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "0",
    ...inputArgs,
    ...(filterGraph ? ["-vf", filterGraph] : []),
    "-pix_fmt",
    pixelFormat,
    "-f",
    "v4l2",
    devicePath,
  ];
}

export class V4l2VirtualCam {
  readonly setupCommand = V4L2_SETUP_COMMAND;

  private readonly spawnProcess: VideoProcessSpawner;
  private readonly listDevicesFn: () => Promise<string>;
  private readonly pathExistsFn: (path: string) => boolean | Promise<boolean>;
  private readonly stopTimeoutMs: number;

  private pipeline: Pipeline | null = null;
  private currentControls: CameraControls = { ...DEFAULT_CAMERA_CONTROLS };
  private pixelFormat: PixelFormat = "yuv420p";
  private inputCodec: InputCodec = "mjpeg";
  private sourceDimensions: VideoDimensions | null = null;
  private loopbackLoaded = false;
  private devices: V4l2DeviceInfo[] = [];
  private lastError: string | null = null;
  private operationQueue: Promise<unknown> = Promise.resolve();

  constructor(options: V4l2VirtualCamOptions | VideoProcessSpawner = {}) {
    const opts: V4l2VirtualCamOptions = typeof options === "function" ? { spawn: options } : options;
    this.spawnProcess = opts.spawn ?? defaultSpawner;
    this.listDevicesFn = opts.listDevices ?? defaultListDevices;
    this.pathExistsFn = opts.pathExists ?? ((path) => existsSync(path));
    this.stopTimeoutMs = opts.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  }

  async detect(): Promise<VirtualCamStatus> {
    let loopbackLoaded = false;
    try {
      loopbackLoaded = Boolean(await this.pathExistsFn(V4L2_LOOPBACK_SYSFS_PATH));
    } catch {
      loopbackLoaded = false;
    }

    let devices: V4l2DeviceInfo[] = [];
    let listError: string | null = null;
    try {
      const output = await this.listDevicesFn();
      devices = parseV4l2Devices(output);
    } catch (error) {
      listError = errorMessage(error);
    }

    this.loopbackLoaded = loopbackLoaded;
    this.devices = devices;

    const hasLoopback = devices.some((device) => device.isLoopback);
    if (!loopbackLoaded && !hasLoopback) {
      this.lastError = `v4l2loopback kernel module is not loaded. Run: ${this.setupCommand}`;
    } else if (!hasLoopback) {
      const reason = listError ? `Failed to list V4L2 devices: ${listError}` : "No v4l2loopback device found";
      this.lastError = `${reason}. Run: ${this.setupCommand}`;
    } else {
      this.lastError = null;
    }

    return this.getStatus();
  }

  getStatus(): VirtualCamStatus {
    const pipeline = this.pipeline;
    const dims = RESOLUTION_MAP[this.currentControls.resolution] ?? RESOLUTION_MAP["1080p"];
    const width = pipeline ? pipeline.width : dims.width;
    const height = pipeline ? pipeline.height : dims.height;
    const fps = pipeline ? pipeline.fps : this.currentControls.fps;
    const pixelFormat = pipeline ? pipeline.pixelFormat : this.pixelFormat;

    return {
      active: pipeline !== null,
      devicePath: pipeline ? pipeline.devicePath : null,
      width,
      height,
      fps,
      pixelFormat,
      loopbackLoaded: this.loopbackLoaded,
      devices: this.devices.map((device) => ({ ...device })),
      lastError: this.lastError,
      setupCommand: this.setupCommand,
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(operation, operation);
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  start(opts: StartVirtualCamOptions = {}): Promise<VirtualCamStatus> {
    return this.enqueue(() => this.startLocked(opts));
  }

  private async startLocked(opts: StartVirtualCamOptions): Promise<VirtualCamStatus> {
    try {
      if (this.pipeline) {
        await this.stopLocked();
      }

      const controls: CameraControls = {
        ...DEFAULT_CAMERA_CONTROLS,
        ...(opts.controls ?? {}),
      };
      const pixelFormat: PixelFormat = opts.pixelFormat ?? this.pixelFormat ?? "yuv420p";
      const inputCodec: InputCodec = opts.inputCodec ?? this.inputCodec ?? "mjpeg";
      const sourceDimensions =
        opts.sourceWidth !== undefined || opts.sourceHeight !== undefined
          ? normalizeSourceDimensions(opts.sourceWidth, opts.sourceHeight)
          : this.sourceDimensions;
      const dims = RESOLUTION_MAP[controls.resolution] ?? RESOLUTION_MAP["1080p"];

      const status = await this.detect();
      const loopbackDevices = status.devices.filter((device) => device.isLoopback);
      let devicePath: string | null = null;

      if (opts.devicePath) {
        const listed = status.devices.find((device) => device.path === opts.devicePath);
        const isAllowedLoopback = status.devices.some(
          (device) => device.isLoopback && device.path === opts.devicePath,
        );
        if (!isAllowedLoopback) {
          if (listed) {
            throw new Error(
              `${opts.devicePath} is not a v4l2loopback device (${listed.label}). Run: ${this.setupCommand}`,
            );
          }
          throw new Error(
            `${opts.devicePath} is not a detected v4l2loopback device. Run: ${this.setupCommand}`,
          );
        }
        devicePath = opts.devicePath;
      } else {
        const preferred =
          loopbackDevices.find((device) => /slopcam|lenslink/i.test(device.label)) ??
          loopbackDevices.find((device) => /slopcam|lenslink/i.test(device.driver)) ??
          loopbackDevices[0];
        if (!preferred) {
          throw new Error(this.missingLoopbackMessage());
        }
        devicePath = preferred.path;
      }

      const filterGraph = buildOptionalVideoFilterGraph(
        controls,
        dims.width,
        dims.height,
        sourceDimensions,
      );
      const args = buildFfmpegArgs(controls, filterGraph, pixelFormat, devicePath, inputCodec);

      let proc: VideoProcess;
      try {
        proc = this.spawnProcess("ffmpeg", args);
      } catch (error) {
        throw new Error(`Failed to start ffmpeg: ${errorMessage(error)}`);
      }

      const handle: Pipeline = {
        proc,
        devicePath,
        controls,
        width: dims.width,
        height: dims.height,
        fps: controls.fps,
        pixelFormat,
        inputCodec,
        filterGraph,
        stopping: false,
        backpressured: false,
        writeError: null,
        done: Promise.resolve(),
      };

      this.pipeline = handle;
      this.currentControls = controls;
      this.pixelFormat = pixelFormat;
      this.inputCodec = inputCodec;
      this.sourceDimensions = sourceDimensions;
      this.lastError = null;

      const stderrPromise = proc.stderr
        ? new Response(proc.stderr).text().catch(() => "")
        : Promise.resolve("");
      handle.done = this.watchPipeline(handle, stderrPromise);

      return this.getStatus();
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.lastError = err.message;
      throw err;
    }
  }

  private missingLoopbackMessage(): string {
    return this.loopbackLoaded
      ? `No v4l2loopback device found. Run: ${this.setupCommand}`
      : `v4l2loopback kernel module is not loaded. Run: ${this.setupCommand}`;
  }

  private watchPipeline(handle: Pipeline, stderrPromise: Promise<string>): Promise<void> {
    return (async () => {
      let exitCode: number | null = null;
      let exitError: string | null = null;
      try {
        exitCode = await handle.proc.exited;
      } catch (error) {
        exitError = errorMessage(error);
      }
      const stderrText = await stderrPromise;
      if (this.pipeline !== handle) return;
      this.pipeline = null;
      if (handle.stopping) return;
      if (exitError || exitCode !== 0) {
        this.lastError =
          stderrText.trim() ||
          handle.writeError ||
          exitError ||
          `ffmpeg exited with code ${exitCode}`;
      }
    })();
  }

  writeFrame(jpeg: Uint8Array): boolean {
    const handle = this.pipeline;
    if (!handle) return false;
    if (!(jpeg instanceof Uint8Array) || jpeg.byteLength === 0) return false;

    const stdin = handle.proc.stdin;
    if (!stdin) return false;
    if (handle.backpressured) return false;
    if (
      stdin.writableNeedDrain === true ||
      stdin.writableEnded === true ||
      stdin.destroyed === true
    ) {
      return false;
    }
    if (typeof stdin.writableLength === "number" && stdin.writableLength > MAX_STDIN_BUFFER_BYTES) {
      return false;
    }

    try {
      const written = stdin.write(jpeg);
      if (written instanceof Promise) {
        handle.backpressured = true;
        void written.then(
          () => {
            handle.backpressured = false;
          },
          (error) => {
            handle.backpressured = false;
            handle.writeError = errorMessage(error);
          },
        );
        return false;
      }
      if (written === false) return false;
      if (typeof written === "number" && written <= 0) return false;
      return true;
    } catch (error) {
      handle.writeError = errorMessage(error);
      return false;
    }
  }

  setInputCodec(codec: InputCodec): Promise<void> {
    return this.enqueue(async () => {
      if (this.inputCodec === codec && (!this.pipeline || this.pipeline.inputCodec === codec)) {
        return;
      }
      this.inputCodec = codec;
      if (!this.pipeline || this.pipeline.stopping) return;
      await this.startLocked({
        devicePath: this.pipeline.devicePath,
        pixelFormat: this.pipeline.pixelFormat,
        controls: this.pipeline.controls,
        inputCodec: codec,
      });
    });
  }

  setSourceDimensions(width: number, height: number): Promise<void> {
    return this.enqueue(async () => {
      const next = normalizeSourceDimensions(width, height);
      const current = this.sourceDimensions;
      if (next?.width === current?.width && next?.height === current?.height) {
        return;
      }
      this.sourceDimensions = next;

      const previous = this.pipeline;
      if (!previous || previous.stopping) return;

      const nextGraph = buildOptionalVideoFilterGraph(
        previous.controls,
        previous.width,
        previous.height,
        next,
      );
      if (nextGraph === previous.filterGraph) return;

      await this.startLocked({
        devicePath: previous.devicePath,
        pixelFormat: previous.pixelFormat,
        controls: previous.controls,
        inputCodec: previous.inputCodec,
        sourceWidth: next?.width,
        sourceHeight: next?.height,
      });
    });
  }

  updateControls(controls: CameraControls): Promise<void> {
    return this.enqueue(() => this.updateControlsLocked(controls));
  }

  private async updateControlsLocked(controls: CameraControls): Promise<void> {
    const base = this.pipeline ? this.pipeline.controls : this.currentControls;
    const next: CameraControls = { ...base, ...controls };
    const previous = this.pipeline;
    const dims = RESOLUTION_MAP[next.resolution] ?? RESOLUTION_MAP["1080p"];
    const nextGraph = buildOptionalVideoFilterGraph(
      next,
      dims.width,
      dims.height,
      this.sourceDimensions,
    );
    this.currentControls = next;

    if (!previous) return;

    const changed =
      nextGraph !== previous.filterGraph ||
      dims.width !== previous.width ||
      dims.height !== previous.height ||
      next.fps !== previous.fps;
    if (!changed) return;

    await this.startLocked({
      devicePath: previous.devicePath,
      pixelFormat: previous.pixelFormat,
      controls: next,
      inputCodec: previous.inputCodec,
    });
  }

  stop(): Promise<VirtualCamStatus> {
    return this.enqueue(() => this.stopLocked());
  }

  private async stopLocked(): Promise<VirtualCamStatus> {
    const handle = this.pipeline;
    if (!handle) {
      return this.getStatus();
    }

    handle.stopping = true;
    handle.backpressured = false;
    this.pipeline = null;

    const stdin = handle.proc.stdin;
    if (stdin?.end) {
      try {
        const result = stdin.end();
        if (result instanceof Promise) {
          void result.catch(() => {});
        }
      } catch {
        // The process may already have closed stdin.
      }
    }

    try {
      handle.proc.kill();
    } catch {
      // The process may already have exited.
    }

    const exited = await waitForDone(handle.done, this.stopTimeoutMs);
    if (!exited) {
      try {
        handle.proc.kill("SIGKILL");
      } catch {
        // The process may already have exited.
      }
      await waitForDone(handle.done, this.stopTimeoutMs);
    }

    this.lastError = null;
    return this.getStatus();
  }
}
