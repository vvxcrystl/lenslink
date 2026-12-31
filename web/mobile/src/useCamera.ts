import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_CAMERA_CONTROLS, type CameraControls, type WsMessage } from "@lenslink/shared";
import {
  applyCamera, createAudioContext, inspectCamera, sendAudio, sendVideo, unknownCamera, videoConstraints,
  type EncoderInfo,
} from "./capture";

type Patch = Partial<CameraControls>;
type Status = "Preview" | "Connecting" | "Pairing" | "Reconnecting" | "Live" | "Stopped";

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return ua.includes("iPhone") ? "iPhone" : "iPad";
  if (/Android/.test(ua)) return ua.match(/Android [^;]+; ([^;)]+?)(?: Build\/|\))/)?.[1] ?? "Android";
  return "Web camera";
}

function post(ws: WebSocket | null, message: WsMessage) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function release(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop());
}

async function openCamera(request: CameraControls, cancelled: () => boolean) {
  const video = videoConstraints(request);
  try {
    return await navigator.mediaDevices.getUserMedia({ video });
  } catch (error) {
    if (cancelled() || request.fps < 60 || !(error instanceof DOMException)
      || error.name !== "OverconstrainedError") throw error;
    return navigator.mediaDevices.getUserMedia({ video: { ...video, frameRate: { ideal: request.fps } } });
  }
}

function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !navigator.wakeLock) return;
    let lock: WakeLockSentinel | undefined;
    let cancelled = false;
    async function request() {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        lock = await navigator.wakeLock.request("screen");
        if (cancelled) void lock.release();
      } catch {
        // Low battery and power saving modes can prevent a wake lock.
      }
    }
    void request();
    document.addEventListener("visibilitychange", request);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", request);
      void lock?.release();
    };
  }, [active]);
}

export function useCamera() {
  const video = useRef<HTMLVideoElement>(null);
  const sender = useRef<ReturnType<typeof sendVideo> | null>(null);
  const [encoder, setEncoder] = useState<EncoderInfo>();
  const [frameRate, setFrameRate] = useState<number>();
  const socket = useRef<WebSocket | null>(null);
  const context = useRef<AudioContext | null>(null);
  const pin = useRef(new URLSearchParams(location.search).get("pin") ?? "");
  const pending = useRef<Patch>({});
  const [status, setStatus] = useState<Status>("Preview");
  const [controls, setControls] = useState(DEFAULT_CAMERA_CONTROLS);
  const [capabilities, setCapabilities] = useState(unknownCamera);
  const [track, setTrack] = useState<MediaStreamTrack>();
  const [cameraError, setCameraError] = useState("");
  const [notice, setNotice] = useState("");
  const [audioError, setAudioError] = useState("");
  const [level, setLevel] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [audioAttempt, setAudioAttempt] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const latest = useRef(controls);
  const caps = useRef(capabilities);
  latest.current = controls;
  caps.current = capabilities;
  const live = status === "Live";
  const active = status !== "Stopped" && status !== "Preview";
  const connect = active && status !== "Pairing";
  const preview = status !== "Stopped";
  useWakeLock(live);

  function primeAudio() {
    try {
      context.current ??= createAudioContext();
      void context.current.resume().catch(() => setAudioError("Tap to resume audio."));
    } catch {
      setAudioError("This browser could not start audio.");
    }
  }

  function update(patch: Patch) {
    setControls(c => ({ ...c, ...patch }));
    if (live) post(socket.current, { type: "controls:update", patch });
    else Object.assign(pending.current, patch);
    if (active && (patch.audioEnabled ?? controls.audioEnabled) && patch.audioMuted === false) primeAudio();
  }

  function start() {
    if (controls.audioEnabled && !controls.audioMuted) primeAudio();
    setNotice("");
    setStatus("Connecting");
  }

  const stop = useCallback(() => {
    setStatus("Stopped");
    setNotice("");
    setCameraError("");
    setControls(c => ({ ...c, blackoutScreen: false, torch: false }));
    pending.current = { blackoutScreen: false, torch: false };
  }, []);

  useEffect(() => {
    window.addEventListener("pagehide", stop);
    return () => window.removeEventListener("pagehide", stop);
  }, [stop]);

  const { resolution, fps, facing, deviceId, audioEnabled, audioMuted, noiseSuppression } = controls;
  useEffect(() => {
    if (!preview) return;
    const element = video.current!;
    let cancelled = false;
    let stream: MediaStream | undefined;
    setCameraError("");
    async function open() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError(window.isSecureContext ? "This browser cannot access the camera."
          : "Open the HTTPS link from slopCam or connect over USB to use the camera.");
        setStatus("Preview");
        return;
      }
      try {
        const request = latest.current;
        try {
          stream = await openCamera(request, () => cancelled);
        } catch (error) {
          if (cancelled || !request.deviceId || !(error instanceof DOMException)
            || !["OverconstrainedError", "NotFoundError"].includes(error.name)) throw error;
          // Lens IDs belong to one browser and can change after permissions expire.
          setControls(c => ({ ...c, deviceId: "" }));
          setNotice("The selected lens is unavailable. Using the default camera.");
          return;
        }
        if (cancelled) return release(stream);
        const camera = stream.getVideoTracks()[0];
        element.srcObject = stream;
        await element.play();
        if (cancelled) return;
        camera.onended = () => {
          setCameraError("The camera disconnected. Check the camera and try again.");
          setStatus("Preview");
          setTrack(undefined);
        };
        setTrack(camera);
        setFrameRate(camera.getSettings().frameRate);
        const result = await inspectCamera(camera);
        if (!cancelled) setCapabilities(result);
      } catch (error) {
        release(stream);
        if (cancelled) return;
        setStatus("Preview");
        setCameraError(error instanceof DOMException && error.name === "NotAllowedError"
          ? "Allow camera access in your browser to see the preview."
          : "Camera unavailable. Close other camera apps or choose another lens.");
      }
    }
    void open();
    return () => {
      cancelled = true;
      release(stream);
      element.srcObject = null;
      setTrack(undefined);
    };
  }, [preview, resolution, fps, facing, deviceId, attempt]);

  const { zoom, torch, exposureCompensation, focusMode, focusDistance, whiteBalanceMode, colorTemperature } = controls;
  useEffect(() => {
    if (!track) return;
    let cancelled = false;
    void applyCamera(track, latest.current).catch(() => {
      if (!cancelled) setNotice("The camera rejected a setting.");
    }).then(() => {
      if (!cancelled) setFrameRate(track.getSettings().frameRate);
    });
    return () => { cancelled = true; };
  }, [track, zoom, torch, exposureCompensation, focusMode, focusDistance, whiteBalanceMode, colorTemperature]);

  useEffect(() => {
    if (!connect) return;
    let disposed = false;
    let retry: number;
    let timeout: number;
    let delay = 1000;
    function open() {
      const scheme = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${scheme}://${location.host}/ws`);
      let welcomed = false;
      let initialControls: CameraControls | undefined;
      socket.current = ws;
      timeout = window.setTimeout(() => ws.close(), 12000);
      ws.onopen = () => post(ws, {
        type: "hello", role: "camera", kind: "mobile-web", name: deviceName(),
        pin: pin.current || undefined, capabilities: caps.current,
      });
      ws.onmessage = event => {
        if (disposed || typeof event.data !== "string") return;
        let message: WsMessage;
        try { message = JSON.parse(event.data); } catch { return; }
        switch (message.type) {
          case "welcome": {
            welcomed = true;
            clearTimeout(timeout);
            delay = 1000;
            initialControls = message.state.controls;
            const patch = pending.current;
            pending.current = {};
            setControls(c => ({ ...c, ...message.state.controls, ...patch }));
            if (Object.keys(patch).length) post(ws, { type: "controls:update", patch });
            setNotice("");
            setStartedAt(Date.now());
            setStatus("Live");
            break;
          }
          case "controls:update": {
            // The hub repeats its welcome snapshot before echoing our local changes.
            const initial = initialControls;
            initialControls = undefined;
            if (initial && JSON.stringify(initial) === JSON.stringify(message.patch)) break;
            setControls(c => ({ ...c, ...message.patch }));
            break;
          }
          case "keyframe:request":
            sender.current?.requestKeyFrame();
            break;
          case "ping":
            post(ws, { type: "pong", ts: message.ts });
            break;
          case "error":
            setNotice(message.message);
            if (/pin/i.test(message.message)) setStatus("Pairing");
            else if (!welcomed) setStatus("Preview");
            break;
        }
      };
      ws.onclose = event => {
        clearTimeout(timeout);
        if (disposed) return;
        if (/pin/i.test(event.reason)) {
          setStatus("Pairing");
          setNotice(event.reason);
          return;
        }
        setStatus(s => s === "Pairing" ? s : "Reconnecting");
        retry = window.setTimeout(open, delay);
        delay = Math.min(8000, delay * 2);
      };
    }
    open();
    return () => {
      disposed = true;
      clearTimeout(retry);
      clearTimeout(timeout);
      socket.current?.close();
      socket.current = null;
    };
  }, [connect]);

  useEffect(() => {
    if (live) post(socket.current, { type: "capabilities", capabilities });
  }, [live, capabilities]);

  useEffect(() => {
    if (!track || !live) return;
    const stream = sendVideo(video.current!, socket.current!, () => latest.current, setEncoder);
    sender.current = stream;
    return () => {
      sender.current = null;
      stream.stop();
    };
  }, [track, live, startedAt]);

  useEffect(() => {
    if (!active) return;
    return () => {
      void context.current?.close();
      context.current = null;
    };
  }, [active]);

  useEffect(() => {
    setAudioError("");
    setLevel(0);
    if (!live || !audioEnabled || audioMuted) return;
    let cancelled = false;
    let stream: MediaStream | undefined;
    let disconnect: (() => void) | undefined;
    const ws = socket.current!;
    async function open() {
      try {
        context.current ??= createAudioContext();
        const ctx = context.current;
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression },
        });
        if (cancelled) return release(stream);
        disconnect = await sendAudio(ctx, stream, ws, setLevel);
        if (cancelled) return disconnect?.();
        if (ctx.state !== "running") setAudioError("Tap to resume audio.");
        stream.getAudioTracks()[0].onended = () => setAudioError("Microphone disconnected. Tap to retry.");
      } catch {
        release(stream);
        if (!cancelled) setAudioError("Microphone unavailable. Tap to retry.");
      }
    }
    void open();
    return () => {
      cancelled = true;
      disconnect?.();
      release(stream);
    };
  }, [live, startedAt, audioEnabled, audioMuted, noiseSuppression, audioAttempt]);

  return {
    video, status, controls, capabilities, cameraError, notice, audioError, level, live, active,
    startedAt, track, frameRate: track && frameRate, encoder, start, stop, update,
    retry: () => setAttempt(a => a + 1),
    pair(value: string) { pin.current = value; start(); },
    dismiss() { setNotice(""); },
    retryAudio() {
      primeAudio();
      setAudioAttempt(a => a + 1);
    },
  };
}
