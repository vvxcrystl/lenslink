import { describe, expect, test } from "bun:test";
import { DroidCamBridge, MjpegParser } from "../src/droidcam";

const encoder = new TextEncoder();

function makeJpeg(payload: string): Uint8Array {
  const body = encoder.encode(payload);
  const out = new Uint8Array(body.byteLength + 4);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(body, 2);
  out[out.byteLength - 2] = 0xff;
  out[out.byteLength - 1] = 0xd9;
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function multipartPart(frame: Uint8Array, boundary = "frame"): Uint8Array {
  return concatBytes(
    encoder.encode(
      `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.byteLength}\r\n\r\n`,
    ),
    frame,
    encoder.encode("\r\n"),
  );
}

function splitIntoChunks(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    chunks.push(data.slice(offset, offset + chunkSize));
  }
  return chunks;
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("MjpegParser", () => {
  test("extracts a single frame from one chunk", () => {
    const parser = new MjpegParser();
    const frame = makeJpeg("hello");
    const frames = parser.push(frame);
    expect(frames).toHaveLength(1);
    expect(bytesEqual(frames[0]!, frame)).toBe(true);
  });

  test("reassembles frames split across arbitrary tiny chunks", () => {
    const parser = new MjpegParser();
    const first = makeJpeg("first-frame");
    const second = makeJpeg("second-frame");
    const header = encoder.encode("--frame\r\nContent-Type: image/jpeg\r\n\r\n");
    const stream = concatBytes(header, first, encoder.encode("\r\n--frame\r\n\r\n"), second, encoder.encode("\r\n--frame--"));

    const collected: Uint8Array[] = [];
    for (let i = 0; i < stream.byteLength; i++) {
      const pushed = parser.push(stream.slice(i, i + 1));
      collected.push(...pushed);
    }

    expect(collected).toHaveLength(2);
    expect(bytesEqual(collected[0]!, first)).toBe(true);
    expect(bytesEqual(collected[1]!, second)).toBe(true);
  });

  test("extracts multiple frames from a single chunk", () => {
    const parser = new MjpegParser();
    const framesIn = [makeJpeg("one"), makeJpeg("two"), makeJpeg("three")];
    const out = parser.push(concatBytes(...framesIn));
    expect(out).toHaveLength(3);
    out.forEach((frame, index) => {
      expect(bytesEqual(frame, framesIn[index]!)).toBe(true);
    });
  });

  test("discards garbage prefixes and multipart framing between frames", () => {
    const parser = new MjpegParser();
    const first = makeJpeg("alpha");
    const second = makeJpeg("beta");
    const garbagePrefix = concatBytes(
      encoder.encode("Total garbage --frame\r\nContent-Type: image/jpeg\r\n\r\n"),
      new Uint8Array([0x00, 0x12, 0xff, 0x00, 0x34]),
    );

    const out = parser.push(concatBytes(garbagePrefix, multipartPart(first), multipartPart(second)));
    expect(out).toHaveLength(2);
    expect(bytesEqual(out[0]!, first)).toBe(true);
    expect(bytesEqual(out[1]!, second)).toBe(true);
  });

  test("emits frames at the exact max buffer size", () => {
    const frame = makeJpeg("boundary");
    const parser = new MjpegParser(frame.byteLength);
    const out = parser.push(frame);
    expect(out).toHaveLength(1);
    expect(bytesEqual(out[0]!, frame)).toBe(true);
  });

  test("drops an unterminated oversized buffer and recovers on the next valid frame", () => {
    const parser = new MjpegParser(64);
    const corrupt = concatBytes(new Uint8Array([0xff, 0xd8]), new Uint8Array(200).fill(0x41));
    expect(parser.push(corrupt)).toHaveLength(0);

    const valid = makeJpeg("recovered");
    const out = parser.push(valid);
    expect(out).toHaveLength(1);
    expect(bytesEqual(out[0]!, valid)).toBe(true);
  });

  test("drops an oversized complete frame and still emits the following frame", () => {
    const parser = new MjpegParser(32);
    const huge = new Uint8Array(64);
    huge[0] = 0xff;
    huge[1] = 0xd8;
    huge.fill(0x42, 2, 62);
    huge[62] = 0xff;
    huge[63] = 0xd9;
    const small = makeJpeg("ok");

    const out = parser.push(concatBytes(huge, small));
    expect(out).toHaveLength(1);
    expect(bytesEqual(out[0]!, small)).toBe(true);
  });

  test("handles split SOI and EOI markers without dropping frames", () => {
    const parser = new MjpegParser();
    const frame = makeJpeg("markers");
    const out: Uint8Array[] = [];
    // Split immediately after every 0xFF byte to exercise marker boundaries.
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (let i = 0; i < frame.byteLength; i++) {
      if (frame[i] === 0xff && i > start) {
        chunks.push(frame.slice(start, i));
        start = i;
      }
    }
    chunks.push(frame.slice(start));
    for (const chunk of chunks) out.push(...parser.push(chunk));

    expect(out).toHaveLength(1);
    expect(bytesEqual(out[0]!, frame)).toBe(true);
  });
});

describe("DroidCamBridge", () => {
  test("validates host, port, and resolution without touching the network", async () => {
    const bridge = new DroidCamBridge({
      onFrame: () => {},
      onDisconnect: () => {},
    });

    await expect(bridge.connect({ host: "", port: 4747 })).rejects.toThrow();
    await expect(bridge.connect({ host: "http://127.0.0.1", port: 4747 })).rejects.toThrow();
    await expect(bridge.connect({ host: "bad host", port: 4747 })).rejects.toThrow();
    await expect(bridge.connect({ host: "127.0.0.1", port: 0 })).rejects.toThrow();
    await expect(bridge.connect({ host: "127.0.0.1", port: 70000 })).rejects.toThrow();
    await expect(bridge.connect({ host: "127.0.0.1", port: 4747.5 })).rejects.toThrow();
    await expect(
      bridge.connect({ host: "127.0.0.1", port: 4747, resolution: "bogus" as never }),
    ).rejects.toThrow();

    expect(bridge.listActive()).toEqual([]);
    expect(await bridge.sendCommand("missing", "autofocus")).toBe(false);
    expect(() => bridge.disconnect("missing")).not.toThrow();
    bridge.disconnectAll();
  });

  test("streams live multipart MJPEG frames and sends control commands", async () => {
    const framesIn = [makeJpeg("live-one"), makeJpeg("live-two-longer"), makeJpeg("live-three")];
    const streamBody = concatBytes(...framesIn.map((frame) => multipartPart(frame)));
    const streamChunks = splitIntoChunks(streamBody, 17);
    const requests: string[] = [];
    const controlHits: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/mjpegfeed") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of streamChunks) controller.enqueue(chunk);
              // Intentionally keep the stream open until the client disconnects.
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame" },
          });
        }
        if (url.pathname.startsWith("/cam/1/")) {
          controlHits.push(url.pathname);
          return new Response("ok", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const received: Array<{ sourceId: string; jpeg: Uint8Array; width: number; height: number }> = [];
    const disconnectEvents: Array<{ sourceId: string; reason?: string }> = [];
    let resolveFrames!: () => void;
    const allFrames = new Promise<void>((resolve) => {
      resolveFrames = resolve;
    });

    const bridge = new DroidCamBridge({
      onFrame(sourceId, jpeg, width, height) {
        received.push({ sourceId, jpeg, width, height });
        if (received.length === framesIn.length) resolveFrames();
      },
      onDisconnect(sourceId, reason) {
        disconnectEvents.push({ sourceId, reason });
      },
    });

    try {
      const info = await bridge.connect({
        host: "127.0.0.1",
        port: server.port!,
        resolution: "480p",
        name: "Desk Phone",
      });

      expect(info.sourceId).toContain("127.0.0.1");
      expect(info.name).toBe("Desk Phone");
      expect(info.host).toBe("127.0.0.1");
      expect(info.port).toBe(server.port!);
      expect(info.width).toBe(854);
      expect(info.height).toBe(480);
      expect(bridge.listActive()).toEqual([info.sourceId]);

      await withTimeout(allFrames, "3 MJPEG frames");
      expect(received).toHaveLength(3);
      received.forEach((entry, index) => {
        expect(entry.sourceId).toBe(info.sourceId);
        expect(entry.width).toBe(854);
        expect(entry.height).toBe(480);
        expect(bytesEqual(entry.jpeg, framesIn[index]!)).toBe(true);
      });
      expect(requests).toContain("/mjpegfeed?854x480");

      const commands = ["led_toggle", "autofocus", "zoom_in", "zoom_out"] as const;
      for (const cmd of commands) {
        expect(await bridge.sendCommand(info.sourceId, cmd)).toBe(true);
      }
      expect(await bridge.sendCommand(info.sourceId, "invalid" as never)).toBe(false);
      expect(await bridge.sendCommand("droidcam:unknown", "autofocus")).toBe(false);
      expect(controlHits).toEqual([
        "/cam/1/led_toggle",
        "/cam/1/af",
        "/cam/1/zoomin",
        "/cam/1/zoomout",
      ]);

      bridge.disconnect(info.sourceId);
      expect(bridge.listActive()).toEqual([]);
      expect(disconnectEvents).toEqual([{ sourceId: info.sourceId, reason: "disconnected" }]);

      // Wait a tick to ensure the aborted pump does not emit a duplicate event.
      await Bun.sleep(30);
      expect(disconnectEvents).toHaveLength(1);
      bridge.disconnectAll();
      expect(disconnectEvents).toHaveLength(1);
    } finally {
      bridge.disconnectAll();
      server.stop(true);
    }
  });

  test("falls back to /video when /mjpegfeed is non-200 and reports stream end", async () => {
    const framesIn = [makeJpeg("fallback-one"), makeJpeg("fallback-two")];
    const streamBody = concatBytes(...framesIn.map((frame) => multipartPart(frame)));
    const requests: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push(`${url.pathname}${url.search}`);
        if (url.pathname === "/mjpegfeed") {
          return new Response("no mjpegfeed here", { status: 404 });
        }
        if (url.pathname === "/video") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of splitIntoChunks(streamBody, 11)) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const received: Uint8Array[] = [];
    const dims: Array<[number, number]> = [];
    const disconnects: Array<{ sourceId: string; reason?: string }> = [];
    let resolveDisconnect!: () => void;
    const disconnected = new Promise<void>((resolve) => {
      resolveDisconnect = resolve;
    });

    const bridge = new DroidCamBridge({
      onFrame(_sourceId, jpeg, width, height) {
        received.push(jpeg);
        dims.push([width, height]);
      },
      onDisconnect(sourceId, reason) {
        disconnects.push({ sourceId, reason });
        resolveDisconnect();
      },
    });

    try {
      const info = await bridge.connect({ host: "127.0.0.1", port: server.port! });
      expect(info.width).toBe(1280);
      expect(info.height).toBe(720);
      expect(info.name).toContain("127.0.0.1");

      await withTimeout(disconnected, "stream end disconnect");
      expect(requests).toEqual(["/mjpegfeed?1280x720", "/video"]);
      expect(received).toHaveLength(2);
      received.forEach((frame, index) => {
        expect(bytesEqual(frame, framesIn[index]!)).toBe(true);
      });
      expect(dims).toEqual([
        [1280, 720],
        [1280, 720],
      ]);
      expect(disconnects).toEqual([{ sourceId: info.sourceId, reason: "stream ended" }]);
      expect(bridge.listActive()).toEqual([]);
    } finally {
      bridge.disconnectAll();
      server.stop(true);
    }
  });

  test("rejects duplicate concurrent connects for the same source", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/mjpegfeed") {
          await gate;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("--frame\r\n"));
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "multipart/x-mixed-replace; boundary=frame" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const bridge = new DroidCamBridge({
      onFrame: () => {},
      onDisconnect: () => {},
    });

    try {
      const first = bridge.connect({ host: "127.0.0.1", port: server.port! });
      await expect(
        bridge.connect({ host: "127.0.0.1", port: server.port! }),
      ).rejects.toThrow(/already connected/);
      release();
      const info = await withTimeout(first, "first connect");
      expect(bridge.listActive()).toEqual([info.sourceId]);
      bridge.disconnect(info.sourceId);
      expect(bridge.listActive()).toEqual([]);
    } finally {
      release();
      bridge.disconnectAll();
      server.stop(true);
    }
  });

  test("disconnectAll cancels in-flight connects and clears the source reservation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/mjpegfeed") {
          await gate;
        }
        return new Response("unavailable", { status: 503 });
      },
    });

    const bridge = new DroidCamBridge({
      onFrame: () => {},
      onDisconnect: () => {},
    });

    try {
      const pending = bridge.connect({ host: "127.0.0.1", port: server.port! });
      await Bun.sleep(10);
      bridge.disconnectAll();
      await expect(withTimeout(pending, "cancelled connect")).rejects.toThrow();
      expect(bridge.listActive()).toEqual([]);

      // The cancelled sourceId must be free for a later connection attempt.
      release();
      await expect(
        bridge.connect({ host: "127.0.0.1", port: server.port! }),
      ).rejects.toThrow(/HTTP 503/);
    } finally {
      release();
      bridge.disconnectAll();
      server.stop(true);
    }
  });

  test("rejects redirects during connect", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { Location: "http://example.com/" },
        });
      },
    });

    const bridge = new DroidCamBridge({
      onFrame: () => {},
      onDisconnect: () => {},
    });

    try {
      await expect(
        bridge.connect({ host: "127.0.0.1", port: server.port! }),
      ).rejects.toThrow();
      expect(bridge.listActive()).toEqual([]);
    } finally {
      bridge.disconnectAll();
      server.stop(true);
    }
  });

  test("rejects when both stream endpoints fail", async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        requests.push(url.pathname);
        return new Response("unavailable", { status: 503 });
      },
    });

    const bridge = new DroidCamBridge({
      onFrame: () => {},
      onDisconnect: () => {},
    });

    try {
      await expect(
        bridge.connect({ host: "127.0.0.1", port: server.port!, resolution: "1080p" }),
      ).rejects.toThrow(/HTTP 503/);
      expect(requests).toEqual(["/mjpegfeed", "/video"]);
      expect(bridge.listActive()).toEqual([]);
    } finally {
      bridge.disconnectAll();
      server.stop(true);
    }
  });
});
