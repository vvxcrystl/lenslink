import { Check, ChevronDown, Copy, RefreshCw } from "lucide-react";
import { useState, type ReactNode, type SelectHTMLAttributes } from "react";

export function Select({ label, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { label: string }) {
  return <label className="picker">
    <select aria-label={label} {...props}>{children}</select>
    <ChevronDown size={14} />
  </label>;
}

export function Switch({ label, checked, change, disabled, children }: {
  label: string; checked: boolean; change: (value: boolean) => void; disabled?: boolean; children?: ReactNode;
}) {
  return <button type="button" role="switch" aria-label={label} aria-checked={checked} disabled={disabled}
    className="toggle" onClick={() => change(!checked)}>
    {children ?? label}<span className="track"><span /></span>
  </button>;
}

export function Segments<T extends string | number>({ label, options, value, change, disabled, format = String }: {
  label: string; options: readonly T[]; value: T; change: (value: T) => void; format?: (value: T) => string;
  disabled?: boolean;
}) {
  return <div role="group" aria-label={label} className="segments">
    {options.map(option => <button type="button" key={option} aria-pressed={value === option} disabled={disabled}
      onClick={() => change(option)}>{format(option)}</button>)}
  </div>;
}

export function Slider({ label, min, max, step, value, change, display, disabled }: {
  label: string; min: number; max: number; step: number; value: number;
  change: (value: number) => void; display: string; disabled?: boolean;
}) {
  return <label className="slider" aria-disabled={disabled}>
    <span>{label}</span><output>{display}</output>
    <input type="range" aria-label={label} min={min} max={max} step={step} value={value}
      aria-valuetext={display} disabled={disabled} onChange={e => change(e.target.valueAsNumber)}
      style={{ backgroundSize: `${100 * (value - min) / (max - min || 1)}% 100%` }} />
  </label>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      window.prompt("Copy this text", value);
    }
  }
  return <button type="button" className="icon" title={copied ? "Copied" : label} aria-label={label}
    disabled={!value} onClick={copy}>{copied ? <Check className="good" /> : <Copy />}</button>;
}

export function Refresh({ label, run }: { label: string; run: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  return <button type="button" className="icon" title={label} aria-label={label} disabled={busy}
    onClick={async () => { setBusy(true); await run(); setBusy(false); }}>
    <RefreshCw className={busy ? "motion-safe:animate-spin" : ""} />
  </button>;
}
