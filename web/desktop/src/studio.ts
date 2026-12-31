import { useCallback, useEffect, useRef, useState } from "react";
import {
  BinaryFrameType, decodeBinaryFrame, DEFAULT_CAMERA_CONTROLS,
  type CameraControls, type StudioStateSnapshot, type WsMessage,
} from "@lenslink/shared";

export type Patch = (patch: Partial<CameraControls>) => void;
export type Action = (path: string, body?: object, success?: string) => Promise<boolean>;

function inspectAnnexB(data: Uint8Array) {
  // Both Annex-B start codes end in 00 00 01.
  for (let i = 3; i < data.length; i++) {
    if (data[i - 1] !== 1 || data[i - 2] !== 0 || data[i - 3] !== 0) continue;
    const type = data[i] & 0x1f;
    if (type === 7 && i + 3 < data.length) {
      const profile = Array.from(data.subarray(i + 1, i + 4), byte => byte.toString(16).padStart(2, "0")).join("");
      return { isKey: true, codec: `avc1.${profile}` };
    }
    if (type === 5) return { isKey: true };
    if (type === 1) break;
  }
  return { isKey: false };
}

export function useStudio() {
  const [state, setState] = useState<StudioStateSnapshot>();
  const [online, setOnline] = useState(false);
  const [frame, setFrame] = useState<{ width: number; height: number }>();
  const [notice, setNotice] = useState<{ message: string; error: boolean }>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const pending = useRef(new Set<string>());

  const notify = useCallback((message: string, error = false) => {
    setNotice({ message, error });
  }, []);

  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(undefined), notice.error ? 7000 : 3200);
    return () => window.clearTimeout(id);
  }, [notice]);

  useEffect(() => {
    let closed = false;
    let reconnect: number;
    let watchdog: number;
    let activeId: string | null = null;
    let generation = 0;
    let decoding = false;
    let queued: Uint8Array | undefined;
    let h264Decoder: VideoDecoder | null = null;
    let h264Codec: string | undefined;

    const closeH264 = () => {
      if (h264Decoder && h264Decoder.state !== "closed") h264Decoder.close();
      h264Decoder = null;
      h264Codec = undefined;
    };

    const reset = () => {
      generation++;
      queued = undefined;
      closeH264();
      clearTimeout(watchdog);
      setFrame(undefined);
    };

    function renderH264(payload: Uint8Array, timestampMs: number) {
      if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function") return;
      const { isKey, codec } = inspectAnnexB(payload);
      if (codec && codec !== h264Codec) closeH264();

      if (!h264Decoder || h264Decoder.state === "closed") {
        if (!isKey) return;
        try {
          const decoder = new VideoDecoder({
            output: (vf) => {
              try {
                const target = canvas.current;
                if (decoder === h264Decoder && target) {
                  const width = vf.displayWidth || vf.codedWidth;
                  const height = vf.displayHeight || vf.codedHeight;
                  if (target.width !== width) target.width = width;
                  if (target.height !== height) target.height = height;
                  target.getContext("2d", { alpha: false, desynchronized: true })?.drawImage(vf, 0, 0);
                  setFrame((prev) =>
                    prev?.width === width && prev.height === height ? prev : { width, height },
                  );
                  clearTimeout(watchdog);
                  watchdog = window.setTimeout(() => setFrame(undefined), 3500);
                }
              } finally {
                vf.close();
              }
            },
            error: () => {
              if (decoder === h264Decoder) closeH264();
            },
          });
          h264Decoder = decoder;
          h264Codec = codec ?? "avc1.640032";
          h264Decoder.configure({
            codec: h264Codec,
            hardwareAcceleration: "prefer-hardware",
            optimizeForLatency: true,
          });
        } catch {
          closeH264();
          return;
        }
      }

      if (h264Decoder.decodeQueueSize > 1 && !isKey) return;
      try {
        h264Decoder.decode(
          new EncodedVideoChunk({
            type: isKey ? "key" : "delta",
            timestamp: Math.round(timestampMs * 1000),
            data: payload,
          }),
        );
      } catch {
        closeH264();
      }
    }

    // Keep only the newest waiting frame when the decoder falls behind.
    async function render(payload: Uint8Array) {
      if (decoding) {
        queued = payload;
        return;
      }
      decoding = true;
      const current = generation;
      try {
        const jpeg = new Blob([payload as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
        const bitmap = await createImageBitmap(jpeg);
        try {
          const target = canvas.current;
          if (current === generation && target) {
            const { width, height } = bitmap;
            if (target.width !== width) target.width = width;
            if (target.height !== height) target.height = height;
            target.getContext("2d")?.drawImage(bitmap, 0, 0);
            setFrame(prev => prev?.width === width && prev.height === height ? prev : { width, height });
            clearTimeout(watchdog);
            watchdog = window.setTimeout(() => setFrame(undefined), 3500);
          }
        } finally {
          bitmap.close();
        }
      } catch {
        // A corrupt JPEG should only cost one frame.
      } finally {
        decoding = false;
        if (queued) {
          const next = queued;
          queued = undefined;
          void render(next);
        }
      }
    }

    function connect() {
      const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      socket.current = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => ws.send(JSON.stringify({ type: "hello", role: "studio" }));
      ws.onmessage = ({ data }) => {
        if (closed) return;
        if (data instanceof ArrayBuffer) {
          const frame = decodeBinaryFrame(new Uint8Array(data));
          if (!activeId || !frame) return;
          if (frame.type === BinaryFrameType.VideoH264) {
            renderH264(frame.payload, frame.timestampMs);
          } else if (frame.type === BinaryFrameType.VideoJpeg) {
            void render(frame.payload);
          }
          return;
        }
        const message: WsMessage = JSON.parse(data);
        switch (message.type) {
          case "welcome":
          case "state":
            if (activeId !== message.state.activeSourceId) reset();
            activeId = message.state.activeSourceId;
            setState(message.state);
            setOnline(true);
            break;
          case "telemetry":
            setState(prev => prev && { ...prev, telemetry: message.telemetry });
            break;
          case "ping":
            ws.send(JSON.stringify({ type: "pong", ts: message.ts }));
            break;
          case "error":
            notify(message.message, true);
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setOnline(false);
        reset();
        reconnect = window.setTimeout(connect, 1800);
      };
    }
    connect();
    return () => {
      closed = true;
      generation++;
      queued = undefined;
      closeH264();
      clearTimeout(watchdog);
      clearTimeout(reconnect);
      socket.current?.close();
    };
  }, [notify]);

  const action: Action = async (path, body = {}, success) => {
    if (pending.current.has(path)) return false;
    pending.current.add(path);
    try {
      const deleting = path.startsWith("presets/");
      const response = await fetch(`/api/${path}`, {
        method: deleting ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        body: deleting ? undefined : JSON.stringify(body),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.error || data?.ok === false) {
        throw new Error(data?.error || data?.message || `Request failed (${response.status})`);
      }
      if (path === "mic/start" && data?.lastError && !data.active) throw new Error(data.lastError);
      if (success) notify(success);
      return true;
    } catch (err) {
      notify(err instanceof Error ? err.message : "The studio could not reach the hub.", true);
      return false;
    } finally {
      pending.current.delete(path);
    }
  };

  function send(message: WsMessage) {
    if (socket.current?.readyState !== WebSocket.OPEN || !online) {
      notify("Waiting for the studio to reconnect.", true);
      return false;
    }
    socket.current.send(JSON.stringify(message));
    return true;
  }

  const patch: Patch = patch => {
    if (send({ type: "controls:update", patch })) {
      setState(prev => prev && { ...prev, controls: { ...prev.controls, ...patch } });
    }
  };
  return {
    state, online, frame, signal: !!frame, canvas, action, patch, notify, notice,
    dismiss: () => setNotice(undefined),
    controls: state?.controls ?? DEFAULT_CAMERA_CONTROLS,
    active: state?.sources.find(source => source.id === state.activeSourceId),
    selectSource: (sourceId: string) => send({ type: "source:select", sourceId }),
  };
}
export type Studio = ReturnType<typeof useStudio>;
