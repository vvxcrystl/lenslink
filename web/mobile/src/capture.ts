import {
  BinaryFrameType, DEFAULT_CAMERA_CONTROLS, encodeBinaryFrame, RESOLUTION_MAP,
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
    width: { ideal: width },
    height: { ideal: height },
    frameRate: c.fps >= 60 ? { min: 55, ideal: 60 } : { min: Math.min(30, c.fps), ideal: c.fps },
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

const canSend = (ws: WebSocket) =>
  ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= 4 * 1024 * 1024;

const h264Codecs = [
  "avc1.640033", "avc1.640032", "avc1.64002a",
  "avc1.4d0032", "avc1.4d002a", "avc1.42002a",
];

export type EncoderInfo = { codec: string; bitrateMbps?: number };
type EncoderTarget = { width: number; height: number; framerate: number; bitrate: number };

export function sendVideo(
  video: HTMLVideoElement, ws: WebSocket, controls: () => CameraControls,
  onEncoder: (info: EncoderInfo | undefined) => void,
) {
  const byFrame = typeof video.requestVideoFrameCallback === "function";
  let stopped = false;
  let handle = 0;
  let next = 0;
  let encoder: VideoEncoder | undefined;
  let target: EncoderTarget | undefined;
  let forceKeyFrame = true;
  let framesSinceKey = 0;
  let jpeg: CanvasRenderingContext2D | null = null;
  let inFlight = 0;

  function closeEncoder() {
    if (encoder && encoder.state !== "closed") encoder.close();
    encoder = undefined;
    target = undefined;
  }

  function fallback() {
    closeEncoder();
    jpeg = document.createElement("canvas").getContext("2d", { alpha: false, desynchronized: true });
    onEncoder({ codec: "JPEG" });
  }

  function sendJpeg(ctx: CanvasRenderingContext2D, width: number, height: number, quality: number) {
    if (inFlight >= 2) return;
    if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
      ctx.canvas.width = width;
      ctx.canvas.height = height;
    }
    ctx.drawImage(video, 0, 0);
    inFlight++;
    ctx.canvas.toBlob(async blob => {
      try {
        if (!blob || stopped) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (!stopped && canSend(ws)) {
          ws.send(encodeBinaryFrame(BinaryFrameType.VideoJpeg, Date.now(), width, height, bytes));
        }
      } finally {
        inFlight--;
      }
    }, "image/jpeg", Math.min(0.82, quality));
  }

  async function configure(settings: EncoderTarget, start = 0) {
    for (let i = start; i < h264Codecs.length; i++) {
      const config: VideoEncoderConfig = {
        ...settings, codec: h264Codecs[i],
        bitrateMode: "variable", latencyMode: "realtime",
        hardwareAcceleration: "prefer-hardware", avc: { format: "annexb" },
      };
      try {
        const { supported } = await VideoEncoder.isConfigSupported(config);
        // A settings change or disconnect can supersede an outstanding probe.
        if (target !== settings) return;
        if (!supported) continue;
        const candidate = new VideoEncoder({
          output(chunk) {
            if (candidate !== encoder) return;
            if (!canSend(ws)) {
              forceKeyFrame = true;
              return;
            }
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            ws.send(encodeBinaryFrame(BinaryFrameType.VideoH264, Date.now(),
              settings.width, settings.height, bytes));
          },
          error() {
            if (candidate !== encoder) return;
            encoder = undefined;
            onEncoder(undefined);
            void configure(settings, i + 1);
          },
        });
        encoder = candidate;
        encoder.configure(config);
        forceKeyFrame = true;
        onEncoder({ codec: config.codec, bitrateMbps: settings.bitrate / 1_000_000 });
        return;
      } catch {
        if (target !== settings) return;
        if (encoder && encoder.state !== "closed") encoder.close();
        encoder = undefined;
      }
    }
    fallback();
  }

  function prepareEncoder(c: CameraControls) {
    const width = video.videoWidth & ~1;
    const height = video.videoHeight & ~1;
    if (!width || !height) return;
    const bitrateMbps = c.bitrateMbps ?? DEFAULT_CAMERA_CONTROLS.bitrateMbps;
    const bitrate = Math.round(Math.max(2, Math.min(50, bitrateMbps)) * 1_000_000);
    if (target?.width === width && target.height === height &&
        target.framerate === c.fps && target.bitrate === bitrate) return;
    closeEncoder();
    onEncoder(undefined);
    target = { width, height, framerate: c.fps, bitrate };
    void configure(target);
  }

  function schedule() {
    handle = byFrame ? video.requestVideoFrameCallback(frame) : requestAnimationFrame(frame);
  }

  function frame(now: number) {
    if (stopped) return;
    schedule();
    if (!canSend(ws) || video.readyState < 2) return;
    const { videoWidth: width, videoHeight: height } = video;
    if (width < 2 || height < 2) return;

    const c = controls();
    const { fps, quality } = c;
    if (fps < 60) {
      const interval = 1000 / fps;
      if (now + interval * 0.15 < next) return;
      next = (now - next >= interval ? now : next) + interval;
    }
    if (jpeg) return sendJpeg(jpeg, width, height, quality);

    prepareEncoder(c);
    if (!encoder || encoder.encodeQueueSize > 1) return;

    let vf: VideoFrame | undefined;
    try {
      vf = new VideoFrame(video, { timestamp: Math.round(now * 1000) });
      const keyFrame = forceKeyFrame || framesSinceKey >= fps * 2;
      encoder.encode(vf, { keyFrame });
      forceKeyFrame = false;
      framesSinceKey = keyFrame ? 1 : framesSinceKey + 1;
    } catch {
      fallback();
    } finally {
      vf?.close();
    }
  }

  if (typeof VideoEncoder !== "function" || typeof VideoFrame !== "function") fallback();
  else prepareEncoder(controls());
  schedule();
  return {
    requestKeyFrame() { forceKeyFrame = true; },
    stop() {
      stopped = true;
      if (byFrame) video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
      closeEncoder();
      onEncoder(undefined);
    },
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
