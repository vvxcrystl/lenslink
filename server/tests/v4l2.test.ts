import { describe, expect, test } from "bun:test";
import {
  DEFAULT_CAMERA_CONTROLS,
  type CameraControls,
} from "@lenslink/shared";
import {
  V4L2_LOOPBACK_SYSFS_PATH,
  V4L2_SETUP_COMMAND,
  V4l2VirtualCam,
  buildOptionalVideoFilterGraph,
  buildVideoFilterGraph,
  parseV4l2Devices,
  type VideoProcess,
  type VideoStdin,
} from "../src/v4l2";

function controls(overrides: Partial<CameraControls> = {}): CameraControls {
  return { ...DEFAULT_CAMERA_CONTROLS, ...overrides };
}

const SAMPLE_DEVICES = `HD Pro Webcam C920 (usb-0000:00:14.0-1):
\t/dev/video0
\t/dev/video1

LensLink Camera (platform:v4l2loopback-000):
\t/dev/video10

Dummy video device (0x0000) (platform:v4l2loopback-001):
\t/dev/video11
`;

const USB_ONLY_DEVICES = `HD Pro Webcam C920 (usb-0000:00:14.0-1):
\t/dev/video0
\t/dev/video1
`;

interface FakeStdinState {
  writes: Uint8Array[];
  flushes: number;
  ended: boolean;
}

function createFakeStdin(overrides: Partial<VideoStdin> = {}): {
  stdin: VideoStdin;
  state: FakeStdinState;
} {
  const state: FakeStdinState = { writes: [], flushes: 0, ended: false };
  const stdin: VideoStdin = {
    write(chunk: Uint8Array) {
      state.writes.push(new Uint8Array(chunk));
      return chunk.byteLength;
    },
    flush() {
      state.flushes += 1;
      return 0;
    },
    end() {
      state.ended = true;
      return 0;
    },
  };
  Object.assign(stdin, overrides);
  return { stdin, state };
}

interface FakeProcessHandle {
  proc: VideoProcess;
  stdinState: FakeStdinState;
  killSignals: Array<NodeJS.Signals | number | undefined>;
  exit: (code: number) => void;
}

function createFakeProcess(
  overrides: {
    stdin?: VideoStdin | null;
    stderr?: ReadableStream<Uint8Array> | null;
    killExits?: boolean;
  } = {},
): FakeProcessHandle {
  const { stdin: defaultStdin, state: stdinState } = createFakeStdin();
  const stdin = overrides.stdin === undefined ? defaultStdin : overrides.stdin;
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const proc: VideoProcess = {
    stdin,
    exited,
    kill(signal) {
      killSignals.push(signal);
      if (overrides.killExits !== false) resolveExited(0);
    },
    stderr: overrides.stderr ?? null,
  };
  return {
    proc,
    stdinState,
    killSignals,
    exit: (code: number) => resolveExited(code),
  };
}

function createTestCam(
  deviceList = SAMPLE_DEVICES,
  options: { loopbackLoaded?: boolean; listError?: Error } = {},
) {
  const spawned: Array<{ command: string; args: string[]; handle: FakeProcessHandle }> = [];
  const pathsChecked: string[] = [];
  const cam = new V4l2VirtualCam({
    pathExists: (path) => {
      pathsChecked.push(path);
      return path === V4L2_LOOPBACK_SYSFS_PATH ? (options.loopbackLoaded ?? true) : false;
    },
    listDevices: async () => {
      if (options.listError) throw options.listError;
      return deviceList;
    },
    spawn: (command, args) => {
      const handle = createFakeProcess();
      spawned.push({ command, args, handle });
      return handle.proc;
    },
    stopTimeoutMs: 50,
  });
  return { cam, spawned, pathsChecked };
}

async function waitUntil(predicate: () => boolean, attempts = 20): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("buildVideoFilterGraph", () => {
  test("default controls emit minimal scale and pad without no-op eq or unsharp", () => {
    expect(buildVideoFilterGraph(controls(), 1920, 1080)).toBe(
      "scale=1920:1080:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=1920:1080:(ow-iw)/2:(oh-ih)/2",
    );
  });

  test("applies mirrorX and flipY before color filters", () => {
    const graph = buildVideoFilterGraph(
      controls({ mirrorX: true, flipY: true, brightness: 0.1 }),
      1280,
      720,
    );
    expect(graph.startsWith("hflip,vflip,eq=")).toBe(true);
    expect(graph).toContain(
      "scale=1280:720:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
    );
  });

  test("maps rotations to transpose and flips", () => {
    const rotate90 = buildVideoFilterGraph(controls({ rotation: 90 }), 1920, 1080);
    expect(rotate90).toContain("transpose=1");
    expect(rotate90).not.toContain("transpose=2");

    const rotate180 = buildVideoFilterGraph(controls({ rotation: 180 }), 1920, 1080);
    expect(rotate180.startsWith("hflip,vflip,scale=")).toBe(true);
    expect(rotate180).not.toContain("transpose=");

    const rotate180WithMirror = buildVideoFilterGraph(
      controls({ rotation: 180, mirrorX: true }),
      1920,
      1080,
    );
    expect(rotate180WithMirror.startsWith("hflip,hflip,vflip,scale=")).toBe(true);

    const rotate270 = buildVideoFilterGraph(controls({ rotation: 270 }), 1920, 1080);
    expect(rotate270).toContain("transpose=2");
    expect(rotate270).not.toContain("transpose=1");

    const noRotation = buildVideoFilterGraph(controls({ rotation: 0 }), 1920, 1080);
    expect(noRotation).not.toContain("transpose=");
    expect(noRotation.startsWith("scale=")).toBe(true);
  });

  test("applies brightness, contrast, saturation, and lowLightBoost lift", () => {
    const normal = buildVideoFilterGraph(
      controls({ brightness: -0.25, contrast: 1.25, saturation: 0.5, sharpness: 0 }),
      640,
      480,
    );
    expect(normal).toContain("eq=brightness=-0.25:contrast=1.25:saturation=0.5");

    const boosted = buildVideoFilterGraph(
      controls({
        brightness: -0.25,
        contrast: 1.25,
        saturation: 0.5,
        sharpness: 0,
        lowLightBoost: true,
      }),
      640,
      480,
    );
    expect(boosted).toContain("eq=brightness=-0.13:contrast=1.25:saturation=0.5");

    const clamped = buildVideoFilterGraph(
      controls({ brightness: 0.95, lowLightBoost: true, sharpness: 0 }),
      640,
      480,
    );
    expect(clamped).toContain("eq=brightness=1:contrast=1:saturation=1");
  });

  test("adds unsharp only when sharpness is above zero", () => {
    const sharp = buildVideoFilterGraph(controls({ sharpness: 1.5 }), 1920, 1080);
    expect(sharp).toContain("unsharp=5:5:1.5:5:5:0,");

    const off = buildVideoFilterGraph(controls({ sharpness: 0 }), 1920, 1080);
    expect(off).not.toContain("unsharp=");

    const small = buildVideoFilterGraph(controls({ sharpness: 0.05 }), 1920, 1080);
    expect(small).toContain("unsharp=5:5:0.05:5:5:0");
  });

  test("always ends with the target scale and pad", () => {
    const graph = buildVideoFilterGraph(
      controls({
        mirrorX: true,
        flipY: true,
        rotation: 90,
        brightness: 0.1,
        lowLightBoost: true,
        sharpness: 1,
      }),
      3840,
      2160,
    );
    expect(graph.endsWith(
      "scale=3840:2160:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=3840:2160:(ow-iw)/2:(oh-ih)/2",
    )).toBe(true);
  });
});

describe("buildOptionalVideoFilterGraph", () => {
  test("returns null when source matches target and no transforms are active", () => {
    expect(
      buildOptionalVideoFilterGraph(controls(), 1920, 1080, { width: 1920, height: 1080 }),
    ).toBeNull();
  });

  test("returns the full graph without matching source dimensions", () => {
    expect(buildOptionalVideoFilterGraph(controls(), 1920, 1080)).toBe(
      buildVideoFilterGraph(controls(), 1920, 1080),
    );
    expect(
      buildOptionalVideoFilterGraph(controls(), 1920, 1080, { width: 1280, height: 720 }),
    ).toBe(buildVideoFilterGraph(controls(), 1920, 1080));
    expect(
      buildOptionalVideoFilterGraph(controls(), 1920, 1080, { width: 0, height: 1080 }),
    ).toBe(buildVideoFilterGraph(controls(), 1920, 1080));
  });

  test("returns the full graph when any transform or adjustment is active", () => {
    const matching = { width: 1920, height: 1080 };
    const transforms: Array<Partial<CameraControls>> = [
      { mirrorX: true },
      { flipY: true },
      { rotation: 90 },
      { rotation: 180 },
      { rotation: 270 },
      { brightness: 0.1 },
      { contrast: 1.25 },
      { saturation: 0.5 },
      { lowLightBoost: true },
      { sharpness: 0.5 },
    ];
    for (const transform of transforms) {
      const adjusted = controls(transform);
      expect(buildOptionalVideoFilterGraph(adjusted, 1920, 1080, matching)).toBe(
        buildVideoFilterGraph(adjusted, 1920, 1080),
      );
    }
  });
});

describe("parseV4l2Devices", () => {
  test("parses labels, drivers, paths, and loopback flags", () => {
    const devices = parseV4l2Devices(SAMPLE_DEVICES);
    expect(devices).toEqual([
      {
        path: "/dev/video0",
        label: "HD Pro Webcam C920",
        driver: "usb-0000:00:14.0-1",
        isLoopback: false,
        busy: false,
      },
      {
        path: "/dev/video1",
        label: "HD Pro Webcam C920",
        driver: "usb-0000:00:14.0-1",
        isLoopback: false,
        busy: false,
      },
      {
        path: "/dev/video10",
        label: "LensLink Camera",
        driver: "platform:v4l2loopback-000",
        isLoopback: true,
        busy: false,
      },
      {
        path: "/dev/video11",
        label: "Dummy video device (0x0000)",
        driver: "platform:v4l2loopback-001",
        isLoopback: true,
        busy: false,
      },
    ]);
  });

  test("recognizes DroidCam and v4l2loopback labels regardless of case", () => {
    const output = `DroidCam Video (platform:v4l2loopback-002):
\t/dev/video12

some V4L2LOOPBACK card (dummy):
\t/dev/video13

Generic USB Camera (usb-0000:00:14.0-2):
\t/dev/video2
`;
    const devices = parseV4l2Devices(output);
    expect(devices.map((device) => [device.path, device.isLoopback])).toEqual([
      ["/dev/video12", true],
      ["/dev/video13", true],
      ["/dev/video2", false],
    ]);
  });

  test("returns an empty list for empty or whitespace-only output", () => {
    expect(parseV4l2Devices("")).toEqual([]);
    expect(parseV4l2Devices("\n\n  \n")).toEqual([]);
  });

  test("ignores non-video nodes, orphan device lines, and duplicate paths", () => {
    const output = `\t/dev/video99

LensLink Camera (platform:v4l2loopback-000):
\t/dev/video10
\t/dev/media0
\tother text

LensLink Camera (platform:v4l2loopback-000):
\t/dev/video10
`;
    const devices = parseV4l2Devices(output);
    expect(devices).toHaveLength(1);
    expect(devices[0]?.path).toBe("/dev/video10");
  });

  test("handles CRLF output and headers without a driver suffix", () => {
    const output =
      "Mystery Camera:\r\n\t/dev/video4\r\n\r\nLensLink Camera (platform:v4l2loopback-000):\r\n\t/dev/video10\r\n";
    const devices = parseV4l2Devices(output);
    expect(devices).toHaveLength(2);
    expect(devices[0]).toMatchObject({
      path: "/dev/video4",
      label: "Mystery Camera",
      driver: "unknown",
      isLoopback: false,
    });
    expect(devices[1]).toMatchObject({
      path: "/dev/video10",
      label: "LensLink Camera",
      isLoopback: true,
    });
  });
});

describe("V4l2VirtualCam status and detection", () => {
  test("initial status exposes defaults and setup command", () => {
    const { cam } = createTestCam();
    const status = cam.getStatus();
    expect(cam.setupCommand).toBe(V4L2_SETUP_COMMAND);
    expect(V4L2_SETUP_COMMAND).toBe(
      'sudo modprobe v4l2loopback devices=1 video_nr=10 card_label="slopCam" exclusive_caps=1',
    );
    expect(status).toEqual({
      active: false,
      devicePath: null,
      width: 1920,
      height: 1080,
      fps: 60,
      pixelFormat: "yuv420p",
      loopbackLoaded: false,
      devices: [],
      lastError: null,
      setupCommand: V4L2_SETUP_COMMAND,
    });
  });

  test("detect checks sysfs and v4l2-ctl output", async () => {
    const { cam, pathsChecked } = createTestCam();
    const status = await cam.detect();
    expect(pathsChecked).toContain(V4L2_LOOPBACK_SYSFS_PATH);
    expect(status.loopbackLoaded).toBe(true);
    expect(status.lastError).toBeNull();
    expect(status.devices).toHaveLength(4);
    expect(status.devices.filter((device) => device.isLoopback).map((device) => device.path)).toEqual([
      "/dev/video10",
      "/dev/video11",
    ]);
  });

  test("detect reports a missing loopback module", async () => {
    const { cam } = createTestCam(USB_ONLY_DEVICES, { loopbackLoaded: false });
    const status = await cam.detect();
    expect(status.loopbackLoaded).toBe(false);
    expect(status.devices).toHaveLength(2);
    expect(status.lastError).toContain("v4l2loopback kernel module is not loaded");
    expect(status.lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("detect reports a loaded module with no loopback device", async () => {
    const { cam } = createTestCam(USB_ONLY_DEVICES, { loopbackLoaded: true });
    const status = await cam.detect();
    expect(status.loopbackLoaded).toBe(true);
    expect(status.lastError).toContain("No v4l2loopback device found");
    expect(status.lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("detect handles v4l2-ctl failures without throwing", async () => {
    const { cam } = createTestCam(USB_ONLY_DEVICES, {
      loopbackLoaded: true,
      listError: new Error("v4l2-ctl not found"),
    });
    const status = await cam.detect();
    expect(status.devices).toEqual([]);
    expect(status.lastError).toContain("Failed to list V4L2 devices: v4l2-ctl not found");
    expect(status.lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("detect clears previous errors when a loopback device is available", async () => {
    let loaded = false;
    let output = USB_ONLY_DEVICES;
    const cam = new V4l2VirtualCam({
      pathExists: () => loaded,
      listDevices: async () => output,
      spawn: () => createFakeProcess().proc,
    });
    expect((await cam.detect()).lastError).toContain("not loaded");
    loaded = true;
    output = SAMPLE_DEVICES;
    const status = await cam.detect();
    expect(status.lastError).toBeNull();
    expect(status.loopbackLoaded).toBe(true);
  });
});

describe("V4l2VirtualCam start, writeFrame, and stop", () => {
  test("start spawns ffmpeg with the requested controls, resolution, and pixel format", async () => {
    const { cam, spawned } = createTestCam();
    const cameraControls = controls({ resolution: "720p", fps: 30, mirrorX: true });
    const status = await cam.start({
      pixelFormat: "yuv420p",
      controls: cameraControls,
    });

    expect(spawned).toHaveLength(1);
    const call = spawned[0]!;
    expect(call.command).toBe("ffmpeg");
    const graph = buildVideoFilterGraph(cameraControls, 1280, 720);
    expect(call.args).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-threads",
      "0",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "-r",
      "30",
      "-i",
      "pipe:0",
      "-vf",
      graph,
      "-pix_fmt",
      "yuv420p",
      "-f",
      "v4l2",
      "/dev/video10",
    ]);

    expect(status.active).toBe(true);
    expect(status.devicePath).toBe("/dev/video10");
    expect(status.width).toBe(1280);
    expect(status.height).toBe(720);
    expect(status.fps).toBe(30);
    expect(status.pixelFormat).toBe("yuv420p");
    expect(status.loopbackLoaded).toBe(true);
    expect(status.lastError).toBeNull();

    await cam.stop();
  });

  test("start defaults to 1080p60 yuv420p and prefers the LensLink device", async () => {
    const deviceList = `Dummy video device (0x0000) (platform:v4l2loopback-001):
\t/dev/video11

LensLink Camera (platform:v4l2loopback-000):
\t/dev/video10
`;
    const { cam, spawned } = createTestCam(deviceList);
    const status = await cam.start();
    expect(status.devicePath).toBe("/dev/video10");
    expect(status.width).toBe(1920);
    expect(status.height).toBe(1080);
    expect(status.fps).toBe(60);
    expect(status.pixelFormat).toBe("yuv420p");
    expect(spawned[0]!.args).toContain("-r");
    expect(spawned[0]!.args[spawned[0]!.args.indexOf("-r") + 1]).toBe("60");
    expect(spawned[0]!.args[spawned[0]!.args.length - 1]).toBe("/dev/video10");
    await cam.stop();
  });

  test("start omits -vf when source dimensions match the target and no transforms are active", async () => {
    const { cam, spawned } = createTestCam();
    const status = await cam.start({
      sourceWidth: 1920,
      sourceHeight: 1080,
      inputCodec: "h264",
    });

    expect(spawned[0]!.args).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-threads",
      "0",
      "-probesize",
      "32768",
      "-analyzeduration",
      "0",
      "-f",
      "h264",
      "-i",
      "pipe:0",
      "-fps_mode",
      "passthrough",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "v4l2",
      "/dev/video10",
    ]);
    expect(status.pixelFormat).toBe("yuv420p");
    await cam.stop();
  });

  test("start keeps -vf when source dimensions differ from the target", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start({
      controls: controls({ resolution: "720p" }),
      sourceWidth: 1920,
      sourceHeight: 1080,
    });

    const args = spawned[0]!.args;
    const vfIndex = args.indexOf("-vf");
    expect(vfIndex).toBeGreaterThan(-1);
    expect(args[vfIndex + 1]).toContain("scale=1280:720:force_original_aspect_ratio=decrease");
    await cam.stop();
  });

  test("start falls back to the first loopback device and honors explicit devicePath", async () => {
    const deviceList = `HD Pro Webcam C920 (usb-0000:00:14.0-1):
\t/dev/video0

DroidCam Video (platform:v4l2loopback-000):
\t/dev/video12
\t/dev/video13
`;
    const { cam, spawned } = createTestCam(deviceList);
    const first = await cam.start();
    expect(first.devicePath).toBe("/dev/video12");
    await cam.stop();

    const explicit = await cam.start({ devicePath: "/dev/video13" });
    expect(explicit.devicePath).toBe("/dev/video13");
    expect(spawned[1]!.args[spawned[1]!.args.length - 1]).toBe("/dev/video13");
    await cam.stop();
  });

  test("start rejects a non-loopback explicit device path", async () => {
    const { cam, spawned } = createTestCam();
    await expect(cam.start({ devicePath: "/dev/video0" })).rejects.toThrow(/not a v4l2loopback device/);
    expect(spawned).toHaveLength(0);
    expect(cam.getStatus().active).toBe(false);
    expect(cam.getStatus().lastError).toContain("/dev/video0");
  });

  test("start rejects arbitrary explicit device paths even when loopback is loaded", async () => {
    const { cam, spawned } = createTestCam();
    await expect(cam.start({ devicePath: "/tmp/fake-camera" })).rejects.toThrow(/v4l2loopback/);
    await expect(cam.start({ devicePath: "/dev/video10/../video0" })).rejects.toThrow(/v4l2loopback/);
    await expect(cam.start({ devicePath: "/etc/passwd" })).rejects.toThrow(/v4l2loopback/);
    expect(spawned).toHaveLength(0);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.loopbackLoaded).toBe(true);
  });

  test("writeFrame drops frames when inactive, empty, or stdin is unavailable", async () => {
    const { cam } = createTestCam();
    const frame = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    expect(cam.writeFrame(frame)).toBe(false);

    await cam.start();
    expect(cam.writeFrame(new Uint8Array(0))).toBe(false);
    await cam.stop();
    expect(cam.writeFrame(frame)).toBe(false);

    const camWithNoStdin = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => createFakeProcess({ stdin: null }).proc,
      stopTimeoutMs: 50,
    });
    await camWithNoStdin.start();
    expect(camWithNoStdin.writeFrame(frame)).toBe(false);
    await camWithNoStdin.stop();
  });

  test("writeFrame writes accepted frames to stdin without calling flush", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    const frameA = new Uint8Array([1, 2, 3, 4]);
    const frameB = new Uint8Array([5, 6, 7]);

    expect(cam.writeFrame(frameA)).toBe(true);
    expect(cam.writeFrame(frameB)).toBe(true);

    const handle = spawned[0]!.handle;
    expect(handle.stdinState.writes).toHaveLength(2);
    expect(Array.from(handle.stdinState.writes[0]!)).toEqual([1, 2, 3, 4]);
    expect(Array.from(handle.stdinState.writes[1]!)).toEqual([5, 6, 7]);
    expect(handle.stdinState.flushes).toBe(0);
    await cam.stop();
  });

  test("writeFrame stays unbackpressured when flush would return a pending promise", async () => {
    let flushCalls = 0;
    const writes: Uint8Array[] = [];
    const { stdin } = createFakeStdin({
      write(chunk: Uint8Array) {
        writes.push(new Uint8Array(chunk));
        return chunk.byteLength;
      },
      flush() {
        flushCalls += 1;
        return new Promise<number>(() => {});
      },
    });
    const handle = createFakeProcess({ stdin });
    const cam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => handle.proc,
      stopTimeoutMs: 50,
    });
    await cam.start();

    const frame = new Uint8Array([9, 8, 7]);
    expect(cam.writeFrame(frame)).toBe(true);
    expect(cam.writeFrame(frame)).toBe(true);
    expect(writes).toHaveLength(2);
    expect(flushCalls).toBe(0);
    await cam.stop();
  });

  test("writeFrame drops frames when write returns a pending promise or false", async () => {
    let resolveWrite!: (value: number) => void;
    let writeCalls = 0;
    const writes: Uint8Array[] = [];
    const { stdin: pendingStdin } = createFakeStdin({
      write(chunk: Uint8Array) {
        writeCalls += 1;
        writes.push(new Uint8Array(chunk));
        if (writeCalls === 1) {
          return new Promise<number>((resolve) => {
            resolveWrite = resolve;
          });
        }
        return chunk.byteLength;
      },
      flush() {
        return 0;
      },
    });
    const pendingHandle = createFakeProcess({ stdin: pendingStdin });
    const pendingCam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => pendingHandle.proc,
      stopTimeoutMs: 50,
    });
    await pendingCam.start();
    const frame = new Uint8Array([1, 2]);
    expect(pendingCam.writeFrame(frame)).toBe(false);
    expect(pendingCam.writeFrame(frame)).toBe(false);
    expect(writes).toHaveLength(1);
    resolveWrite(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingCam.writeFrame(frame)).toBe(true);
    expect(writes).toHaveLength(2);
    await pendingCam.stop();

    const falseHandle = createFakeProcess({
      stdin: createFakeStdin({
        write: () => false,
        flush: () => 0,
      }).stdin,
    });
    const falseCam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => falseHandle.proc,
      stopTimeoutMs: 50,
    });
    await falseCam.start();
    expect(falseCam.writeFrame(frame)).toBe(false);
    await falseCam.stop();
  });

  test("writeFrame drops frames when stdin needs drain, has a large buffer, is ended, or write throws", async () => {
    const frame = new Uint8Array([4, 5, 6]);
    const cases: Array<{ name: string; stdin: VideoStdin }> = [
      {
        name: "needs drain",
        stdin: createFakeStdin({ writableNeedDrain: true }).stdin,
      },
      {
        name: "large buffer",
        stdin: createFakeStdin({ writableLength: 2 * 1024 * 1024 + 1 }).stdin,
      },
      {
        name: "ended",
        stdin: createFakeStdin({ writableEnded: true }).stdin,
      },
      {
        name: "throws",
        stdin: createFakeStdin({
          write() {
            throw new Error("EPIPE");
          },
        }).stdin,
      },
    ];

    for (const testCase of cases) {
      let writes = 0;
      const spyStdin: VideoStdin = {
        ...testCase.stdin,
        write(chunk: Uint8Array) {
          writes += 1;
          if (typeof testCase.stdin.write === "function") {
            return testCase.stdin.write(chunk);
          }
          return 0;
        },
      };
      const handle = createFakeProcess({ stdin: spyStdin });
      const cam = new V4l2VirtualCam({
        pathExists: () => true,
        listDevices: async () => SAMPLE_DEVICES,
        spawn: () => handle.proc,
        stopTimeoutMs: 50,
      });
      await cam.start();
      expect(cam.writeFrame(frame)).toBe(false);
      if (
        testCase.name === "needs drain" ||
        testCase.name === "large buffer" ||
        testCase.name === "ended"
      ) {
        expect(writes).toBe(0);
      }
      await cam.stop();
    }
  });

  test("writeFrame accepts stdin buffers at the 2 MiB limit", async () => {
    const { stdin, state } = createFakeStdin({ writableLength: 2 * 1024 * 1024 });
    const handle = createFakeProcess({ stdin });
    const cam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => handle.proc,
      stopTimeoutMs: 50,
    });
    await cam.start();
    expect(cam.writeFrame(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(state.writes).toHaveLength(1);
    await cam.stop();
  });

  test("stop ends stdin, kills ffmpeg, and clears active state", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    const handle = spawned[0]!.handle;
    expect(handle.stdinState.ended).toBe(false);

    const status = await cam.stop();
    expect(handle.stdinState.ended).toBe(true);
    expect(handle.killSignals.length).toBeGreaterThanOrEqual(1);
    expect(status.active).toBe(false);
    expect(status.devicePath).toBeNull();
    expect(status.lastError).toBeNull();
    expect(status.width).toBe(1920);
    expect(status.height).toBe(1080);
    expect(status.fps).toBe(60);
    expect(cam.getStatus().active).toBe(false);

    const again = await cam.stop();
    expect(again.active).toBe(false);
    expect(handle.killSignals).toHaveLength(1);
  });

  test("stop before start is a no-op", async () => {
    const { cam, spawned } = createTestCam();
    const status = await cam.stop();
    expect(status.active).toBe(false);
    expect(status.devicePath).toBeNull();
    expect(spawned).toHaveLength(0);
  });

  test("natural ffmpeg exit marks the pipeline inactive and records stderr", async () => {
    const stderr = new Response("Cannot open video device /dev/video10\n").body!;
    const handle = createFakeProcess({ stderr });
    const cam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => handle.proc,
      stopTimeoutMs: 50,
    });
    await cam.start();
    expect(cam.getStatus().active).toBe(true);

    handle.exit(1);
    await waitUntil(() => !cam.getStatus().active);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.devicePath).toBeNull();
    expect(status.lastError).toContain("Cannot open video device /dev/video10");

    const stopped = await cam.stop();
    expect(stopped.active).toBe(false);
    expect(stopped.lastError).toContain("Cannot open video device /dev/video10");
  });

  test("natural ffmpeg exit without an error leaves lastError empty", async () => {
    const handle = createFakeProcess();
    const cam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => handle.proc,
      stopTimeoutMs: 50,
    });
    await cam.start();
    handle.exit(0);
    await waitUntil(() => !cam.getStatus().active);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.lastError).toBeNull();
  });

  test("starting while active stops the previous ffmpeg process first", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    await cam.start({ controls: controls({ mirrorX: true }) });
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.handle.stdinState.ended).toBe(true);
    expect(spawned[0]!.handle.killSignals.length).toBeGreaterThanOrEqual(1);
    expect(cam.getStatus().active).toBe(true);
    await cam.stop();
  });

  test("serializes concurrent start and stop operations", async () => {
    const { cam, spawned } = createTestCam();
    await Promise.all([
      cam.start({ controls: controls({ resolution: "720p" }) }),
      cam.start({ controls: controls({ resolution: "480p" }) }),
    ]);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.handle.stdinState.ended).toBe(true);
    expect(spawned[0]!.handle.killSignals.length).toBeGreaterThanOrEqual(1);
    const status = cam.getStatus();
    expect(status.active).toBe(true);
    expect(status.width).toBe(854);
    expect(status.height).toBe(480);

    await Promise.all([cam.stop(), cam.stop()]);
    expect(cam.getStatus().active).toBe(false);
    expect(spawned[1]!.handle.stdinState.ended).toBe(true);
  });
});

describe("V4l2VirtualCam updateControls", () => {
  test("restarts ffmpeg when filter, fps, or resolution changes", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    expect(spawned).toHaveLength(1);

    await cam.updateControls(controls({ zoom: 2.0, exposureCompensation: 1.0, torch: true }));
    expect(spawned).toHaveLength(1);
    expect(cam.getStatus().active).toBe(true);

    await cam.updateControls(controls({ mirrorX: true }));
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.handle.stdinState.ended).toBe(true);
    expect(spawned[1]!.args[spawned[1]!.args.indexOf("-vf") + 1]).toContain("hflip");
    expect(spawned[1]!.args[spawned[1]!.args.length - 1]).toBe("/dev/video10");

    await cam.updateControls(controls({ mirrorX: true, fps: 24 }));
    expect(spawned).toHaveLength(3);
    expect(spawned[2]!.args[spawned[2]!.args.indexOf("-r") + 1]).toBe("24");
    expect(cam.getStatus().fps).toBe(24);

    await cam.updateControls(controls({ mirrorX: true, fps: 24, resolution: "480p" }));
    expect(spawned).toHaveLength(4);
    const graph480 = spawned[3]!.args[spawned[3]!.args.indexOf("-vf") + 1]!;
    expect(graph480).toContain("scale=854:480:force_original_aspect_ratio=decrease");
    expect(graph480).toContain("pad=854:480:(ow-iw)/2:(oh-ih)/2");
    expect(cam.getStatus().width).toBe(854);
    expect(cam.getStatus().height).toBe(480);

    await cam.updateControls(
      controls({ mirrorX: true, fps: 24, resolution: "480p", lowLightBoost: true }),
    );
    expect(spawned).toHaveLength(5);
    const graphBoost = spawned[4]!.args[spawned[4]!.args.indexOf("-vf") + 1]!;
    expect(graphBoost).toContain("eq=brightness=0.12:contrast=1:saturation=1");
    expect(spawned[3]!.handle.stdinState.ended).toBe(true);

    const status = await cam.stop();
    expect(status.active).toBe(false);
  });

  test("does not restart when resolution maps to the same dimensions and fps is unchanged", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    await cam.updateControls(controls({ sharpness: 0.5 }));
    expect(spawned).toHaveLength(2);
    await cam.updateControls(controls({ sharpness: 0.5, brightness: 0.1 }));
    expect(spawned).toHaveLength(3);
    await cam.updateControls(controls({ sharpness: 0.5, brightness: 0.1, zoom: 3 }));
    expect(spawned).toHaveLength(3);
    await cam.setInputCodec("h264");
    expect(spawned).toHaveLength(4);
    const h264Args = spawned[3]!.args;
    expect(h264Args).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-threads",
      "0",
      "-probesize",
      "32768",
      "-analyzeduration",
      "0",
      "-f",
      "h264",
      "-i",
      "pipe:0",
      "-fps_mode",
      "passthrough",
      "-vf",
      buildVideoFilterGraph(controls({ sharpness: 0.5, brightness: 0.1 }), 1920, 1080),
      "-pix_fmt",
      "yuv420p",
      "-f",
      "v4l2",
      "/dev/video10",
    ]);
    expect(h264Args).not.toContain("nobuffer");
    expect(h264Args).not.toContain("low_delay");
    await cam.stop();
  });

  test("updates status while inactive without spawning ffmpeg", async () => {
    const { cam, spawned } = createTestCam();
    await cam.updateControls(controls({ resolution: "720p", fps: 24, mirrorX: true }));
    expect(spawned).toHaveLength(0);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.width).toBe(1280);
    expect(status.height).toBe(720);
    expect(status.fps).toBe(24);
  });

  test("propagates restart errors when loopback disappears during update", async () => {
    let loaded = true;
    let output = SAMPLE_DEVICES;
    const spawned: FakeProcessHandle[] = [];
    const cam = new V4l2VirtualCam({
      pathExists: () => loaded,
      listDevices: async () => output,
      spawn: () => {
        const handle = createFakeProcess();
        spawned.push(handle);
        return handle.proc;
      },
      stopTimeoutMs: 50,
    });
    await cam.start();
    loaded = false;
    output = USB_ONLY_DEVICES;
    await expect(cam.updateControls(controls({ mirrorX: true }))).rejects.toThrow(
      /v4l2loopback/,
    );
    expect(cam.getStatus().active).toBe(false);
    expect(cam.getStatus().lastError).toContain(V4L2_SETUP_COMMAND);
  });
});

describe("V4l2VirtualCam setSourceDimensions", () => {
  test("restarts once when source dimensions start matching the target, then again when they stop matching", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toContain("-vf");

    await cam.setSourceDimensions(1920, 1080);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.args).not.toContain("-vf");
    expect(spawned[1]!.args).toContain("yuv420p");
    expect(spawned[0]!.handle.stdinState.ended).toBe(true);

    await cam.setSourceDimensions(1920, 1080);
    expect(spawned).toHaveLength(2);

    await cam.setSourceDimensions(1280, 720);
    expect(spawned).toHaveLength(3);
    const vfIndex = spawned[2]!.args.indexOf("-vf");
    expect(vfIndex).toBeGreaterThan(-1);
    expect(spawned[2]!.args[vfIndex + 1]).toContain(
      "scale=1920:1080:force_original_aspect_ratio=decrease",
    );
    await cam.stop();
  });

  test("does not restart when dimensions change without changing the filter requirement", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start();
    await cam.setSourceDimensions(1280, 720);
    expect(spawned).toHaveLength(1);
    await cam.setSourceDimensions(640, 480);
    expect(spawned).toHaveLength(1);
    await cam.stop();
  });

  test("stores source dimensions while inactive for the next start", async () => {
    const { cam, spawned } = createTestCam();
    await cam.setSourceDimensions(1920, 1080);
    expect(spawned).toHaveLength(0);
    await cam.start();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).not.toContain("-vf");
    await cam.stop();
  });

  test("restores filters when source dimensions are cleared with invalid values", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start({ sourceWidth: 1920, sourceHeight: 1080 });
    expect(spawned[0]!.args).not.toContain("-vf");

    await cam.setSourceDimensions(0, 0);
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.args).toContain("-vf");
    await cam.stop();
  });

  test("toggles zero-filter passthrough with transforms and keeps source dimensions across codec changes", async () => {
    const { cam, spawned } = createTestCam();
    await cam.start({ sourceWidth: 1920, sourceHeight: 1080 });
    expect(spawned[0]!.args).not.toContain("-vf");

    await cam.updateControls(controls({ mirrorX: true }));
    expect(spawned).toHaveLength(2);
    const vfIndex = spawned[1]!.args.indexOf("-vf");
    expect(vfIndex).toBeGreaterThan(-1);
    expect(spawned[1]!.args[vfIndex + 1]).toContain("hflip");

    await cam.updateControls(controls({ mirrorX: false }));
    expect(spawned).toHaveLength(3);
    expect(spawned[2]!.args).not.toContain("-vf");

    await cam.setInputCodec("h264");
    expect(spawned).toHaveLength(4);
    expect(spawned[3]!.args).toContain("h264");
    expect(spawned[3]!.args).not.toContain("-vf");

    await cam.setInputCodec("mjpeg");
    expect(spawned).toHaveLength(5);
    expect(spawned[4]!.args).not.toContain("-vf");
    await cam.stop();
  });
});

describe("V4l2VirtualCam missing loopback errors", () => {
  test("start rejects with setup command when module is not loaded", async () => {
    const { cam, spawned } = createTestCam(USB_ONLY_DEVICES, { loopbackLoaded: false });
    await expect(cam.start()).rejects.toThrow(/v4l2loopback kernel module is not loaded/);
    expect(spawned).toHaveLength(0);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.devicePath).toBeNull();
    expect(status.loopbackLoaded).toBe(false);
    expect(status.lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("start rejects when module is loaded but no loopback device exists", async () => {
    const { cam, spawned } = createTestCam(USB_ONLY_DEVICES, { loopbackLoaded: true });
    await expect(cam.start()).rejects.toThrow(/No v4l2loopback device found/);
    expect(spawned).toHaveLength(0);
    expect(cam.getStatus().lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("start rejects when v4l2-ctl fails and no loopback is loaded", async () => {
    const { cam, spawned } = createTestCam(USB_ONLY_DEVICES, {
      loopbackLoaded: false,
      listError: new Error("command not found"),
    });
    await expect(cam.start()).rejects.toThrow(/v4l2loopback/);
    expect(spawned).toHaveLength(0);
    expect(cam.getStatus().lastError).toContain(V4L2_SETUP_COMMAND);
  });

  test("start rejects an explicit devicePath when the loopback module is missing", async () => {
    const { cam, spawned } = createTestCam(USB_ONLY_DEVICES, { loopbackLoaded: false });
    await expect(cam.start({ devicePath: "/dev/video10" })).rejects.toThrow(/v4l2loopback/);
    expect(spawned).toHaveLength(0);
  });

  test("start reports ffmpeg spawn failures in lastError", async () => {
    const cam = new V4l2VirtualCam({
      pathExists: () => true,
      listDevices: async () => SAMPLE_DEVICES,
      spawn: () => {
        throw new Error("spawn ffmpeg ENOENT");
      },
    });
    await expect(cam.start()).rejects.toThrow(/Failed to start ffmpeg: spawn ffmpeg ENOENT/);
    const status = cam.getStatus();
    expect(status.active).toBe(false);
    expect(status.lastError).toContain("spawn ffmpeg ENOENT");
  });
});
