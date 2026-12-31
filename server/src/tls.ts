import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const CERT_DAYS = 365;
const CERT_SUBJECT = "/CN=LensLink Local";

export interface SelfSignedCert {
  keyPath: string;
  certPath: string;
  key: string;
  cert: string;
}

function buildSanList(lanIps: string[]): { san: string; requiredIps: string[] } {
  const ips = new Set<string>(["127.0.0.1"]);
  for (const ip of lanIps) {
    if (isIP(ip) !== 0) ips.add(ip);
  }
  const entries = ["DNS:localhost", ...[...ips].map((ip) => `IP:${ip}`)];
  return { san: entries.join(","), requiredIps: [...ips] };
}

function isCertUsable(certPem: string, keyPem: string, requiredIps: string[]): boolean {
  try {
    const cert = new X509Certificate(certPem);
    const key = createPrivateKey(keyPem);
    if (!cert.checkPrivateKey(key)) return false;
    const now = Date.now();
    if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) return false;
    if (!cert.checkHost("localhost")) return false;
    for (const ip of requiredIps) {
      if (!cert.checkIP(ip)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function readExisting(
  keyPath: string,
  certPath: string,
): Promise<{ key: string; cert: string } | null> {
  try {
    const [key, cert] = await Promise.all([
      readFile(keyPath, "utf8"),
      readFile(certPath, "utf8"),
    ]);
    return { key, cert };
  } catch {
    return null;
  }
}

/**
 * Ensures a usable self-signed TLS certificate exists in certDir. Reuses existing
 * key.pem/cert.pem when they are valid, unexpired, match each other, and cover
 * localhost, 127.0.0.1, and every LAN IP. Returns null if openssl is unavailable.
 */
export async function ensureSelfSignedCert(
  certDir: string,
  lanIps: string[],
): Promise<SelfSignedCert | null> {
  const keyPath = path.join(certDir, "key.pem");
  const certPath = path.join(certDir, "cert.pem");
  const { san, requiredIps } = buildSanList(lanIps);

  const existing = await readExisting(keyPath, certPath);
  if (existing && isCertUsable(existing.cert, existing.key, requiredIps)) {
    return { keyPath, certPath, key: existing.key, cert: existing.cert };
  }

  await mkdir(certDir, { recursive: true });

  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const tmpKeyPath = path.join(certDir, `.key-${nonce}.pem`);
  const tmpCertPath = path.join(certDir, `.cert-${nonce}.pem`);

  try {
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-sha256",
      "-days",
      String(CERT_DAYS),
      "-keyout",
      tmpKeyPath,
      "-out",
      tmpCertPath,
      "-subj",
      CERT_SUBJECT,
      "-addext",
      `subjectAltName=${san}`,
    ]);
  } catch (error) {
    await Promise.all([
      rm(tmpKeyPath, { force: true }).catch(() => {}),
      rm(tmpCertPath, { force: true }).catch(() => {}),
    ]);
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === "ENOENT") return null;
    const detail = err.stderr?.trim() || err.message;
    throw new Error(`Failed to generate self-signed TLS certificate: ${detail}`);
  }

  try {
    await chmod(tmpKeyPath, 0o600).catch(() => {});
    await rename(tmpKeyPath, keyPath);
    await rename(tmpCertPath, certPath);
  } catch (error) {
    await Promise.all([
      rm(tmpKeyPath, { force: true }).catch(() => {}),
      rm(tmpCertPath, { force: true }).catch(() => {}),
    ]);
    throw error;
  }

  const [key, cert] = await Promise.all([
    readFile(keyPath, "utf8"),
    readFile(certPath, "utf8"),
  ]);

  return { keyPath, certPath, key, cert };
}
