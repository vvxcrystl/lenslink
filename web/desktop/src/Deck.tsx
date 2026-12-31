import {
  Aperture, Bookmark, Camera, Check, Flashlight, FlipHorizontal2, FlipVertical2,
  Grid3X3, Images, Mic, MonitorUp, Moon, Save, SlidersHorizontal, Smartphone, Sun,
  Trash2, Video, Volume2,
} from "lucide-react";
import { useState } from "react";
import { RESOLUTION_MAP, type ResolutionPreset, type VirtualCamStatus } from "@lenslink/shared";
import { CopyButton, Refresh, Segments, Select, Slider, Switch } from "./controls";
import type { Studio } from "./studio";

const tabs = { Camera, Image: SlidersHorizontal, Output: MonitorUp, Presets: Bookmark };
export type Tab = keyof typeof tabs;
const sizes = Object.keys(RESOLUTION_MAP) as ResolutionPreset[];
const percent = (value: number) => `${Math.round(value * 100)}%`;

function CameraPanel({ controls: c, patch, active }: Studio) {
  const caps = active?.capabilities;
  const phone = active?.kind === "mobile-web" || active?.kind === "android-native";
  const focusDisabled = !phone || !caps?.focusSupported;
  const whiteBalanceDisabled = !phone || !caps?.whiteBalanceSupported;
  const lenses = caps?.lenses ?? [];
  return <>
    <section className="stack">
      <h3><Video />Video</h3>
      <div className="field">Resolution
        <Segments label="Resolution" value={c.resolution} options={sizes}
          format={size => size === "4k" ? "4K" : size} change={resolution => patch({ resolution })} />
      </div>
      <div className="field">Frame rate <span className="muted">(fps)</span>
        <Segments label="Frame rate" value={c.fps} options={[15, 24, 30, 60]} change={fps => patch({ fps })} />
      </div>
      <Slider label="Quality" min={0.3} max={0.98} step={0.01} value={c.quality}
        display={percent(c.quality)} change={quality => patch({ quality })} />
    </section>
    <section className="stack">
      <h3><Aperture />Lens</h3>
      <div className="row">Camera
        <Segments label="Camera facing" value={c.facing} options={["environment", "user"] as const}
          format={facing => facing === "user" ? "Front" : "Back"}
          change={facing => patch({ facing, deviceId: "" })} />
      </div>
      {lenses.length > 0 && <Select label="Lens" value={c.deviceId || ""} onChange={event => {
        const deviceId = event.target.value;
        patch({ deviceId, facing: lenses.find(l => l.deviceId === deviceId)?.facing ?? c.facing });
      }}>
        <option value="">Default lens</option>
        {lenses.map(lens => <option key={lens.deviceId} value={lens.deviceId}>{lens.label}</option>)}
      </Select>}
      <Slider label="Zoom" min={caps?.zoomMin ?? 1} max={caps?.zoomMax ?? 10} step={0.1}
        disabled={!!caps && caps.zoomMin === caps.zoomMax} value={c.zoom}
        display={`${c.zoom.toFixed(1)}×`} change={zoom => patch({ zoom })} />
      <Slider label="Exposure" min={-2} max={2} step={0.1} value={c.exposureCompensation}
        disabled={caps?.exposureSupported === false}
        display={`${c.exposureCompensation > 0 ? "+" : ""}${c.exposureCompensation.toFixed(1)} EV`}
        change={exposureCompensation => patch({ exposureCompensation })} />
      <div className="row">Focus
        <Segments label="Focus" disabled={focusDisabled} options={["continuous", "manual"] as const} value={c.focusMode}
          format={mode => mode === "continuous" ? "Auto" : "Manual"} change={focusMode => patch({ focusMode })} />
      </div>
      {c.focusMode === "manual" && <Slider label="Focus distance" disabled={focusDisabled} min={0} max={1} step={0.01}
        value={c.focusDistance} display={percent(c.focusDistance)} change={focusDistance => patch({ focusDistance })} />}
      <div className="row">White balance
        <Segments label="White balance" disabled={whiteBalanceDisabled} options={["auto", "manual"] as const} value={c.whiteBalanceMode}
          format={mode => mode === "auto" ? "Auto" : "Manual"} change={whiteBalanceMode => patch({ whiteBalanceMode })} />
      </div>
      {c.whiteBalanceMode === "manual" && <Slider label="Temperature" disabled={whiteBalanceDisabled} min={2800} max={7500} step={50}
        value={c.colorTemperature} display={`${c.colorTemperature} K`} change={colorTemperature => patch({ colorTemperature })} />}
    </section>
    <section className="stack">
      <Switch label="Torch" checked={c.torch} disabled={caps?.torchSupported === false} change={torch => patch({ torch })}>
        <Flashlight />Torch
      </Switch>
      <Switch label="Phone screen blackout" checked={c.blackoutScreen} change={blackoutScreen => patch({ blackoutScreen })}>
        <Smartphone />Phone screen blackout
      </Switch>
      <Switch label="Grid overlay" checked={c.gridOverlay} change={gridOverlay => patch({ gridOverlay })}>
        <Grid3X3 />Grid overlay
      </Switch>
    </section>
  </>;
}

function ImagePanel({ controls: c, patch }: Studio) {
  return <>
    <section className="stack">
      <h3><Images />Orientation</h3>
      <Switch label="Mirror X" checked={c.mirrorX} change={mirrorX => patch({ mirrorX })}><FlipHorizontal2 />Mirror X</Switch>
      <Switch label="Flip Y" checked={c.flipY} change={flipY => patch({ flipY })}><FlipVertical2 />Flip Y</Switch>
      <div className="field">Rotation
        <Segments label="Rotation" options={[0, 90, 180, 270] as const} value={c.rotation}
          change={rotation => patch({ rotation })} format={angle => `${angle}°`} />
      </div>
    </section>
    <section className="stack">
      <h3><Sun />Image adjustments</h3>
      <Slider label="Brightness" min={-1} max={1} step={0.01} value={c.brightness} display={percent(c.brightness)} change={brightness => patch({ brightness })} />
      <Slider label="Contrast" min={0.5} max={2} step={0.01} value={c.contrast} display={percent(c.contrast)} change={contrast => patch({ contrast })} />
      <Slider label="Saturation" min={0} max={2} step={0.01} value={c.saturation} display={percent(c.saturation)} change={saturation => patch({ saturation })} />
      <Slider label="Sharpness" min={0} max={2} step={0.01} value={c.sharpness} display={percent(c.sharpness)} change={sharpness => patch({ sharpness })} />
      <Switch label="Low-light boost" checked={c.lowLightBoost} change={lowLightBoost => patch({ lowLightBoost })}><Moon />Low-light boost</Switch>
    </section>
    <section className="stack">
      <h3><Volume2 />Audio</h3>
      <Switch label="Audio enabled" checked={c.audioEnabled} change={audioEnabled => patch({ audioEnabled })} />
      <Switch label="Mute" checked={c.audioMuted} change={audioMuted => patch({ audioMuted })} />
      <Slider label="Gain" min={0} max={2} step={0.01} value={c.audioGain} display={percent(c.audioGain)} change={audioGain => patch({ audioGain })} />
      <Switch label="Noise suppression" checked={c.noiseSuppression} change={noiseSuppression => patch({ noiseSuppression })} />
    </section>
  </>;
}

function OutputPanel({ state, action }: Studio) {
  const cam = state?.virtualCam;
  const mic = state?.virtualMic;
  const [selected, setSelected] = useState("");
  const [format, setFormat] = useState<VirtualCamStatus["pixelFormat"]>();
  if (!state || !cam || !mic) return <section>Waiting for output devices…</section>;
  const devices = cam.devices.filter(device => device.isLoopback);
  const devicePath = cam.active ? cam.devicePath : devices.find(device => device.path === selected)?.path ?? devices.find(device => !device.busy)?.path;
  const pixelFormat = cam.active ? cam.pixelFormat : format ?? cam.pixelFormat;
  return <>
    <section className="stack">
      <div className="row"><h3><Video />Virtual camera</h3>
        <Refresh label="Refresh V4L2 devices" run={() => action("v4l2/refresh", {}, "Video devices refreshed")} />
      </div>
      {!cam.loopbackLoaded && <div className="setup">
        <p>Load the V4L2 loopback module in a terminal, then refresh the device list.</p>
        <div className="row mt-2"><code>{cam.setupCommand}</code><CopyButton label="Copy setup command" value={cam.setupCommand} /></div>
      </div>}
      <div className="field">V4L2 device
        <Select label="V4L2 device" disabled={cam.active || !devices.length} value={devicePath ?? ""} onChange={e => setSelected(e.target.value)}>
          {!devicePath && <option value="">No available device</option>}
          {devices.map(device => <option key={device.path} value={device.path} disabled={device.busy}>
            {device.path} · {device.label}{device.busy ? " (busy)" : ""}
          </option>)}
        </Select>
      </div>
      <div className="row">Pixel format
        <Select label="Pixel format" value={pixelFormat} disabled={cam.active} onChange={e => setFormat(e.target.value as typeof pixelFormat)}>
          <option>yuyv422</option><option>yuv420p</option>
        </Select>
      </div>
      {cam.lastError && (cam.loopbackLoaded || !cam.lastError.includes(cam.setupCommand)) && <p className="error">{cam.lastError}</p>}
      <button className="button primary" disabled={!cam.active && !devicePath}
        onClick={() => cam.active ? action("v4l2/stop") : action("v4l2/start", { devicePath, pixelFormat })}>
        {cam.active ? "Stop" : "Start"} virtual camera
      </button>
    </section>
    <section className="stack">
      <div className="row"><h3><Mic />Virtual mic</h3>
        <span className="badge">{mic.backend === "pipewire" ? "PipeWire" : mic.backend === "pulseaudio" ? "PulseAudio" : "No backend"}</span>
      </div>
      {mic.sourceName && <code>{mic.sourceName}</code>}
      {mic.lastError && <p className="error">{mic.lastError}</p>}
      <button className="button primary" onClick={() => action(mic.active ? "mic/stop" : "mic/start")}>
        {mic.active ? "Stop" : "Start"} virtual mic
      </button>
    </section>
    <section className="stack">
      <h3><Camera />Recent snapshots</h3>
      {state.recentSnapshots.length ? <div className="grid grid-cols-2 gap-2">
        {state.recentSnapshots.map(shot => <a href={shot.url} target="_blank" rel="noreferrer" key={shot.id} title={shot.filePath}>
          <img loading="lazy" className="rounded w-full aspect-video object-cover" src={shot.url} alt={`Snapshot ${new Date(shot.createdAt).toLocaleString()}`} />
        </a>)}
      </div> : <p className="muted">No snapshots yet</p>}
    </section>
    {state.recording.filePath && <section className="stack">
      <h3>Recording file</h3><div className="row"><code>{state.recording.filePath}</code>
        <CopyButton label="Copy recording path" value={state.recording.filePath} /></div>
    </section>}
  </>;
}

function PresetPanel({ state, controls, action, patch }: Studio) {
  return <>
    <form className="stack" onSubmit={async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const data = new FormData(form);
      if (await action("presets", { name: data.get("name"), description: data.get("description"), controls }, "Preset saved")) form.reset();
    }}>
      <h3><Save />Save current preset</h3>
      <input required pattern=".*\S.*" name="name" aria-label="Preset name" placeholder="Preset name" />
      <input name="description" aria-label="Preset description" placeholder="Description (optional)" />
      <button className="button primary">Save preset</button>
    </form>
    {[false, true].map(builtIn => {
      const items = state?.presets.filter(item => !!item.builtIn === builtIn);
      return items?.length ? <section key={String(builtIn)} className="stack">
        <h3>{builtIn ? "Built-in presets" : "Your presets"}</h3>
        {items.map(item => {
          const applied = Object.entries(item.controls).every(([key, value]) => controls[key as keyof typeof controls] === value);
          return <div className="preset" key={item.id}>
            <button aria-pressed={applied} onClick={() => patch({ deviceId: "", ...item.controls })}>
              <span className="row">{item.name}{applied && <Check className="good" />}</span>
              <small>{item.description || `${item.controls.resolution} · ${item.controls.fps} fps`}</small>
            </button>
            {!builtIn && <button className="icon" title={`Delete ${item.name}`} onClick={() => {
              if (window.confirm(`Delete “${item.name}”?`)) void action(`presets/${encodeURIComponent(item.id)}`, {}, "Preset deleted");
            }}><Trash2 /></button>}
          </div>;
        })}
      </section> : null;
    })}
  </>;
}

export function Deck({ studio, tab, choose }: { studio: Studio; tab: Tab; choose: (tab: Tab) => void }) {
  const Panel = { Camera: CameraPanel, Image: ImagePanel, Output: OutputPanel, Presets: PresetPanel }[tab];
  return <aside className="deck rail" id="deck">
    <nav className="tabs" aria-label="Control deck">
      {(Object.keys(tabs) as Tab[]).map(name => {
        const Icon = tabs[name];
        return <button key={name} onClick={() => choose(name)} aria-pressed={name === tab}><Icon />{name}</button>;
      })}
    </nav>
    <div key={tab} className="scroll"><fieldset disabled={!studio.online}><Panel {...studio} /></fieldset></div>
  </aside>;
}
