/**
 * After-discharge plan for the patient app: the latest discharge in the last 90 days,
 * reshaped into "what to do now" — follow-up, medicines, warning signs, diet and activity.
 * Only what the hospital wrote is returned; empty fields stay empty (the app says "not written").
 */
import { Request, Response } from "express";
import DischargeRecord from "../../Discharge/Models/DischargeRecord.js";
import DischargeSummary from "../../IPD/Models/DischargeSummary.js";
import PatientProfile from "../Models/PatientProfile.js";
import { logError } from "../../utils/logger.js";

const DAY = 86400000;
const txt = (v: any) => String(v ?? "").trim();

/** GET /api/mobile/discharge-plan */
export const getDischargePlan = async (req: Request, res: Response) => {
  try {
    const user: any = (req as any).user;
    const userId = String(user?._id || "");
    // Match the MRN together with its hospital (MRNs are only unique within one hospital)
    const pairs = ((await (PatientProfile.find({ user: userId }).select("mrn hospital") as any).unscoped().lean()) as any[])
      .filter((p) => txt(p.mrn) && p.hospital)
      .map((p) => ({ mrn: txt(p.mrn), hospital: p.hospital }));
    if (!pairs.length) return res.json({ plan: null });

    const since = new Date(Date.now() - 90 * DAY);
    const rec: any = await (DischargeRecord.findOne({ $or: pairs, dischargeDate: { $gte: since } })
      .sort({ dischargeDate: -1 })
      .populate("hospital", "name phone contactNumber") as any).unscoped().lean();
    if (!rec) return res.json({ plan: null });

    // Structured medicines / follow-up from the IPD discharge summary of the same admission, when present
    let summary: any = null;
    if (rec.admissionId) {
      summary = await (DischargeSummary.findOne({ patient: userId, admissionId: rec.admissionId }).sort({ updatedAt: -1 }) as any).unscoped().lean();
    }

    const followUpRaw = rec.followUpDate || (summary?.followUpDate ? new Date(summary.followUpDate) : null);
    const followUpDate = followUpRaw && !isNaN(new Date(followUpRaw).getTime()) ? new Date(followUpRaw).toISOString() : null;
    const meds = (summary?.dischargeMedications || [])
      .filter((m: any) => txt(m.medicineName))
      .map((m: any) => ({ name: txt(m.medicineName), dose: txt(m.dose), frequency: txt(m.frequency), duration: txt(m.duration) }));

    const hospital = rec.hospital || {};
    res.json({
      plan: {
        id: String(rec._id),
        hospital: txt(hospital.name || rec.hospitalName),
        hospitalPhone: txt(hospital.phone || hospital.contactNumber),
        doctor: txt(rec.primaryDoctor || rec.suggestedDoctorName),
        admissionDate: rec.admissionDate ? new Date(rec.admissionDate).toISOString() : null,
        dischargeDate: new Date(rec.dischargeDate).toISOString(),
        diagnosis: txt(rec.diagnosis || summary?.finalDiagnosis),
        conditionAtDischarge: txt(rec.conditionAtDischarge || summary?.conditionAtDischarge),
        followUpDate,
        followUpInstructions: txt(rec.followUpInstructions),
        medicines: meds,
        medicinesText: meds.length ? "" : txt(rec.medicationsPrescribed),
        warningSigns: txt(rec.warningSigns || summary?.warningSymptoms),
        diet: txt(rec.dietInstructions),
        activity: txt(rec.activityRestrictions),
        advice: txt(rec.adviceAtDischarge || summary?.dietAndActivityAdvice),
        woundCare: txt(summary?.woundCarePrecautions),
      },
    });
  } catch (e: any) {
    logError("getDischargePlan failed", e);
    res.status(500).json({ message: "Couldn’t load your discharge plan" });
  }
};
