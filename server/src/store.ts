import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_CAMERA_CONTROLS,
  type CameraControls,
  type CameraPreset,
} from "@lenslink/shared";

function makePreset(
  id: string,
  name: string,
  description: string,
  overrides: Partial<CameraControls>,
): CameraPreset {
  return {
    id,
    name,
    description,
    controls: { ...DEFAULT_CAMERA_CONTROLS, ...overrides },
    builtIn: true,
    updatedAt: 0,
  };
}

export const BUILT_IN_PRESETS: CameraPreset[] = [
  makePreset(
    "builtin-1080p60-studio",
    "1080p60 Studio",
    "Balanced full-HD 60 fps capture for desk streaming, calls and recording.",
    {
      resolution: "1080p",
      fps: 60,
      quality: 0.85,
      sharpness: 0.2,
    },
  ),
  makePreset(
    "builtin-4k-cinema",
    "4K Cinema",
    "24 fps 4K with rich contrast and saturation for cinematic footage.",
    {
      resolution: "4k",
      fps: 24,
      quality: 0.95,
      contrast: 1.1,
      saturation: 1.08,
      sharpness: 0.25,
    },
  ),
  makePreset(
    "builtin-low-latency-usb-720p60",
    "Low-Latency USB 720p60",
    "Lightweight 720p60 stream tuned for fast USB tethering and older machines.",
    {
      resolution: "720p",
      fps: 60,
      quality: 0.6,
      sharpness: 0.1,
      noiseSuppression: true,
    },
  ),
  makePreset(
    "builtin-low-light-boost",
    "Low-Light Boost",
    "30 fps 1080p with lifted exposure and noise-friendly processing for dim rooms.",
    {
      resolution: "1080p",
      fps: 30,
      quality: 0.9,
      exposureCompensation: 0.5,
      brightness: 0.15,
      contrast: 0.95,
      saturation: 1.1,
      sharpness: 0.15,
      lowLightBoost: true,
    },
  ),
];

function clonePreset(preset: CameraPreset): CameraPreset {
  return { ...preset, controls: { ...preset.controls } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIntake(raw: unknown, builtInIds: Set<string>): CameraPreset | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  if (builtInIds.has(raw.id)) return null;
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) return null;
  if (!isRecord(raw.controls)) return null;

  return {
    id: raw.id,
    name: raw.name.trim(),
    description: typeof raw.description === "string" ? raw.description : "",
    controls: {
      ...DEFAULT_CAMERA_CONTROLS,
      ...(raw.controls as Partial<CameraControls>),
    },
    builtIn: false,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0,
  };
}

export class PresetStore {
  private custom: CameraPreset[] = [];
  private readonly builtInIds: Set<string>;

  constructor(private readonly filePath: string) {
    this.builtInIds = new Set(BUILT_IN_PRESETS.map((preset) => preset.id));
  }

  async load(): Promise<CameraPreset[]> {
    let parsed: unknown = null;
    try {
      const text = await readFile(this.filePath, "utf8");
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }

    const loaded: CameraPreset[] = [];
    if (Array.isArray(parsed)) {
      const seen = new Set<string>();
      for (const raw of parsed) {
        const preset = parseIntake(raw, this.builtInIds);
        if (!preset || seen.has(preset.id)) continue;
        seen.add(preset.id);
        loaded.push(preset);
      }
    }

    this.custom = loaded;
    return this.list();
  }

  list(): CameraPreset[] {
    return [...BUILT_IN_PRESETS.map(clonePreset), ...this.custom.map(clonePreset)];
  }

  async save(input: {
    name: string;
    description?: string;
    controls: CameraControls;
  }): Promise<CameraPreset> {
    const name = input.name.trim();
    if (name.length === 0) {
      throw new Error("Preset name is required");
    }

    const preset: CameraPreset = {
      id: `preset-${randomUUID()}`,
      name,
      description: input.description?.trim() ?? "",
      controls: {
        ...DEFAULT_CAMERA_CONTROLS,
        ...input.controls,
      },
      builtIn: false,
      updatedAt: Date.now(),
    };

    const next = [...this.custom, preset];
    await this.persist(next);
    this.custom = next;
    return clonePreset(preset);
  }

  async remove(id: string): Promise<boolean> {
    if (this.builtInIds.has(id)) return false;
    const index = this.custom.findIndex((preset) => preset.id === id);
    if (index === -1) return false;

    const next = this.custom.filter((preset) => preset.id !== id);
    await this.persist(next);
    this.custom = next;
    return true;
  }

  private async persist(presets: CameraPreset[]): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify(presets, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }
}
