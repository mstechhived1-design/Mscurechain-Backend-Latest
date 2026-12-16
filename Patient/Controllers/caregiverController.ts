/**
 * Caregiver view for the patient app: one glance at every family member on this phone number.
 * Same people as GET /patients/family-members (same mobile, or this mobile as their emergency contact).
 * Only real records: next booked visit, lab reports finished in the last 30 days, medicine courses still running.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import Patient from "../Models/Patient.js";
import PatientProfile from "../Models/PatientProfile.js";
import MobileAppointment from "../../Appointment/Models/MobileAppointment.js";
import Appointment from "../../Appointment/Models/Appointment.js";
import LabOrder from "../../Lab/Models/LabOrder.js";
import Prescription from "../../Prescription/Models/Prescription.js";
import { logError } from "../../utils/logger.js";

const DAY = 86400000;

/** Course length in days from what the doctor wrote; null when it isn't a clear number. */
const durationDays = (raw: any): number | null => {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || /sos|continue|long|life|as needed|prn|directed/.test(s)) return null;
  const m = s.match(/(\d+(?:\.\d+)?)\s*(d|day|days|w|wk|wks|week|weeks|m|mon|month|months)?\b/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!(n > 0)) return null;
  const u = m[2] || "d";
  const d = u.startsWith("w") ? n * 7 : u.startsWith("m") ? n * 30 : n;
  return d < 400 ? Math.round(d) : null;
};

const ACTIVE_VISIT = ["Booked", "Confirmed", "Arrived", "In-Progress", "in-progress", "scheduled", "Scheduled", "confirmed", "pending", "Pending"];

/** GET /api/mobile/caregiver */
export const getCaregiverOverview = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id || "");
    const me: any = await (Patient.findById(userId).select("mobile") as any).unscoped().lean();
    const mobile = String(me?.mobile || "").trim();
    if (!mobile) return res.json({ members: [] });

    const people: any[] = await (Patient.find({ $or: [{ mobile }, { emergencyContactPhone: mobile }], status: { $ne: "suspended" } })
      .select("name gender age dateOfBirth emergencyContactRelation")
      .limit(12) as any).unscoped().lean();

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const since30 = new Date(Date.now() - 30 * DAY);
    const since120 = new Date(Date.now() - 120 * DAY);

    const members = await Promise.all(
      people.map(async (p) => {
        const pid = p._id as mongoose.Types.ObjectId;
        const profIds = ((await (PatientProfile.find({ user: pid }).select("_id") as any).unscoped().lean()) as any[]).map((x) => x._id);

        // Next booked visit (mobile + hospital-booked)
        let nextVisit: any = null;
        if (profIds.length) {
          const q = { patient: { $in: profIds }, date: { $gte: today }, status: { $in: ACTIVE_VISIT } };
          const pick = (M: any) =>
            (M.find(q).select("date startTime status hospital doctor").populate("hospital", "name")
              .populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } })
              .sort({ date: 1 }).limit(1) as any).unscoped().lean();
          const [a, b]: any[] = await Promise.all([pick(MobileAppointment), pick(Appointment)]);
          const v = [...(a || []), ...(b || [])].sort((x, y) => new Date(x.date).getTime() - new Date(y.date).getTime())[0];
          if (v) nextVisit = { date: new Date(v.date).toISOString(), time: v.startTime || "", doctor: v.doctor?.user?.name || "", hospital: v.hospital?.name || "" };
        }

        // Lab reports finished in the last 30 days
        const labs: any[] = await (LabOrder.find({ $or: [{ patient: pid }, { globalPatientId: pid }], status: "completed", updatedAt: { $gte: since30 } })
          .select("completedAt resultsEnteredAt updatedAt")
          .sort({ updatedAt: -1 })
          .limit(20) as any).unscoped().lean();
        const lastReport = labs[0] ? labs[0].resultsEnteredAt || labs[0].completedAt || labs[0].updatedAt : null;

        // Medicine courses still running (only where the doctor wrote a clear duration)
        const rx: any[] = await (Prescription.find({ $or: [{ patient: pid }, { globalPatientId: pid }], createdAt: { $gte: since120 } })
          .select("medicines createdAt")
          .limit(30) as any).unscoped().lean();
        let running = 0;
        let endingSoon = 0;
        const seen = new Set<string>();
        for (const r of rx) {
          for (const m of r.medicines || []) {
            const days = durationDays(m.duration || m.days);
            const name = String(m.name || "").trim().toLowerCase();
            if (!days || !name || seen.has(name)) continue;
            const start = new Date(r.createdAt);
            start.setHours(0, 0, 0, 0);
            const end = start.getTime() + (days - 1) * DAY;
            const left = Math.round((end - today.getTime()) / DAY);
            if (left < 0) continue;
            seen.add(name);
            running += 1;
            if (left <= 3) endingSoon += 1;
          }
        }

        const isSelf = String(pid) === userId;
        return {
          id: String(pid),
          name: p.name || "",
          relationship: isSelf ? "You" : p.emergencyContactRelation || "Family",
          isSelf,
          age: p.age ?? (p.dateOfBirth ? Math.floor((Date.now() - new Date(p.dateOfBirth).getTime()) / (365.25 * DAY)) : null),
          gender: p.gender || "",
          nextVisit,
          reports: { recent: labs.length, lastDate: lastReport ? new Date(lastReport).toISOString() : null },
          medicines: { running, endingSoon },
        };
      })
    );

    members.sort((a, b) => Number(a.isSelf) - Number(b.isSelf));
    res.json({ members });
  } catch (e: any) {
    logError("getCaregiverOverview failed", e);
    res.status(500).json({ message: "Couldn’t load your family overview" });
  }
};
