import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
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

  test("drops frames while stdin is backpressured and resumes after drain", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const jpeg = sampleJpeg();
    await service.startRecording({ format: "mp4", fps: 30 });

    const internals = service as unknown as {
      stdin: {
        write(chunk: Uint8Array): boolean;
        emit(event: string): boolean;
      } | null;
    };
    const stdin = internals.stdin!;
    const originalWrite = stdin.write.bind(stdin);
    let acceptWrites = false;
    let writeCalls = 0;
    stdin.write = (chunk: Uint8Array) => {
      writeCalls += 1;
      if (!acceptWrites) return false;
      return originalWrite(chunk);
    };

    expect(service.writeFrame(jpeg)).toBe(true);
    expect(service.writeFrame(jpeg)).toBe(false);
    expect(writeCalls).toBe(1);

    acceptWrites = true;
    stdin.emit("drain");
    expect(service.writeFrame(jpeg)).toBe(true);
    expect(writeCalls).toBe(2);

    stdin.write = originalWrite;
    const final = await service.stopRecording();
    expect(final.active).toBe(false);
  });

  test("serializes concurrent startRecording calls without leaking ffmpeg", async () => {
    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const results = await Promise.allSettled([
      service.startRecording({ format: "mp4", fps: 30 }),
      service.startRecording({ format: "mp4", fps: 30 }),
    ]);

    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof service.startRecording>>> =>
        result.status === "fulfilled",
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(Error);

    const started = fulfilled[0]!.value;
    expect(service.getRecordingStatus().active).toBe(true);
    expect(service.getRecordingStatus().filePath).toBe(started.filePath);

    const jpeg = sampleJpeg();
    for (let i = 0; i < 4; i++) {
      expect(service.writeFrame(jpeg)).toBe(true);
    }
    const final = await service.stopRecording();
    expect(final.active).toBe(false);
    expect(readdirSync(recordingsDir)).toHaveLength(1);
    expect(final.filePath).toBe(started.filePath);
  });

  test("stream-copies a real H.264 stream into a valid MP4", async () => {
    const encoded = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=30:duration=0.5",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "h264",
        "-",
      ],
      { maxBuffer: 20 * 1024 * 1024 },
    );
    expect(encoded.status).toBe(0);
    const h264 = new Uint8Array(encoded.stdout);
    expect(h264.byteLength).toBeGreaterThan(0);

    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    const started = await service.startRecording({
      format: "mp4",
      fps: 30,
      inputCodec: "h264",
    });
    expect(started.active).toBe(true);
    expect(started.format).toBe("mp4");
    expect(started.filePath!.endsWith(".mp4")).toBe(true);

    for (let offset = 0; offset < h264.byteLength; offset += 4096) {
      const chunk = h264.subarray(offset, offset + 4096);
      while (!service.writeFrame(chunk)) {
        await Bun.sleep(5);
      }
    }

    const final = await service.stopRecording();
    expect(final.active).toBe(false);
    expect(final.bytesWritten).toBeGreaterThan(0);
    expect(existsSync(final.filePath!)).toBe(true);

    const file = readFileSync(final.filePath!);
    expect(file.byteLength).toBe(final.bytesWritten);
    expect(file.subarray(4, 8).toString("ascii")).toBe("ftyp");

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
    expect(probe.status).toBe(0);
    const stream = JSON.parse(probe.stdout).streams?.[0];
    expect(stream?.codec_name).toBe("h264");
    expect(stream?.width).toBe(320);
    expect(stream?.height).toBe(240);
  }, 20000);

  test("records a real H.264 stream into WebM with libvpx", async () => {
    const encoded = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=160x120:rate=30:duration=0.3",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-tune",
        "zerolatency",
        "-pix_fmt",
        "yuv420p",
        "-f",
        "h264",
        "-",
      ],
      { maxBuffer: 20 * 1024 * 1024 },
    );
    expect(encoded.status).toBe(0);
    const h264 = new Uint8Array(encoded.stdout);

    const service = new MediaRecorderService({ recordingsDir, snapshotsDir });
    await service.startRecording({ format: "webm", fps: 30, inputCodec: "h264" });
    for (let offset = 0; offset < h264.byteLength; offset += 4096) {
      const chunk = h264.subarray(offset, offset + 4096);
      while (!service.writeFrame(chunk)) {
        await Bun.sleep(5);
      }
    }

    const final = await service.stopRecording();
    expect(final.active).toBe(false);
    expect(final.format).toBe("webm");
    expect(final.bytesWritten).toBeGreaterThan(0);
    const file = readFileSync(final.filePath!);
    expect(Array.from(file.subarray(0, 4))).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
  }, 20000);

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
