/**
 * Real ratings after a visit (patient app).
 *  - Only the patient who had the visit can rate it, only once, and only after it is completed.
 *  - Doctor / hospital averages are recomputed from these ratings only (nothing seeded or invented).
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import MobileAppointment from "../Models/MobileAppointment.js";
import Appointment from "../Models/Appointment.js";
import PatientProfile from "../../Patient/Models/PatientProfile.js";
import Feedback from "../../Patient/Models/Feedback.js";
import DoctorProfile from "../../Doctor/Models/DoctorProfile.js";
import Hospital from "../../Hospital/Models/Hospital.js";
import { tenantLocalStorage } from "../../middleware/tenantPlugin.js";
import { logError, logAudit } from "../../utils/logger.js";

const CATEGORIES = ["Clinical Care", "Staff Behavior", "Facilities", "Wait Time", "Billing", "Other"];
const isDone = (s: any) => String(s || "").toLowerCase() === "completed";
const RATE_WINDOW_DAYS = 60;

const myProfileIds = async (userId: string) =>
  ((await (PatientProfile.find({ user: userId }).select("_id") as any).unscoped().lean()) as any[]).map((p) => String(p._id));

/** Find a visit (mobile or hospital-booked) that belongs to this patient. */
const findMyVisit = async (id: string, profileIds: string[]) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const mobile: any = await (MobileAppointment.findById(id) as any).unscoped().lean();
  const visit: any = mobile || (await (Appointment.findById(id) as any).unscoped().lean());
  if (!visit || !profileIds.includes(String(visit.patient))) return null;
  return visit;
};

const recompute = async (doctorId?: any, hospitalId?: any) => {
  const run = async (match: any) => {
    const [agg] = await (Feedback.aggregate([
      { $match: { ...match, appointment: { $exists: true } } },
      { $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 } } },
    ]) as any);
    return agg ? { rating: Math.round(agg.avg * 10) / 10, reviewCount: agg.n } : { rating: undefined, reviewCount: 0 };
  };
  if (doctorId) {
    const r = await run({ doctor: new mongoose.Types.ObjectId(String(doctorId)) });
    await (DoctorProfile.updateOne({ _id: doctorId }, { $set: r }) as any).unscoped?.() ?? DoctorProfile.updateOne({ _id: doctorId }, { $set: r });
  }
  if (hospitalId) {
    const r = await run({ hospital: new mongoose.Types.ObjectId(String(hospitalId)) });
    await Hospital.updateOne({ _id: hospitalId }, { $set: { rating: r.rating } });
  }
};

/** GET /api/mobile/visits/to-rate — completed visits from the last 60 days that aren't rated yet. */
export const visitsToRate = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id);
    const profileIds = await myProfileIds(userId);
    if (!profileIds.length) return res.json({ visits: [] });
    const since = new Date(Date.now() - RATE_WINDOW_DAYS * 86400000);
    const q = { patient: { $in: profileIds.map((x) => new mongoose.Types.ObjectId(x)) }, status: { $in: ["Completed", "completed"] }, date: { $gte: since } };
    const [mob, legacy]: any[] = await Promise.all([
      (MobileAppointment.find(q).select("doctor hospital date startTime").populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } }).populate("hospital", "name") as any).unscoped().lean(),
      (Appointment.find(q).select("doctor hospital date startTime").populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } }).populate("hospital", "name") as any).unscoped().lean(),
    ]);
    const all = [...(mob || []), ...(legacy || [])];
    const rated = new Set(
      ((await (Feedback.find({ appointment: { $in: all.map((v: any) => v._id) } }).select("appointment") as any).unscoped().lean()) as any[]).map((f) => String(f.appointment))
    );
    const visits = all
      .filter((v: any) => !rated.has(String(v._id)))
      .sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .map((v: any) => ({ id: String(v._id), doctor: v.doctor?.user?.name || "", hospital: v.hospital?.name || "", date: v.date }));
    res.json({ visits });
  } catch (err) {
    logError("visitsToRate error", err);
    res.status(500).json({ message: "Could not load visits to rate." });
  }
};

/** POST /api/mobile/visits/:id/rating — { rating: 1..5, comment?, categories? } */
export const rateVisit = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id);
    const rating = Number(req.body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ message: "Choose 1 to 5 stars." });
    const comment = String(req.body?.comment || "").trim().slice(0, 500);
    const categories = (Array.isArray(req.body?.categories) ? req.body.categories : []).filter((c: any) => CATEGORIES.includes(c));

    const profileIds = await myProfileIds(userId);
    const visit = await findMyVisit(String(req.params.id), profileIds);
    if (!visit) return res.status(404).json({ message: "Visit not found." });
    if (!isDone(visit.status)) return res.status(400).json({ message: "You can rate a visit after it's completed." });
    const exists = await (Feedback.findOne({ appointment: visit._id }).select("_id") as any).unscoped().lean();
    if (exists) return res.status(409).json({ message: "You've already rated this visit." });

    const fb = new Feedback({
      patient: visit.patient,
      doctor: visit.doctor,
      hospital: [visit.hospital],
      appointment: visit._id,
      rating,
      category: categories.length ? categories : ["Clinical Care"],
      comment: comment || undefined,
      isAnonymous: false,
      status: "New",
    });
    // Save inside the visit's hospital context so tenant rules accept it
    await tenantLocalStorage.run(
      { tenantId: new mongoose.Types.ObjectId(String(visit.hospital)), userId: new mongoose.Types.ObjectId(userId), role: "patient", isSuperAdmin: false },
      () => fb.save()
    );
    await recompute(visit.doctor, visit.hospital);
    logAudit("Visit rated", { userId, appointment: String(visit._id), rating });
    res.status(201).json({ message: "Thanks for your rating." });
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ message: "You've already rated this visit." });
    logError("rateVisit error", err);
    res.status(500).json({ message: "Could not save your rating." });
  }
};
