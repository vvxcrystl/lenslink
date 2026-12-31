import type { Subprocess } from "bun";

export interface CameraSimulatorCallbacks {
  onFrame: (jpeg: Uint8Array, width: number, height: number) => void;
  onAudio?: (pcm: Uint8Array, sampleRate: number, channels: number) => void;
}

export interface CameraSimulatorStartOptions {
  width?: number;
  height?: number;
  fps?: number;
}

export interface CameraSimulatorDimensions {
  width: number;
  height: number;
  fps: number;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;
const DEFAULT_FPS = 30;
const MAX_WIDTH = 3840;
const MAX_HEIGHT = 2160;

function evenDimension(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(max, Math.max(2, Math.floor(value / 2) * 2));
}

function normalizeFps(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(60, Math.max(1, Math.round(value)));
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b.slice();
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function indexOfMarker(
  buf: Uint8Array,
  b0: number,
  b1: number,
  from: number,
): number {
  const limit = buf.byteLength - 1;
  for (let i = Math.max(0, from); i < limit; i++) {
    if (buf[i] === b0 && buf[i + 1] === b1) return i;
  }
  return -1;
}

/**
 * Generates a live MJPEG test pattern via ffmpeg so the studio, virtual camera
 * and recorder can be exercised end-to-end without a physical phone.
 */
export class CameraSimulator {
  private readonly onFrame: CameraSimulatorCallbacks["onFrame"];
  /** Reserved for callers that expect audio alongside the video test pattern. */
  private readonly onAudio?: CameraSimulatorCallbacks["onAudio"];

  private proc: Subprocess | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pumpPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private running = false;
  private dimensions: CameraSimulatorDimensions = {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    fps: DEFAULT_FPS,
  };

  constructor(callbacks: CameraSimulatorCallbacks) {
    this.onFrame = callbacks.onFrame;
    this.onAudio = callbacks.onAudio;
  }

  isRunning(): boolean {
    return this.running;
  }

  getDimensions(): CameraSimulatorDimensions {
    return { ...this.dimensions };
  }

  async start(opts?: CameraSimulatorStartOptions): Promise<void> {
    if (this.running) return;

    const width = evenDimension(opts?.width, DEFAULT_WIDTH, MAX_WIDTH);
    const height = evenDimension(opts?.height, DEFAULT_HEIGHT, MAX_HEIGHT);
    const fps = normalizeFps(opts?.fps, DEFAULT_FPS);
    this.dimensions = { width, height, fps };

    const args = [
      "-re",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=size=${width}x${height}:rate=${fps}`,
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-q:v",
      "5",
      "pipe:1",
    ];

    let proc: Subprocess;
    try {
      proc = Bun.spawn(["ffmpeg", ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch (err) {
      this.running = false;
      throw new Error(
        `Failed to launch ffmpeg for the test pattern simulator: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const stdout = proc.stdout as ReadableStream<Uint8Array> | undefined;
    if (!stdout) {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      this.running = false;
      throw new Error("ffmpeg test pattern simulator produced no stdout pipe");
    }

    const reader = stdout.getReader();
    this.proc = proc;
    this.reader = reader;
    this.running = true;
    this.pumpPromise = this.pump(proc, reader, width, height);
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;

    const proc = this.proc;
    if (!proc) {
      this.running = false;
      return;
    }
    const reader = this.reader;
    const pump = this.pumpPromise;

    const finish = (async () => {
      try {
        proc.kill();
      } catch {
        // Process may already have exited.
      }
      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // Reader may already be released.
        }
      }
      try {
        await proc.exited;
      } catch {
        // ignore
      }
      if (pump) {
        try {
          await pump;
        } catch {
          // ignore
        }
      }
      if (this.proc === proc) {
        this.proc = null;
        this.reader = null;
        this.pumpPromise = null;
        this.running = false;
      }
    })();

    this.stopPromise = finish;
    try {
      await finish;
    } finally {
      if (this.stopPromise === finish) this.stopPromise = null;
    }
  }

  private async pump(
    proc: Subprocess,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    width: number,
    height: number,
  ): Promise<void> {
    let buffer: Uint8Array = new Uint8Array(0);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        buffer = concatBytes(buffer, value);
        buffer = this.emitCompleteFrames(buffer, width, height);
      }
    } catch {
      // Stream was cancelled by stop() or ffmpeg closed the pipe.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      if (this.proc === proc) {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        this.proc = null;
        this.reader = null;
        this.pumpPromise = null;
        this.running = false;
      }
    }
  }

  private emitCompleteFrames(
    buffer: Uint8Array,
    width: number,
    height: number,
  ): Uint8Array {
    let cursor = 0;

    while (cursor < buffer.byteLength) {
      const soi = indexOfMarker(buffer, 0xff, 0xd8, cursor);
      if (soi === -1) {
        // Keep a trailing 0xFF in case the next chunk starts with 0xD8.
        const keepFrom =
          buffer.byteLength > 0 && buffer[buffer.byteLength - 1] === 0xff
            ? buffer.byteLength - 1
            : buffer.byteLength;
        return buffer.slice(keepFrom);
      }

      const eoi = indexOfMarker(buffer, 0xff, 0xd9, soi + 2);
      if (eoi === -1) {
        return buffer.slice(soi);
      }

      const nextSoi = indexOfMarker(buffer, 0xff, 0xd8, soi + 2);
      if (nextSoi !== -1 && nextSoi < eoi) {
        // Incomplete/corrupt frame before a fresh SOI: restart from the new one.
        cursor = nextSoi;
        continue;
      }

      const frame = buffer.slice(soi, eoi + 2);
      cursor = eoi + 2;
      this.onFrame(frame, width, height);
    }

    return new Uint8Array(0);
  }
}
