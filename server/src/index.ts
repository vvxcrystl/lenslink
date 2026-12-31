import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "bun";
import type { CameraControls, DroidCamConnectRequest } from "@lenslink/shared";
import { getLanIps } from "./discovery";
import { LensLinkHub, type WsClientData } from "./hub";
import { ensureSelfSignedCert } from "./tls";

function resolveRootDir(): string {
  if (process.env.LENSLINK_ROOT) {
    return path.resolve(process.env.LENSLINK_ROOT);
  }
  const execDir = path.dirname(process.execPath);
  if (existsSync(path.join(execDir, "web/desktop/dist"))) {
    return execDir;
  }
  return path.resolve(import.meta.dir, "../..");
}

function resolveStateBaseDir(rootDir: string): string {
  if (process.env.LENSLINK_DATA_DIR) {
    return path.resolve(process.env.LENSLINK_DATA_DIR);
  }
  if (rootDir.startsWith("/usr/") || rootDir.startsWith("/opt/")) {
    const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(xdg, "lenslink");
  }
  return rootDir;
}

const ROOT_DIR = resolveRootDir();
const STATE_BASE_DIR = resolveStateBaseDir(ROOT_DIR);
const DESKTOP_DIST = path.join(ROOT_DIR, "web/desktop/dist");
const MOBILE_DIST = path.join(ROOT_DIR, "web/mobile/dist");

export interface StartedLensLinkServer {
  hub: LensLinkHub;
  httpServer: Server<WsClientData>;
  httpsServer: Server<WsClientData> | null;
  httpPort: number;
  httpsPort: number | null;
  stop: () => Promise<void>;
}

export interface StartServerOptions {
  httpPort?: number;
  httpsPort?: number | null;
  enableTls?: boolean;
  enableAdbPolling?: boolean;
  dataDir?: string;
  recordingsDir?: string;
  snapshotsDir?: string;
  certDir?: string;
}

function serveStaticFile(baseDir: string, relPath: string): Response | null {
  const cleanRel = relPath.replace(/^\/+/, "");
  const resolved = path.resolve(baseDir, cleanRel || "index.html");
  if (!resolved.startsWith(baseDir + path.sep) && resolved !== baseDir) {
    return null;
  }
  if (existsSync(resolved)) {
    return new Response(Bun.file(resolved));
  }
  // SPA fallback to index.html for client-side routes without file extensions
  if (!path.basename(cleanRel).includes(".")) {
    const indexFile = path.join(baseDir, "index.html");
    if (existsSync(indexFile)) {
      return new Response(Bun.file(indexFile));
    }
  }
  return null;
}

const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_WS_PAYLOAD_BYTES = 10 * 1024 * 1024;

function isLoopbackIp(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isAllowedOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // Non-browser native/CLI clients omit Origin
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }
  const hostHeader = req.headers.get("host");
  if (hostHeader) {
    try {
      const parsedHost = new URL(`http://${hostHeader}`);
      if (parsedOrigin.hostname === parsedHost.hostname) return true;
    } catch {
      // fall through
    }
  }
  return (
    parsedOrigin.hostname === "localhost" ||
    parsedOrigin.hostname === "127.0.0.1" ||
    parsedOrigin.hostname === "[::1]"
  );
}

async function readJsonBody<T>(req: Request): Promise<T> {
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    throw new Error("Request body too large");
  }
  const text = await req.text();
  if (text.length > MAX_JSON_BODY_BYTES) {
    throw new Error("Request body too large");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("Invalid JSON request body");
  }
}

function makeFetchHandler(hub: LensLinkHub, isHttps: boolean) {
  return async (req: Request, server: Server<WsClientData>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const { pathname } = url;

    // WebSocket upgrade
    if (pathname === "/ws") {
      if (!isAllowedOrigin(req)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      const ip = server.requestIP(req)?.address ?? "127.0.0.1";
      const upgraded = server.upgrade(req, {
        data: {
          id: randomBytes(6).toString("hex"),
          role: null,
          sourceId: null,
          ip,
          isHttps,
          authenticated: false,
        },
      });
      if (upgraded) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    // REST API
    if (pathname.startsWith("/api/")) {
      if (pathname === "/api/health" && req.method === "GET") {
        return Response.json({
          ok: true,
          service: "lenslink",
          https: isHttps,
        });
      }

      const clientIp = server.requestIP(req)?.address ?? "";
      if (!isLoopbackIp(clientIp)) {
        return Response.json(
          { error: "Studio API is restricted to localhost" },
          { status: 403 },
        );
      }

      if ((req.method === "POST" || req.method === "DELETE") && !isAllowedOrigin(req)) {
        return Response.json({ error: "Forbidden origin" }, { status: 403 });
      }

      try {

        if (pathname === "/api/state" && req.method === "GET") {
          return Response.json(hub.getStateSnapshot());
        }

        if (pathname === "/api/controls" && req.method === "POST") {
          const patch = await readJsonBody<Partial<CameraControls>>(req);
          return Response.json(await hub.updateControls(patch));
        }

        if (pathname === "/api/source/select" && req.method === "POST") {
          const body = await readJsonBody<{ sourceId: string | null }>(req);
          return Response.json(hub.selectSource(body.sourceId ?? null));
        }

        if (pathname === "/api/simulator/start" && req.method === "POST") {
          const body = await readJsonBody<{ width?: number; height?: number; fps?: number }>(
            req,
          ).catch(() => ({}));
          return Response.json(await hub.startSimulator(body));
        }

        if (pathname === "/api/simulator/stop" && req.method === "POST") {
          return Response.json(await hub.stopSimulator());
        }

        if (pathname === "/api/droidcam/connect" && req.method === "POST") {
          const body = await readJsonBody<DroidCamConnectRequest>(req);
          return Response.json(await hub.connectDroidCam(body));
        }

        if (pathname === "/api/droidcam/disconnect" && req.method === "POST") {
          const body = await readJsonBody<{ sourceId: string }>(req);
          return Response.json(hub.disconnectDroidCam(body.sourceId));
        }

        if (pathname === "/api/v4l2/start" && req.method === "POST") {
          const body = await readJsonBody<{
            devicePath?: string;
            pixelFormat?: "yuyv422" | "yuv420p";
          }>(req).catch(() => ({}));
          return Response.json(await hub.startVirtualCam(body));
        }

        if (pathname === "/api/v4l2/stop" && req.method === "POST") {
          return Response.json(await hub.stopVirtualCam());
        }

        if (pathname === "/api/v4l2/refresh" && req.method === "POST") {
          return Response.json(await hub.refreshVirtualCam());
        }

        if (pathname === "/api/mic/start" && req.method === "POST") {
          return Response.json(await hub.startVirtualMic());
        }

        if (pathname === "/api/mic/stop" && req.method === "POST") {
          return Response.json(await hub.stopVirtualMic());
        }

        if (pathname === "/api/recording/start" && req.method === "POST") {
          const body = await readJsonBody<{ format?: "mp4" | "webm" }>(req).catch(() => ({}));
          return Response.json(await hub.startRecording(body));
        }

        if (pathname === "/api/recording/stop" && req.method === "POST") {
          return Response.json(await hub.stopRecording());
        }

        if (pathname === "/api/snapshot" && req.method === "POST") {
          return Response.json(await hub.takeSnapshot());
        }

        if (pathname === "/api/presets" && req.method === "POST") {
          const body = await readJsonBody<{
            name: string;
            description?: string;
            controls: CameraControls;
          }>(req);
          return Response.json(await hub.savePreset(body));
        }

        if (pathname.startsWith("/api/presets/") && req.method === "DELETE") {
          const id = decodeURIComponent(pathname.slice("/api/presets/".length));
          const deleted = await hub.deletePreset(id);
          return Response.json({ ok: deleted }, { status: deleted ? 200 : 404 });
        }

        if (pathname === "/api/adb/refresh" && req.method === "POST") {
          return Response.json(await hub.refreshAdb());
        }

        if (pathname === "/api/adb/open" && req.method === "POST") {
          const body = await readJsonBody<{ serial?: string }>(req).catch(
            (): { serial?: string } => ({}),
          );
          return Response.json(await hub.openUsbOnPhone(body.serial));
        }

        if (pathname === "/api/pairing/pin" && req.method === "POST") {
          const body = await readJsonBody<{ pinRequired?: boolean; regenerate?: boolean }>(req);
          return Response.json(await hub.updatePairingPin(body));
        }

        return Response.json({ error: "Not found" }, { status: 404 });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return Response.json({ error: message }, { status: 400 });
      }
    }

    // Saved snapshot files (localhost only)
    if (pathname.startsWith("/snapshots/") && req.method === "GET") {
      const clientIp = server.requestIP(req)?.address ?? "";
      if (!isLoopbackIp(clientIp)) {
        return new Response("Forbidden", { status: 403 });
      }
      const filename = decodeURIComponent(pathname.slice("/snapshots/".length));
      const filePath = hub.recorder.getSnapshotFilePath(filename);
      if (!filePath) return new Response("Not found", { status: 404 });
      return new Response(Bun.file(filePath));
    }

    // Mobile Camera PWA at /cam and /cam/*
    if (pathname === "/cam") {
      return Response.redirect(`${url.origin}/cam/`, 302);
    }
    if (pathname.startsWith("/cam/")) {
      const rel = pathname.slice("/cam/".length);
      const res = serveStaticFile(MOBILE_DIST, rel);
      if (res) return res;
      return new Response("Mobile UI not built yet. Run `bun run build:web`.", { status: 503 });
    }

    // Desktop Studio UI at /
    const desktopRes = serveStaticFile(DESKTOP_DIST, pathname);
    if (desktopRes) return desktopRes;
    return new Response("Desktop UI not built yet. Run `bun run build:web`.", { status: 503 });
  };
}

export async function startLensLinkServer(
  opts: StartServerOptions = {},
): Promise<StartedLensLinkServer> {
  const requestedHttpPort = opts.httpPort ?? Number(process.env.LENSLINK_PORT ?? 4748);
  const enableTls = opts.enableTls ?? process.env.LENSLINK_TLS !== "0";
  const requestedHttpsPort =
    opts.httpsPort !== undefined
      ? opts.httpsPort
      : enableTls
        ? Number(process.env.LENSLINK_HTTPS_PORT ?? requestedHttpPort + 1)
        : null;

  const certDir = opts.certDir ?? path.join(STATE_BASE_DIR, ".certs");
  const dataDir = opts.dataDir ?? path.join(STATE_BASE_DIR, "data");
  const recordingsDir = opts.recordingsDir ?? path.join(STATE_BASE_DIR, "recordings");
  const snapshotsDir = opts.snapshotsDir ?? path.join(STATE_BASE_DIR, "snapshots");

  let tlsCert: { key: string; cert: string } | null = null;
  if (enableTls && requestedHttpsPort !== null) {
    const lanIps = getLanIps();
    tlsCert = await ensureSelfSignedCert(certDir, lanIps);
  }

  const wsHandlers = {
    maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
    open(ws: import("bun").ServerWebSocket<WsClientData>) {
      hub.onWsOpen(ws);
    },
    message(ws: import("bun").ServerWebSocket<WsClientData>, message: string | Buffer) {
      hub.onWsMessage(ws, message);
    },
    close(ws: import("bun").ServerWebSocket<WsClientData>) {
      hub.onWsClose(ws);
    },
  };

  // Start HTTP first so port 0 resolves dynamically in tests
  let hub!: LensLinkHub;
  const httpServer = Bun.serve<WsClientData>({
    hostname: "0.0.0.0",
    port: requestedHttpPort,
    fetch: (req, srv) => makeFetchHandler(hub, false)(req, srv),
    websocket: wsHandlers,
  });

  let httpsServer: Server<WsClientData> | null = null;
  if (tlsCert && requestedHttpsPort !== null) {
    try {
      httpsServer = Bun.serve<WsClientData>({
        hostname: "0.0.0.0",
        port: requestedHttpsPort,
        tls: {
          key: tlsCert.key,
          cert: tlsCert.cert,
        },
        fetch: (req, srv) => makeFetchHandler(hub, true)(req, srv),
        websocket: wsHandlers,
      });
    } catch (err) {
      console.warn(
        `[LensLink] Could not bind HTTPS on port ${requestedHttpsPort}:`,
        err instanceof Error ? err.message : String(err),
      );
      httpsServer = null;
    }
  }

  hub = new LensLinkHub({
    httpPort: httpServer.port ?? requestedHttpPort,
    httpsPort: httpsServer?.port ?? null,
    tlsEnabled: httpsServer !== null,
    dataDir,
    recordingsDir,
    snapshotsDir,
    enableAdbPolling: opts.enableAdbPolling ?? true,
  });
  await hub.init();

  const stop = async () => {
    await hub.shutdown();
    httpServer.stop(true);
    httpsServer?.stop(true);
  };

  return {
    hub,
    httpServer,
    httpsServer,
    httpPort: httpServer.port ?? requestedHttpPort,
    httpsPort: httpsServer?.port ?? null,
    stop,
  };
}

if (import.meta.main) {
  const started = await startLensLinkServer();
  const state = started.hub.getStateSnapshot();
  const conn = state.connection;
  const vcam = state.virtualCam;
  const loopbackDev = vcam.devices.find((d) => d.isLoopback);
  console.log(`\nslopCam running:`);
  console.log(`  Desktop UI:      http://127.0.0.1:${started.httpPort}/`);
  console.log(`  Mobile (USB):    ${conn.usbUrl}`);
  console.log(`  Mobile (Wi-Fi):  ${conn.primaryUrl}`);
  console.log(
    `  Virtual Camera:  ${
      vcam.loopbackLoaded && loopbackDev
        ? `Ready (${loopbackDev.path} — ${loopbackDev.label}, auto-starts when a phone connects)`
        : "Not loaded — run `lenslink-setup-v4l2` to expose as a PC webcam"
    }`,
  );
  console.log(`  Pairing PIN:     ${conn.pairingPin} (${conn.pinRequired ? "required" : "optional"})\n`);

  const shutdown = async () => {
    console.log("\nShutting down slopCam...");
    await started.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
