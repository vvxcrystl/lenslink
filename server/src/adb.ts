import type { AdbDeviceInfo } from "@lenslink/shared";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (args: string[]) => Promise<CommandResult>;

export interface AdbBridgeOptions {
  port: number;
  pollIntervalMs?: number;
  runner?: CommandRunner;
  onDevicesChange?: (devices: AdbDeviceInfo[]) => void;
}

export interface ParsedAdbDevice {
  serial: string;
  state: AdbDeviceInfo["state"];
  model?: string;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;

export const defaultCommandRunner: CommandRunner = async (args) => {
  try {
    const proc = Bun.spawn(["adb", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 127, stdout: "", stderr: message };
  }
};

export function parseAdbDevices(stdout: string): ParsedAdbDevice[] {
  const devices: ParsedAdbDevice[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("List of devices")) continue;
    if (line.startsWith("*")) continue;

    const tokens = line.split(/\s+/);
    if (tokens.length < 2) continue;

    const serial = tokens[0]!;
    const rawState =
      tokens[1] === "no" && tokens[2] === "permissions"
        ? "no permissions"
        : tokens[1]!;
    const state: AdbDeviceInfo["state"] =
      rawState === "device" || rawState === "unauthorized" || rawState === "offline"
        ? rawState
        : "unknown";

    let model: string | undefined;
    for (const token of tokens.slice(2)) {
      if (token.startsWith("model:")) {
        const value = token.slice("model:".length);
        if (value) model = value;
        break;
      }
    }

    if (model !== undefined) {
      devices.push({ serial, state, model });
    } else {
      devices.push({ serial, state });
    }
  }

  return devices;
}

export class AdbBridge {
  private readonly port: number;
  private readonly pollIntervalMs: number;
  private readonly runner: CommandRunner;
  private readonly onDevicesChange?: (devices: AdbDeviceInfo[]) => void;
  private devices: AdbDeviceInfo[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing = false;

  constructor(options: AdbBridgeOptions) {
    this.port = options.port;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.runner = options.runner ?? defaultCommandRunner;
    this.onDevicesChange = options.onDevicesChange;
  }

  async refresh(): Promise<AdbDeviceInfo[]> {
    this.refreshing = true;
    try {
      let listed: ParsedAdbDevice[] = [];
      try {
        const result = await this.runner(["devices", "-l"]);
        if (result.exitCode === 0) {
          listed = parseAdbDevices(result.stdout);
        }
      } catch {
        listed = [];
      }

      const next = await Promise.all(
        listed.map(async (device): Promise<AdbDeviceInfo> => {
          let reverseActive = false;
          if (device.state === "device") {
            try {
              const result = await this.runner([
                "-s",
                device.serial,
                "reverse",
                `tcp:${this.port}`,
                `tcp:${this.port}`,
              ]);
              reverseActive = result.exitCode === 0;
            } catch {
              reverseActive = false;
            }
          }

          if (device.model !== undefined) {
            return {
              serial: device.serial,
              state: device.state,
              model: device.model,
              reverseActive,
              reversePort: this.port,
            };
          }
          return {
            serial: device.serial,
            state: device.state,
            reverseActive,
            reversePort: this.port,
          };
        }),
      );

      this.updateDevices(next);
      return this.getDevices();
    } finally {
      this.refreshing = false;
    }
  }

  startPolling(): void {
    if (this.timer !== null) return;
    void this.refresh();
    this.timer = setInterval(() => {
      if (!this.refreshing) {
        void this.refresh();
      }
    }, this.pollIntervalMs);
  }

  stopPolling(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async openUrlOnDevice(serial: string, url: string): Promise<{ ok: boolean; error?: string }> {
    const known = this.devices.find((d) => d.serial === serial && d.state === "device");
    if (!known) {
      return { ok: false, error: `USB device ${serial} is not ready (check USB debugging prompt)` };
    }
    try {
      const rev = await this.runner(["-s", serial, "reverse", `tcp:${this.port}`, `tcp:${this.port}`]);
      if (rev.exitCode !== 0) {
        return { ok: false, error: rev.stderr.trim() || "Failed to set up ADB USB tunnel" };
      }
      const launch = await this.runner([
        "-s",
        serial,
        "shell",
        "am",
        "start",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        url,
      ]);
      if (launch.exitCode !== 0) {
        return { ok: false, error: launch.stderr.trim() || "Failed to open URL on phone" };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  getDevices(): AdbDeviceInfo[] {
    return this.devices.map((device) => ({ ...device }));
  }

  async removeReverseAll(): Promise<void> {
    try {
      await this.runner(["reverse", "--remove-all"]);
    } catch {
      // adb may be missing or no device may be attached, nothing else to clean up
    }

    if (!this.devices.some((device) => device.reverseActive)) return;
    this.updateDevices(
      this.devices.map((device) => ({ ...device, reverseActive: false })),
    );
  }

  private updateDevices(next: AdbDeviceInfo[]): void {
    const changed = JSON.stringify(this.devices) !== JSON.stringify(next);
    this.devices = next;
    if (!changed || !this.onDevicesChange) return;
    try {
      this.onDevicesChange(this.getDevices());
    } catch {
      // A failing listener must not break polling.
    }
  }
}
