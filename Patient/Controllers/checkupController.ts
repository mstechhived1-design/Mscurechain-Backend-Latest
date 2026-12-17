/**
 * Yearly check-up status for the patient app.
 * Uses only real records: the last completed lab order and the last completed visit.
 * "Due" = 12 months after the last lab test (or no lab test on record at all).
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import LabOrder from "../../Lab/Models/LabOrder.js";
import MobileAppointment from "../../Appointment/Models/MobileAppointment.js";
import Appointment from "../../Appointment/Models/Appointment.js";
import PatientProfile from "../Models/PatientProfile.js";
import { logError } from "../../utils/logger.js";

/** GET /api/mobile/checkup */
export const getCheckupStatus = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id || "");
    const uid = new mongoose.Types.ObjectId(userId);
    const profileIds = ((await (PatientProfile.find({ user: userId }).select("_id") as any).unscoped().lean()) as any[]).map((p) => p._id);

    const [lab]: any[] = await (LabOrder.find({ $or: [{ patient: uid }, { globalPatientId: uid }], status: "completed" })
      .select("completedAt resultsEnteredAt createdAt hospital")
      .populate("hospital", "name")
      .sort({ completedAt: -1, createdAt: -1 })
      .limit(1) as any).unscoped().lean();

    let lastVisit: any = null;
    if (profileIds.length) {
      const q = { patient: { $in: profileIds }, status: { $in: ["Completed", "completed"] } };
      const pick = (M: any) =>
        (M.find(q).select("date hospital doctor").populate("hospital", "name").populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } }).sort({ date: -1 }).limit(1) as any).unscoped().lean();
      const [a, b]: any[] = await Promise.all([pick(MobileAppointment), pick(Appointment)]);
      const all = [...(a || []), ...(b || [])].sort((x, y) => new Date(y.date).getTime() - new Date(x.date).getTime());
      lastVisit = all[0] || null;
    }

    const labDate = lab ? lab.resultsEnteredAt || lab.completedAt || lab.createdAt : null;
    let dueOn: string | null = null;
    if (labDate) {
      const d = new Date(labDate);
      d.setFullYear(d.getFullYear() + 1);
      dueOn = d.toISOString();
    }

    res.json({
      lastLab: lab ? { date: new Date(labDate).toISOString(), hospital: lab.hospital?.name || "" } : null,
      lastVisit: lastVisit ? { date: new Date(lastVisit.date).toISOString(), hospital: lastVisit.hospital?.name || "", doctor: lastVisit.doctor?.user?.name || "" } : null,
      dueOn,
    });
  } catch (e: any) {
    logError("getCheckupStatus failed", e);
    res.status(500).json({ message: "Couldn’t load check-up status" });
  }
};
