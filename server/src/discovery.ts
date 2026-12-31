import { randomInt } from "node:crypto";
import os from "node:os";
import QRCode from "qrcode";
import type { ConnectionInfo } from "@lenslink/shared";

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  return (
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31)
  );
}

export function getLanIps(): string[] {
  const interfaces = os.networkInterfaces();
  const seen = new Set<string>();
  const ips: string[] = [];

  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      const family = String(entry.family);
      if (family !== "IPv4" && family !== "4") continue;
      if (seen.has(entry.address)) continue;
      seen.add(entry.address);
      ips.push(entry.address);
    }
  }

  // Prioritize private LAN ranges so the primary URL is reachable from phones on the same network.
  const privateIps = ips.filter(isPrivateLanIpv4);
  const otherIps = ips.filter((ip) => !isPrivateLanIpv4(ip));
  return [...privateIps, ...otherIps];
}

export function generatePairingPin(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function generateQrSvg(url: string): Promise<string> {
  return QRCode.toString(url, {
    type: "svg",
    margin: 1,
    color: { dark: "#f4f4f5", light: "#00000000" },
  });
}

export interface BuildConnectionInfoOptions {
  httpPort: number;
  httpsPort: number | null;
  tlsEnabled: boolean;
  pairingPin: string;
  pinRequired: boolean;
  lanIps?: string[];
}

export async function buildConnectionInfo(
  opts: BuildConnectionInfoOptions,
): Promise<ConnectionInfo> {
  const lanIps = opts.lanIps ? [...opts.lanIps] : getLanIps();
  const host = lanIps[0] ?? "127.0.0.1";
  const useHttps = opts.tlsEnabled && opts.httpsPort != null;
  const primaryUrl = useHttps
    ? `https://${host}:${opts.httpsPort}/cam/`
    : `http://${host}:${opts.httpPort}/cam/`;
  const usbUrl = `http://localhost:${opts.httpPort}/cam/`;
  const qrSvg = await generateQrSvg(primaryUrl);

  return {
    httpPort: opts.httpPort,
    httpsPort: opts.httpsPort,
    tlsEnabled: opts.tlsEnabled,
    lanIps,
    primaryUrl,
    usbUrl,
    qrSvg,
    pairingPin: opts.pairingPin,
    pinRequired: opts.pinRequired,
  };
}
