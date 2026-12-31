import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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
import { startLensLinkServer, type StartedLensLinkServer } from "../src/index";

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
