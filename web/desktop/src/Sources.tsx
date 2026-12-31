import {
  Cable, CameraOff, ChevronRight, MonitorPlay, Plus, QrCode, RefreshCw,
  Smartphone, Unplug, Usb, Video, Wifi, X,
} from "lucide-react";
import { type CameraSourceInfo, type ConnectionInfo, RESOLUTION_MAP, type ResolutionPreset, type StreamTelemetry } from "@lenslink/shared";
import { useState, type RefObject } from "react";
import { CopyButton, Refresh, Select, Switch } from "./controls";
import type { Studio } from "./studio";

function PairingCode({ connection }: { connection?: ConnectionInfo }) {
  // The hub draws light modules on transparency. Give scanners dark modules on white.
  const svg = connection?.qrSvg.replaceAll("#f4f4f5", "#0b0d10");
  return svg
    ? <img className="qr" alt="Scan to pair a phone" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} />
    : <div className="qr grid place-items-center"><QrCode size={52} /></div>;
}

function Address({ usb, value = "" }: { usb?: boolean; value?: string }) {
  const label = usb ? "USB (ADB)" : "Wi-Fi (LAN)";
  const [host, path] = value.split(/(?=:\d+\/)/);
  return <div className="address">
    <span className="flex items-center gap-2">{usb ? <Cable /> : <Wifi />}{label}</span>
    <div className="flex items-center gap-1">
      <code title={value}>{host || "Waiting for hub"}<wbr />{path}</code>
      <CopyButton value={value} label={`Copy ${label} URL`} />
    </div>
  </div>;
}

function LegacyCamera({ studio }: { studio: Studio }) {
  const [connecting, setConnecting] = useState(false);
  return <details className="legacy">
    <summary><Video />Connect legacy DroidCam IP<ChevronRight className="ml-auto" /></summary>
    <form className="stack" onSubmit={async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const data = new FormData(form);
      setConnecting(true);
      const connected = await studio.action("droidcam/connect", {
        host: String(data.get("host")).trim(), port: Number(data.get("port")),
        resolution: data.get("resolution") as ResolutionPreset,
        name: String(data.get("name")).trim() || undefined,
      }, "DroidCam connected");
      setConnecting(false);
      if (connected) form.closest("details")?.removeAttribute("open");
    }}>
      <div className="grid grid-cols-[1fr_70px] gap-2">
        <label>IP address<input required name="host" placeholder="192.168.1.10" pattern=".*\S.*" /></label>
        <label>Port<input required type="number" name="port" min={1} max={65535} defaultValue={4747} /></label>
      </div>
      <input name="name" aria-label="DroidCam name" placeholder="Camera name (optional)" />
      <div className="row">Resolution<Select label="DroidCam resolution" name="resolution" defaultValue="720p">
        {Object.keys(RESOLUTION_MAP).map(size => <option key={size} value={size}>{size === "4k" ? "4K" : size}</option>)}
      </Select></div>
      <button className="button primary" disabled={connecting || !studio.online}>{connecting ? "Connecting…" : "Connect DroidCam"}</button>
    </form>
  </details>;
}

function sourceDetails(source: CameraSourceInfo, telemetry?: StreamTelemetry) {
  const live = telemetry?.sourceId === source.id ? telemetry : undefined;
  const width = live?.width || source.width;
  const height = live?.height || source.height;
  const fps = live?.fps ?? source.fps;
  const details = [source.transport === "local" ? "Local" : source.transport === "usb-adb" ? "USB" : "Wi-Fi"];
  if (width && height) details.push(`${width}×${height}`);
  if (fps > 0) details.push(`${fps} fps`);
  return details.join(" · ");
}

export function Sources({ studio, pairing }: { studio: Studio; pairing: RefObject<HTMLDialogElement | null> }) {
  const { state, action, online, selectSource } = studio;
  const connection = state?.connection;
  const sources = state?.sources.filter(source => source.connected) ?? [];
  const [usb, setUsb] = useState(false);
  const open = () => pairing.current?.showModal();
  return <aside className="sources rail">
    <div className="panel-title">
      <h2>Sources <span className="count">{sources.length}</span></h2>
      <button className="icon" title="Connect phone" aria-label="Add phone source" onClick={open}><Plus /></button>
    </div>
    <div className="scroll">
      <section className="source-list">
        {sources.length ? sources.map(source => <div key={source.id} className="source" data-active={source.id === state?.activeSourceId}>
          <button onClick={() => selectSource(source.id)} aria-pressed={source.id === state?.activeSourceId}>
            {source.kind === "simulator" ? <MonitorPlay /> : <Smartphone />}
            <span className="min-w-0">
              <span className="truncate block">{source.name}</span>
              <small>{sourceDetails(source, source.id === state?.activeSourceId ? state.telemetry : undefined)}</small>
            </span>
            <i className="led ml-auto" />
          </button>
          {source.kind === "droidcam-legacy" && <button className="icon" title="Disconnect DroidCam"
            onClick={() => action("droidcam/disconnect", { sourceId: source.id })}><Unplug /></button>}
        </div>) : <div className="no-source"><CameraOff />No active sources</div>}
      </section>
      <section className="stack">
        <h3><QrCode />Pair a phone</h3>
        <button className="scan" onClick={open} title="Enlarge pairing code">
          <PairingCode connection={connection} />
        </button>
        <p className="muted text-center">{connection ? "Scan with your phone’s camera" : "Waiting for the studio hub…"}</p>
        <div className="row pin">
          <Switch label="Require PIN" checked={!!connection?.pinRequired} disabled={!online}
            change={pinRequired => action("pairing/pin", { pinRequired, regenerate: false })} />
          {connection?.pinRequired && <div className="flex items-center gap-1">
            <code>{connection.pairingPin}</code>
            <Refresh label="Generate a new PIN" run={() => action("pairing/pin", { pinRequired: true, regenerate: true })} />
          </div>}
        </div>
        <Address value={connection?.primaryUrl} />
        <Address value={connection?.usbUrl} usb />
      </section>
      <section className="stack">
        <div className="row"><h3><Usb />USB devices</h3>
          <Refresh label="Refresh ADB devices" run={() => action("adb/refresh", {}, "USB devices refreshed")} />
        </div>
        {state?.adbDevices.length ? state.adbDevices.map(device => <div className="device" key={device.serial}>
          <span className="truncate" title={device.serial}>{device.model || device.serial}</span>
          <small className={device.reverseActive ? "good" : "warn"}>{device.reverseActive ? `Forwarded · ${device.reversePort}` :
            device.state === "device" ? "Connected" : device.state}</small>
        </div>) : <p className="muted">No USB devices detected</p>}
      </section>
      <LegacyCamera studio={studio} />
    </div>
    <dialog ref={pairing} aria-label="Connect phone" onClose={() => setUsb(false)}>
      <div className="panel-title"><h2>Connect phone</h2>
        <button className="icon" aria-label="Close pairing" onClick={() => pairing.current?.close()}><X /></button>
      </div>
      <div className="stack p-5">
        <div className="segments">
          <button aria-pressed={!usb} onClick={() => setUsb(false)}>Wi-Fi</button>
          <button aria-pressed={usb} onClick={() => setUsb(true)}>USB (ADB)</button>
        </div>
        {!online ? <p>Waiting for the studio hub to reconnect.</p> : usb ? <>
          <p>Connect an Android phone by USB. Enable USB debugging and accept the prompt on your phone. Then open this address on the phone.</p>
          <Address usb value={connection?.usbUrl} />
          <button className="button" onClick={() => action("adb/refresh", {}, "USB devices refreshed")}><RefreshCw />Refresh USB devices</button>
          {state?.adbDevices.map(device => <p key={device.serial}>{device.model || device.serial} · {device.reverseActive ? "Ready" : device.state}</p>)}
        </> : <>
          <p>Connect your phone to the same network as this computer. Scan the code, then allow camera access on the phone.</p>
          <PairingCode connection={connection} />
          <Address value={connection?.primaryUrl} />
        </>}
        {connection?.pinRequired && <div className="row pin">Pairing PIN<code>{connection.pairingPin}</code></div>}
      </div>
    </dialog>
  </aside>;
}
