/**
 * WhatsApp-style "Link a device": a web browser shows a QR, the logged-in phone scans and approves,
 * and the browser receives its own session.
 *
 * Security
 *  - QR holds pairing id + one-time code. The browser also holds a separate poll secret that is NEVER in the QR,
 *    so a photographed QR alone can't collect a session.
 *  - Pairings live 2 minutes, are single-use, and require explicit approval from a logged-in patient.
 *  - Only hashes of the secrets are stored. Tokens sit in the pairing record only until the browser collects them once.
 */
import { Request, Response } from "express";
import crypto from "crypto";
import redisService from "../../config/redis.js";
import { AuthRequest } from "../types/index.js";
import { describeDevice, issuePatientSessionForDevice } from "./authController.js";
import { logAudit, logError } from "../../utils/logger.js";

const TTL_SECONDS = 120;
const PREFIX = "qrlogin:v1:";
const sha = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
const rnd = (n = 24) => crypto.randomBytes(n).toString("base64url");
const eq = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

type Pairing = {
  codeHash: string;
  pollHash: string;
  status: "pending" | "approved" | "declined";
  device: { deviceName: string; platform: string };
  createdAt: number;
  expiresAt: number;
  result?: { accessToken: string; refreshToken: string; user: any };
  approvedBy?: string;
};

// Light per-IP limit for starting pairings (public endpoint)
const starts = new Map<string, number[]>();
const allowStart = (ip: string) => {
  const now = Date.now();
  const list = (starts.get(ip) || []).filter((t) => now - t < 60_000);
  if (list.length >= 12) return false;
  list.push(now);
  starts.set(ip, list);
  if (starts.size > 10_000) starts.clear();
  return true;
};

const parsePayload = (payload: any): { id: string; code: string } | null => {
  const m = /^mscurechain-link:v1:([A-Za-z0-9_-]{16,64}):([A-Za-z0-9_-]{16,64})$/.exec(String(payload || "").trim());
  return m ? { id: m[1], code: m[2] } : null;
};

/** POST /api/auth/qr/start (public) — browser asks for a QR. */
export const startQrLogin = async (req: Request, res: Response) => {
  try {
    if (!allowStart(String(req.ip || "unknown"))) return res.status(429).json({ message: "Too many QR codes. Please wait a minute." });
    const id = rnd(18);
    const code = rnd(24);
    const poll = rnd(24);
    const now = Date.now();
    const pairing: Pairing = {
      codeHash: sha(code),
      pollHash: sha(poll),
      status: "pending",
      // From the browser user agent only: a self-chosen name could trick the phone owner into approving
      device: describeDevice(req, { trustAppHeader: false }),
      createdAt: now,
      expiresAt: now + TTL_SECONDS * 1000,
    };
    await redisService.set(PREFIX + id, pairing, TTL_SECONDS + 30);
    res.json({ id, poll, qr: `mscurechain-link:v1:${id}:${code}`, expiresAt: pairing.expiresAt, ttlSeconds: TTL_SECONDS });
  } catch (err) {
    logError("QR start error", err);
    res.status(500).json({ message: "Could not create a QR code." });
  }
};

/** POST /api/auth/qr/poll (public, needs the poll secret) — browser checks if the phone approved. */
export const pollQrLogin = async (req: Request, res: Response) => {
  try {
    const { id, poll } = req.body || {};
    if (!id || !poll) return res.status(400).json({ message: "Missing pairing details." });
    const p = await redisService.get<Pairing>(PREFIX + String(id));
    if (!p || !eq(p.pollHash, sha(String(poll)))) return res.json({ status: "expired" });
    if (p.status === "approved" && p.result) {
      await redisService.del(PREFIX + String(id)); // single use
      return res.json({ status: "approved", tokens: { accessToken: p.result.accessToken, refreshToken: p.result.refreshToken }, user: p.result.user });
    }
    if (p.status === "declined") {
      await redisService.del(PREFIX + String(id));
      return res.json({ status: "declined" });
    }
    if (Date.now() > p.expiresAt) return res.json({ status: "expired" });
    res.json({ status: "pending", expiresAt: p.expiresAt });
  } catch (err) {
    logError("QR poll error", err);
    res.status(500).json({ message: "Could not check the QR status." });
  }
};

const loadForPhone = async (payload: any) => {
  const parsed = parsePayload(payload);
  if (!parsed) return { error: "This isn't an MSCureChain login code." as string };
  const p = await redisService.get<Pairing>(PREFIX + parsed.id);
  if (!p || Date.now() > p.expiresAt || !eq(p.codeHash, sha(parsed.code))) return { error: "This code has expired. Refresh the QR on the computer and scan again." };
  if (p.status !== "pending") return { error: "This code was already used." };
  return { id: parsed.id, p };
};

/** POST /api/auth/qr/info (patient) — phone shows "Log in on <device>?" before approving. */
export const qrLoginInfo = async (req: AuthRequest, res: Response) => {
  if (req.user?.role !== "patient") return res.status(403).json({ message: "Only available for patients." });
  const r: any = await loadForPhone(req.body?.payload);
  if (r.error) return res.status(400).json({ message: r.error });
  res.json({ deviceName: r.p.device.deviceName, platform: r.p.device.platform, expiresAt: r.p.expiresAt });
};

/** POST /api/auth/qr/approve (patient) — { payload, approve: true|false } */
export const approveQrLogin = async (req: AuthRequest, res: Response) => {
  try {
    if (req.user?.role !== "patient") return res.status(403).json({ message: "Only available for patients." });
    const r: any = await loadForPhone(req.body?.payload);
    if (r.error) return res.status(400).json({ message: r.error });
    const key = PREFIX + r.id;
    const ttl = Math.max(15, Math.ceil((r.p.expiresAt - Date.now()) / 1000) + 30);
    if (req.body?.approve !== true) {
      await redisService.set(key, { ...r.p, status: "declined" }, ttl);
      return res.json({ status: "declined" });
    }
    const userId = String(req.user._id || req.user.id);
    const result = await issuePatientSessionForDevice(userId, r.p.device);
    await redisService.set(key, { ...r.p, status: "approved", result, approvedBy: userId }, ttl);
    logAudit("QR login approved", { userId, device: r.p.device.deviceName });
    res.json({ status: "approved", deviceName: r.p.device.deviceName });
  } catch (err) {
    logError("QR approve error", err, { userId: req.user?._id });
    res.status(500).json({ message: "Could not link that device." });
  }
};
