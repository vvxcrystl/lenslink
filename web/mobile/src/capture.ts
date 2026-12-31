import {
  BinaryFrameType, encodeBinaryFrame, RESOLUTION_MAP,
  type CameraCapabilities, type CameraControls,
} from "@lenslink/shared";

export const unknownCamera: CameraCapabilities = {
  lenses: [], zoomMin: 1, zoomMax: 1, torchSupported: false,
  exposureSupported: false, focusSupported: false, whiteBalanceSupported: false,
};

type Range = { min: number; max: number; step?: number };
type Hardware = {
  zoom?: Range;
  torch?: boolean;
  exposureCompensation?: Range;
  focusMode?: string[];
  focusDistance?: Range;
  whiteBalanceMode?: string[];
  colorTemperature?: Range;
};

export function videoConstraints(c: CameraControls): MediaTrackConstraints {
  const { width, height } = RESOLUTION_MAP[c.resolution];
  return {
    width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: c.fps },
    ...(c.deviceId ? { deviceId: { exact: c.deviceId } } : { facingMode: { ideal: c.facing } }),
  };
}

function hardware(track: MediaStreamTrack): Hardware {
  try {
    return (track.getCapabilities?.() as Hardware) ?? {};
  } catch {
    return {};
  }
}

export async function inspectCamera(track: MediaStreamTrack): Promise<CameraCapabilities> {
  const hw = hardware(track);
  const current = track.getSettings();
  const devices = await navigator.mediaDevices.enumerateDevices?.().catch(() => []) ?? [];
  const lenses = devices.filter(d => d.kind === "videoinput" && d.deviceId).map((d, i) => {
    const front = d.deviceId === current.deviceId && current.facingMode
      ? current.facingMode === "user" : /front|user|facetime/i.test(d.label);
    return {
      deviceId: d.deviceId, label: d.label || `Camera ${i + 1}`,
      facing: front ? "user" as const : "environment" as const,
    };
  });
  return {
    lenses, zoomMin: hw.zoom?.min ?? 1, zoomMax: hw.zoom?.max ?? 1,
    torchSupported: !!hw.torch, exposureSupported: !!hw.exposureCompensation,
    focusSupported: !!hw.focusMode?.includes("manual") && !!hw.focusDistance,
    whiteBalanceSupported: !!hw.whiteBalanceMode?.includes("manual") && !!hw.colorTemperature,
  };
}

function fit(value: number, { min, max, step }: Range) {
  const rounded = step ? min + Math.round((value - min) / step) * step : value;
  return Math.max(min, Math.min(max, rounded));
}

export async function applyCamera(track: MediaStreamTrack, c: CameraControls) {
  const hw = hardware(track);
  const advanced: Record<string, string | boolean | number>[] = [];
  if (hw.zoom) advanced.push({ zoom: fit(c.zoom, hw.zoom) });
  if (hw.torch) advanced.push({ torch: c.torch });
  if (hw.exposureCompensation) {
    advanced.push({ exposureCompensation: fit(c.exposureCompensation, hw.exposureCompensation) });
  }
  if (hw.focusMode?.includes(c.focusMode)) {
    const range = hw.focusDistance;
    advanced.push({
      focusMode: c.focusMode,
      ...(range && c.focusMode === "manual" && {
        focusDistance: fit(range.min + c.focusDistance * (range.max - range.min), range),
      }),
    });
  }
  const wb = c.whiteBalanceMode === "auto" ? "continuous" : "manual";
  if (hw.whiteBalanceMode?.includes(wb)) {
    advanced.push({
      whiteBalanceMode: wb,
      ...(hw.colorTemperature && wb === "manual" && {
        colorTemperature: fit(c.colorTemperature, hw.colorTemperature),
      }),
    });
  }
  if (advanced.length) await track.applyConstraints({ advanced });
}

const canSend = (ws: WebSocket) => ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= 512 * 1024;

export function sendVideo(video: HTMLVideoElement, ws: WebSocket, controls: () => CameraControls) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false })!;
  let busy = false;
  let stopped = false;
  let next = 0;
  let handle: number;
  const byFrame = typeof video.requestVideoFrameCallback === "function";
  function schedule() {
    handle = byFrame ? video.requestVideoFrameCallback(frame) : requestAnimationFrame(frame);
  }
  function frame(now: number) {
    schedule();
    if (busy || now + 1 < next || !canSend(ws) || video.readyState < 2) return;
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height) return;
    const { fps, quality } = controls();
    const interval = 1000 / fps;
    next = (now - next >= interval ? now : next) + interval;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.drawImage(video, 0, 0);
    busy = true;
    canvas.toBlob(async blob => {
      try {
        if (!blob || stopped) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!stopped && canSend(ws)) {
          ws.send(encodeBinaryFrame(BinaryFrameType.VideoJpeg, Date.now(), width, height, bytes));
        }
      } finally {
        busy = false;
      }
    }, "image/jpeg", quality);
  }
  schedule();
  return () => {
    stopped = true;
    if (byFrame) video.cancelVideoFrameCallback(handle);
    else cancelAnimationFrame(handle);
  };
}

export function createAudioContext() {
  try {
    return new AudioContext({ sampleRate: 48000 });
  } catch {
    return new AudioContext();
  }
}

export async function sendAudio(
  context: AudioContext, stream: MediaStream, ws: WebSocket, level: (rms: number) => void,
) {
  await context.audioWorklet.addModule(new URL("./pcm-worklet.js", import.meta.url));
  if (context.state === "closed" || !stream.active) return;
  const source = context.createMediaStreamSource(stream);
  const processor = new AudioWorkletNode(context, "lenslink-pcm", {
    channelCount: 1, channelCountMode: "explicit",
  });
  let lastMeter = 0;
  processor.port.onmessage = ({ data: { pcm, rms } }) => {
    if (canSend(ws) && stream.active) {
      ws.send(encodeBinaryFrame(BinaryFrameType.AudioPcm16, Date.now(),
        Math.round(context.sampleRate / 100), 1, pcm));
    }
    if (performance.now() - lastMeter > 66) {
      lastMeter = performance.now();
      level(rms);
    }
  };
  source.connect(processor).connect(context.destination);
  return () => {
    processor.port.close();
    processor.disconnect();
    source.disconnect();
  };
}
