/**
 * Patient app: preview and cancel one of their own app bookings.
 *   GET  /api/mobile/appointments/:id/cancel-preview → what cancelling now would mean (refund or not)
 *   POST /api/mobile/appointments/:id/cancel         → cancel + start the refund
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import MobileAppointment from "../Models/MobileAppointment.js";
import User from "../../Auth/Models/User.js";
import { createNotification } from "../../Notification/Controllers/notificationController.js";
import {
  CancelError,
  cancelMobileAppointment,
  patientProfileIds,
  previewCancel,
  refundSummary,
} from "../Services/appointmentRefund.js";
import { pm, reqLang } from "../../utils/patientMessages.js";

export const cancelPreview = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lang = reqLang(req);
    if (!mongoose.Types.ObjectId.isValid(String(id))) return res.status(404).json({ message: pm(lang, "notFound") });
    const ids = await patientProfileIds((req as any).user?._id);
    const appt: any = await (MobileAppointment.findOne({ _id: id, patient: { $in: ids } }) as any).unscoped().lean();
    if (!appt) return res.status(404).json({ message: pm(lang, "notFound") });
    res.json(previewCancel(appt, "patient", new Date(), lang));
  } catch (e: any) {
    console.error("[Cancel] preview", e);
    res.status(500).json({ message: pm(reqLang(req), "checkFailed") });
  }
};

export const cancelMine = async (req: Request, res: Response) => {
  const lang = reqLang(req);
  try {
    const { appointment, preview } = await cancelMobileAppointment({
      id: String(req.params.id),
      initiator: "patient",
      patientUserId: (req as any).user?._id,
      reason: req.body?.reason,
      lang,
    });

    // Tell the hospital (non-blocking): queue screens free the slot, staff see the cancel + refund.
    (async () => {
      try {
        const { emitQueueUpdate } = await import("../../config/tvSocketHandler.js");
        const { getIO } = await import("../../config/socket.js");
        const io = (req as any).io || getIO();
        if (io) await emitQueueUpdate(io, appointment.doctor, appointment.hospital);
        const r = refundSummary(appointment); // staff notice stays in English
        const msg =
          `App visit ${appointment.appointmentId} (${new Date(appointment.date).toDateString()}, ${appointment.startTime}) was cancelled by the patient.` +
          (r ? ` ${r.label}${appointment.refund?.amount ? `: ₹${appointment.refund.amount}` : ""}.` : "");
        const staff: any[] = await (User.find({ hospital: appointment.hospital, role: { $in: ["helpdesk", "hospital-admin"] } }) as any)
          .unscoped()
          .select("_id")
          .lean();
        for (const s of staff) {
          await createNotification(req as any, {
            hospital: appointment.hospital,
            recipient: s._id,
            sender: (req as any).user?._id,
            type: "appointment_cancelled",
            message: msg,
            relatedId: appointment._id,
          } as any);
        }
      } catch (e) {
        console.error("[Cancel] hospital notify failed", e);
      }
    })();

    res.json({
      message: pm(lang, "cancelledOk"),
      appointment: { _id: appointment._id, status: appointment.status, refund: appointment.refund || null },
      refund: refundSummary(appointment, lang),
      preview,
    });
  } catch (e: any) {
    if (e instanceof CancelError) return res.status(e.status).json({ message: e.message });
    console.error("[Cancel] cancel", e);
    res.status(500).json({ message: pm(lang, "cancelFailed") });
  }
};
