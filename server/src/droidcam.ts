// Legacy DroidCam HTTP/MJPEG compatibility bridge.
//
// The DroidCam Android/iOS app exposes:
//   GET /mjpegfeed?<width>x<height>  multipart MJPEG stream
//   GET /video                       fallback MJPEG stream on older builds
//   GET /cam/1/led_toggle|af|zoomin|zoomout  camera control endpoints

import type { DroidCamConnectRequest } from "@lenslink/shared";
import { RESOLUTION_MAP } from "@lenslink/shared";

const EMPTY = new Uint8Array(0);
const JPEG_SOI_MARKER = 0xd8;
const JPEG_EOI_MARKER = 0xd9;

export const DEFAULT_MAX_MJPEG_BUFFER_BYTES = 8 * 1024 * 1024;

export type DroidCamCommand = "led_toggle" | "autofocus" | "zoom_in" | "zoom_out";

export interface DroidCamBridgeOptions {
  onFrame: (sourceId: string, jpeg: Uint8Array, width: number, height: number) => void;
  onDisconnect: (sourceId: string, reason?: string) => void;
}

export interface DroidCamConnectionInfo {
  sourceId: string;
  name: string;
  host: string;
  port: number;
  width: number;
  height: number;
}

const COMMAND_PATHS: Record<DroidCamCommand, string> = {
  led_toggle: "/cam/1/led_toggle",
  autofocus: "/cam/1/af",
  zoom_in: "/cam/1/zoomin",
  zoom_out: "/cam/1/zoomout",
};

const CONTROL_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 5000;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/** Finds a two-byte JPEG marker (0xFF <marker>) at or after `from`. */
function findMarker(buf: Uint8Array, from: number, marker: number): number {
  const lastStart = buf.byteLength - 2;
  for (let i = Math.max(0, from); i <= lastStart; i++) {
    if (buf[i] === 0xff && buf[i + 1] === marker) return i;
  }
  return -1;
}

/**
 * Incremental MJPEG/JPEG frame extractor. Accepts arbitrary chunk boundaries
 * and extracts complete JPEG images between SOI (FF D8) and EOI (FF D9). Any
 * multipart headers or trailing boundary text is treated as garbage between
 * frames. A max buffer cap prevents unbounded growth on corrupt streams.
 */
export class MjpegParser {
  readonly maxBufferBytes: number;
  private buffer: Uint8Array = EMPTY;
  private inFrame = false;
  private scanFrom = 0;

  constructor(maxBufferBytes: number = DEFAULT_MAX_MJPEG_BUFFER_BYTES) {
    if (!Number.isFinite(maxBufferBytes) || maxBufferBytes < 4) {
      throw new Error(`Invalid MJPEG max buffer size: ${maxBufferBytes}`);
    }
    this.maxBufferBytes = maxBufferBytes;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    const frames: Uint8Array[] = [];
    if (chunk.byteLength === 0) return frames;

    this.buffer = this.buffer.byteLength === 0 ? chunk : concatBytes(this.buffer, chunk);

    while (true) {
      if (!this.inFrame) {
        const soi = findMarker(this.buffer, this.scanFrom, JPEG_SOI_MARKER);
        if (soi >= 0) {
          if (soi > 0) this.buffer = this.buffer.slice(soi);
          this.inFrame = true;
          this.scanFrom = 2;
          continue;
        }
        // No SOI yet. Keep only a trailing 0xFF that may start a split SOI.
        const lastByte = this.buffer.byteLength > 0 ? this.buffer[this.buffer.byteLength - 1] : -1;
        if (lastByte === 0xff) {
          this.buffer = this.buffer.slice(this.buffer.byteLength - 1);
          this.scanFrom = 0;
        } else {
          this.buffer = EMPTY;
          this.scanFrom = 0;
        }
        break;
      }

      const eoi = findMarker(this.buffer, Math.max(2, this.scanFrom), JPEG_EOI_MARKER);
      if (eoi >= 0) {
        const frameLength = eoi + 2;
        if (frameLength > this.maxBufferBytes) {
          // Oversized frame: drop it and look for the next SOI in the remainder.
          this.inFrame = false;
          this.buffer = this.buffer.slice(frameLength);
          this.scanFrom = 0;
          continue;
        }
        frames.push(this.buffer.slice(0, frameLength));
        this.inFrame = false;
        this.buffer = this.buffer.slice(frameLength);
        this.scanFrom = 0;
        continue;
      }

      if (this.buffer.byteLength > this.maxBufferBytes) {
        // Corrupt or unterminated frame: discard buffered data and resync on
        // the next SOI seen in subsequent chunks.
        this.buffer = EMPTY;
        this.inFrame = false;
        this.scanFrom = 0;
        break;
      }

      // Resume one byte before the end so markers split across chunks match.
      this.scanFrom = Math.max(2, this.buffer.byteLength - 1);
      break;
    }

    return frames;
  }
}

function validateHost(rawHost: unknown): string {
  if (typeof rawHost !== "string") {
    throw new Error("DroidCam host must be a string");
  }
  const host = rawHost.trim();
  if (
    host.length === 0 ||
    host.length > 253 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)
  ) {
    throw new Error(`Invalid DroidCam host: ${String(rawHost)}`);
  }
  return host;
}

function validatePort(rawPort: unknown): number {
  const port = rawPort === undefined ? 4747 : rawPort;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DroidCam port: ${String(rawPort)}`);
  }
  return port;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort cleanup only.
  }
}

interface ActiveConnection {
  sourceId: string;
  name: string;
  host: string;
  port: number;
  width: number;
  height: number;
  controller: AbortController;
  parser: MjpegParser;
  disconnected: boolean;
}

export class DroidCamBridge {
  private readonly options: DroidCamBridgeOptions;
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly pendingConnects = new Map<string, AbortController>();

  constructor(options: DroidCamBridgeOptions) {
    this.options = options;
  }

  async connect(req: DroidCamConnectRequest): Promise<DroidCamConnectionInfo> {
    const host = validateHost(req?.host);
    const port = validatePort(req?.port);
    const preset = req?.resolution ?? "720p";
    const dims = RESOLUTION_MAP[preset];
    if (!dims) {
      throw new Error(`Unsupported DroidCam resolution: ${String(preset)}`);
    }
    const width = dims.width;
    const height = dims.height;
    const name = req?.name?.trim() || `DroidCam (${host}:${port})`;
    const sourceId = `droidcam:${host}:${port}`;

    if (this.connections.has(sourceId) || this.pendingConnects.has(sourceId)) {
      throw new Error(`DroidCam source already connected: ${sourceId}`);
    }

    const controller = new AbortController();
    this.pendingConnects.set(sourceId, controller);
    const connectSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(CONNECT_TIMEOUT_MS),
    ]);
    const baseUrl = `http://${host}:${port}`;
    const accept = "multipart/x-mixed-replace, image/jpeg, */*";

    let response: Response;
    try {
      response = await fetch(`${baseUrl}/mjpegfeed?${width}x${height}`, {
        signal: connectSignal,
        redirect: "error",
        headers: { Accept: accept },
      });
      if (response.status !== 200) {
        await discardBody(response);
        response = await fetch(`${baseUrl}/video`, {
          signal: connectSignal,
          redirect: "error",
          headers: { Accept: accept },
        });
      }
      if (response.status !== 200) {
        const status = response.status;
        await discardBody(response);
        throw new Error(`DroidCam at ${host}:${port} returned HTTP ${status}`);
      }
      if (!response.body) {
        throw new Error(`DroidCam at ${host}:${port} returned an empty stream`);
      }
      if (connectSignal.aborted || this.pendingConnects.get(sourceId) !== controller) {
        await discardBody(response);
        throw new Error(`DroidCam connect cancelled: ${sourceId}`);
      }
    } catch (err) {
      controller.abort();
      throw err;
    } finally {
      if (this.pendingConnects.get(sourceId) === controller) {
        this.pendingConnects.delete(sourceId);
      }
    }

    const conn: ActiveConnection = {
      sourceId,
      name,
      host,
      port,
      width,
      height,
      controller,
      parser: new MjpegParser(),
      disconnected: false,
    };
    this.connections.set(sourceId, conn);

    // Pump the stream in the background; connect resolves once headers arrive.
    void this.pump(conn, response.body);

    return { sourceId, name, host, port, width, height };
  }

  disconnect(sourceId: string): void {
    const conn = this.connections.get(sourceId);
    if (!conn || conn.disconnected) return;
    conn.disconnected = true;
    this.connections.delete(sourceId);
    conn.controller.abort();
    try {
      this.options.onDisconnect(sourceId, "disconnected");
    } catch {
      // Never let consumer callback errors break bridge teardown.
    }
  }

  disconnectAll(): void {
    for (const [sourceId, controller] of Array.from(this.pendingConnects.entries())) {
      this.pendingConnects.delete(sourceId);
      controller.abort();
    }
    for (const sourceId of Array.from(this.connections.keys())) {
      this.disconnect(sourceId);
    }
  }

  async sendCommand(sourceId: string, cmd: DroidCamCommand): Promise<boolean> {
    const conn = this.connections.get(sourceId);
    if (!conn) return false;
    const path = COMMAND_PATHS[cmd];
    if (!path) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONTROL_TIMEOUT_MS);
    try {
      const response = await fetch(`http://${conn.host}:${conn.port}${path}`, {
        method: "GET",
        signal: controller.signal,
      });
      await discardBody(response);
      return response.status >= 200 && response.status < 300;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  listActive(): string[] {
    return Array.from(this.connections.keys());
  }

  private async pump(conn: ActiveConnection, body: ReadableStream<Uint8Array>): Promise<void> {
    let reason = "stream ended";
    const reader = body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const frames = conn.parser.push(value);
        for (const jpeg of frames) {
          if (conn.disconnected) break;
          try {
            this.options.onFrame(conn.sourceId, jpeg, conn.width, conn.height);
          } catch {
            // Isolate consumer callback errors from the stream pump.
          }
        }
        if (conn.disconnected) break;
      }
      if (conn.controller.signal.aborted) reason = "disconnected";
    } catch (err) {
      if (conn.controller.signal.aborted) {
        reason = "disconnected";
      } else {
        reason = err instanceof Error ? err.message : String(err);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released/cancelled.
      }
      this.finishConnection(conn, reason);
    }
  }

  private finishConnection(conn: ActiveConnection, reason: string): void {
    if (conn.disconnected) return;
    conn.disconnected = true;
    this.connections.delete(conn.sourceId);
    try {
      this.options.onDisconnect(conn.sourceId, reason);
    } catch {
      // Never let consumer callback errors break stream cleanup.
    }
  }
}
