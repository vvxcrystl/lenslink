import { describe, expect, test } from "bun:test";
import type { AdbDeviceInfo } from "@lenslink/shared";
import {
  AdbBridge,
  parseAdbDevices,
  type CommandRunner,
} from "../src/adb";

interface FakeResult {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
}

type FakeHandler = (args: string[]) => FakeResult | Promise<FakeResult>;

function createRunner(handler: FakeHandler): {
  runner: CommandRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: CommandRunner = async (args) => {
    calls.push([...args]);
    const result = await handler(args);
    return {
      exitCode: result.exitCode ?? 0,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
  return { runner, calls };
}

const MULTI_DEVICE_OUTPUT = [
  "List of devices attached",
  "R58M12ABCDE            device product:beyond1qlteue model:SM_G973U device:beyond1qlte transport_id:1",
  "emulator-5554          offline",
  "192.168.1.50:5555      unauthorized",
  "old-tablet             recovery",
  "",
].join("\n");

const REFRESH_OUTPUT = [
  "List of devices attached",
  "phone-a               device product:panther model:Pixel_7 device:panther transport_id:1",
  "phone-b               device product:dm3q model:SM_S918B device:dm3q transport_id:2",
  "tablet-c              unauthorized",
  "emulator-5554         offline",
  "",
].join("\n");

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(5);
  }
}

describe("parseAdbDevices", () => {
  test("parses multiple devices with states and models", () => {
    expect(parseAdbDevices(MULTI_DEVICE_OUTPUT)).toEqual([
      { serial: "R58M12ABCDE", state: "device", model: "SM_G973U" },
      { serial: "emulator-5554", state: "offline" },
      { serial: "192.168.1.50:5555", state: "unauthorized" },
      { serial: "old-tablet", state: "unknown" },
    ]);

    const parsed = parseAdbDevices(MULTI_DEVICE_OUTPUT);
    expect("model" in parsed[1]!).toBe(false);
    expect("model" in parsed[2]!).toBe(false);
  });

  test("skips header, daemon noise, blank lines, and handles CRLF", () => {
    const stdout = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "",
      "emulator-5554\tdevice",
      "  R5CT123\tdevice product:a model:Galaxy_S24 device:b transport_id:2  ",
      "????????????\tno permissions (user in plugdev group; are your udev rules wrong?); see [http://developer.android.com/tools/device.html]",
      "sideload-device sideload",
      "",
    ].join("\r\n");

    expect(parseAdbDevices(stdout)).toEqual([
      { serial: "emulator-5554", state: "device" },
      { serial: "R5CT123", state: "device", model: "Galaxy_S24" },
      { serial: "????????????", state: "unknown" },
      { serial: "sideload-device", state: "unknown" },
    ]);
  });

  test("returns an empty list when no devices are present", () => {
    expect(parseAdbDevices("")).toEqual([]);
    expect(parseAdbDevices("List of devices attached\n\n")).toEqual([]);
    expect(parseAdbDevices("List of devices attached\r\n")).toEqual([]);
  });

  test("does not include an empty model token", () => {
    expect(
      parseAdbDevices("List of devices attached\nserial-1 device model:\n"),
    ).toEqual([{ serial: "serial-1", state: "device" }]);
  });
});

describe("AdbBridge", () => {
  test("refresh sets up reverse for device-state devices only", async () => {
    const { runner, calls } = createRunner((args) => {
      if (args[0] === "devices") return { stdout: REFRESH_OUTPUT };
      if (args[0] === "-s") {
        if (args[1] === "phone-a") return { exitCode: 0 };
        if (args[1] === "phone-b") {
          return { exitCode: 1, stderr: "error: closed" };
        }
      }
      return { exitCode: 1, stderr: "unexpected command" };
    });

    const bridge = new AdbBridge({ port: 4748, runner });
    const devices = await bridge.refresh();

    expect(devices).toEqual([
      {
        serial: "phone-a",
        state: "device",
        model: "Pixel_7",
        reverseActive: true,
        reversePort: 4748,
      },
      {
        serial: "phone-b",
        state: "device",
        model: "SM_S918B",
        reverseActive: false,
        reversePort: 4748,
      },
      {
        serial: "tablet-c",
        state: "unauthorized",
        reverseActive: false,
        reversePort: 4748,
      },
      {
        serial: "emulator-5554",
        state: "offline",
        reverseActive: false,
        reversePort: 4748,
      },
    ]);
    expect(calls).toEqual([
      ["devices", "-l"],
      ["-s", "phone-a", "reverse", "tcp:4748", "tcp:4748"],
      ["-s", "phone-b", "reverse", "tcp:4748", "tcp:4748"],
    ]);
    expect(bridge.getDevices()).toEqual(devices);
  });

  test("refresh uses the configured port for reverse rules", async () => {
    const { runner, calls } = createRunner((args) =>
      args[0] === "devices"
        ? { stdout: "List of devices attached\nserial-1 device\n" }
        : { exitCode: 0 },
    );

    const bridge = new AdbBridge({ port: 8081, runner });
    const devices = await bridge.refresh();

    expect(devices).toEqual([
      {
        serial: "serial-1",
        state: "device",
        reverseActive: true,
        reversePort: 8081,
      },
    ]);
    expect(calls).toEqual([
      ["devices", "-l"],
      ["-s", "serial-1", "reverse", "tcp:8081", "tcp:8081"],
    ]);
  });

  test("refresh returns empty when adb devices fails", async () => {
    const { runner, calls } = createRunner(() => ({
      exitCode: 1,
      stderr: "adb: failed to check server version",
    }));

    const bridge = new AdbBridge({ port: 4748, runner });
    expect(await bridge.refresh()).toEqual([]);
    expect(bridge.getDevices()).toEqual([]);
    expect(calls).toEqual([["devices", "-l"]]);
  });

  test("refresh returns empty when the runner throws for devices", async () => {
    const runner: CommandRunner = async () => {
      throw new Error("adb not found");
    };

    const bridge = new AdbBridge({ port: 4748, runner });
    expect(await bridge.refresh()).toEqual([]);
    expect(bridge.getDevices()).toEqual([]);
  });

  test("refresh marks reverse inactive when the reverse command fails or throws", async () => {
    const { runner, calls } = createRunner((args) => {
      if (args[0] === "devices") {
        return {
          stdout: [
            "List of devices attached",
            "reject-phone device",
            "throw-phone device",
            "",
          ].join("\n"),
        };
      }
      if (args[1] === "reject-phone") {
        return { exitCode: 1, stderr: "error: device unauthorized" };
      }
      if (args[1] === "throw-phone") {
        throw new Error("spawn failed");
      }
      return { exitCode: 0 };
    });

    const bridge = new AdbBridge({ port: 4748, runner });
    const devices = await bridge.refresh();

    expect(devices.map((device) => [device.serial, device.reverseActive])).toEqual([
      ["reject-phone", false],
      ["throw-phone", false],
    ]);
    expect(calls).toEqual([
      ["devices", "-l"],
      ["-s", "reject-phone", "reverse", "tcp:4748", "tcp:4748"],
      ["-s", "throw-phone", "reverse", "tcp:4748", "tcp:4748"],
    ]);
  });

  test("onDevicesChange fires only when the device list changes", async () => {
    const callbacks: AdbDeviceInfo[][] = [];
    let stdout = "List of devices attached\nphone-a device model:Pixel_7\n";
    let reverseExit = 1;

    const { runner } = createRunner((args) => {
      if (args[0] === "devices") return { stdout };
      return { exitCode: reverseExit };
    });

    const bridge = new AdbBridge({
      port: 4748,
      runner,
      onDevicesChange: (devices) => callbacks.push(devices),
    });

    await bridge.refresh();
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]).toHaveLength(1);
    expect(callbacks[0]![0]).toMatchObject({
      serial: "phone-a",
      reverseActive: false,
    });

    await bridge.refresh();
    expect(callbacks).toHaveLength(1);

    reverseExit = 0;
    await bridge.refresh();
    expect(callbacks).toHaveLength(2);
    expect(callbacks[1]![0]!.reverseActive).toBe(true);

    stdout =
      "List of devices attached\nphone-a device model:Pixel_7\nphone-b unauthorized\n";
    await bridge.refresh();
    expect(callbacks).toHaveLength(3);
    expect(callbacks[2]!.map((device) => device.serial)).toEqual([
      "phone-a",
      "phone-b",
    ]);

    stdout = "List of devices attached\n";
    await bridge.refresh();
    expect(callbacks).toHaveLength(4);
    expect(callbacks[3]).toEqual([]);
  });

  test("callback mutation cannot alter internal device state", async () => {
    const { runner } = createRunner((args) => {
      if (args[0] === "devices") {
        return { stdout: "List of devices attached\nphone-a device\n" };
      }
      return { exitCode: 0 };
    });

    const bridge = new AdbBridge({
      port: 4748,
      runner,
      onDevicesChange: (devices) => {
        devices[0]!.reverseActive = false;
        devices[0]!.serial = "mutated";
        devices.push({
          serial: "fake",
          state: "device",
          reverseActive: true,
          reversePort: 1,
        });
      },
    });

    await bridge.refresh();
    expect(bridge.getDevices()).toEqual([
      {
        serial: "phone-a",
        state: "device",
        reverseActive: true,
        reversePort: 4748,
      },
    ]);
  });

  test("a throwing change listener does not break refresh", async () => {
    const { runner } = createRunner((args) => {
      if (args[0] === "devices") {
        return { stdout: "List of devices attached\nphone-a device\n" };
      }
      return { exitCode: 0 };
    });

    const bridge = new AdbBridge({
      port: 4748,
      runner,
      onDevicesChange: () => {
        throw new Error("listener boom");
      },
    });

    await expect(bridge.refresh()).resolves.toHaveLength(1);
  });

  test("getDevices and refresh results are copies", async () => {
    const { runner } = createRunner((args) => {
      if (args[0] === "devices") {
        return {
          stdout: "List of devices attached\nphone-a device model:Pixel_7\n",
        };
      }
      return { exitCode: 0 };
    });

    const bridge = new AdbBridge({ port: 4748, runner });
    const refreshed = await bridge.refresh();
    refreshed[0]!.reverseActive = false;
    refreshed[0]!.serial = "changed";
    refreshed.push({
      serial: "fake",
      state: "device",
      reverseActive: true,
      reversePort: 1,
    });

    expect(bridge.getDevices()).toEqual([
      {
        serial: "phone-a",
        state: "device",
        model: "Pixel_7",
        reverseActive: true,
        reversePort: 4748,
      },
    ]);

    const snapshot = bridge.getDevices();
    snapshot[0]!.serial = "mutated";
    snapshot.pop();
    expect(bridge.getDevices()[0]!.serial).toBe("phone-a");
    expect(bridge.getDevices()).toHaveLength(1);
  });

  test("removeReverseAll clears reverse flags and notifies once", async () => {
    const callbacks: AdbDeviceInfo[][] = [];
    const { runner, calls } = createRunner((args) => {
      if (args[0] === "devices") {
        return {
          stdout: "List of devices attached\nphone-a device\nphone-b unauthorized\n",
        };
      }
      return { exitCode: 0 };
    });

    const bridge = new AdbBridge({
      port: 4748,
      runner,
      onDevicesChange: (devices) => callbacks.push(devices),
    });

    await bridge.refresh();
    expect(callbacks).toHaveLength(1);
    expect(bridge.getDevices()[0]!.reverseActive).toBe(true);

    await bridge.removeReverseAll();
    expect(calls.at(-1)).toEqual(["reverse", "--remove-all"]);
    expect(bridge.getDevices().every((device) => !device.reverseActive)).toBe(
      true,
    );
    expect(callbacks).toHaveLength(2);
    expect(callbacks[1]!.every((device) => !device.reverseActive)).toBe(true);

    await bridge.removeReverseAll();
    expect(callbacks).toHaveLength(2);
  });

  test("removeReverseAll resolves when the runner throws or fails", async () => {
    for (const mode of ["throw", "nonzero"] as const) {
      const runner: CommandRunner = async (args) => {
        if (args[0] === "devices") {
          return {
            exitCode: 0,
            stdout: "List of devices attached\nphone-a device\n",
            stderr: "",
          };
        }
        if (args[0] === "reverse") {
          if (mode === "throw") throw new Error("adb missing");
          return {
            exitCode: 1,
            stdout: "",
            stderr: "error: no devices/emulators found",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const bridge = new AdbBridge({ port: 4748, runner });
      await bridge.refresh();
      expect(bridge.getDevices()[0]!.reverseActive).toBe(true);
      await expect(bridge.removeReverseAll()).resolves.toBeUndefined();
      expect(bridge.getDevices()[0]!.reverseActive).toBe(false);
    }
  });

  test("startPolling polls immediately and on interval, stopPolling halts it", async () => {
    let deviceCalls = 0;
    const runner: CommandRunner = async (args) => {
      if (args[0] === "devices") {
        deviceCalls += 1;
        return {
          exitCode: 0,
          stdout: "List of devices attached\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const bridge = new AdbBridge({
      port: 4748,
      pollIntervalMs: 20,
      runner,
    });

    try {
      bridge.startPolling();
      expect(deviceCalls).toBe(1);

      await waitFor(() => deviceCalls >= 3);

      const beforeDuplicateStart = deviceCalls;
      bridge.startPolling();
      expect(deviceCalls).toBe(beforeDuplicateStart);

      bridge.stopPolling();
      const callsAtStop = deviceCalls;
      await Bun.sleep(80);
      expect(deviceCalls).toBe(callsAtStop);

      bridge.stopPolling();
      await Bun.sleep(40);
      expect(deviceCalls).toBe(callsAtStop);
    } finally {
      bridge.stopPolling();
    }
  });

  test("polling can restart after stopPolling", async () => {
    let deviceCalls = 0;
    const runner: CommandRunner = async (args) => {
      if (args[0] === "devices") {
        deviceCalls += 1;
        return {
          exitCode: 0,
          stdout: "List of devices attached\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const bridge = new AdbBridge({
      port: 4748,
      pollIntervalMs: 1000,
      runner,
    });

    try {
      bridge.startPolling();
      await waitFor(() => deviceCalls === 1);
      bridge.stopPolling();

      bridge.startPolling();
      await waitFor(() => deviceCalls === 2);
    } finally {
      bridge.stopPolling();
    }
  });
});
