/**
 * Patient app: link an existing ABHA (Health ID) via mobile OTP — /api/mobile/abha/*
 * Off until ABDM credentials are set (see abhaService.ts). The ABDM transaction stays on the server;
 * the app only gets a random session id bound to the logged-in patient.
 */
import { Request, Response } from "express";
import mongoose, { Schema } from "mongoose";
import crypto from "crypto";
import redisService from "../config/redis.js";
import Patient from "../Patient/Models/Patient.js";
import { AbhaError, abhaEnabled, requestMobileOtp, selectAccount, verifyMobileOtp } from "./abhaService.js";

const linkSchema = new Schema(
  {
    patient: { type: Schema.Types.ObjectId, ref: "Patient", required: true, unique: true },
    abhaNumber: { type: String, required: true },
    abhaAddress: { type: String, default: "" },
    name: { type: String, default: "" },
    gender: { type: String, default: "" },
    yearOfBirth: { type: String, default: "" },
    linkedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
export const AbhaLink = (mongoose.models.AbhaLink as any) || mongoose.model("AbhaLink", linkSchema);

const KEY = "abha:txn:v1:";
const RATE = "abha:otp-rate:v1:";
const uidOf = (req: Request) => String((req as any).user?._id || "");
const maskAbha = (n: string) => {
  const d = n.replace(/\D/g, "");
  return d.length === 14 ? `XX-XXXX-XXXX-${d.slice(10)}` : n;
};
const fmtAbha = (n: string) => {
  const d = n.replace(/\D/g, "");
  return d.length === 14 ? `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6, 10)}-${d.slice(10)}` : n;
};
const view = (l: any) =>
  l ? { abhaNumber: fmtAbha(l.abhaNumber), abhaAddress: l.abhaAddress || "", name: l.name || "", gender: l.gender || "", yearOfBirth: l.yearOfBirth || "", linkedAt: l.linkedAt } : null;
const sendErr = (res: Response, e: any, fallback: string) => {
  if (e instanceof AbhaError) return res.status(e.status).json({ message: e.message });
  console.error("[ABHA]", e?.message || e);
  return res.status(500).json({ message: fallback });
};
const off = (res: Response) => res.status(503).json({ code: "ABHA_OFF", message: "ABHA linking isn’t switched on yet." });

/** GET /status */
export const abhaStatus = async (req: Request, res: Response) => {
  try {
    const link = await (AbhaLink.findOne({ patient: uidOf(req) }) as any).lean();
    res.json({ enabled: abhaEnabled(), link: view(link) });
  } catch (e) {
    sendErr(res, e, "Couldn’t load your ABHA.");
  }
};

/** POST /otp — { mobile? } (defaults to the account's mobile). Max 3 OTPs per 10 minutes. */
export const abhaSendOtp = async (req: Request, res: Response) => {
  if (!abhaEnabled()) return off(res);
  try {
    const userId = uidOf(req);
    const me: any = await (Patient.findById(userId).select("mobile") as any).unscoped().lean();
    const mobile = String(req.body?.mobile || me?.mobile || "").replace(/\D/g, "").slice(-10);
    if (!/^[6-9]\d{9}$/.test(mobile)) return res.status(400).json({ message: "Enter the 10-digit mobile number linked with your ABHA." });
    const rate: any = (await redisService.get(RATE + userId)) || { n: 0, until: Date.now() + 600000 };
    if (rate.until < Date.now()) Object.assign(rate, { n: 0, until: Date.now() + 600000 });
    if (rate.n >= 3) return res.status(429).json({ message: "Too many OTPs. Please wait 10 minutes." });
    rate.n += 1;
    await redisService.set(RATE + userId, rate, Math.ceil((rate.until - Date.now()) / 1000));
    const txnId = await requestMobileOtp(mobile);
    const sessionId = crypto.randomBytes(16).toString("hex");
    await redisService.set(KEY + sessionId, { userId, txnId }, 600);
    res.json({ sessionId, sentTo: `XXXXXX${mobile.slice(-4)}` });
  } catch (e) {
    sendErr(res, e, "Couldn’t send the OTP.");
  }
};

/** POST /verify — { sessionId, otp } → ABHA accounts on that mobile (numbers masked) */
export const abhaVerifyOtp = async (req: Request, res: Response) => {
  if (!abhaEnabled()) return off(res);
  try {
    const { sessionId, otp } = req.body || {};
    const s: any = await redisService.get(KEY + String(sessionId || ""));
    if (!s || s.userId !== uidOf(req)) return res.status(400).json({ message: "This OTP has expired. Please request a new one." });
    if (!/^\d{6}$/.test(String(otp || ""))) return res.status(400).json({ message: "Enter the 6-digit OTP." });
    const r = await verifyMobileOtp(s.txnId, String(otp));
    if (!r.accounts.length) return res.status(404).json({ message: "No ABHA number is linked with this mobile. You can create one at abha.abdm.gov.in." });
    await redisService.set(KEY + sessionId, { ...s, txnId: r.txnId, token: r.token, accounts: r.accounts.map((a: any) => a.abhaNumber) }, 600);
    res.json({ accounts: r.accounts.map((a: any) => ({ abhaNumber: maskAbha(a.abhaNumber), pick: a.abhaNumber.slice(-4), name: a.name, abhaAddress: a.abhaAddress, yearOfBirth: a.yearOfBirth })) });
  } catch (e) {
    sendErr(res, e, "Couldn’t verify the OTP.");
  }
};

/** POST /select — { sessionId, pick } (last 4 digits of the chosen ABHA number) → linked */
export const abhaSelect = async (req: Request, res: Response) => {
  if (!abhaEnabled()) return off(res);
  try {
    const userId = uidOf(req);
    const { sessionId, pick } = req.body || {};
    const s: any = await redisService.get(KEY + String(sessionId || ""));
    if (!s || s.userId !== userId || !s.token) return res.status(400).json({ message: "This step has expired. Please start again." });
    const full = (s.accounts || []).find((n: string) => n.slice(-4) === String(pick || ""));
    if (!full) return res.status(400).json({ message: "Choose one of the ABHA numbers shown." });
    const p = await selectAccount(s.txnId, s.token, full);
    const other = await (AbhaLink.findOne({ abhaNumber: p.abhaNumber, patient: { $ne: userId } }).select("_id") as any).lean();
    if (other) return res.status(409).json({ message: "This ABHA number is already linked to another MSCureChain profile." });
    const link = await AbhaLink.findOneAndUpdate({ patient: userId }, { $set: { ...p, linkedAt: new Date() } }, { upsert: true, new: true }).lean();
    await redisService.del(KEY + sessionId);
    res.json({ link: view(link) });
  } catch (e) {
    sendErr(res, e, "Couldn’t link your ABHA.");
  }
};

/** DELETE /link — remove the link from MSCureChain (the ABHA itself is untouched) */
export const abhaUnlink = async (req: Request, res: Response) => {
  try {
    await AbhaLink.deleteOne({ patient: uidOf(req) });
    res.json({ ok: true });
  } catch (e) {
    sendErr(res, e, "Couldn’t unlink.");
  }
};
