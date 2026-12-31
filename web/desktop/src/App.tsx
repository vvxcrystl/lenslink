import { useEffect, useRef, useState } from "react";
import {
  Aperture, Camera, Check, CircleAlert, Grid3X3, Maximize, Mic, MicOff,
  Minimize, Monitor, Smartphone, Video, X,
} from "lucide-react";
import type { RecordingStatus } from "@lenslink/shared";
import { Select } from "./controls";
import { Deck, type Tab } from "./Deck";
import { Sources } from "./Sources";
import { StandbyArt } from "./StandbyArt";
import { useStudio, type Studio } from "./studio";

function Clock({ recording }: { recording: RecordingStatus }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, []);
  const seconds = recording.startedAt ? Math.max(0, Math.floor((now - recording.startedAt) / 1000)) : recording.durationSec;
  return <code>{[Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds % 60)]
    .map(n => String(n).padStart(2, "0")).join(":")}</code>;
}

function Header({ studio, test, toggleTest }: { studio: Studio; test: boolean; toggleTest: () => void }) {
  const { state, action, online, signal } = studio;
  const recording = state?.recording;
  const [format, setFormat] = useState("mp4");
  return <header>
    <div className="brand"><Aperture />LensLink <span>Studio</span></div>
    <div className={`hub ${online ? "good" : "warn"}`}><i className="led" />{online ? "Connected" : state ? "Reconnecting" : "Connecting"}</div>
    <div className="source-picker">
      <Video />
      <Select label="Active source" value={state?.activeSourceId ?? ""} disabled={!online || !state?.sources.length}
        onChange={e => studio.selectSource(e.target.value)}>
        <option value="" disabled>Select source</option>
        {state?.sources.map(source => <option key={source.id} value={source.id} disabled={!source.connected}>{source.name}</option>)}
      </Select>
    </div>
    <div className="actions">
      <button className="button" disabled={!online} aria-pressed={test} onClick={toggleTest}>
        <i className="bars" />{test ? "Stop pattern" : "Test pattern"}
      </button>
      <button className="button" disabled={!signal} onClick={() => action("snapshot", {}, "Snapshot saved to Output")}>
        <Camera />Snapshot
      </button>
      <div className="record" data-active={!!recording?.active}>
        <button className="button" disabled={!online || (!recording?.active && !signal)}
          onClick={() => recording?.active ? action("recording/stop", {}, "Recording saved") : action("recording/start", { format })}>
          <span />{recording?.active ? <><span>Stop</span><Clock recording={recording} /></> : "Record"}
        </button>
        <Select label="Recording format" value={recording?.active ? recording.format : format} disabled={recording?.active}
          onChange={e => setFormat(e.target.value)}>
          <option value="mp4">MP4</option><option value="webm">WebM</option>
        </Select>
      </div>
    </div>
  </header>;
}

function Meters({ state, signal, controls, patch }: Studio) {
  const data = signal ? state?.telemetry : undefined;
  const muted = !controls.audioEnabled || controls.audioMuted;
  const level = muted ? 0 : data?.audioLevel ?? 0;
  const db = Math.max(-60, 20 * Math.log10(level));
  const metrics = [
    ["Resolution", data?.width ? `${data.width}×${data.height}` : null],
    ["Frame rate", data?.fps.toFixed(1), "fps"],
    ["Bitrate", data?.bitrateKbps.toFixed(0), "kbps"],
    ["Latency", data?.latencyMs.toFixed(0), "ms"],
    ["Dropped", data?.framesDropped],
  ];
  return <div className="meters">
    <dl>{metrics.map(([label, value, unit]) => <div key={label}>
      <dt>{label}</dt>
      <dd>{value ?? "–"}{unit && <small> {unit}</small>}</dd>
    </div>)}</dl>
    <div className="audio">
      <button className="icon" title={muted ? "Enable microphone" : "Mute microphone"}
        aria-label={muted ? "Enable microphone" : "Mute microphone"}
        onClick={() => patch({ audioEnabled: true, audioMuted: !muted })}>{muted ? <MicOff /> : <Mic />}</button>
      <div className="grow">
        <div role="meter" aria-label="Audio level" aria-valuemin={-60} aria-valuemax={0} aria-valuenow={db} className="vu">
          {Array.from({ length: 60 }, (_, i) => <span key={i} className={db > i - 60 ? i >= 55 ? "error" : i >= 46 ? "warn" : "good" : ""} />)}
        </div>
        <div className="scale">{[-60, -50, -40, -30, -20, -10, 0].map(n => <span key={n}>{n}</span>)}</div>
      </div>
      <code>{muted ? "Muted" : `${level ? db.toFixed(1) : "−∞"} dB`}</code>
    </div>
  </div>;
}

export function App() {
  const studio = useStudio();
  const { state, action, signal, online, active, controls: c, patch } = studio;
  const pairing = useRef<HTMLDialogElement>(null);
  const monitor = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>("Camera");
  const [full, setFull] = useState(false);
  const simulator = state?.sources.find(s => s.kind === "simulator" && s.connected);
  const toggleTest = () => action(simulator ? "simulator/stop" : "simulator/start");
  const fullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await monitor.current?.requestFullscreen();
    } catch {
      studio.notify("Fullscreen is unavailable in this window.", true);
    }
  };
  useEffect(() => {
    const change = () => setFull(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  const outputs = () => {
    setTab("Output");
    document.getElementById("deck")?.scrollIntoView({ block: "nearest" });
  };

  return <div className="studio">
    <Header studio={studio} test={!!simulator} toggleTest={toggleTest} />
    <Sources studio={studio} pairing={pairing} />
    <main>
      <div className="monitor" ref={monitor}>
        <div className="monitor-head">
          <h2><Monitor />Preview</h2>
          <span className={`status ${signal ? "good" : active ? "warn" : ""}`}>
            <i className="led" />{signal ? "Live" : active ? "No signal" : "Standby"}
          </span>
          <button className="icon ml-auto" aria-label="Toggle grid" title="Rule of thirds" aria-pressed={c.gridOverlay}
            onClick={() => patch({ gridOverlay: !c.gridOverlay })}><Grid3X3 /></button>
          <button className="icon" aria-label="Toggle fullscreen" title="Fullscreen" onClick={fullscreen}>{full ? <Minimize /> : <Maximize />}</button>
        </div>
        <div className="stage">
          <div className="screen">
            <canvas ref={studio.canvas} aria-label="Live camera preview" style={{
              visibility: signal ? "visible" : "hidden",
              width: c.rotation % 180 ? "56.25%" : "100%",
              height: c.rotation % 180 ? "177.7778%" : "100%",
              transform: `translate(-50%, -50%) rotate(${c.rotation}deg) scale(${c.mirrorX ? -1 : 1}, ${c.flipY ? -1 : 1})`,
              filter: `brightness(${1 + c.brightness + (c.lowLightBoost ? 0.12 : 0)}) contrast(${c.contrast}) saturate(${c.saturation})`,
            }} />
            {c.gridOverlay && <div className="thirds" />}
            {!signal && <div className="standby">
              <div className="brackets" />
              <StandbyArt />
              <h1>{active ? "Waiting for video" : "No camera connected"}</h1>
              <p>{active ? active.name : "Pair a phone or start a test pattern to preview video."}</p>
              <div className="flex gap-2">
                <button className="button primary" onClick={() => pairing.current?.showModal()}><Smartphone />Connect phone</button>
                <button className="button" disabled={!online}
                  onClick={() => simulator ? studio.selectSource(simulator.id) : toggleTest()}>
                  <i className="bars" />{simulator ? "Select test pattern" : "Start test pattern"}
                </button>
              </div>
            </div>}
            {state?.recording.active && <span className="rec-overlay"><i className="led" />REC <Clock recording={state.recording} /></span>}
          </div>
        </div>
      </div>
      <Meters {...studio} />
      <div className="outputs">
        <button onClick={outputs}><Video />Virtual camera<i className={`led ${state?.virtualCam.active ? "good" : ""}`} />{state?.virtualCam.active ? "On" : "Off"}</button>
        <button onClick={outputs}><Mic />Virtual mic<i className={`led ${state?.virtualMic.active ? "good" : ""}`} />{state?.virtualMic.active ? "On" : "Off"}</button>
      </div>
    </main>
    <Deck studio={studio} tab={tab} choose={setTab} />
    {studio.notice && <div role="status" className="notice">
      {studio.notice.error ? <CircleAlert className="error" /> : <Check className="good" />}
      {studio.notice.message}<button className="icon" aria-label="Dismiss" onClick={studio.dismiss}><X /></button>
    </div>}
  </div>;
}
