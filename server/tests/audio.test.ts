import { describe, expect, test } from "bun:test";

import {
  VirtualMic,
  processPcm16,
  type CommandResult,
  type CommandRunner,
  type ProcessSpawner,
  type SpawnedProcess,
} from "../src/audio";

function pcm16(samples: number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(i * 2, samples[i]!, true);
  }
  return bytes;
}

function readPcm16(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples: number[] = [];
  for (let offset = 0; offset + 1 < bytes.byteLength; offset += 2) {
    samples.push(view.getInt16(offset, true));
  }
  return samples;
}

function expectedRms(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sumSquares = samples.reduce((sum, sample) => sum + sample * sample, 0);
  return Math.sqrt(sumSquares / samples.length) / 32768;
}

function ok(stdout = ""): CommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(stderr: string, exitCode = 1): CommandResult {
  return { stdout: "", stderr, exitCode };
}

interface CommandCall {
  command: string;
  args: string[];
}

interface MockProcess extends SpawnedProcess {
  writes: Uint8Array[];
  killed: boolean;
  stdinEnded: boolean;
}

interface MockProcessRecord {
  command: string;
  args: string[];
  process: MockProcess;
}

function createHarness(
  runnerOverride?: (command: string, args: string[]) => CommandResult | Promise<CommandResult>,
) {
  const commands: CommandCall[] = [];
  const processes: MockProcessRecord[] = [];
  let nextModuleId = 100;

  const defaultRunner = async (command: string, args: string[]): Promise<CommandResult> => {
    if (command === "pactl" && args[0] === "info") {
      return ok("Server Name: PulseAudio (on PipeWire 1.0.15)\nServer Version: 1.0.15\n");
    }
    if (command === "pactl" && args[0] === "load-module") {
      return ok(`${nextModuleId++}\n`);
    }
    if (command === "pactl" && args[0] === "unload-module") {
      return ok();
    }
    return fail(`unexpected command: ${command} ${args.join(" ")}`);
  };

  const runner: CommandRunner = async (command, args) => {
    commands.push({ command, args: [...args] });
    return (runnerOverride ?? defaultRunner)(command, args);
  };

  const spawner: ProcessSpawner = (command, args) => {
    const process: MockProcess = {
      writes: [],
      killed: false,
      stdinEnded: false,
      stdin: {
        write(data: Uint8Array) {
          process.writes.push(new Uint8Array(data));
          return data.byteLength;
        },
        end() {
          process.stdinEnded = true;
        },
      },
      kill() {
        process.killed = true;
      },
    };
    processes.push({ command, args: [...args], process });
    return process;
  };

  return { commands, processes, runner, spawner };
}

describe("processPcm16", () => {
  test("applies gain and computes normalized RMS", () => {
    const input = pcm16([1000, -2000, 3000, -4000]);
    const { output, rms } = processPcm16(input, 0.5, false, false);

    expect(readPcm16(output)).toEqual([500, -1000, 1500, -2000]);
    expect(output.byteLength).toBe(input.byteLength);
    expect(rms).toBeCloseTo(expectedRms([500, -1000, 1500, -2000]), 10);
    expect(rms).toBeGreaterThan(0);
    expect(rms).toBeLessThanOrEqual(1);
  });

  test("clamps gained samples to the int16 range", () => {
    const input = pcm16([20000, -20000, 32767, -32768, 0]);
    const { output, rms } = processPcm16(input, 2, false, false);

    expect(readPcm16(output)).toEqual([32767, -32768, 32767, -32768, 0]);
    expect(rms).toBeGreaterThan(0.7);
    expect(rms).toBeLessThanOrEqual(1);
  });

  test("zeros output when muted", () => {
    const { output, rms } = processPcm16(pcm16([10000, -10000, 20000]), 1, true, false);

    expect(output.byteLength).toBe(6);
    expect(readPcm16(output)).toEqual([0, 0, 0]);
    expect(output.every((byte) => byte === 0)).toBe(true);
    expect(rms).toBe(0);
  });

  test("noise gate zeros quiet audio and preserves loud audio", () => {
    const quiet = processPcm16(pcm16([100, -100, 100, -100]), 1, false, true);
    expect(quiet.output.every((byte) => byte === 0)).toBe(true);
    expect(quiet.rms).toBe(0);

    const loud = processPcm16(pcm16([4000, -4000, 4000, -4000]), 1, false, true);
    expect(readPcm16(loud.output)).toEqual([4000, -4000, 4000, -4000]);
    expect(loud.rms).toBeCloseTo(expectedRms([4000, -4000, 4000, -4000]), 10);
    expect(loud.rms).toBeGreaterThan(0.012);
  });

  test("noise gate is bypassed when disabled", () => {
    const quiet = processPcm16(pcm16([100, -100]), 1, false, false);
    expect(readPcm16(quiet.output)).toEqual([100, -100]);
    expect(quiet.rms).toBeCloseTo(expectedRms([100, -100]), 10);
    expect(quiet.rms).toBeLessThan(0.012);
  });

  test("returns RMS 0 for empty input and ignores a trailing odd byte", () => {
    const empty = processPcm16(new Uint8Array(0), 1, false, false);
    expect(empty.output.byteLength).toBe(0);
    expect(empty.rms).toBe(0);

    const odd = new Uint8Array([0x10, 0x27, 0x7f]); // sample 10000 + 1 stray byte
    const result = processPcm16(odd, 1, false, false);
    expect(result.output.byteLength).toBe(3);
    expect(readPcm16(result.output)).toEqual([10000]);
    expect(result.output[2]).toBe(0);
    expect(result.rms).toBeCloseTo(10000 / 32768, 10);
  });
});

describe("VirtualMic.detectBackend", () => {
  test("detects PipeWire even when pactl reports PulseAudio (on PipeWire)", async () => {
    const calls: CommandCall[] = [];
    const runner: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      return ok("Server Name: PulseAudio (on PipeWire 1.2.0)\nServer Version: 1.2.0\n");
    };
    const spawner: ProcessSpawner = () => {
      throw new Error("should not spawn for backend detection");
    };
    const mic = new VirtualMic(runner, spawner);

    expect(await mic.detectBackend()).toBe("pipewire");
    expect(calls).toEqual([{ command: "pactl", args: ["info"] }]);
    expect(mic.getStatus().backend).toBe("pipewire");
  });

  test("detects PulseAudio", async () => {
    const runner: CommandRunner = async () => ok("Server Name: pulseaudio\nServer Version: 16.1\n");
    const mic = new VirtualMic(runner, () => ({}));

    expect(await mic.detectBackend()).toBe("pulseaudio");
    expect(mic.getStatus().backend).toBe("pulseaudio");
  });

  test("returns none when pactl fails or server name is unrecognized", async () => {
    const failing: CommandRunner = async () => fail("Connection failure: Connection refused");
    const failedMic = new VirtualMic(failing, () => ({}));
    expect(await failedMic.detectBackend()).toBe("none");
    expect(failedMic.getStatus().backend).toBe("none");

    const throwing: CommandRunner = async () => {
      throw new Error("pactl not found");
    };
    const throwingMic = new VirtualMic(throwing, () => ({}));
    expect(await throwingMic.detectBackend()).toBe("none");

    const unknown: CommandRunner = async () => ok("Server Name: something_else\n");
    const unknownMic = new VirtualMic(unknown, () => ({}));
    expect(await unknownMic.detectBackend()).toBe("none");
  });
});

describe("VirtualMic lifecycle", () => {
  test("starts modules, spawns pacat, and returns active status", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);

    const status = await mic.start({ sampleRate: 44100, channels: 2 });

    expect(status).toEqual({
      active: true,
      backend: "pipewire",
      sourceName: "lenslink_virtual_mic",
      sampleRate: 44100,
      channels: 2,
      muted: false,
      gain: 1,
      noiseSuppression: true,
      lastError: null,
    });

    const loadCalls = harness.commands.filter((call) => call.args[0] === "load-module");
    expect(loadCalls).toEqual([
      {
        command: "pactl",
        args: [
          "load-module",
          "module-null-sink",
          "sink_name=lenslink_mic_sink",
          "sink_properties=device.description=LensLink_Audio_Sink",
        ],
      },
      {
        command: "pactl",
        args: [
          "load-module",
          "module-remap-source",
          "master=lenslink_mic_sink.monitor",
          "source_name=lenslink_virtual_mic",
          'source_properties=device.description="LensLink_Virtual_Mic"',
        ],
      },
    ]);

    expect(harness.processes).toHaveLength(1);
    expect(harness.processes[0]!.command).toBe("pacat");
    expect(harness.processes[0]!.args).toEqual([
      "--playback",
      "--device=lenslink_mic_sink",
      "--format=s16le",
      "--rate=44100",
      "--channels=2",
      "--latency-msec=40",
    ]);
  });

  test("uses default sample rate and mono channel count", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);

    const status = await mic.start();

    expect(status.sampleRate).toBe(48000);
    expect(status.channels).toBe(1);
    expect(harness.processes[0]!.args).toContain("--rate=48000");
    expect(harness.processes[0]!.args).toContain("--channels=1");
  });

  test("writeAudio applies settings and writes processed PCM to pacat stdin", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);
    await mic.start();

    mic.updateSettings({ gain: 0.5, muted: false, noiseSuppression: false });
    expect(mic.getStatus().gain).toBe(0.5);
    expect(mic.getStatus().noiseSuppression).toBe(false);

    const rms = mic.writeAudio(pcm16([2000, -4000, 6000, -8000]));
    expect(rms).toBeCloseTo(expectedRms([1000, -2000, 3000, -4000]), 10);
    expect(harness.processes[0]!.process.writes).toHaveLength(1);
    expect(readPcm16(harness.processes[0]!.process.writes[0]!)).toEqual([
      1000, -2000, 3000, -4000,
    ]);

    mic.updateSettings({ muted: true });
    const mutedRms = mic.writeAudio(pcm16([10000, -10000]));
    expect(mutedRms).toBe(0);
    expect(harness.processes[0]!.process.writes).toHaveLength(2);
    expect(harness.processes[0]!.process.writes[1]!.every((byte) => byte === 0)).toBe(true);
  });

  test("writeAudio applies noise suppression setting", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);
    await mic.start();
    mic.updateSettings({ noiseSuppression: true, muted: false, gain: 1 });

    const quietRms = mic.writeAudio(pcm16([100, -100]));
    expect(quietRms).toBe(0);
    expect(harness.processes[0]!.process.writes[0]!.every((byte) => byte === 0)).toBe(true);

    mic.updateSettings({ noiseSuppression: false });
    const ungatedRms = mic.writeAudio(pcm16([100, -100]));
    expect(ungatedRms).toBeCloseTo(expectedRms([100, -100]), 10);
    expect(readPcm16(harness.processes[0]!.process.writes[1]!)).toEqual([100, -100]);

    mic.updateSettings({ noiseSuppression: true });
    const loudRms = mic.writeAudio(pcm16([4000, -4000]));
    expect(loudRms).toBeCloseTo(expectedRms([4000, -4000]), 10);
    expect(readPcm16(harness.processes[0]!.process.writes[2]!)).toEqual([4000, -4000]);
  });

  test("writeAudio processes audio but does not spawn or write when inactive", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);
    mic.updateSettings({ noiseSuppression: false });

    const rms = mic.writeAudio(pcm16([1000, -1000]));

    expect(rms).toBeCloseTo(expectedRms([1000, -1000]), 10);
    expect(harness.processes).toHaveLength(0);
    expect(harness.commands).toHaveLength(0);
  });

  test("stop kills pacat, unloads modules in reverse order, and clears status", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);
    await mic.start();

    const stopStatus = await mic.stop();

    const process = harness.processes[0]!.process;
    expect(process.killed).toBe(true);
    expect(process.stdinEnded).toBe(true);

    const unloadCalls = harness.commands.filter((call) => call.args[0] === "unload-module");
    expect(unloadCalls).toEqual([
      { command: "pactl", args: ["unload-module", "101"] },
      { command: "pactl", args: ["unload-module", "100"] },
    ]);

    expect(stopStatus).toEqual({
      active: false,
      backend: "pipewire",
      sourceName: null,
      sampleRate: 48000,
      channels: 1,
      muted: false,
      gain: 1,
      noiseSuppression: true,
      lastError: null,
    });

    const commandCount = harness.commands.length;
    await mic.stop();
    expect(harness.commands).toHaveLength(commandCount);

    const rms = mic.writeAudio(pcm16([1000, -1000]));
    expect(rms).toBeGreaterThan(0);
    expect(process.writes).toHaveLength(0);
  });

  test("failed module load cleans up previously loaded modules and reports error", async () => {
    const harness = createHarness((command, args) => {
      if (command === "pactl" && args[0] === "info") {
        return ok("Server Name: PulseAudio (on PipeWire 1.0.15)\n");
      }
      if (command === "pactl" && args[0] === "load-module") {
        if (args.includes("module-remap-source")) {
          return fail("Failure: Module initialization failed");
        }
        return ok("200\n");
      }
      if (command === "pactl" && args[0] === "unload-module") {
        return ok();
      }
      return fail("unexpected command");
    });
    const mic = new VirtualMic(harness.runner, harness.spawner);

    const status = await mic.start();

    expect(status.active).toBe(false);
    expect(status.sourceName).toBeNull();
    expect(status.lastError).toContain("Module initialization failed");
    expect(harness.processes).toHaveLength(0);

    const unloadCalls = harness.commands.filter((call) => call.args[0] === "unload-module");
    expect(unloadCalls).toEqual([{ command: "pactl", args: ["unload-module", "200"] }]);
  });

  test("spawn failure cleans up modules and reports error without becoming active", async () => {
    const harness = createHarness();
    const spawner: ProcessSpawner = () => {
      throw new Error("pacat missing");
    };
    const mic = new VirtualMic(harness.runner, spawner);

    const status = await mic.start();

    expect(status.active).toBe(false);
    expect(status.sourceName).toBeNull();
    expect(status.lastError).toBe("pacat missing");

    const unloadCalls = harness.commands.filter((call) => call.args[0] === "unload-module");
    expect(unloadCalls).toEqual([
      { command: "pactl", args: ["unload-module", "101"] },
      { command: "pactl", args: ["unload-module", "100"] },
    ]);
  });

  test("restarting stops the previous pacat and modules before loading new ones", async () => {
    const harness = createHarness();
    const mic = new VirtualMic(harness.runner, harness.spawner);

    await mic.start({ sampleRate: 48000, channels: 1 });
    await mic.start({ sampleRate: 16000, channels: 1 });

    expect(harness.processes).toHaveLength(2);
    expect(harness.processes[0]!.process.killed).toBe(true);
    expect(harness.processes[1]!.process.killed).toBe(false);

    const unloadCalls = harness.commands.filter((call) => call.args[0] === "unload-module");
    expect(unloadCalls).toEqual([
      { command: "pactl", args: ["unload-module", "101"] },
      { command: "pactl", args: ["unload-module", "100"] },
    ]);

    const active = mic.getStatus();
    expect(active.active).toBe(true);
    expect(active.sampleRate).toBe(16000);
  });

  test("serializes concurrent starts so modules and pacat processes do not leak", async () => {
    let nextModuleId = 100;
    const harness = createHarness(async (command, args) => {
      if (command === "pactl" && args[0] === "info") {
        return ok("Server Name: PulseAudio (on PipeWire 1.0.15)\n");
      }
      if (command === "pactl" && args[0] === "load-module") {
        await Bun.sleep(5);
        return ok(`${nextModuleId++}\n`);
      }
      if (command === "pactl" && args[0] === "unload-module") {
        return ok();
      }
      return fail(`unexpected command: ${command} ${args.join(" ")}`);
    });
    const mic = new VirtualMic(harness.runner, harness.spawner);

    const [first, second] = await Promise.all([
      mic.start({ sampleRate: 48000, channels: 1 }),
      mic.start({ sampleRate: 16000, channels: 1 }),
    ]);

    expect(first.active).toBe(true);
    expect(second.active).toBe(true);
    expect(harness.processes).toHaveLength(2);
    expect(harness.processes[0]!.process.killed).toBe(true);
    expect(harness.processes[1]!.process.killed).toBe(false);

    const unloadCalls = harness.commands.filter((call) => call.args[0] === "unload-module");
    expect(unloadCalls).toEqual([
      { command: "pactl", args: ["unload-module", "101"] },
      { command: "pactl", args: ["unload-module", "100"] },
    ]);

    const status = mic.getStatus();
    expect(status.active).toBe(true);
    expect(status.sampleRate).toBe(16000);
  });

  test("supports injectable runner/spawner via options object and object interfaces", async () => {
    const calls: string[] = [];
    const runner = {
      run: async (_command: string, args: string[]) => {
        calls.push(args.join(" "));
        if (args[0] === "info") return { stdout: "Server Name: PulseAudio (on PipeWire 1.1.0)", exitCode: 0 };
        if (args[0] === "load-module") return { stdout: "77\n", exitCode: 0 };
        return { stdout: "", exitCode: 0 };
      },
    };
    const writes: Uint8Array[] = [];
    const spawner = {
      spawn: () => ({
        write(data: Uint8Array) {
          writes.push(new Uint8Array(data));
        },
        kill() {},
      }),
    };
    const mic = new VirtualMic({ commandRunner: runner, processSpawner: spawner });

    const status = await mic.start();
    expect(status.active).toBe(true);
    expect(status.backend).toBe("pipewire");

    mic.updateSettings({ noiseSuppression: false });
    expect(mic.writeAudio(pcm16([500, -500]))).toBeCloseTo(expectedRms([500, -500]), 10);
    expect(writes).toHaveLength(1);

    const stopped = await mic.stop();
    expect(stopped.active).toBe(false);
    expect(calls.some((line) => line === "unload-module 77")).toBe(true);
  });

  test("default instance exposes inactive initial status", () => {
    const mic = new VirtualMic();
    expect(mic.getStatus()).toEqual({
      active: false,
      backend: "none",
      sourceName: null,
      sampleRate: 48000,
      channels: 1,
      muted: false,
      gain: 1,
      noiseSuppression: true,
      lastError: null,
    });
  });
});
