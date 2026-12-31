import { useEffect, useRef, useState } from "react";
import {
  Camera, Check, ChevronRight, CircleAlert, Flashlight, FlipHorizontal2, Mic, MicOff, RotateCw,
  Settings, SwitchCamera, Video, X,
} from "lucide-react";
import type { RecordingStatus, RotationDegrees } from "@lenslink/shared";
import { CopyButton, Refresh } from "./controls";
import { SettingsDrawer, useOutputSettings, type OutputSettings } from "./Settings";
import { EmptyStage, SourcePicker, usePairing } from "./Sources";
import { useStudio, type Studio } from "./studio";

function Clock({ recording }: { recording: RecordingStatus }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  const seconds = recording.startedAt ? Math.max(0, Math.floor((now - recording.startedAt) / 1000)) : recording.durationSec;
  const parts = [Math.floor(seconds / 60) % 60, Math.floor(seconds % 60)];
  if (seconds >= 3600) parts.unshift(Math.floor(seconds / 3600));
  return <span>{parts.map(n => String(n).padStart(2, "0")).join(":")}</span>;
}

function Outputs({ studio, output }: { studio: Studio; output: OutputSettings }) {
  const { state, action, online, frame, active } = studio;
  const cam = state?.virtualCam;
  const mic = state?.virtualMic;
  const { devicePath, pixelFormat } = output;
  const setup = !cam?.active && (!cam?.loopbackLoaded || !devicePath);
  const stats = state?.telemetry.sourceId === active?.id ? state?.telemetry : undefined;
  const shortEdge = frame && Math.min(frame.width, frame.height);
  return <div className="outputs">
    {frame && <span className="readout">
      <span>{shortEdge === 2160 ? "4K" : `${shortEdge}p`}</span>
      {stats && stats.fps > 0 && <>
        <span>{Math.round(stats.fps)} fps</span>
        <span>{Math.round(stats.bitrateKbps / 100) / 10} Mbps</span>
        <span>{Math.round(stats.latencyMs)} ms</span>
      </>}
    </span>}
    <button className="pill" aria-label="Virtual cam" title="Virtual cam" aria-pressed={online && !!cam?.active} disabled={!online}
      popoverTarget={setup ? "setup" : undefined}
      onClick={setup ? undefined : () => cam?.active ? action("v4l2/stop") : action("v4l2/start", { devicePath, pixelFormat })}>
      <Video /><span>Virtual cam</span><i />
    </button>
    <button className="pill" aria-label="Virtual mic" title="Virtual mic" aria-pressed={online && !!mic?.active} disabled={!online}
      onClick={() => action(mic?.active ? "mic/stop" : "mic/start")}>
      <Mic /><span>Virtual mic</span><i />
    </button>
    {setup && cam && <div className="popover" id="setup" role="dialog" aria-label="Virtual camera setup" popover="auto">
      <div className="row"><h2>Virtual camera</h2>
        <button className="icon" aria-label="Close" popoverTarget="setup" popoverTargetAction="hide"><X /></button>
      </div>
      {!cam.loopbackLoaded ? <>
        <p>Load v4l2loopback in a terminal, then refresh the device list.</p>
        <div className="command"><code>lenslink-setup-v4l2</code><CopyButton value="lenslink-setup-v4l2" label="Copy setup command" /></div>
        <details><summary>Use modprobe instead<ChevronRight /></summary>
          <div className="command"><code>{cam.setupCommand}</code><CopyButton value={cam.setupCommand} label="Copy modprobe command" /></div>
        </details>
      </> : <p>{cam.lastError || "No loopback device is available. Close other camera apps, then refresh the device list."}</p>}
      <div className="row">Refresh devices<Refresh label="Refresh V4L2 devices" run={() => action("v4l2/refresh", {}, "Video devices refreshed")} /></div>
    </div>}
  </div>;
}

function Dock({ studio, output }: { studio: Studio; output: OutputSettings }) {
  const { state, controls: c, action, patch, signal, online, active } = studio;
  const recording = state?.recording;
  const muted = !c.audioEnabled || c.audioMuted;
  const phone = active?.kind === "mobile-web" || active?.kind === "android-native";
  return <div className="dock" role="group" aria-label="Preview controls">
    <button aria-label="Flip camera" disabled={!online || !phone}
      onClick={() => patch({ facing: c.facing === "user" ? "environment" : "user", deviceId: "" })}><SwitchCamera /></button>
    <button aria-label="Mirror" disabled={!online} aria-pressed={c.mirrorX}
      onClick={() => patch({ mirrorX: !c.mirrorX })}><FlipHorizontal2 /></button>
    <button aria-label="Rotate" disabled={!online}
      onClick={() => patch({ rotation: (c.rotation + 90) % 360 as RotationDegrees })}><RotateCw /></button>
    <button aria-label="Torch" disabled={!online || !active?.capabilities?.torchSupported} aria-pressed={!!active?.capabilities?.torchSupported && c.torch}
      onClick={() => patch({ torch: !c.torch })}><Flashlight /></button>
    <i />
    <button aria-label={muted ? "Unmute mic" : "Mute mic"} disabled={!online} aria-pressed={muted}
      onClick={() => patch({ audioEnabled: true, audioMuted: !muted })}>{muted ? <MicOff /> : <Mic />}</button>
    <button aria-label="Snapshot" disabled={!signal}
      onClick={() => action("snapshot", {}, "Snapshot saved")}><Camera /></button>
    <button className="record" aria-label={recording?.active ? "Stop recording" : "Record"} aria-pressed={!!recording?.active}
      disabled={!online || (!recording?.active && !signal)}
      onClick={() => recording?.active ? action("recording/stop", {}, "Recording saved") : action("recording/start", { format: output.recordFormat })}>
      <i />{recording?.active && <Clock recording={recording} />}
    </button>
    <i />
    <button aria-label="Settings" popoverTarget="settings"><Settings /></button>
  </div>;
}

function Preview({ studio }: { studio: Studio }) {
  const { controls: c, frame, canvas } = studio;
  const rotated = c.rotation % 180 !== 0;
  const ratio = frame ? frame.width / frame.height : 1;
  const fullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      studio.notify("Fullscreen is unavailable in this window.", true);
    }
  };
  return <div className="preview" hidden={!frame} onDoubleClick={fullscreen}>
    <div className="image" style={{
      width: rotated ? `min(100cqh, ${100 * ratio}cqw)` : `min(100cqw, ${100 * ratio}cqh)`,
      aspectRatio: ratio,
      transform: `rotate(${c.rotation}deg) scale(${c.mirrorX ? -1 : 1}, ${c.flipY ? -1 : 1})`,
    }}>
      <canvas ref={canvas} aria-label="Live camera preview" style={{
        filter: `brightness(${1 + c.brightness + (c.lowLightBoost ? 0.12 : 0)}) contrast(${c.contrast}) saturate(${c.saturation})`,
      }} />
      {c.gridOverlay && <div className="thirds" />}
    </div>
  </div>;
}

function Notice({ studio }: { studio: Studio }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.showPopover(); }, [studio.notice]);
  return <div ref={ref} popover="manual" role="status" className="notice">
    {studio.notice?.error ? <CircleAlert className="error" /> : <Check className="good" />}
    {studio.notice?.message}<button className="icon" aria-label="Dismiss" onClick={studio.dismiss}><X /></button>
  </div>;
}

export function App() {
  const studio = useStudio();
  const pairing = usePairing();
  const output = useOutputSettings(studio);
  return <div className="studio">
    <header>
      <div className="brand">
        <svg viewBox="0 0 30 24" fill="none" stroke="currentColor" strokeWidth="2.6" aria-hidden="true">
          <circle cx="10.5" cy="12" r="8.6" /><circle cx="19.5" cy="12" r="8.6" />
        </svg>
        slopCam
      </div>
      <SourcePicker studio={studio} {...pairing} />
      <Outputs studio={studio} output={output} />
    </header>
    <main>
      <Preview studio={studio} />
      {!studio.signal && <EmptyStage studio={studio} {...pairing} />}
      <Dock studio={studio} output={output} />
    </main>
    <SettingsDrawer studio={studio} output={output} />
    {studio.notice && <Notice studio={studio} />}
  </div>;
}
