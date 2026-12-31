import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CAMERA_CONTROLS,
  type CameraControls,
  type CameraPreset,
} from "@lenslink/shared";
import { CameraSimulator } from "../src/simulator";
import { BUILT_IN_PRESETS, PresetStore } from "../src/store";

let tempRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "lenslink-store-sim-test-"));
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function presetFile(name: string): string {
  return join(tempRoot, name, "presets.json");
}

describe("PresetStore", () => {
  test("exposes four thoughtful built-in presets and loads them when no file exists", async () => {
    expect(BUILT_IN_PRESETS).toHaveLength(4);
    expect(BUILT_IN_PRESETS.map((p) => p.name)).toEqual([
      "1080p60 Studio",
      "4K Cinema",
      "Low-Latency USB 720p60",
      "Low-Light Boost",
    ]);
    expect(new Set(BUILT_IN_PRESETS.map((p) => p.id)).size).toBe(4);
    for (const preset of BUILT_IN_PRESETS) {
      expect(preset.builtIn).toBe(true);
      expect(preset.description.length).toBeGreaterThan(10);
      expect(preset.controls.resolution).toBeTruthy();
    }
    const byName = Object.fromEntries(BUILT_IN_PRESETS.map((p) => [p.name, p]));
    expect(byName["1080p60 Studio"].controls.resolution).toBe("1080p");
    expect(byName["1080p60 Studio"].controls.fps).toBe(60);
    expect(byName["1080p60 Studio"].controls.bitrateMbps).toBe(16);
    expect(byName["1080p60 Studio"].controls.quality).toBe(0.78);
    expect(byName["1080p60 Studio"].controls.sharpness).toBe(0);
    expect(byName["4K Cinema"].controls.resolution).toBe("4k");
    expect(byName["4K Cinema"].controls.fps).toBe(30);
    expect(byName["4K Cinema"].controls.bitrateMbps).toBe(35);
    expect(byName["4K Cinema"].controls.quality).toBe(0.9);
    expect(byName["4K Cinema"].controls.sharpness).toBe(0);
    expect(byName["Low-Latency USB 720p60"].controls.resolution).toBe("720p");
    expect(byName["Low-Latency USB 720p60"].controls.fps).toBe(60);
    expect(byName["Low-Latency USB 720p60"].controls.bitrateMbps).toBe(10);
    expect(byName["Low-Latency USB 720p60"].controls.quality).toBe(0.72);
    expect(byName["Low-Latency USB 720p60"].controls.sharpness).toBe(0);
    expect(byName["Low-Light Boost"].controls.resolution).toBe("1080p");
    expect(byName["Low-Light Boost"].controls.fps).toBe(30);
    expect(byName["Low-Light Boost"].controls.bitrateMbps).toBe(18);
    expect(byName["Low-Light Boost"].controls.quality).toBe(0.85);
    expect(byName["Low-Light Boost"].controls.sharpness).toBe(0);
    expect(byName["Low-Light Boost"].controls.lowLightBoost).toBe(true);
    for (const preset of BUILT_IN_PRESETS) {
      expect(preset.controls.sharpness).toBe(0);
    }

    const store = new PresetStore(presetFile("missing"));
    const list = await store.load();
    expect(list).toHaveLength(4);
    expect(list.map((p) => p.id)).toEqual(BUILT_IN_PRESETS.map((p) => p.id));
    expect(store.list()).toEqual(list);

    // Callers cannot mutate the built-in definitions through returned copies.
    list[0].controls.fps = 15;
    list[0].name = "Mutated";
    expect(store.list()[0].controls.fps).toBe(60);
    expect(BUILT_IN_PRESETS[0].controls.fps).toBe(60);
    expect(BUILT_IN_PRESETS[0].name).toBe("1080p60 Studio");
  });

  test("saves custom presets, creates parent directories, and persists across reloads", async () => {
    const filePath = join(tempRoot, "nested", "deeper", "presets.json");
    const store = new PresetStore(filePath);
    await store.load();

    const controls: CameraControls = {
      ...DEFAULT_CAMERA_CONTROLS,
      resolution: "720p",
      fps: 30,
      mirrorX: true,
      zoom: 2.5,
    };
    const saved = await store.save({
      name: "  Desk Cam  ",
      description: "  Slightly zoomed webcam for calls  ",
      controls,
    });

    expect(saved.id.length).toBeGreaterThan(0);
    expect(saved.name).toBe("Desk Cam");
    expect(saved.description).toBe("Slightly zoomed webcam for calls");
    expect(saved.builtIn).toBe(false);
    expect(saved.controls).toEqual(controls);
    expect(typeof saved.updatedAt).toBe("number");

    // Mutating the input controls after save must not alter the stored preset.
    controls.resolution = "4k";
    controls.mirrorX = false;

    const inMemory = store.list();
    expect(inMemory).toHaveLength(5);
    expect(inMemory.slice(0, 4).map((p) => p.id)).toEqual(
      BUILT_IN_PRESETS.map((p) => p.id),
    );
    expect(inMemory[4].controls.resolution).toBe("720p");
    expect(inMemory[4].controls.mirrorX).toBe(true);

    // On-disk file holds only the custom presets, not the built-ins.
    const onDiskRaw = await readFile(filePath, "utf8");
    const onDisk = JSON.parse(onDiskRaw) as CameraPreset[];
    expect(Array.isArray(onDisk)).toBe(true);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0].id).toBe(saved.id);
    expect(onDisk[0].name).toBe("Desk Cam");
    expect(onDisk[0].controls.zoom).toBe(2.5);

    const reloaded = new PresetStore(filePath);
    const afterReload = await reloaded.load();
    expect(afterReload).toHaveLength(5);
    expect(afterReload[4]).toEqual(saved);
    expect(reloaded.list()[4].controls.zoom).toBe(2.5);
  });

  test("removes custom presets, persists removal, and protects built-ins", async () => {
    const filePath = presetFile("remove");
    const store = new PresetStore(filePath);
    await store.load();

    const saved = await store.save({
      name: "Temporary",
      controls: { ...DEFAULT_CAMERA_CONTROLS },
    });

    // Built-in removal is refused even though the built-in exists.
    for (const builtIn of BUILT_IN_PRESETS) {
      expect(await store.remove(builtIn.id)).toBe(false);
      expect(store.list().some((p) => p.id === builtIn.id)).toBe(true);
    }
    expect(store.list()).toHaveLength(5);

    // Unknown custom IDs return false.
    expect(await store.remove("preset-does-not-exist")).toBe(false);

    // Removing the custom preset succeeds and persists.
    expect(await store.remove(saved.id)).toBe(true);
    expect(await store.remove(saved.id)).toBe(false);
    expect(store.list()).toHaveLength(4);

    const onDisk = JSON.parse(await readFile(filePath, "utf8")) as CameraPreset[];
    expect(onDisk).toEqual([]);

    const reloaded = new PresetStore(filePath);
    expect(await reloaded.load()).toHaveLength(4);
    expect(reloaded.list().some((p) => p.id === saved.id)).toBe(false);

    await expect(
      store.save({ name: "   ", controls: { ...DEFAULT_CAMERA_CONTROLS } }),
    ).rejects.toThrow("Preset name is required");
  });

  test("recovers gracefully from corrupt or malformed JSON files", async () => {
    const corruptPath = presetFile("corrupt");
    const corruptStore = new PresetStore(corruptPath);
    await corruptStore.save({
      name: "Before Corruption",
      controls: { ...DEFAULT_CAMERA_CONTROLS },
    });
    // Overwrite the saved file with corrupt JSON.
    const raw = await readFile(corruptPath, "utf8");
    await writeFile(corruptPath, raw.slice(0, Math.floor(raw.length / 2)), "utf8");

    const afterCorrupt = new PresetStore(corruptPath);
    expect(await afterCorrupt.load()).toHaveLength(4);
    expect(afterCorrupt.list().map((p) => p.id)).toEqual(
      BUILT_IN_PRESETS.map((p) => p.id),
    );

    const objectPath = presetFile("wrong-shape");
    await new PresetStore(objectPath).save({
      name: "Temp",
      controls: { ...DEFAULT_CAMERA_CONTROLS },
    });
    await writeFile(objectPath, JSON.stringify({ presets: [] }), "utf8");
    expect(await new PresetStore(objectPath).load()).toHaveLength(4);

    // Malformed entries (including a forged built-in ID) are dropped, valid ones kept.
    const mixedPath = presetFile("mixed");
    await mkdir(join(tempRoot, "mixed"), { recursive: true });
    await writeFile(
      mixedPath,
      JSON.stringify([
        null,
        { id: "bad-no-controls", name: "Bad" },
        {
          id: BUILT_IN_PRESETS[0].id,
          name: "Forged Built-in",
          controls: { ...DEFAULT_CAMERA_CONTROLS },
        },
        {
          id: "preset-valid",
          name: "Valid Custom",
          controls: { resolution: "720p", fps: 24 },
        },
      ]),
      "utf8",
    );
    const mixed = await new PresetStore(mixedPath).load();
    expect(mixed).toHaveLength(5);
    expect(mixed[4].id).toBe("preset-valid");
    expect(mixed[4].name).toBe("Valid Custom");
    expect(mixed[4].builtIn).toBe(false);
    // Missing controls fields are backfilled from defaults.
    expect(mixed[4].controls.resolution).toBe("720p");
    expect(mixed[4].controls.fps).toBe(24);
    expect(mixed[4].controls.zoom).toBe(DEFAULT_CAMERA_CONTROLS.zoom);
  });
});

describe("CameraSimulator", () => {
  test("streams valid JPEG test frames and stops cleanly", async () => {
    const frames: Array<{ jpeg: Uint8Array; width: number; height: number }> = [];
    let resolveFrames!: () => void;
    const gotFrames = new Promise<void>((resolve) => {
      resolveFrames = resolve;
    });

    const sim = new CameraSimulator({
      onFrame(jpeg, width, height) {
        frames.push({ jpeg, width, height });
        if (frames.length >= 3) resolveFrames();
      },
    });

    expect(sim.isRunning()).toBe(false);

    try {
      await sim.start({ width: 320, height: 180, fps: 15 });
      expect(sim.isRunning()).toBe(true);
      expect(sim.getDimensions()).toEqual({ width: 320, height: 180, fps: 15 });

      await gotFrames;

      expect(frames.length).toBeGreaterThanOrEqual(2);
      for (const frame of frames.slice(0, 3)) {
        expect(frame.width).toBe(320);
        expect(frame.height).toBe(180);
        expect(frame.jpeg).toBeInstanceOf(Uint8Array);
        expect(frame.jpeg.byteLength).toBeGreaterThan(500);
        expect(frame.jpeg[0]).toBe(0xff);
        expect(frame.jpeg[1]).toBe(0xd8);
        expect(frame.jpeg[frame.jpeg.byteLength - 2]).toBe(0xff);
        expect(frame.jpeg[frame.jpeg.byteLength - 1]).toBe(0xd9);
      }
    } finally {
      await sim.stop();
    }

    expect(sim.isRunning()).toBe(false);
    expect(sim.getDimensions()).toEqual({ width: 320, height: 180, fps: 15 });

    const countAfterStop = frames.length;
    await Bun.sleep(250);
    expect(frames.length).toBe(countAfterStop);

    // Stopping again is a safe no-op.
    await sim.stop();
    expect(sim.isRunning()).toBe(false);
  }, 20000);

  test("caps oversized dimensions to 3840x2160", async () => {
    const sim = new CameraSimulator({ onFrame() {} });
    try {
      await sim.start({ width: 8000, height: 5000, fps: 15 });
      expect(sim.isRunning()).toBe(true);
      expect(sim.getDimensions()).toEqual({ width: 3840, height: 2160, fps: 15 });
    } finally {
      await sim.stop();
    }
    expect(sim.isRunning()).toBe(false);
  }, 20000);

  test("can restart with new dimensions after stopping", async () => {
    const frames: Array<{ jpeg: Uint8Array; width: number; height: number }> = [];
    let resolveFrame!: () => void;
    let frameArrived = new Promise<void>((resolve) => {
      resolveFrame = resolve;
    });

    const sim = new CameraSimulator({
      onFrame(jpeg, width, height) {
        frames.push({ jpeg, width, height });
        resolveFrame();
      },
    });

    await sim.start({ width: 256, height: 144, fps: 10 });
    try {
      await frameArrived;
      expect(sim.getDimensions()).toEqual({ width: 256, height: 144, fps: 10 });
      expect(frames[0].width).toBe(256);
      expect(frames[0].height).toBe(144);
      expect(frames[0].jpeg[0]).toBe(0xff);
      expect(frames[0].jpeg[1]).toBe(0xd8);
      expect(frames[0].jpeg[frames[0].jpeg.byteLength - 1]).toBe(0xd9);
    } finally {
      await sim.stop();
    }
    expect(sim.isRunning()).toBe(false);

    // Restart with a different size and fps.
    const beforeRestart = frames.length;
    frameArrived = new Promise<void>((resolve) => {
      resolveFrame = resolve;
    });
    await sim.start({ width: 400, height: 224, fps: 20 });
    try {
      await frameArrived;
      expect(sim.isRunning()).toBe(true);
      expect(sim.getDimensions()).toEqual({ width: 400, height: 224, fps: 20 });
      const latest = frames[frames.length - 1];
      expect(frames.length).toBeGreaterThan(beforeRestart);
      expect(latest.width).toBe(400);
      expect(latest.height).toBe(224);
      expect(latest.jpeg[0]).toBe(0xff);
      expect(latest.jpeg[1]).toBe(0xd8);
      expect(latest.jpeg[latest.jpeg.byteLength - 2]).toBe(0xff);
      expect(latest.jpeg[latest.jpeg.byteLength - 1]).toBe(0xd9);
    } finally {
      await sim.stop();
    }
    expect(sim.isRunning()).toBe(false);
  }, 20000);
});
