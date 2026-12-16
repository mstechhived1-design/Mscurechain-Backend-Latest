/**
 * App SOS to the nearest partner hospital.
 *
 * Safety rules
 *  - Calling 108 is always offered first in the app; this is an extra alert, never a replacement.
 *  - Only hospitals whose admin switched on "Receive SOS from the app" (and gave a 24x7 number) get alerts.
 *  - The patient's GPS position and a map link go with the alert, so the hospital can find them.
 *  - One live alert at a time per patient; the patient can cancel ("I'm safe now").
 *
 * Patient:  GET /api/mobile/sos/nearby?lat=&lng=   POST /api/mobile/sos/send   GET /api/mobile/sos/active   POST /api/mobile/sos/:id/cancel
 * Admin:    GET/PUT /api/sos-settings   (hospital-admin of their own hospital)
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import Hospital from "../Hospital/Models/Hospital.js";
import Patient from "../Patient/Models/Patient.js";
import PatientProfile from "../Patient/Models/PatientProfile.js";
import EmergencyRequest from "../Emergency/Models/EmergencyRequest.js";
import { notifyHelpdesks } from "../Emergency/Controllers/emergencyRequestController.js";

const MAX_KM = 50;
const MAX_TARGETS = 3;
const ACTIVE_MIN = 120;

const num = (v: any) => (v === null || v === undefined || v === "" ? NaN : Number(v));
const validLatLng = (lat: number, lng: number) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
export const km = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};

const sosHospitals = async () =>
  (await (Hospital.find({ "appSos.enabled": true, status: { $ne: "suspended" } }).select("name address city location phone appSos") as any).unscoped().lean()) as any[];

/** Opted-in hospitals, nearest first (those without a map position come last, without a distance). */
const rank = (hs: any[], at: { lat: number; lng: number } | null) =>
  hs
    .map((h) => {
      const has = validLatLng(num(h.location?.lat), num(h.location?.lng));
      const d = at && has ? km(at, { lat: Number(h.location.lat), lng: Number(h.location.lng) }) : null;
      return {
        id: String(h._id),
        name: h.name,
        address: [h.address, h.city].filter(Boolean).join(", "),
        phone: h.appSos?.phone || h.phone || "",
        km: d === null ? null : Math.round(d * 10) / 10,
      };
    })
    .sort((a, b) => (a.km ?? 1e9) - (b.km ?? 1e9));

/** GET /nearby?lat=&lng= */
export const sosNearby = async (req: Request, res: Response) => {
  try {
    const lat = num(req.query.lat), lng = num(req.query.lng);
    const at = validLatLng(lat, lng) ? { lat, lng } : null;
    const list = rank(await sosHospitals(), at);
    const near = at ? list.filter((h) => h.km !== null && h.km <= MAX_KM) : list;
    res.json({ located: !!at, hospitals: near.slice(0, 8), maxKm: MAX_KM });
  } catch (e) {
    console.error("[SOS] nearby", e);
    res.status(500).json({ message: "Couldn’t find hospitals." });
  }
};

const view = (r: any) => {
  if (!r) return null;
  const acc = r.acceptedByHospital;
  return {
    id: String(r._id),
    status: r.status,
    createdAt: r.createdAt,
    hospitals: (r.requestedHospitals || []).map((x: any) => ({ id: String(x.hospital?._id || x.hospital), name: x.hospital?.name || "", status: x.status })),
    acceptedBy: acc ? { name: acc.name || "", phone: acc.appSos?.phone || acc.phone || "", address: acc.address || "" } : null,
    acceptedAt: r.acceptedAt || null,
  };
};
const loadView = async (id: any) =>
  view(await (EmergencyRequest.findById(id).populate("requestedHospitals.hospital", "name").populate("acceptedByHospital", "name phone address appSos") as any).lean());

/** POST /send — { lat?, lng?, accuracy?, hospitalIds?, note? } */
export const sosSend = async (req: Request, res: Response) => {
  try {
    const user: any = (req as any).user;
    const userId = String(user?._id || "");
    const since = new Date(Date.now() - ACTIVE_MIN * 60000);
    const live: any = await (EmergencyRequest.findOne({ patient: userId, source: "patient_app_sos", status: { $in: ["pending", "accepted"] }, createdAt: { $gte: since } }).select("_id") as any).lean();
    if (live) return res.json({ request: await loadView(live._id), existing: true });

    const lat = num(req.body?.lat), lng = num(req.body?.lng);
    const at = validLatLng(lat, lng) ? { lat, lng } : null;
    const all = await sosHospitals();
    let targets: any[] = [];
    const asked = (Array.isArray(req.body?.hospitalIds) ? req.body.hospitalIds : []).map(String);
    if (asked.length) {
      targets = rank(all.filter((h) => asked.includes(String(h._id))), at).slice(0, MAX_TARGETS);
    } else if (at) {
      targets = rank(all, at).filter((h) => h.km !== null && h.km <= MAX_KM).slice(0, MAX_TARGETS);
    } else {
      // No location: only the patient's own hospitals that take app SOS
      const mine = ((await (PatientProfile.find({ user: userId }).select("hospital") as any).unscoped().lean()) as any[]).map((p) => String(p.hospital));
      targets = rank(all.filter((h) => mine.includes(String(h._id))), null).slice(0, MAX_TARGETS);
    }
    if (!targets.length) {
      return res.status(400).json({ code: "NO_SOS_HOSPITAL", message: "No partner hospital near you takes emergency alerts from the app. Please call 108 now." });
    }

    const p: any = await (Patient.findById(userId).select("name mobile gender age dateOfBirth") as any).unscoped().lean();
    const g = String(p?.gender || "").toLowerCase();
    const age = p?.age ?? (p?.dateOfBirth ? Math.floor((Date.now() - new Date(p.dateOfBirth).getTime()) / (365.25 * 86400000)) : 0);
    const mapLink = at ? `https://www.google.com/maps?q=${at.lat},${at.lng}` : "";
    const note = String(req.body?.note || "").trim().slice(0, 300);
    const r: any = await EmergencyRequest.create({
      patient: userId,
      patientName: p?.name || "Patient",
      patientAge: Number(age) || 0,
      patientGender: g.startsWith("m") ? "male" : g.startsWith("f") ? "female" : "other",
      patientMobile: p?.mobile || "",
      emergencyType: "MEDICAL",
      description: note || "SOS from the MSCureChain app — patient needs urgent help",
      severity: "critical",
      currentLocation: at ? `GPS ${at.lat.toFixed(5)}, ${at.lng.toFixed(5)}${Number.isFinite(num(req.body?.accuracy)) ? ` (±${Math.round(num(req.body.accuracy))} m)` : ""}` : "Location not shared",
      location: at ? { lat: at.lat, lng: at.lng, accuracy: Number.isFinite(num(req.body?.accuracy)) ? num(req.body.accuracy) : undefined } : undefined,
      mapLink,
      source: "patient_app_sos",
      requestedHospitals: targets.map((t) => ({ hospital: new mongoose.Types.ObjectId(t.id), status: "pending" })),
      status: "pending",
    } as any);
    await notifyHelpdesks(targets.map((t) => new mongoose.Types.ObjectId(t.id)), r, userId, "Patient");
    try {
      const io = (req as any).io;
      for (const t of targets) {
        io?.to(`hospital_${t.id}`).emit("emergency:new", { requestId: String(r._id), patient: r.patientName, mapLink });
        io?.to(`hospital_${t.id}_helpdesk`).emit("emergency:new", { requestId: String(r._id), patient: r.patientName, mapLink });
      }
    } catch {}
    res.status(201).json({ request: await loadView(r._id), targets });
  } catch (e) {
    console.error("[SOS] send", e);
    res.status(500).json({ message: "Couldn’t send the alert. Please call 108 now." });
  }
};

/** GET /active — the latest app SOS in the last 2 hours */
export const sosActive = async (req: Request, res: Response) => {
  try {
    const since = new Date(Date.now() - ACTIVE_MIN * 60000);
    const r: any = await (EmergencyRequest.findOne({ patient: String((req as any).user?._id || ""), source: "patient_app_sos", createdAt: { $gte: since } }).sort({ createdAt: -1 }).select("_id") as any).lean();
    res.json({ request: r ? await loadView(r._id) : null });
  } catch (e) {
    console.error("[SOS] active", e);
    res.status(500).json({ message: "Couldn’t load the alert." });
  }
};

/** POST /:id/cancel — "I'm safe now" */
export const sosCancel = async (req: Request, res: Response) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(400).json({ message: "Invalid alert." });
    const r: any = await EmergencyRequest.findOneAndUpdate(
      { _id: req.params.id, patient: String((req as any).user?._id || ""), status: { $in: ["pending", "accepted"] } },
      { $set: { status: "cancelled", cancelledAt: new Date(), cancellationReason: "Patient marked safe in the app" } },
      { new: true }
    ).lean();
    if (!r) return res.status(400).json({ message: "This alert is already closed." });
    try {
      const io = (req as any).io;
      for (const h of (r as any).requestedHospitals || []) io?.to(`hospital_${h.hospital}`).emit("emergency:update", { requestId: String(r._id), status: "cancelled" });
    } catch {}
    res.json({ request: await loadView(r._id) });
  } catch (e) {
    console.error("[SOS] cancel", e);
    res.status(500).json({ message: "Couldn’t cancel." });
  }
};

/* ── Hospital admin: opt in / out ── */
const adminHospital = (req: Request) => String((req as any).user?.hospital?._id || (req as any).user?.hospital || "");

/** GET /api/sos-settings */
export const sosSettingsGet = async (req: Request, res: Response) => {
  const h: any = await (Hospital.findById(adminHospital(req)).select("name phone location appSos") as any).unscoped().lean();
  if (!h) return res.status(404).json({ message: "Hospital not found." });
  res.json({
    enabled: !!h.appSos?.enabled,
    phone: h.appSos?.phone || "",
    enabledAt: h.appSos?.enabledAt || null,
    hasLocation: validLatLng(num(h.location?.lat), num(h.location?.lng)),
    hospital: h.name,
  });
};

/** PUT /api/sos-settings — { enabled, phone, agree } */
export const sosSettingsPut = async (req: Request, res: Response) => {
  const enabled = req.body?.enabled === true;
  const phone = String(req.body?.phone || "").replace(/[^\d+]/g, "").slice(0, 15);
  const hid = adminHospital(req);
  const h: any = await (Hospital.findById(hid).select("location") as any).unscoped().lean();
  if (!h) return res.status(404).json({ message: "Hospital not found." });
  if (enabled) {
    if (req.body?.agree !== true) return res.status(400).json({ message: "Please confirm the emergency desk is staffed 24×7." });
    if (phone.replace(/\D/g, "").length < 8) return res.status(400).json({ message: "Enter the 24×7 emergency desk number patients can call." });
    if (!validLatLng(num(h.location?.lat), num(h.location?.lng))) return res.status(400).json({ message: "Set the hospital’s map location first, so patients near you are matched." });
  }
  const set: any = { "appSos.enabled": enabled, "appSos.phone": phone };
  if (enabled) Object.assign(set, { "appSos.enabledAt": new Date(), "appSos.enabledBy": (req as any).user?._id });
  await (Hospital.updateOne({ _id: hid }, { $set: set }) as any).unscoped();
  res.json({ ok: true, enabled, phone });
};
