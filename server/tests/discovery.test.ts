import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildConnectionInfo,
  generatePairingPin,
  generateQrSvg,
  getLanIps,
} from "../src/discovery";
import { ensureSelfSignedCert } from "../src/tls";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lenslink-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

type Interfaces = ReturnType<typeof os.networkInterfaces>;

function ipv4(address: string, internal = false) {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4" as const,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  };
}

function ipv6(address: string, internal = false) {
  return {
    address,
    netmask: "ffff:ffff:ffff:ffff::",
    family: "IPv6" as const,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/64`,
    scopeid: 1,
  };
}

describe("getLanIps", () => {
  test("returns only non-internal IPv4 addresses, private LAN ranges first", () => {
    const spy = spyOn(os, "networkInterfaces").mockReturnValue({
      lo: [ipv4("127.0.0.1", true), ipv6("::1", true)],
      eth0: [ipv4("8.8.8.8"), ipv6("fe80::1")],
      wlan0: [ipv4("192.168.1.42")],
      docker0: [ipv4("172.17.0.1")],
      corp: [ipv4("10.20.30.40"), ipv4("10.20.30.40")],
      tailscale0: [ipv4("100.100.1.2")],
    } as unknown as Interfaces);

    try {
      expect(getLanIps()).toEqual([
        "192.168.1.42",
        "172.17.0.1",
        "10.20.30.40",
        "8.8.8.8",
        "100.100.1.2",
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("returns a real filtered IPv4 list without throwing", () => {
    const ips = getLanIps();
    expect(Array.isArray(ips)).toBe(true);
    for (const ip of ips) {
      expect(ip).toMatch(/^\d{1,3}(\.\d{1,3}){3}$/);
      expect(ip).not.toBe("127.0.0.1");
    }
    expect(new Set(ips).size).toBe(ips.length);
  });
});

describe("generatePairingPin", () => {
  test("returns six numeric digits and varies between calls", () => {
    const pins = Array.from({ length: 40 }, () => generatePairingPin());
    for (const pin of pins) {
      expect(pin).toMatch(/^\d{6}$/);
    }
    expect(new Set(pins).size).toBeGreaterThan(1);
  });
});

describe("generateQrSvg", () => {
  test("renders an SVG with the requested translucent light color", async () => {
    const svg = await generateQrSvg("https://192.168.1.42:4749/cam/");
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
    expect(svg).toContain("#f4f4f5");
    expect(svg).toContain('viewBox="0 0 31 31"');
  });
});

describe("buildConnectionInfo", () => {
  test("builds HTTPS LAN URL when TLS is enabled", async () => {
    const info = await buildConnectionInfo({
      httpPort: 4748,
      httpsPort: 4749,
      tlsEnabled: true,
      pairingPin: "482910",
      pinRequired: true,
      lanIps: ["192.168.1.42", "10.0.0.7"],
    });

    expect(info.httpPort).toBe(4748);
    expect(info.httpsPort).toBe(4749);
    expect(info.tlsEnabled).toBe(true);
    expect(info.lanIps).toEqual(["192.168.1.42", "10.0.0.7"]);
    expect(info.primaryUrl).toBe("https://192.168.1.42:4749/cam/");
    expect(info.usbUrl).toBe("http://localhost:4748/cam/");
    expect(info.qrSvg).toContain("<svg");
    expect(info.pairingPin).toBe("482910");
    expect(info.pinRequired).toBe(true);
  });

  test("builds HTTP LAN URL when TLS is disabled", async () => {
    const info = await buildConnectionInfo({
      httpPort: 4748,
      httpsPort: null,
      tlsEnabled: false,
      pairingPin: "000123",
      pinRequired: false,
      lanIps: ["10.1.2.3"],
    });

    expect(info.primaryUrl).toBe("http://10.1.2.3:4748/cam/");
    expect(info.usbUrl).toBe("http://localhost:4748/cam/");
    expect(info.httpsPort).toBeNull();
    expect(info.pinRequired).toBe(false);
  });

  test("discovers LAN IPs when none are supplied", async () => {
    const spy = spyOn(os, "networkInterfaces").mockReturnValue({
      wlan0: [ipv4("192.168.50.10")],
    } as unknown as Interfaces);
    try {
      const info = await buildConnectionInfo({
        httpPort: 4748,
        httpsPort: 4749,
        tlsEnabled: true,
        pairingPin: "123456",
        pinRequired: true,
      });
      expect(info.lanIps).toEqual(["192.168.50.10"]);
      expect(info.primaryUrl).toBe("https://192.168.50.10:4749/cam/");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("ensureSelfSignedCert", () => {
  test("generates a valid RSA 2048 certificate covering localhost and LAN IPs", async () => {
    const dir = await makeTempDir();
    const result = await ensureSelfSignedCert(dir, ["192.168.50.25", "10.0.0.9"]);

    expect(result).not.toBeNull();
    if (!result) return;

    expect(result.keyPath).toBe(path.join(dir, "key.pem"));
    expect(result.certPath).toBe(path.join(dir, "cert.pem"));
    expect(result.key).toBe(await readFile(result.keyPath, "utf8"));
    expect(result.cert).toBe(await readFile(result.certPath, "utf8"));
    expect(result.key).toContain("PRIVATE KEY");
    expect(result.cert).toContain("BEGIN CERTIFICATE");

    const cert = new X509Certificate(result.cert);
    const key = createPrivateKey(result.key);
    expect(cert.checkPrivateKey(key)).toBe(true);
    expect(key.asymmetricKeyDetails?.modulusLength).toBe(2048);
    expect(Date.parse(cert.validTo)).toBeGreaterThan(Date.now());
    expect(cert.checkHost("localhost")).toBeTruthy();
    expect(cert.checkIP("127.0.0.1")).toBeTruthy();
    expect(cert.checkIP("192.168.50.25")).toBeTruthy();
    expect(cert.checkIP("10.0.0.9")).toBeTruthy();
    expect(cert.checkIP("172.16.0.1")).toBeFalsy();
  });

  test("reuses an existing valid certificate and regenerates when LAN IPs change", async () => {
    const dir = await makeTempDir();
    const first = await ensureSelfSignedCert(dir, ["192.168.1.50"]);
    expect(first).not.toBeNull();
    if (!first) return;

    const second = await ensureSelfSignedCert(dir, ["192.168.1.50"]);
    expect(second?.cert).toBe(first.cert);
    expect(second?.key).toBe(first.key);

    const third = await ensureSelfSignedCert(dir, ["192.168.1.50", "10.5.6.7"]);
    expect(third).not.toBeNull();
    if (!third) return;
    expect(third.cert).not.toBe(first.cert);
    const cert = new X509Certificate(third.cert);
    expect(cert.checkIP("192.168.1.50")).toBeTruthy();
    expect(cert.checkIP("10.5.6.7")).toBeTruthy();
  });

  test("regenerates over corrupt existing files", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "key.pem"), "not a key");
    await writeFile(path.join(dir, "cert.pem"), "not a cert");

    const result = await ensureSelfSignedCert(dir, ["192.168.1.50"]);
    expect(result).not.toBeNull();
    if (!result) return;
    const cert = new X509Certificate(result.cert);
    expect(cert.checkIP("192.168.1.50")).toBeTruthy();
  });

  test("returns null when openssl is unavailable", async () => {
    const dir = await makeTempDir();
    const originalPath = process.env.PATH;
    process.env.PATH = path.join(dir, "empty-bin");
    try {
      const result = await ensureSelfSignedCert(path.join(dir, "certs"), ["192.168.1.50"]);
      expect(result).toBeNull();
    } finally {
      process.env.PATH = originalPath;
    }
  });
});
