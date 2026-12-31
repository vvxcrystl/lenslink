import {
  Aperture, Bookmark, Camera, Check, ChevronRight, FlipVertical2, Grid3X3, Images,
  Mic, Moon, ShieldCheck, Smartphone, Trash2, Video, X,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { RESOLUTION_MAP, type ResolutionPreset, type VirtualCamStatus } from "@lenslink/shared";
import { CopyButton, Refresh, Segments, Select, Slider, Switch } from "./controls";
import type { Studio } from "./studio";

const sizes = Object.keys(RESOLUTION_MAP) as ResolutionPreset[];
const percent = (value: number) => `${Math.round(value * 100)}%`;

function CameraPanel({ controls: c, patch, active }: Studio) {
  const caps = active?.capabilities;
  const phone = active?.kind === "mobile-web" || active?.kind === "android-native";
  const focusDisabled = !phone || !caps?.focusSupported;
  const whiteBalanceDisabled = !phone || !caps?.whiteBalanceSupported;
  const lenses = caps?.lenses ?? [];
  return <>
    <Section title="Video" icon={<Video />} expanded>
      <div className="field">Resolution
        <Segments label="Resolution" value={c.resolution} options={sizes}
          format={size => size === "4k" ? "4K" : size} change={resolution => patch({ resolution })} />
      </div>
      <div className="field">Frame rate <span className="muted">(fps)</span>
        <Segments label="Frame rate" value={c.fps} options={[15, 24, 30, 60]} change={fps => patch({ fps })} />
      </div>
      <div className="field">Bitrate <span className="muted">(Mbps)</span>
        <Segments label="Bitrate" value={c.bitrateMbps} options={[4, 8, 16, 24, 35]}
          change={bitrateMbps => patch({ bitrateMbps })} />
      </div>
      <Slider label="Quality" min={0.3} max={0.98} step={0.01} value={c.quality}
        display={percent(c.quality)} change={quality => patch({ quality })} />
      <Switch label="Grid overlay" checked={c.gridOverlay} change={gridOverlay => patch({ gridOverlay })}>
        <Grid3X3 />Grid overlay
      </Switch>
      <Switch label="Flip vertically" checked={c.flipY} change={flipY => patch({ flipY })}><FlipVertical2 />Flip vertically</Switch>
    </Section>
    <Section title="Lens" icon={<Aperture />}>
      {!phone && <p>Connect a phone to adjust the lens.</p>}
      <div className="row">Camera
        <Segments label="Camera facing" disabled={!phone} value={c.facing} options={["environment", "user"] as const}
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
        disabled={!phone || !caps || caps.zoomMin >= caps.zoomMax} value={c.zoom}
        display={`${c.zoom.toFixed(1)}×`} change={zoom => patch({ zoom })} />
      <Slider label="Exposure" min={-2} max={2} step={0.1} value={c.exposureCompensation}
        disabled={!phone || !caps?.exposureSupported}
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
      <Switch label="Dim phone screen" disabled={!phone} checked={c.blackoutScreen} change={blackoutScreen => patch({ blackoutScreen })}>
        <Smartphone />Dim phone screen
      </Switch>
    </Section>
  </>;
}

function ImagePanel({ controls: c, patch, state, signal }: Studio) {
  const mic = state?.virtualMic;
  const level = signal && c.audioEnabled && !c.audioMuted ? state?.telemetry.audioLevel ?? 0 : 0;
  return <>
    <Section title="Image" icon={<Images />}>
      <Slider label="Brightness" min={-1} max={1} step={0.01} value={c.brightness} display={percent(c.brightness)} change={brightness => patch({ brightness })} />
      <Slider label="Contrast" min={0.5} max={2} step={0.01} value={c.contrast} display={percent(c.contrast)} change={contrast => patch({ contrast })} />
      <Slider label="Saturation" min={0} max={2} step={0.01} value={c.saturation} display={percent(c.saturation)} change={saturation => patch({ saturation })} />
      <Slider label="Sharpness" min={0} max={2} step={0.01} value={c.sharpness} display={percent(c.sharpness)} change={sharpness => patch({ sharpness })} />
      <Switch label="Low-light boost" checked={c.lowLightBoost} change={lowLightBoost => patch({ lowLightBoost })}><Moon />Low-light boost</Switch>
    </Section>
    <Section title="Audio" icon={<Mic />}>
      <div className="row">Input level<meter aria-label="Audio level" min={-60} max={0} value={Math.max(-60, 20 * Math.log10(level))} /></div>
      <Switch label="Audio enabled" checked={c.audioEnabled} change={audioEnabled => patch({ audioEnabled })} />
      <Slider label="Gain" min={0} max={2} step={0.01} value={c.audioGain} display={percent(c.audioGain)} change={audioGain => patch({ audioGain })} />
      <Switch label="Noise gate" checked={c.noiseSuppression} change={noiseSuppression => patch({ noiseSuppression })} />
      {mic && <small>{mic.backend === "pipewire" ? "PipeWire" : mic.backend === "pulseaudio" ? "PulseAudio" : "No audio backend detected"} {mic.sourceName}</small>}
      {mic?.lastError && <p className="error">{mic.lastError}</p>}
    </Section>
  </>;
}

export function useOutputSettings({ state }: Studio) {
  const cam = state?.virtualCam;
  const [selected, setSelected] = useState("");
  const [format, setFormat] = useState<VirtualCamStatus["pixelFormat"]>("yuv420p");
  const [recordFormat, setRecordFormat] = useState("mp4");
  const devices = cam?.devices.filter(device => device.isLoopback) ?? [];
  const available = devices.filter(device => !device.busy);
  const devicePath = cam?.active ? cam.devicePath : available.find(device => device.path === selected)?.path ?? available[0]?.path;
  const pixelFormat = cam?.active ? cam.pixelFormat : format;
  return { devices, devicePath, pixelFormat, recordFormat, setSelected, setFormat, setRecordFormat };
}

export type OutputSettings = ReturnType<typeof useOutputSettings>;
type SettingsProps = { studio: Studio; output: OutputSettings };

function OutputPanel({ studio: { state, action }, output }: SettingsProps) {
  if (!state) return null;
  const { virtualCam: cam, recording, connection } = state;
  const { devicePath, devices, pixelFormat, setSelected, setFormat, recordFormat, setRecordFormat } = output;
  return <>
    <Section title="Virtual camera" icon={<Video />}>
      <div className="row">V4L2 device
        <Refresh label="Refresh V4L2 devices" run={() => action("v4l2/refresh", {}, "Video devices refreshed")} />
      </div>
      <Select label="V4L2 device" disabled={cam.active || !devices.length} value={devicePath ?? ""} onChange={e => setSelected(e.target.value)}>
        {!devicePath && <option value="">No available device</option>}
        {devices.map(device => <option key={device.path} value={device.path} disabled={device.busy}>
          {device.label} ({device.path}){device.busy ? " (busy)" : ""}
        </option>)}
      </Select>
      <div className="row">Pixel format
        <Segments label="Pixel format" value={pixelFormat} disabled={cam.active}
          options={["yuv420p", "yuyv422"] as const} change={setFormat} />
      </div>
      {!cam.loopbackLoaded ? <p>Click Virtual cam in the top bar for setup instructions.</p>
        : cam.lastError && <p className="error">{cam.lastError}</p>}
      <small>If Discord/Vesktop was already open, quit it from the tray and reopen it to see the camera.</small>
    </Section>
    <Section title="Pairing" icon={<ShieldCheck />}>
      <Switch label="Require PIN" checked={connection.pinRequired}
        change={pinRequired => action("pairing/pin", { pinRequired, regenerate: false })} />
      {connection.pinRequired && <div className="row pin">Pairing PIN <strong>{connection.pairingPin}</strong>
        <Refresh label="Generate a new PIN" run={() => action("pairing/pin", { pinRequired: true, regenerate: true })} />
      </div>}
    </Section>
    <Section title="Recording and snapshots" icon={<Camera />}>
      <div className="row">Recording format
        <Select label="Recording format" value={recording.active ? recording.format : recordFormat} disabled={recording.active}
          onChange={e => setRecordFormat(e.target.value)}>
          <option value="mp4">MP4</option><option value="webm">WebM</option>
        </Select>
      </div>
      {recording.filePath && <div className="command"><code>{recording.filePath}</code>
        <CopyButton label="Copy recording path" value={recording.filePath} /></div>}
      <h3>Recent snapshots</h3>
      {state.recentSnapshots.length ? <div className="snapshots">
        {state.recentSnapshots.map(shot => <a href={shot.url} target="_blank" rel="noreferrer" key={shot.id} title={shot.filePath}>
          <img loading="lazy" src={shot.url} alt={`Snapshot ${new Date(shot.createdAt).toLocaleString()}`} />
        </a>)}
      </div> : <p>No snapshots yet</p>}
    </Section>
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
              <small>{item.description || `${item.controls.resolution} ${item.controls.fps} fps`}</small>
            </button>
            {!builtIn && <button className="icon" title={`Delete ${item.name}`} onClick={() => {
              if (window.confirm(`Delete "${item.name}"?`)) void action(`presets/${encodeURIComponent(item.id)}`, {}, "Preset deleted");
            }}><Trash2 /></button>}
          </div>;
        })}
      </section> : null;
    })}
  </>;
}

function Section({ title, icon, expanded, children }: {
  title: string; icon: ReactNode; expanded?: boolean; children: ReactNode;
}) {
  return <details open={expanded}>
    <summary>{icon}{title}<ChevronRight /></summary>
    <div className="stack">{children}</div>
  </details>;
}

export function SettingsDrawer({ studio, output }: SettingsProps) {
  const stats = studio.signal && studio.state?.telemetry;
  return <aside id="settings" popover="auto" aria-label="Settings">
    <div className="row">
      <h2>Settings</h2>
      <button className="icon" aria-label="Close settings" popoverTarget="settings" popoverTargetAction="hide"><X /></button>
    </div>
    {!studio.online && <p>Waiting for slopCam to reconnect…</p>}
    <fieldset disabled={!studio.online}>
      <CameraPanel {...studio} />
      <ImagePanel {...studio} />
      <OutputPanel studio={studio} output={output} />
      <Section title="Presets" icon={<Bookmark />}><PresetPanel {...studio} /></Section>
      {stats && <Section title="Stream details" icon={<Video />}>
        <div className="row">Resolution<span>{stats.width} × {stats.height}</span></div>
        <div className="row">Frame rate<span>{stats.fps.toFixed(1)} fps</span></div>
        <div className="row">Bitrate<span>{stats.bitrateKbps} kbps</span></div>
        <div className="row">Latency<span>{stats.latencyMs} ms</span></div>
        <div className="row">Dropped frames<span>{stats.framesDropped}</span></div>
      </Section>}
    </fieldset>
  </aside>;
}
