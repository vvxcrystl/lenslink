import type { VirtualMicStatus } from "@lenslink/shared";

export const VIRTUAL_MIC_SINK_NAME = "lenslink_mic_sink";
export const VIRTUAL_MIC_SOURCE_NAME = "lenslink_virtual_mic";

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_CHANNELS = 1;
const NOISE_GATE_THRESHOLD = 0.012;
const PCM16_MAX = 32767;
const PCM16_MIN = -32768;
const PCM16_SCALE = 32768;

export interface Pcm16Result {
  output: Uint8Array;
  rms: number;
}

/**
 * Apply gain and optional mute/noise gate to interleaved PCM16LE audio.
 * Returns a fresh buffer and the normalized RMS level of the resulting output.
 */
export function processPcm16(
  input: Uint8Array,
  gain: number,
  muted: boolean,
  noiseGate: boolean,
): Pcm16Result {
  const output = new Uint8Array(input.byteLength);
  const sampleCount = Math.floor(input.byteLength / 2);
  if (sampleCount === 0) {
    return { output, rms: 0 };
  }

  const inView = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const outView = new DataView(output.buffer, output.byteOffset, output.byteLength);
  const effectiveGain = Number.isFinite(gain) ? gain : 1;

  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i++) {
    const offset = i * 2;
    const sample = inView.getInt16(offset, true);
    const scaled = Math.round(sample * effectiveGain);
    const clamped = Math.max(PCM16_MIN, Math.min(PCM16_MAX, scaled));
    outView.setInt16(offset, clamped, true);
    sumSquares += clamped * clamped;
  }

  let rms = Math.sqrt(sumSquares / sampleCount) / PCM16_SCALE;
  if (rms > 1) rms = 1;

  if (muted || (noiseGate && rms < NOISE_GATE_THRESHOLD)) {
    output.fill(0);
    rms = 0;
  }

  return { output, rms };
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandResultLike =
  | string
  | {
      stdout?: string | Uint8Array | null;
      stderr?: string | Uint8Array | null;
      exitCode?: number;
      code?: number;
      status?: number;
      ok?: boolean;
      success?: boolean;
      error?: unknown;
    };

export type CommandRunnerFunction = (
  command: string,
  args: string[],
) => CommandResultLike | Promise<CommandResultLike>;

export interface CommandRunnerObject {
  run?: CommandRunnerFunction;
  exec?: CommandRunnerFunction;
}

export type CommandRunner = CommandRunnerFunction | CommandRunnerObject;

export interface ProcessStdinLike {
  write(data: Uint8Array): void | number | Promise<void | number>;
  flush?(): void | number | Promise<void | number>;
  end?(): void;
}

export interface SpawnedProcess {
  write?(data: Uint8Array): void | number | Promise<void | number>;
  stdin?: ProcessStdinLike | null;
  kill?(): void;
  stop?(): void;
  exited?: Promise<unknown> | unknown;
}

export type ProcessSpawnerFunction = (
  command: string,
  args: string[],
) => SpawnedProcess | Promise<SpawnedProcess>;

export interface ProcessSpawnerObject {
  spawn?: ProcessSpawnerFunction;
}

export type ProcessSpawner = ProcessSpawnerFunction | ProcessSpawnerObject;

export interface VirtualMicOptions {
  commandRunner?: CommandRunner;
  processSpawner?: ProcessSpawner;
  runner?: CommandRunner;
  spawner?: ProcessSpawner;
  sampleRate?: number;
  channels?: number;
  muted?: boolean;
  gain?: number;
  noiseSuppression?: boolean;
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return String(value);
}

function normalizeCommandResult(raw: CommandResultLike | null | undefined): CommandResult {
  if (typeof raw === "string") {
    return { stdout: raw, stderr: "", exitCode: 0 };
  }
  if (raw && typeof raw === "object") {
    const value = raw as Record<string, unknown>;
    const stdout = toText(value.stdout);
    let stderr = toText(value.stderr);
    let exitCode = 0;
    if (typeof value.exitCode === "number" && Number.isFinite(value.exitCode)) {
      exitCode = value.exitCode;
    } else if (typeof value.code === "number" && Number.isFinite(value.code)) {
      exitCode = value.code;
    } else if (typeof value.status === "number" && Number.isFinite(value.status)) {
      exitCode = value.status;
    }
    if (value.ok === false || value.success === false) {
      exitCode = exitCode || 1;
    }
    if (value.error != null && value.error !== false) {
      exitCode = exitCode || 1;
      if (!stderr) stderr = toText(value.error);
    }
    return { stdout, stderr, exitCode };
  }
  return { stdout: "", stderr: "", exitCode: 0 };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCommandRunner(value: unknown): value is CommandRunner {
  if (typeof value === "function") return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as CommandRunnerObject;
  return typeof candidate.run === "function" || typeof candidate.exec === "function";
}

function isProcessSpawner(value: unknown): value is ProcessSpawner {
  if (typeof value === "function") return true;
  if (!value || typeof value !== "object") return false;
  return typeof (value as ProcessSpawnerObject).spawn === "function";
}

async function defaultCommandRunner(command: string, args: string[]): Promise<CommandResult> {
  try {
    const proc = Bun.spawn([command, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } catch (error) {
    return { stdout: "", stderr: formatError(error), exitCode: 127 };
  }
}

function defaultProcessSpawner(command: string, args: string[]): SpawnedProcess {
  const proc = Bun.spawn([command, ...args], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  return {
    write(data: Uint8Array) {
      proc.stdin.write(data);
      proc.stdin.flush();
    },
    stdin: {
      write(data: Uint8Array) {
        proc.stdin.write(data);
      },
      flush() {
        proc.stdin.flush();
      },
      end() {
        proc.stdin.end();
      },
    },
    kill() {
      try {
        proc.kill();
      } catch {
        // Process already exited.
      }
    },
  };
}

export class VirtualMic {
  private readonly commandRunner: CommandRunner;
  private readonly processSpawner: ProcessSpawner;

  private backend: VirtualMicStatus["backend"] = "none";
  private active = false;
  private sourceName: string | null = null;
  private sampleRate = DEFAULT_SAMPLE_RATE;
  private channels = DEFAULT_CHANNELS;
  private muted = false;
  private gain = 1;
  private noiseSuppression = true;
  private lastError: string | null = null;

  private moduleIds: string[] = [];
  private process: SpawnedProcess | null = null;
  private operationQueue: Promise<unknown> = Promise.resolve();

  constructor(
    commandRunnerOrOptions?: CommandRunner | VirtualMicOptions,
    processSpawner?: ProcessSpawner,
  ) {
    let runner: CommandRunner | undefined;
    let spawner: ProcessSpawner | undefined;

    if (isCommandRunner(commandRunnerOrOptions)) {
      runner = commandRunnerOrOptions;
      spawner = processSpawner;
    } else if (commandRunnerOrOptions && typeof commandRunnerOrOptions === "object") {
      const options = commandRunnerOrOptions as VirtualMicOptions;
      runner = options.commandRunner ?? options.runner;
      spawner = options.processSpawner ?? options.spawner;
      if (options.sampleRate !== undefined) this.sampleRate = options.sampleRate;
      if (options.channels !== undefined) this.channels = options.channels;
      if (options.muted !== undefined) this.muted = options.muted;
      if (options.gain !== undefined) this.gain = options.gain;
      if (options.noiseSuppression !== undefined) this.noiseSuppression = options.noiseSuppression;
    } else if (isProcessSpawner(processSpawner)) {
      spawner = processSpawner;
    }

    this.commandRunner = runner ?? defaultCommandRunner;
    this.processSpawner = spawner ?? defaultProcessSpawner;
  }

  private async runCommand(command: string, args: string[]): Promise<CommandResult> {
    const runner = this.commandRunner;
    let raw: CommandResultLike | Promise<CommandResultLike>;
    if (typeof runner === "function") {
      raw = runner(command, args);
    } else if (typeof runner.run === "function") {
      raw = runner.run(command, args);
    } else if (typeof runner.exec === "function") {
      raw = runner.exec(command, args);
    } else {
      throw new Error("CommandRunner must be a function or expose run()/exec()");
    }
    return normalizeCommandResult(await raw);
  }

  private async spawnProcess(command: string, args: string[]): Promise<SpawnedProcess> {
    const spawner = this.processSpawner;
    let raw: SpawnedProcess | Promise<SpawnedProcess>;
    if (typeof spawner === "function") {
      raw = spawner(command, args);
    } else if (typeof spawner.spawn === "function") {
      raw = spawner.spawn(command, args);
    } else {
      throw new Error("ProcessSpawner must be a function or expose spawn()");
    }
    const proc = await raw;
    if (!proc) {
      throw new Error(`Failed to spawn ${command}`);
    }
    return proc;
  }

  private writeToProcess(proc: SpawnedProcess, data: Uint8Array): void {
    if (typeof proc.write === "function") {
      proc.write(data);
      return;
    }
    const stdin = proc.stdin;
    if (stdin && typeof stdin.write === "function") {
      stdin.write(data);
      if (typeof stdin.flush === "function") {
        stdin.flush();
      }
      return;
    }
    throw new Error("Spawned process has no writable stdin");
  }

  private stopProcess(): void {
    const proc = this.process;
    this.process = null;
    if (!proc) return;
    try {
      if (proc.stdin && typeof proc.stdin.end === "function") {
        proc.stdin.end();
      }
    } catch {
      // Ignore stdin close failures while tearing down.
    }
    try {
      if (typeof proc.kill === "function") {
        proc.kill();
      } else if (typeof proc.stop === "function") {
        proc.stop();
      }
    } catch {
      // Ignore kill failures if the process already exited.
    }
  }

  private async unloadModules(silent: boolean): Promise<void> {
    const ids = this.moduleIds.splice(0).reverse();
    for (const id of ids) {
      try {
        const res = await this.runCommand("pactl", ["unload-module", id]);
        if (!silent && res.exitCode !== 0) {
          this.lastError =
            res.stderr.trim() || res.stdout.trim() || `pactl unload-module ${id} failed`;
        }
      } catch (error) {
        if (!silent) {
          this.lastError = formatError(error);
        }
      }
    }
  }

  async detectBackend(): Promise<"pipewire" | "pulseaudio" | "none"> {
    try {
      const res = await this.runCommand("pactl", ["info"]);
      if (res.exitCode !== 0) {
        this.backend = "none";
        return "none";
      }
      const serverLine = res.stdout
        .split(/\r?\n/)
        .find((line) => /^\s*Server Name\s*:/i.test(line));
      const descriptor = (serverLine ?? res.stdout).toLowerCase();
      if (descriptor.includes("pipewire")) {
        this.backend = "pipewire";
      } else if (descriptor.includes("pulseaudio")) {
        this.backend = "pulseaudio";
      } else {
        this.backend = "none";
      }
    } catch {
      this.backend = "none";
    }
    return this.backend;
  }

  private async loadModule(args: string[]): Promise<string> {
    const res = await this.runCommand("pactl", ["load-module", ...args]);
    if (res.exitCode !== 0) {
      throw new Error(
        res.stderr.trim() || res.stdout.trim() || "pactl load-module failed",
      );
    }
    const stdout = res.stdout.trim();
    return stdout ? stdout.split(/\s+/)[0] : "";
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operationQueue.then(operation, operation);
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  start(opts?: { sampleRate?: number; channels?: number }): Promise<VirtualMicStatus> {
    return this.enqueue(() => this.startLocked(opts));
  }

  private async startLocked(opts?: {
    sampleRate?: number;
    channels?: number;
  }): Promise<VirtualMicStatus> {
    const sampleRate = opts?.sampleRate ?? DEFAULT_SAMPLE_RATE;
    const channels = opts?.channels ?? DEFAULT_CHANNELS;

    if (this.active || this.process || this.moduleIds.length > 0) {
      await this.stopLocked();
    }

    this.sampleRate = sampleRate;
    this.channels = channels;
    this.lastError = null;

    try {
      // Populate the backend for status reporting. A failed probe does not block
      // the load attempt; pactl load-module will surface a real failure itself.
      await this.detectBackend();

      const sinkId = await this.loadModule([
        "module-null-sink",
        `sink_name=${VIRTUAL_MIC_SINK_NAME}`,
        "sink_properties=device.description=LensLink_Audio_Sink",
      ]);
      if (sinkId) this.moduleIds.push(sinkId);

      const sourceId = await this.loadModule([
        "module-remap-source",
        `master=${VIRTUAL_MIC_SINK_NAME}.monitor`,
        `source_name=${VIRTUAL_MIC_SOURCE_NAME}`,
        'source_properties=device.description="LensLink_Virtual_Mic"',
      ]);
      if (sourceId) this.moduleIds.push(sourceId);

      this.process = await this.spawnProcess("pacat", [
        "--playback",
        `--device=${VIRTUAL_MIC_SINK_NAME}`,
        "--format=s16le",
        `--rate=${sampleRate}`,
        `--channels=${channels}`,
        "--latency-msec=40",
      ]);
      this.active = true;
      this.sourceName = VIRTUAL_MIC_SOURCE_NAME;
    } catch (error) {
      this.lastError = formatError(error);
      this.active = false;
      this.sourceName = null;
      this.stopProcess();
      await this.unloadModules(true);
    }

    return this.getStatus();
  }

  writeAudio(pcm: Uint8Array, _sampleRate?: number, _channels?: number): number {
    const { output, rms } = processPcm16(
      pcm,
      this.gain,
      this.muted,
      this.noiseSuppression,
    );

    if (this.active && this.process && output.byteLength > 0) {
      try {
        this.writeToProcess(this.process, output);
      } catch (error) {
        this.lastError = formatError(error);
        this.active = false;
        this.sourceName = null;
        this.stopProcess();
      }
    }

    return rms;
  }

  updateSettings(opts: { muted?: boolean; gain?: number; noiseSuppression?: boolean }): void {
    if (opts.muted !== undefined) this.muted = opts.muted;
    if (opts.gain !== undefined) this.gain = opts.gain;
    if (opts.noiseSuppression !== undefined) this.noiseSuppression = opts.noiseSuppression;
  }

  stop(): Promise<VirtualMicStatus> {
    return this.enqueue(() => this.stopLocked());
  }

  private async stopLocked(): Promise<VirtualMicStatus> {
    this.stopProcess();
    this.active = false;
    this.sourceName = null;
    await this.unloadModules(false);
    return this.getStatus();
  }

  getStatus(): VirtualMicStatus {
    return {
      active: this.active,
      backend: this.backend,
      sourceName: this.sourceName,
      sampleRate: this.sampleRate,
      channels: this.channels,
      muted: this.muted,
      gain: this.gain,
      noiseSuppression: this.noiseSuppression,
      lastError: this.lastError,
    };
  }
}
