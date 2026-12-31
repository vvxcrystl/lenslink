import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type { Writable } from "node:stream";
import type { RecordingStatus, SnapshotInfo } from "@lenslink/shared";

export interface MediaRecorderServiceOptions {
  recordingsDir: string;
  snapshotsDir: string;
  maxRecentSnapshots?: number;
}

export interface StartRecordingOptions {
  format?: "mp4" | "webm";
  fps?: number;
  inputCodec?: "mjpeg" | "h264";
}

interface CloseResult {
  code: number | null;
  signal: string | null;
}

const DEFAULT_MAX_RECENT_SNAPSHOTS = 20;
const DEFAULT_FPS = 30;
const STOP_TIMEOUT_MS = 15_000;
const KILL_WAIT_MS = 2_000;

export class MediaRecorderService {
  private readonly recordingsDir: string;
  private readonly snapshotsDir: string;
  private readonly maxRecentSnapshots: number;

  private recentSnapshots: SnapshotInfo[] = [];

  private active = false;
  private proc: ChildProcess | null = null;
  private stdin: Writable | null = null;
  private filePath: string | null = null;
  private startedAt: number | null = null;
  private endedAt: number | null = null;
  private bytesWritten = 0;
  private format: "mp4" | "webm" = "mp4";
  private closePromise: Promise<CloseResult> | null = null;
  private backpressured = false;
  private drainListener: (() => void) | null = null;
  private operationQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: MediaRecorderServiceOptions) {
    this.recordingsDir = resolve(opts.recordingsDir);
    this.snapshotsDir = resolve(opts.snapshotsDir);
    const max = opts.maxRecentSnapshots ?? DEFAULT_MAX_RECENT_SNAPSHOTS;
    this.maxRecentSnapshots = Number.isFinite(max)
      ? Math.max(0, Math.floor(max))
      : DEFAULT_MAX_RECENT_SNAPSHOTS;
  }

  async saveSnapshot(jpeg: Uint8Array, width: number, height: number): Promise<SnapshotInfo> {
    mkdirSync(this.snapshotsDir, { recursive: true });
    const createdAt = Date.now();
    const rand = randomBytes(4).toString("hex");
    const filename = `snap-${createdAt}-${rand}.jpg`;
    const filePath = resolve(this.snapshotsDir, filename);
    await writeFile(filePath, jpeg);

    const info: SnapshotInfo = {
      id: filename,
      filePath,
      url: `/snapshots/${filename}`,
      width,
      height,
      createdAt,
    };

    this.recentSnapshots.unshift(info);
    if (this.recentSnapshots.length > this.maxRecentSnapshots) {
      this.recentSnapshots = this.recentSnapshots.slice(0, this.maxRecentSnapshots);
    }
    return info;
  }

  getRecentSnapshots(): SnapshotInfo[] {
    return [...this.recentSnapshots];
  }

  getSnapshotFilePath(filename: string): string | null {
    if (!filename || filename === "." || filename === "..") return null;
    if (filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return null;
    if (basename(filename) !== filename) return null;
    const fullPath = resolve(this.snapshotsDir, filename);
    if (resolve(fullPath, "..") !== this.snapshotsDir) return null;
    try {
      const stat = statSync(fullPath);
      if (!stat.isFile()) return null;
    } catch {
      return null;
    }
    return fullPath;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(operation, operation);
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  startRecording(opts: StartRecordingOptions = {}): Promise<RecordingStatus> {
    return this.enqueue(() => this.startRecordingLocked(opts));
  }

  private async startRecordingLocked(opts: StartRecordingOptions): Promise<RecordingStatus> {
    if (this.active || this.proc) {
      throw new Error("Recording is already in progress");
    }
    const format = opts.format ?? "mp4";
    if (format !== "mp4" && format !== "webm") {
      throw new Error(`Unsupported recording format: ${String(format)}`);
    }
    const fps = opts.fps ?? DEFAULT_FPS;
    if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
      throw new Error(`Invalid recording fps: ${String(fps)}`);
    }
    const inputCodec = opts.inputCodec ?? "mjpeg";
    if (inputCodec !== "mjpeg" && inputCodec !== "h264") {
      throw new Error(`Unsupported input codec: ${String(inputCodec)}`);
    }

    mkdirSync(this.recordingsDir, { recursive: true });
    const startedAt = Date.now();
    const filename = `rec-${startedAt}-${randomBytes(3).toString("hex")}.${format}`;
    const filePath = resolve(this.recordingsDir, filename);

    let args: string[];
    if (inputCodec === "h264") {
      const codecArgs =
        format === "mp4"
          ? ["-c:v", "copy", "-movflags", "+faststart"]
          : [
              "-c:v",
              "libvpx",
              "-deadline",
              "realtime",
              "-cpu-used",
              "6",
              "-b:v",
              "4M",
            ];
      args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-probesize",
        "32768",
        "-analyzeduration",
        "0",
        "-f",
        "h264",
        "-r",
        String(fps),
        "-i",
        "pipe:0",
        ...codecArgs,
        "-an",
        filePath,
      ];
    } else {
      const codecArgs =
        format === "mp4"
          ? [
              "-c:v",
              "libx264",
              "-preset",
              "veryfast",
              "-pix_fmt",
              "yuv420p",
              "-color_range",
              "tv",
              "-movflags",
              "+faststart",
            ]
          : ["-c:v", "libvpx", "-b:v", "4M", "-pix_fmt", "yuv420p"];

      args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-vcodec",
        "mjpeg",
        "-r",
        String(fps),
        "-i",
        "pipe:0",
        ...codecArgs,
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2:in_range=full:out_range=tv",
        "-r",
        String(fps),
        "-an",
        filePath,
      ];
    }

    const proc = spawn("ffmpeg", args, { stdio: ["pipe", "ignore", "pipe"] });

    const closePromise = new Promise<CloseResult>((resolveClose) => {
      proc.once("close", (code, signal) => {
        this.finalize(proc);
        resolveClose({ code, signal });
      });
    });

    // Prevent unhandled 'error' events (e.g. EPIPE) after startup.
    proc.on("error", () => {});
    proc.stderr?.resume();

    try {
      await new Promise<void>((resolveSpawn, rejectSpawn) => {
        const onSpawn = () => {
          proc.off("error", onError);
          resolveSpawn();
        };
        const onError = (err: Error) => {
          proc.off("spawn", onSpawn);
          rejectSpawn(err);
        };
        proc.once("spawn", onSpawn);
        proc.once("error", onError);
      });
    } catch (err) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      throw err;
    }

    this.proc = proc;
    this.stdin = proc.stdin;
    this.stdin?.on("error", () => {});
    this.backpressured = false;
    const stdin = this.stdin;
    if (stdin) {
      const onDrain = () => {
        if (this.stdin === stdin) this.backpressured = false;
      };
      stdin.on("drain", onDrain);
      this.drainListener = onDrain;
    }
    this.active = true;
    this.filePath = filePath;
    this.startedAt = startedAt;
    this.endedAt = null;
    this.bytesWritten = 0;
    this.format = format;
    this.closePromise = closePromise;

    return this.getRecordingStatus();
  }

  writeFrame(jpeg: Uint8Array): boolean {
    if (!this.active || !this.stdin) return false;
    if (this.backpressured) return false;
    if (this.stdin.destroyed || this.stdin.writableEnded) return false;
    try {
      const accepted = this.stdin.write(jpeg);
      this.bytesWritten += jpeg.byteLength;
      if (!accepted) this.backpressured = true;
      return true;
    } catch {
      return false;
    }
  }

  stopRecording(): Promise<RecordingStatus> {
    return this.enqueue(() => this.stopRecordingLocked());
  }

  private async stopRecordingLocked(): Promise<RecordingStatus> {
    const proc = this.proc;
    if (!proc) return this.getRecordingStatus();

    return this.finishRecording(proc, this.closePromise);
  }

  getRecordingStatus(): RecordingStatus {
    const effectiveEnd = this.active
      ? Date.now()
      : (this.endedAt ?? this.startedAt ?? Date.now());
    const durationSec =
      this.startedAt !== null ? Math.max(0, (effectiveEnd - this.startedAt) / 1000) : 0;

    return {
      active: this.active,
      filePath: this.filePath,
      startedAt: this.startedAt,
      durationSec,
      bytesWritten: this.bytesWritten,
      format: this.format,
    };
  }

  private async finishRecording(
    proc: ChildProcess,
    closePromise: Promise<CloseResult> | null,
  ): Promise<RecordingStatus> {
    const stdin = this.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      try {
        stdin.end();
      } catch {}
    }

    if (closePromise) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        closePromise.then(() => true),
        new Promise<boolean>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), STOP_TIMEOUT_MS);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);

      if (!closed) {
        try {
          proc.kill("SIGKILL");
        } catch {}
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          closePromise,
          new Promise<void>((resolveTimeout) => {
            killTimer = setTimeout(resolveTimeout, KILL_WAIT_MS);
          }),
        ]);
        if (killTimer !== undefined) clearTimeout(killTimer);
        this.finalize(proc);
      }
    } else {
      this.finalize(proc);
    }

    return this.getRecordingStatus();
  }

  private finalize(proc: ChildProcess): void {
    if (this.proc !== proc) return;
    if (this.stdin && this.drainListener) {
      this.stdin.off("drain", this.drainListener);
    }
    this.drainListener = null;
    this.backpressured = false;
    this.active = false;
    this.endedAt = Date.now();
    this.proc = null;
    this.stdin = null;
    this.closePromise = null;
    const path = this.filePath;
    if (path) {
      try {
        const stat = statSync(path);
        if (stat.isFile()) this.bytesWritten = stat.size;
      } catch {}
    }
  }
}
