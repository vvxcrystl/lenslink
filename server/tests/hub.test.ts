import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BinaryFrameType,
  DEFAULT_CAMERA_CONTROLS,
  decodeBinaryFrame,
  encodeBinaryFrame,
  type StudioStateSnapshot,
  type WsMessage,
} from "@lenslink/shared";
import { LensLinkHub, type WsClientData } from "../src/hub";
import { startLensLinkServer, type StartedLensLinkServer } from "../src/index";

function waitForWsMessage(ws: WebSocket, type: WsMessage["type"]): Promise<WsMessage> {
  return new Promise((resolve) => {
    const onMessage = (ev: MessageEvent) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data) as WsMessage;
      if (msg.type === type) {
        ws.removeEventListener("message", onMessage);
        resolve(msg);
      }
    };
    ws.addEventListener("message", onMessage);
  });
}

function waitForOpen(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(e);
  });
}

describe("LensLink server & hub integration", () => {
  let tmpRoot: string;
  let started: StartedLensLinkServer;
  let baseUrl: string;
  let wsUrl: string;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "lenslink-hub-test-"));
    started = await startLensLinkServer({
      httpPort: 0,
      enableTls: false,
      enableAdbPolling: false,
      dataDir: path.join(tmpRoot, "data"),
      recordingsDir: path.join(tmpRoot, "recordings"),
      snapshotsDir: path.join(tmpRoot, "snapshots"),
      certDir: path.join(tmpRoot, "certs"),
    });
    baseUrl = `http://127.0.0.1:${started.httpPort}`;
    wsUrl = `ws://127.0.0.1:${started.httpPort}/ws`;
  });

  afterAll(async () => {
    await started.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("serves health and initial state snapshot", async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; service: string };
    expect(health.ok).toBe(true);
    expect(health.service).toBe("lenslink");

    const stateRes = await fetch(`${baseUrl}/api/state`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as StudioStateSnapshot;
    expect(state.controls.resolution).toBe(DEFAULT_CAMERA_CONTROLS.resolution);
    expect(state.presets.length).toBeGreaterThanOrEqual(4);
    expect(state.connection.qrSvg).toContain("<svg");
  });

  it("relays binary video frames from a camera WS client to a studio WS client and saves a snapshot", async () => {
    const studioWs = new WebSocket(wsUrl);
    const cameraWs = new WebSocket(wsUrl);
    studioWs.binaryType = "arraybuffer";
    cameraWs.binaryType = "arraybuffer";

    await Promise.all([
      new Promise<void>((res, rej) => {
        studioWs.onopen = () => res();
        studioWs.onerror = (e) => rej(e);
      }),
      new Promise<void>((res, rej) => {
        cameraWs.onopen = () => res();
        cameraWs.onerror = (e) => rej(e);
      }),
    ]);

    const studioWelcome = new Promise<WsMessage>((resolve) => {
      studioWs.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
          const msg = JSON.parse(ev.data) as WsMessage;
          if (msg.type === "welcome") resolve(msg);
        }
      });
    });

    const cameraWelcome = new Promise<WsMessage>((resolve) => {
      cameraWs.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
          const msg = JSON.parse(ev.data) as WsMessage;
          if (msg.type === "welcome") resolve(msg);
        }
      });
    });

    studioWs.send(JSON.stringify({ type: "hello", role: "studio" }));
    cameraWs.send(
      JSON.stringify({
        type: "hello",
        role: "camera",
        name: "Pixel 9 Test",
        kind: "mobile-web",
      }),
    );

    const [sw, cw] = await Promise.all([studioWelcome, cameraWelcome]);
    expect(sw.type).toBe("welcome");
    expect(cw.type).toBe("welcome");

    const receivedFrame = new Promise<Uint8Array>((resolve) => {
      studioWs.addEventListener("message", (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          resolve(new Uint8Array(ev.data));
        }
      });
    });

    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
    const framePacket = encodeBinaryFrame(
      BinaryFrameType.VideoJpeg,
      Date.now(),
      1920,
      1080,
      fakeJpeg,
    );
    cameraWs.send(framePacket);

    const relayedRaw = await receivedFrame;
    const decoded = decodeBinaryFrame(relayedRaw);
    expect(decoded).not.toBeNull();
    expect(decoded!.type).toBe(BinaryFrameType.VideoJpeg);
    expect(decoded!.metaA).toBe(1920);
    expect(decoded!.metaB).toBe(1080);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(fakeJpeg));

    // Snapshot endpoint should now capture the relayed frame
    const snapRes = await fetch(`${baseUrl}/api/snapshot`, { method: "POST" });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { url: string; width: number; height: number };
    expect(snap.width).toBe(1920);
    expect(snap.height).toBe(1080);

    const imgRes = await fetch(`${baseUrl}${snap.url}`);
    expect(imgRes.status).toBe(200);
    const imgBytes = new Uint8Array(await imgRes.arrayBuffer());
    expect(Array.from(imgBytes)).toEqual(Array.from(fakeJpeg));

    studioWs.close();
    cameraWs.close();
  });

  it("relays H.264 frames and requests an on-demand keyframe when a studio joins", async () => {
    // Let the previous test's sockets finish disconnecting so the new camera becomes active.
    const cleanupDeadline = Date.now() + 2000;
    while (Date.now() < cleanupDeadline) {
      const stateRes = await fetch(`${baseUrl}/api/state`);
      const state = (await stateRes.json()) as StudioStateSnapshot;
      if (state.sources.length === 0) break;
      await Bun.sleep(10);
    }

    const studioWs = new WebSocket(wsUrl);
    const cameraWs = new WebSocket(wsUrl);
    studioWs.binaryType = "arraybuffer";
    cameraWs.binaryType = "arraybuffer";

    await Promise.all([waitForOpen(studioWs), waitForOpen(cameraWs)]);

    const cameraMessages: WsMessage[] = [];
    let onKeyframeRequest: (() => void) | null = null;
    cameraWs.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data) as WsMessage;
      cameraMessages.push(msg);
      if (msg.type === "keyframe:request") onKeyframeRequest?.();
    });

    const studioBinary: Uint8Array[] = [];
    studioWs.addEventListener("message", (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        studioBinary.push(new Uint8Array(ev.data));
      }
    });

    const cameraWelcome = waitForWsMessage(cameraWs, "welcome");
    cameraWs.send(
      JSON.stringify({
        type: "hello",
        role: "camera",
        name: "H264 Phone Test",
        kind: "mobile-web",
      }),
    );
    const cw = await cameraWelcome;
    const sourceId = cw.type === "welcome" ? cw.clientId : "";
    expect(sourceId).not.toBe("");

    // Annex-B H.264 keyframe (SPS + IDR)
    const keyframePayload = new Uint8Array([
      0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21,
    ]);
    cameraWs.send(
      encodeBinaryFrame(
        BinaryFrameType.VideoH264,
        1_700_000_000_001,
        1920,
        1080,
        keyframePayload,
      ),
    );

    // Ping/pong acts as an ordering barrier: the server has processed the frame.
    const pong = waitForWsMessage(cameraWs, "pong");
    cameraWs.send(JSON.stringify({ type: "ping", ts: 1 }));
    await pong;

    const keyframeCountBeforeJoin = cameraMessages.filter(
      (m) => m.type === "keyframe:request",
    ).length;

    const keyframeRequested = new Promise<void>((resolve) => {
      onKeyframeRequest = () => {
        if (
          cameraMessages.filter((m) => m.type === "keyframe:request").length >
          keyframeCountBeforeJoin
        ) {
          resolve();
        }
      };
    });

    const studioWelcome = waitForWsMessage(studioWs, "welcome");
    studioWs.send(JSON.stringify({ type: "hello", role: "studio" }));
    await studioWelcome;
    studioWs.send(JSON.stringify({ type: "source:select", sourceId }));

    await keyframeRequested;
    expect(
      cameraMessages.filter((m) => m.type === "keyframe:request").length,
    ).toBeGreaterThan(keyframeCountBeforeJoin);

    // New H.264 frame after the studio connected must be relayed with metadata intact.
    const deltaPayload = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x11, 0x22, 0x33]);
    const deltaTimestamp = 1_700_000_000_002;
    cameraWs.send(
      encodeBinaryFrame(
        BinaryFrameType.VideoH264,
        deltaTimestamp,
        1920,
        1080,
        deltaPayload,
      ),
    );

    const deadline = Date.now() + 2000;
    let relayed: Uint8Array | undefined;
    while (Date.now() < deadline) {
      relayed = studioBinary.find((pkt) => decodeBinaryFrame(pkt)?.timestampMs === deltaTimestamp);
      if (relayed) break;
      await Bun.sleep(10);
    }
    expect(relayed).toBeDefined();
    const decoded = decodeBinaryFrame(relayed!);
    expect(decoded).not.toBeNull();
    expect(decoded!.type).toBe(BinaryFrameType.VideoH264);
    expect(decoded!.metaA).toBe(1920);
    expect(decoded!.metaB).toBe(1080);
    expect(Array.from(decoded!.payload)).toEqual(Array.from(deltaPayload));

    // Studio joining while H.264 is active also receives the cached keyframe.
    const cachedKeyframe = studioBinary.some((pkt) => {
      const frame = decodeBinaryFrame(pkt);
      return (
        frame?.type === BinaryFrameType.VideoH264 &&
        Array.from(frame.payload).join(",") === Array.from(keyframePayload).join(",")
      );
    });
    expect(cachedKeyframe).toBe(true);

    studioWs.close();
    cameraWs.close();
  });

  it("forwards the original camera packet to studio sockets without re-encoding (zero-copy)", async () => {
    const unitRoot = mkdtempSync(path.join(tmpdir(), "lenslink-hub-zero-copy-"));
    const hub = new LensLinkHub({
      httpPort: 0,
      httpsPort: null,
      tlsEnabled: false,
      dataDir: path.join(unitRoot, "data"),
      recordingsDir: path.join(unitRoot, "recordings"),
      snapshotsDir: path.join(unitRoot, "snapshots"),
      enableAdbPolling: false,
    });

    const makeFakeSocket = () => {
      const sent: Array<string | Uint8Array> = [];
      const socket = {
        data: {
          id: "fake",
          role: null,
          sourceId: null,
          ip: "127.0.0.1",
          isHttps: false,
          authenticated: false,
        } as WsClientData,
        sent,
        closed: false,
        send(payload: string | Uint8Array) {
          sent.push(payload);
        },
        close() {
          socket.closed = true;
        },
      };
      return socket;
    };

    try {
      const camera = makeFakeSocket();
      const studio = makeFakeSocket();
      const asWs = (sock: ReturnType<typeof makeFakeSocket>) =>
        sock as unknown as ServerWebSocket<WsClientData>;

      hub.onWsMessage(
        asWs(camera),
        JSON.stringify({ type: "hello", role: "camera", name: "Zero Copy H264" }),
      );
      const sourceId = camera.data.sourceId;
      expect(sourceId).toBeTruthy();
      expect(hub.getStateSnapshot().activeSourceId).toBe(sourceId);

      const keyframePayload = new Uint8Array([
        0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f, 0, 0, 0, 1, 0x65, 0x88, 0x84,
      ]);
      const keyframePacket = encodeBinaryFrame(
        BinaryFrameType.VideoH264,
        1000,
        1280,
        720,
        keyframePayload,
      );
      hub.onWsMessage(asWs(camera), keyframePacket);

      hub.onWsMessage(asWs(studio), JSON.stringify({ type: "hello", role: "studio" }));

      const cameraMessages = camera.sent
        .filter((p): p is string => typeof p === "string")
        .map((p) => JSON.parse(p) as WsMessage);
      expect(cameraMessages.some((m) => m.type === "keyframe:request")).toBe(true);

      const studioMessages = studio.sent
        .filter((p): p is string => typeof p === "string")
        .map((p) => JSON.parse(p) as WsMessage);
      expect(studioMessages.some((m) => m.type === "welcome")).toBe(true);
      const cachedPackets = studio.sent.filter((p): p is Uint8Array => p instanceof Uint8Array);
      expect(cachedPackets.length).toBeGreaterThanOrEqual(1);
      const cachedFrame = decodeBinaryFrame(cachedPackets[0]!);
      expect(cachedFrame?.type).toBe(BinaryFrameType.VideoH264);
      expect(Array.from(cachedFrame!.payload)).toEqual(Array.from(keyframePayload));

      // Subsequent camera frame must reach the studio as the exact same Uint8Array
      // (no encodeBinaryFrame re-allocation/copy).
      const deltaPayload = new Uint8Array([0, 0, 0, 1, 0x41, 0xaa, 0xbb]);
      const deltaPacket = encodeBinaryFrame(
        BinaryFrameType.VideoH264,
        2000,
        1280,
        720,
        deltaPayload,
      );
      hub.onWsMessage(asWs(camera), deltaPacket);

      const binarySent = studio.sent.filter((p): p is Uint8Array => p instanceof Uint8Array);
      expect(binarySent[binarySent.length - 1]).toBe(deltaPacket);

      hub.onWsClose(asWs(studio));
      hub.onWsClose(asWs(camera));
    } finally {
      await hub.shutdown().catch(() => {});
      rmSync(unitRoot, { recursive: true, force: true });
    }
  });

  it("updates controls and enforces pairing PIN when enabled", async () => {
    const ctrlRes = await fetch(`${baseUrl}/api/controls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resolution: "4k", fps: 60, torch: true }),
    });
    expect(ctrlRes.status).toBe(200);
    const ctrlState = (await ctrlRes.json()) as StudioStateSnapshot;
    expect(ctrlState.controls.resolution).toBe("4k");
    expect(ctrlState.controls.torch).toBe(true);

    // Enable PIN
    const pinRes = await fetch(`${baseUrl}/api/pairing/pin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinRequired: true }),
    });
    expect(pinRes.status).toBe(200);

    const badCam = new WebSocket(wsUrl);
    await new Promise<void>((res) => (badCam.onopen = () => res()));
    const errPromise = new Promise<WsMessage>((resolve) => {
      badCam.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") resolve(JSON.parse(ev.data) as WsMessage);
      });
    });
    badCam.send(JSON.stringify({ type: "hello", role: "camera", pin: "000000" }));
    const errMsg = await errPromise;
    expect(errMsg.type).toBe("error");
    badCam.close();
  });

  it("rejects cross-origin POSTs, unauthenticated WS controls, and malformed WS hello payloads without crashing", async () => {
    const csrfRes = await fetch(`${baseUrl}/api/controls`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example.com",
      },
      body: JSON.stringify({ torch: false }),
    });
    expect(csrfRes.status).toBe(403);

    const unauthWs = new WebSocket(wsUrl);
    await new Promise<void>((res) => (unauthWs.onopen = () => res()));
    const unauthErr = new Promise<WsMessage>((resolve) => {
      unauthWs.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") resolve(JSON.parse(ev.data) as WsMessage);
      });
    });
    unauthWs.send(JSON.stringify({ type: "controls:update", patch: { fps: 15 } }));
    const msg = await unauthErr;
    expect(msg.type).toBe("error");
    unauthWs.close();

    // Non-string name must not crash the server
    const malformedWs = new WebSocket(wsUrl);
    await new Promise<void>((res) => (malformedWs.onopen = () => res()));
    const malformedReply = new Promise<WsMessage>((resolve) => {
      malformedWs.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") resolve(JSON.parse(ev.data) as WsMessage);
      });
    });
    malformedWs.send(JSON.stringify({ type: "hello", role: "camera", name: 12345 }));
    const reply = await malformedReply;
    // Either error (PIN required from previous test) or welcome — server stays alive
    expect(reply.type === "error" || reply.type === "welcome").toBe(true);
    malformedWs.close();

    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
  });
});
