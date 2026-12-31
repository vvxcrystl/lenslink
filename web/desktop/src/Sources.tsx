import { useRef, useState } from "react";
import {
  ArrowLeft, Check, ChevronDown, ChevronRight, MonitorPlay, QrCode,
  Smartphone, Square, Unplug, Usb, Video, Wifi, X,
} from "lucide-react";
import { RESOLUTION_MAP, type CameraSourceInfo } from "@lenslink/shared";
import { CopyButton, Refresh, Segments, Select } from "./controls";
import type { Studio } from "./studio";

const methods = ["Wi-Fi QR", "USB ADB", "DroidCam IP"] as const;
type Method = typeof methods[number];
type PairingProps = {
  studio: Studio;
  method: Method;
  choose: (method: Method) => void;
};

function Address({ url }: { url: string }) {
  return <div className="address">
    <span>{url}</span><CopyButton value={url} label="Copy camera address" />
  </div>;
}

function DroidCam({ studio, done }: { studio: Studio; done?: () => void }) {
  const [connecting, setConnecting] = useState(false);
  return <form className="stack" onSubmit={async event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setConnecting(true);
    const connected = await studio.action("droidcam/connect", {
      host: String(data.get("host")).trim(), port: Number(data.get("port")),
      resolution: data.get("resolution"), name: String(data.get("name")).trim() || undefined,
    }, "DroidCam connected");
    setConnecting(false);
    if (connected) done?.();
  }}>
    <div className="host">
      <label>IP address<input required name="host" placeholder="192.168.1.10" pattern=".*\S.*" /></label>
      <label>Port<input required type="number" name="port" min={1} max={65535} defaultValue={4747} /></label>
    </div>
    <details>
      <summary>More options<ChevronRight /></summary>
      <div className="stack">
        <input name="name" aria-label="Camera name" placeholder="Camera name (optional)" />
        <div className="row">Resolution<Select label="DroidCam resolution" name="resolution" defaultValue="720p">
          {Object.keys(RESOLUTION_MAP).map(size => <option key={size} value={size}>{size === "4k" ? "4K" : size}</option>)}
        </Select></div>
      </div>
    </details>
    <button className="button primary" disabled={connecting || !studio.online}>{connecting ? "Connecting…" : "Connect"}</button>
  </form>;
}

function Pairing({ studio, method, choose, done }: PairingProps & { done?: () => void }) {
  const { state, online, action } = studio;
  const connection = state?.connection;
  const svg = connection?.qrSvg.replaceAll("#f4f4f5", "#09090b");
  return <div className="pairing">
    <Segments label="Connection method" options={methods} value={method} change={choose} />
    {!online || !connection ? <p role="status">{state ? "Reconnecting to slopCam…" : "Connecting to slopCam…"}</p>
    : method === "DroidCam IP" ? <DroidCam studio={studio} done={done} />
    : <>
      {method === "Wi-Fi QR" ? <>
        {svg && <img className="qr" alt="Scan to connect your phone" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} />}
        <p>Connect your phone to the same Wi-Fi network, then scan the code with its camera.</p>
        <Address url={connection.primaryUrl} />
      </> : <>
        <p>Enable USB debugging on your Android phone. Connect it by USB and accept the prompt, then open this address on your phone.</p>
        <div className="devices">
          <div className="row"><h3>USB devices</h3>
            <Refresh label="Refresh ADB devices" run={() => action("adb/refresh", {}, "USB devices refreshed")} />
          </div>
          {state.adbDevices.length ? state.adbDevices.map(device => <div className="row" key={device.serial}>
            <span className="truncate" title={device.serial}>{device.model || device.serial}</span>
            {device.state === "device" ? (
              <button
                type="button"
                className="button"
                onClick={() => action("adb/open", { serial: device.serial }, `Opened slopCam on ${device.model || device.serial}`)}
              >
                Open on phone
              </button>
            ) : (
              <small>{device.state}</small>
            )}
          </div>) : <small>No USB devices detected</small>}
        </div>
        <Address url={connection.usbUrl} />
      </>}
      {connection.pinRequired && <div className="pin">Pairing PIN <strong>{connection.pairingPin}</strong></div>}
    </>}
  </div>;
}

function Pattern({ studio, done }: { studio: Studio; done?: () => void }) {
  const simulator = studio.state?.sources.find(source => source.kind === "simulator" && source.connected);
  return <button className="pattern" disabled={!studio.online} onClick={async () => {
    if (await studio.action(simulator ? "simulator/stop" : "simulator/start")) done?.();
  }}>
    {simulator ? <Square /> : <MonitorPlay />}{simulator ? "Stop test pattern" : "Run test pattern"}
  </button>;
}

function sourceName(source?: CameraSourceInfo) {
  return source?.kind === "simulator" ? "Test pattern" : source?.name || "No camera";
}

export function SourcePicker({ studio, method, choose }: PairingProps) {
  const { state, active, online, signal } = studio;
  const menu = useRef<HTMLDivElement>(null);
  const [pairing, setPairing] = useState(false);
  const sources = state?.sources.filter(source => source.connected) ?? [];
  const close = () => menu.current?.hidePopover();
  return <div className="source-picker">
    <button className="pill" popoverTarget="sources" aria-label={`Camera source, ${sourceName(active)}`} disabled={!online}>
      <Video /><span className="truncate">{sourceName(active)}</span><ChevronDown />
    </button>
    <div ref={menu} id="sources" className="popover" popover="auto" role="dialog" aria-label="Camera sources"
      onToggle={event => { if (event.newState === "closed") setPairing(false); }}>
      {pairing && signal ? <>
        <div className="row">
          <button className="icon" aria-label="Back to sources" onClick={() => setPairing(false)}><ArrowLeft /></button>
          <h2>Connect a phone</h2><button className="icon" aria-label="Close" onClick={close}><X /></button>
        </div>
        <Pairing studio={studio} method={method} choose={choose} done={close} />
      </> : <>
        {sources.map(source => <div className="source" key={source.id}>
          <button aria-pressed={source.id === active?.id} onClick={() => {
            if (studio.selectSource(source.id)) close();
          }}>
            {source.kind === "simulator" ? <MonitorPlay /> : <Smartphone />}
            <span className="truncate">{sourceName(source)}</span>
            {source.id === active?.id && <Check className="end" />}
          </button>
          {source.kind === "droidcam-legacy" && <button className="icon" title="Disconnect DroidCam" aria-label="Disconnect DroidCam"
            onClick={() => studio.action("droidcam/disconnect", { sourceId: source.id })}><Unplug /></button>}
        </div>)}
        <h3>Connect a phone</h3>
        {methods.map((name, index) => {
          const Icon = [QrCode, Usb, Wifi][index];
          return <button className="method" key={name} onClick={() => {
            choose(name);
            if (signal) setPairing(true);
            else close();
          }}><Icon />{name}<ChevronRight className="end" /></button>;
        })}
        <Pattern studio={studio} done={close} />
      </>}
    </div>
  </div>;
}

export function EmptyStage(props: PairingProps) {
  const { studio } = props;
  return <div className="empty">
    <div className="connect">
      <h1>{studio.active && studio.online ? "Waiting for video" : "Connect a phone"}</h1>
      <Pairing {...props} />
      <Pattern studio={studio} />
    </div>
  </div>;
}

export function usePairing() {
  const [method, choose] = useState<Method>("Wi-Fi QR");
  return { method, choose };
}
