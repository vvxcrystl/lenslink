import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Aperture, AudioLines, CameraOff, Grid3X3, LockKeyhole, Mic, MicOff, Moon,
  Radio, Settings2, SwitchCamera, X, Zap, ZapOff, type LucideIcon,
} from "lucide-react";
import { RESOLUTION_MAP, type ResolutionPreset } from "@lenslink/shared";
import { useCamera } from "./useCamera";

type Camera = ReturnType<typeof useCamera>;

function Timer({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return <span className="font-mono tabular-nums">{[Math.floor(seconds / 3600),
    Math.floor(seconds / 60) % 60, seconds % 60].map(x => String(x).padStart(2, "0")).join(":")}</span>;
}

function QuickButton({ icon: Icon, label, onClick, disabled, pressed }: {
  icon: LucideIcon; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean;
}) {
  return <button className="quick" onClick={onClick} disabled={disabled}
    aria-pressed={pressed} aria-label={label}>
    <span className="glass"><Icon size={21} /></span>
    <span>{label}</span>
  </button>;
}

function Sheet({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} aria-label={title} onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="sheet">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
        <button onClick={close} aria-label="Close" className="icon glass"><X size={20} /></button>
      </div>
      {children}
    </div>
  </dialog>;
}

function Slider({ label, value, display, min, max, step, change }: {
  label: string; value: number; display: string; min: number; max: number; step: number;
  change: (value: number) => void;
}) {
  return <label className="slider">
    <span className="flex justify-between">{label}<output>{display}</output></span>
    <input type="range" value={value} min={min} max={max} step={step}
      onChange={e => change(e.target.valueAsNumber)} />
  </label>;
}

function Toggle({ label, value, change }: {
  label: string; value: boolean; change: (next: boolean) => void;
}) {
  return <label className="row">{label}
    <input type="checkbox" role="switch" checked={value} onChange={e => change(e.target.checked)} />
  </label>;
}

function Settings({ camera, close }: { camera: Camera; close: () => void }) {
  const { controls: c, capabilities: hw, update } = camera;
  const bitrates = [2, 4, 6, 8, 10, 12, 16, 18, 20, 24, 30, 35, 40, 50];
  if (!bitrates.includes(c.bitrateMbps)) {
    bitrates.push(c.bitrateMbps);
    bitrates.sort((a, b) => a - b);
  }
  return <Sheet title="Camera settings" close={close}>
    <label className="row">Lens
      <select value={c.deviceId || c.facing} onChange={e => {
        const lens = hw.lenses.find(d => d.deviceId === e.target.value);
        update({
          deviceId: lens?.deviceId ?? "",
          facing: lens?.facing ?? (e.target.value === "user" ? "user" : "environment"),
          torch: false, zoom: 1,
        });
      }}>
        <option value="environment">Back camera</option>
        <option value="user">Front camera</option>
        {hw.lenses.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
      </select>
    </label>
    <label className="row">Resolution
      <select value={c.resolution} onChange={e => update({ resolution: e.target.value as ResolutionPreset })}>
        {Object.keys(RESOLUTION_MAP).map(key => <option key={key} value={key}>{key}</option>)}
      </select>
    </label>
    <label className="row">Frame rate
      <select value={c.fps} onChange={e => update({ fps: Number(e.target.value) })}>
        {[15, 24, 30, 60].map(fps => <option key={fps} value={fps}>{fps} fps</option>)}
      </select>
    </label>
    <label className="row">Bitrate
      <select value={c.bitrateMbps} onChange={e => update({ bitrateMbps: Number(e.target.value) })}>
        {bitrates.map(rate => <option key={rate} value={rate}>{rate} Mbps</option>)}
      </select>
    </label>
    <Slider label="JPEG quality" value={c.quality} display={Math.round(c.quality * 100) + "%"}
      min={0.3} max={0.98} step={0.01} change={quality => update({ quality })} />
    {hw.zoomMax > hw.zoomMin && <Slider label="Zoom" value={c.zoom} display={c.zoom.toFixed(1) + "×"}
      min={hw.zoomMin} max={hw.zoomMax} step={0.1} change={zoom => update({ zoom })} />}
    {hw.exposureSupported && <Slider label="Exposure" value={c.exposureCompensation}
      display={c.exposureCompensation.toFixed(1) + " EV"} min={-2} max={2} step={0.1}
      change={exposureCompensation => update({ exposureCompensation })} />}
    {hw.focusSupported && <>
      <Toggle label="Manual focus" value={c.focusMode === "manual"}
        change={on => update({ focusMode: on ? "manual" : "continuous" })} />
      {c.focusMode === "manual" && <Slider label="Focus distance" value={c.focusDistance}
        display={Math.round(c.focusDistance * 100) + "%"} min={0} max={1} step={0.01}
        change={focusDistance => update({ focusDistance })} />}
    </>}
    {hw.whiteBalanceSupported && <>
      <Toggle label="Manual white balance" value={c.whiteBalanceMode === "manual"}
        change={on => update({ whiteBalanceMode: on ? "manual" : "auto" })} />
      {c.whiteBalanceMode === "manual" && <Slider label="Temperature" value={c.colorTemperature}
        display={c.colorTemperature + " K"} min={2800} max={7500} step={50}
        change={colorTemperature => update({ colorTemperature })} />}
    </>}
    <Toggle label="Framing grid" value={c.gridOverlay} change={gridOverlay => update({ gridOverlay })} />
    <Toggle label="Microphone" value={c.audioEnabled}
      change={audioEnabled => update({ audioEnabled, audioMuted: false })} />
    {c.audioEnabled && <Toggle label="Noise suppression" value={c.noiseSuppression}
      change={noiseSuppression => update({ noiseSuppression })} />}
  </Sheet>;
}

function Blackout({ wake }: { wake: () => void }) {
  const last = useRef(0);
  return <button className="fixed inset-0 z-50 touch-manipulation bg-black text-sm text-neutral-600"
    onClick={e => {
      const now = Date.now();
      if (e.detail === 0 || now - last.current < 450) wake();
      last.current = now;
    }}>
    Streaming — Double-tap to wake
  </button>;
}

export function App() {
  const camera = useCamera();
  const { controls: c, capabilities: hw, status, active, live, update, cameraError, audioError, notice,
    encoder, frameRate } = camera;
  const [settings, setSettings] = useState(false);
  const muted = !c.audioEnabled || c.audioMuted;
  const sleeping = live && c.blackoutScreen;
  const pairing = status === "Pairing";
  const stopped = status === "Stopped";
  const action = active ? (live ? "Stop stream" : "Cancel") : "Start stream";
  const bars = Math.round(Math.sqrt(camera.level) * 16);
  useEffect(() => {
    if (sleeping || pairing) setSettings(false);
  }, [sleeping, pairing]);

  return <main className="viewfinder">
    <video ref={camera.video} playsInline muted autoPlay
      className="absolute inset-0 size-full object-cover" aria-label="Camera preview" />
    {c.gridOverlay && camera.track && <div className="grid-lines" aria-hidden="true" />}
    <div className="scrim absolute inset-0" />
    <header className="hud flex items-center justify-between gap-2">
      <div className="brand flex items-center gap-2 text-lg font-semibold tracking-tight">
        <Aperture className="accent" size={25} />slopCam
      </div>
      <div role="status" className="glass flex min-h-8 items-center gap-2 px-3 text-xs font-semibold">
        <span className={live ? "dot live" : "dot"} />{status}
        {live && <Timer start={camera.startedAt} />}
      </div>
      <button className="icon glass" aria-label="Camera settings" onClick={() => setSettings(true)}>
        <Settings2 size={21} />
      </button>
    </header>
    {!camera.track && <section className="standby" role="status">
      <div className="focus-mark">
        {cameraError || stopped ? <CameraOff size={31} /> : <Aperture size={36} />}
      </div>
      <h1 className="text-xl font-semibold tracking-tight">
        {cameraError ? "Can't open camera" : stopped ? "Camera off" : "Opening camera"}
      </h1>
      <p className="max-w-72 text-sm leading-5 text-zinc-300">
        {cameraError || (stopped ? "Start a stream to turn the camera back on." : "Allow camera access to preview your shot.")}
      </p>
      {cameraError && window.isSecureContext && <button className="retry glass" onClick={camera.retry}>Try again</button>}
    </section>}
    <footer className="hud">
      {!pairing && (notice || audioError) && <button role="alert" className="glass alert"
        onClick={notice ? camera.dismiss : camera.retryAudio}>{notice || audioError}{notice && <X size={17} />}</button>}
      <div className="readouts flex items-center justify-between gap-2">
        <button className="glass flex flex-col items-center justify-center whitespace-nowrap px-3 leading-tight"
          onClick={() => setSettings(true)}>
          <span>{c.resolution} · {frameRate == null ? c.fps + " fps target" : Math.round(frameRate * 10) / 10 + " fps"}</span>
          {live && encoder && <span className="accent text-[11px]" title={encoder.codec}>
            {encoder.bitrateMbps == null ? encoder.codec : `H.264 · ${encoder.bitrateMbps} Mbps`}
          </span>}
        </button>
        <button aria-label="Framing grid" aria-pressed={c.gridOverlay} className="glass icon grid-toggle"
          onClick={() => update({ gridOverlay: !c.gridOverlay })}><Grid3X3 size={17} /></button>
        {hw.zoomMax > hw.zoomMin && <button className="glass px-3" onClick={() => setSettings(true)}>
          {c.zoom.toFixed(1)}×
        </button>}
        <div className="glass ml-auto flex items-center gap-2 px-3" role="meter" aria-label="Microphone level"
          aria-valuenow={Math.round(camera.level * 100)} aria-valuemin={0} aria-valuemax={100}>
          {muted || audioError ? <MicOff size={15} /> : <AudioLines size={16} />}
          <div className="meter">{Array.from({ length: 12 }, (_, i) =>
            <i key={i} className={i < bars ? "lit" : ""} />)}</div>
        </div>
      </div>
      <div className="dock">
        <QuickButton icon={SwitchCamera} label="Flip" onClick={() => update({
          facing: c.facing === "environment" ? "user" : "environment", deviceId: "", torch: false, zoom: 1,
        })} />
        <QuickButton icon={c.torch ? Zap : ZapOff} label="Torch" disabled={!camera.track || !hw.torchSupported}
          pressed={c.torch} onClick={() => update({ torch: !c.torch })} />
        <button className="stream" aria-label={action} disabled={!!cameraError && !active}
          onClick={active ? camera.stop : camera.start}>
          <span className="ring-outer"><span className={active ? "stop" : "start"}>
            {!active && <Radio size={27} strokeWidth={2.3} />}
          </span></span>
          <span>{action}</span>
        </button>
        <QuickButton icon={muted ? MicOff : Mic} label={muted ? "Unmute" : "Mute"}
          pressed={muted} onClick={() => update({ audioEnabled: true, audioMuted: !muted })} />
        <QuickButton icon={Moon} label="Blackout" disabled={!live} onClick={() => update({ blackoutScreen: true })} />
      </div>
    </footer>
    {settings && <Settings camera={camera} close={() => setSettings(false)} />}
    {pairing && <Sheet title="Pair with slopCam" close={camera.stop}>
      <form className="flex flex-col gap-4" onSubmit={e => {
        e.preventDefault();
        camera.pair(String(new FormData(e.currentTarget).get("pin")).trim());
      }}>
        <label htmlFor="pin" className="text-sm text-zinc-300">Enter the PIN shown in slopCam.</label>
        <input id="pin" name="pin" type="text" inputMode="numeric" autoComplete="one-time-code"
          required pattern="[0-9]+" autoFocus className="rounded-xl bg-white/10 p-3 text-center text-2xl tracking-[.35em]" />
        {notice && <p role="alert" className="text-sm text-amber-200">{notice}</p>}
        <button className="pair"><LockKeyhole size={18} />Connect</button>
      </form>
    </Sheet>}
    {sleeping && <Blackout wake={() => update({ blackoutScreen: false })} />}
  </main>;
}
