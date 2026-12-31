import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MediaRecorderService } from "../src/recorder";

// Valid 320x240 blue JPEG generated with ffmpeg.
const JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgKCgsKCw0NDQ0NDRAPEBAQEBAQEBAQEBASEhIVFRUSEhIQEBISFBQVFRcXFxUVFRUXFxkZGR4eHBwjIyQrKzP/xABNAAEBAAAAAAAAAAAAAAAAAAAABwEBAQEAAAAAAAAAAAAAAAAAAAUHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgA8AFAAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AjgDf0oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB/9k=";

function sampleJpeg(): Uint8Array {
  return new Uint8Array(Buffer.from(JPEG_BASE64, "base64"));
}

let root: string;
let recordingsDir: string;
let snapshotsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lenslink-recorder-"));
  recordingsDir = join(root, "recordings");
  snapshotsDir = join(root, "snapshots");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("MediaRecorderService snapshots", () => {
  test("saveSnapshot creates directory, writes file, and returns SnapshotInfo", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

    expect(existsSync(snapshotsDir)).toBe(false);
    const info = await service.saveSnapshot(jpeg, 1280, 720);

    expect(info.width).toBe(1280);
    expect(info.height).toBe(720);
    expect(info.createdAt).toBeGreaterThan(0);
    expect(info.id.length).toBeGreaterThan(0);
    expect(info.url).toMatch(/^\/snapshots\/snap-\d+-[0-9a-f]+\.jpg$/);
    expect(info.filePath).toBe(resolve(snapshotsDir, info.url.slice("/snapshots/".length)));
    expect(existsSync(info.filePath)).toBe(true);
    expect(Array.from(readFileSync(info.filePath))).toEqual(Array.from(jpeg));

    const recent = service.getRecentSnapshots();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toEqual(info);
  });

  test("getSnapshotFilePath returns existing files and rejects traversal", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const info = await service.saveSnapshot(sampleJpeg(), 320, 240);
    const filename = info.url.slice("/snapshots/".length);

    // A file outside the snapshots directory that traversal might target.
    const outsideFile = join(root, "secret.jpg");
    await Bun.write(outsideFile, new Uint8Array([1, 2, 3]));
    mkdirSync(join(snapshotsDir, "nested"), { recursive: true });

    expect(service.getSnapshotFilePath(filename)).toBe(resolve(snapshotsDir, filename));

    const badNames = [
      "../secret.jpg",
      "..\\secret.jpg",
      "nested/../../secret.jpg",
      "nested\\..\\..\\secret.jpg",
      "/etc/passwd",
      join(snapshotsDir, filename),
      "..",
      ".",
      "",
      "nested",
      "missing.jpg",
      `${filename}\0.jpg`,
    ];
    for (const bad of badNames) {
      expect(service.getSnapshotFilePath(bad)).toBeNull();
    }
  });

  test("recent snapshots are capped at maxRecentSnapshots", async () => {
    const service = new MediaRecorderService({
      recordingsDir,
      snapshotsDir,
      maxRecentSnapshots: 3,
    });
    const infos = [];
    for (let i = 0; i < 5; i++) {
      infos.push(await service.saveSnapshot(sampleJpeg(), 100 + i, 50 + i));
    }

    const recent = service.getRecentSnapshots();
    expect(recent).toHaveLength(3);
    expect(recent.map((s) => s.id)).toEqual(infos.slice(2).reverse().map((s) => s.id));
    for (const info of infos) {
      expect(existsSync(info.filePath)).toBe(true);
    }
  });

  test("default recent snapshot cap is 20", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const jpeg = sampleJpeg();
    for (let i = 0; i < 24; i++) {
      await service.saveSnapshot(jpeg, 16, 16);
    }
    expect(service.getRecentSnapshots()).toHaveLength(20);
  });
});

describe("MediaRecorderService recording", () => {
  test("initial status and stopRecording when idle", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const initial = service.getRecordingStatus();
    expect(initial).toEqual({
      active: false,
      filePath: null,
      startedAt: null,
      durationSec: 0,
      bytesWritten: 0,
      format: "mp4",
    });

    const stopped = await service.stopRecording();
    expect(stopped.active).toBe(false);
    expect(service.writeFrame(sampleJpeg())).toBe(false);
  });

  test("records a real MP4 with ffmpeg from JPEG frames", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const jpeg = sampleJpeg();

    const started = await service.startRecording({ format: "mp4", fps: 30 });
    expect(started.active).toBe(true);
    expect(started.format).toBe("mp4");
    expect(started.filePath).not.toBeNull();
    expect(started.filePath!.endsWith(".mp4")).toBe(true);
    expect(started.startedAt).toBeGreaterThan(0);
    expect(existsSync(recordingsDir)).toBe(true);

    await expect(service.startRecording({ format: "mp4" })).rejects.toThrow(/already/i);

    for (let i = 0; i < 8; i++) {
      expect(service.writeFrame(jpeg)).toBe(true);
    }

    const during = service.getRecordingStatus();
    expect(during.active).toBe(true);
    expect(during.bytesWritten).toBeGreaterThan(0);
    expect(during.durationSec).toBeGreaterThanOrEqual(0);

    const final = await service.stopRecording();
    expect(final.active).toBe(false);
    expect(final.format).toBe("mp4");
    expect(final.filePath).toBe(started.filePath);
    expect(final.startedAt).toBe(started.startedAt);
    expect(final.bytesWritten).toBeGreaterThan(0);
    expect(existsSync(final.filePath!)).toBe(true);

    const file = readFileSync(final.filePath!);
    expect(file.byteLength).toBe(final.bytesWritten);
    expect(file.subarray(4, 8).toString("ascii")).toBe("ftyp");

    // Status stays frozen after stopping; frames are rejected.
    const after = service.getRecordingStatus();
    expect(after.active).toBe(false);
    expect(after.durationSec).toBe(final.durationSec);
    expect(service.writeFrame(jpeg)).toBe(false);

    const probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=codec_name,pix_fmt,width,height",
        "-of",
        "json",
        final.filePath!,
      ],
      { encoding: "utf8" },
    );
    if (probe.error === undefined && probe.status === 0) {
      const stream = JSON.parse(probe.stdout).streams?.[0];
      expect(stream.codec_name).toBe("h264");
      expect(stream.pix_fmt).toBe("yuv420p");
      expect(stream.width).toBe(320);
      expect(stream.height).toBe(240);
    }
  });

  test("records a WebM with libvpx", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const jpeg = sampleJpeg();

    const started = await service.startRecording({ format: "webm", fps: 24 });
    expect(started.active).toBe(true);
    expect(started.format).toBe("webm");
    expect(started.filePath!.endsWith(".webm")).toBe(true);

    for (let i = 0; i < 6; i++) {
      expect(service.writeFrame(jpeg)).toBe(true);
    }

    const final = await service.stopRecording();
    expect(final.active).toBe(false);
    expect(final.format).toBe("webm");
    expect(final.bytesWritten).toBeGreaterThan(0);

    const file = readFileSync(final.filePath!);
    expect(file.byteLength).toBe(final.bytesWritten);
    expect(Array.from(file.subarray(0, 4))).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
  });
});
