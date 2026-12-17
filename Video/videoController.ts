/**
 * Video follow-ups on the hospital's own Jitsi server.
 *
 * Switched on by env:
 *   JITSI_BASE_URL      e.g. https://meet.mscurechain.in   (required — without it video is off everywhere)
 *   JITSI_APP_ID        } set both when the Jitsi server uses token login (recommended):
 *   JITSI_APP_SECRET    } only people we sign a token for can enter, and only the doctor is moderator.
 *   VIDEO_ROOM_SECRET   optional; used to make room names unguessable (falls back to JWT_SECRET).
 *
 * Rules: only "online" follow-ups booked in the app; only the patient (or their family account) and the
 * appointment's own doctor; room opens 15 min before the start time and closes 60 min after;
 * cancelled/completed visits can't be joined.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import MobileAppointment from "../Appointment/Models/MobileAppointment.js";
import PatientProfile from "../Patient/Models/PatientProfile.js";
import Patient from "../Patient/Models/Patient.js";
import DoctorProfile from "../Doctor/Models/DoctorProfile.js";

const OPEN_BEFORE_MIN = 15;
const CLOSE_AFTER_MIN = 60;
const DEAD = ["cancelled", "completed"];

const base = () => String(process.env.JITSI_BASE_URL || "").trim().replace(/\/$/, "");
export const videoEnabled = () => /^https:\/\//.test(base());
const validId = (v: any) => mongoose.Types.ObjectId.isValid(String(v || ""));

/** Unguessable, stable room name for one appointment. */
export const roomFor = (appointmentId: string) => {
  const secret = String(process.env.VIDEO_ROOM_SECRET || process.env.JWT_SECRET || "msc-video");
  return `msc-${crypto.createHmac("sha256", secret).update(String(appointmentId)).digest("hex").slice(0, 24)}`;
};

/** Start time of the visit (date + "09:30 AM", India time) → epoch ms. */
export const visitStart = (date: any, startTime: string): number | null => {
  const d = new Date(date);
  if (isNaN(d.getTime())) return null;
  const day = d.toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }).slice(0, 10);
  const m = /^(\d{1,2}):(\d{2})\s*([AP]M)?$/i.exec(String(startTime || "").trim());
  if (!m) return null;
  let h = Number(m[1]);
  const ap = (m[3] || "").toUpperCase();
  if (ap === "PM" && h < 12) h += 12;
  if (ap === "AM" && h === 12) h = 0;
  const t = Date.parse(`${day}T${String(h).padStart(2, "0")}:${m[2]}:00+05:30`);
  return Number.isFinite(t) ? t : null;
};

/** Where the visit stands right now. */
export const windowState = (startMs: number | null, status: string, now = Date.now()) => {
  if (DEAD.includes(String(status || "").toLowerCase())) return { state: "closed" as const, opensAt: null, closesAt: null };
  if (!startMs) return { state: "closed" as const, opensAt: null, closesAt: null };
  const opensAt = startMs - OPEN_BEFORE_MIN * 60000;
  const closesAt = startMs + CLOSE_AFTER_MIN * 60000;
  if (now < opensAt) return { state: "too_early" as const, opensAt, closesAt };
  if (now > closesAt) return { state: "ended" as const, opensAt, closesAt };
  return { state: "open" as const, opensAt, closesAt };
};

export const joinUrl = (room: string, name: string, userId: string, moderator: boolean) => {
  const appId = String(process.env.JITSI_APP_ID || "").trim();
  const secret = String(process.env.JITSI_APP_SECRET || "").trim();
  const host = base().replace(/^https:\/\//, "").split("/")[0];
  let q = "";
  if (appId && secret) {
    const token = jwt.sign(
      { aud: "jitsi", iss: appId, sub: host, room, context: { user: { id: userId, name, moderator } } },
      secret,
      { algorithm: "HS256", expiresIn: "2h" }
    );
    q = `?jwt=${encodeURIComponent(token)}`;
  }
  const hash = `#userInfo.displayName=${encodeURIComponent(JSON.stringify(name))}&config.prejoinConfig.enabled=true&config.disableDeepLinking=false`;
  return `${base()}/${room}${q}${hash}`;
};

const describe = (a: any) => ({
  id: String(a._id),
  date: a.date,
  time: a.startTime,
  doctor: a.doctor?.user?.name || "",
  hospital: a.hospital?.name || "",
  status: a.status,
});

/** GET /api/mobile/video/status */
export const videoStatus = (_req: Request, res: Response) => res.json({ enabled: videoEnabled() });

/** GET /api/mobile/video/:id — patient side */
export const patientVideo = async (req: Request, res: Response) => {
  try {
    if (!videoEnabled()) return res.json({ state: "off" });
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid visit." });
    const userId = String((req as any).user?._id || "");
    const profiles = ((await (PatientProfile.find({ user: userId }).select("_id") as any).unscoped().lean()) as any[]).map((p) => String(p._id));
    const a: any = await (MobileAppointment.findById(req.params.id)
      .populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } })
      .populate("hospital", "name") as any).unscoped().lean();
    if (!a || !profiles.includes(String(a.patient))) return res.status(404).json({ message: "Visit not found." });
    if (a.mode !== "online") return res.status(400).json({ message: "This is an in-person visit." });
    const w = windowState(visitStart(a.date, a.startTime), a.status);
    const me: any = await (Patient.findById(userId).select("name") as any).unscoped().lean();
    res.json({
      state: w.state,
      opensAt: w.opensAt ? new Date(w.opensAt).toISOString() : null,
      closesAt: w.closesAt ? new Date(w.closesAt).toISOString() : null,
      visit: describe(a),
      url: w.state === "open" ? joinUrl(roomFor(String(a._id)), me?.name || "Patient", userId, false) : null,
    });
  } catch (e) {
    console.error("[Video] patient", e);
    res.status(500).json({ message: "Couldn’t open the video visit." });
  }
};

/** GET /api/video/doctor/today — doctor's video visits today */
export const doctorVideoToday = async (req: Request, res: Response) => {
  try {
    if (!videoEnabled()) return res.json({ enabled: false, visits: [] });
    const doc: any = await (DoctorProfile.findOne({ user: (req as any).user?._id }).select("_id") as any).unscoped().lean();
    if (!doc) return res.json({ enabled: true, visits: [] });
    const day = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }).slice(0, 10);
    const from = new Date(`${day}T00:00:00+05:30`);
    const to = new Date(from.getTime() + 86400000);
    const rows: any[] = await (MobileAppointment.find({ doctor: doc._id, mode: "online", date: { $gte: from, $lt: to } })
      .populate({ path: "patient", select: "user mrn", populate: { path: "user", select: "name gender age" } })
      .sort({ startTime: 1 }) as any).unscoped().lean();
    res.json({
      enabled: true,
      visits: rows
        .map((a) => {
          const w = windowState(visitStart(a.date, a.startTime), a.status);
          return { id: String(a._id), time: a.startTime, status: a.status, state: w.state, patient: a.patient?.user?.name || "", mrn: a.patient?.mrn || "", type: a.appointmentType || "" };
        })
        .sort((x, y) => (visitStart(new Date(), x.time) || 0) - (visitStart(new Date(), y.time) || 0)),
    });
  } catch (e) {
    console.error("[Video] doctor today", e);
    res.status(500).json({ message: "Couldn’t load video visits." });
  }
};

/** POST /api/video/doctor/:id/join — doctor joins as moderator */
export const doctorVideoJoin = async (req: Request, res: Response) => {
  try {
    if (!videoEnabled()) return res.status(503).json({ message: "Video visits aren’t switched on." });
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid visit." });
    const userId = String((req as any).user?._id || "");
    const doc: any = await (DoctorProfile.findOne({ user: userId }).select("_id") as any).unscoped().lean();
    const a: any = await (MobileAppointment.findById(req.params.id) as any).unscoped().lean();
    if (!doc || !a || String(a.doctor) !== String(doc._id)) return res.status(404).json({ message: "Visit not found." });
    if (a.mode !== "online") return res.status(400).json({ message: "This is an in-person visit." });
    const w = windowState(visitStart(a.date, a.startTime), a.status);
    if (w.state !== "open") return res.status(400).json({ message: w.state === "too_early" ? "The room opens 15 minutes before the visit." : "This video visit has ended." });
    const name = String((req as any).user?.name || "Doctor");
    res.json({ url: joinUrl(roomFor(String(a._id)), name.startsWith("Dr") ? name : `Dr. ${name}`, userId, true) });
  } catch (e) {
    console.error("[Video] doctor join", e);
    res.status(500).json({ message: "Couldn’t open the video visit." });
  }
};
