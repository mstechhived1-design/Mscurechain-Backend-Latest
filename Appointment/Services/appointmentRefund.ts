/**
 * Cancelling an app booking (MobileAppointment) and refunding it through Razorpay.
 *
 * Policy (matches the patient app's Terms, section 4–5):
 *  - Patient cancels at least 24 hours before the slot → 100% refund.
 *  - Patient cancels later than that → cancelled, no refund. Patients can't cancel once the slot has started.
 *  - Hospital cancels (any staff, incl. doctor unavailable) → 100% refund, always.
 *
 * Money safety:
 *  - The cancel is claimed atomically (status guard), so two taps or two staff can't refund twice.
 *  - The refund amount is what the patient actually paid (consultationFee is stored from the paid order),
 *    capped by what Razorpay says is still refundable. Razorpay itself also rejects over-refunds.
 *  - A Razorpay error never loses the refund: it is saved as "failed" and retried by the refund job,
 *    and the hospital sees "refund due" until it goes through.
 */
import mongoose from "mongoose";
import Razorpay from "razorpay";
import MobileAppointment from "../Models/MobileAppointment.js";
import PatientProfile from "../../Patient/Models/PatientProfile.js";
import { pm, PatientLang } from "../../utils/patientMessages.js";

export const REFUND_WINDOW_HOURS = 24;
const MAX_ATTEMPTS = 5;
const IST_OFFSET_MIN = 330;

export type CancelInitiator = "patient" | "hospital";

const isSimulationMode = () => !process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET;
const razorpay = () => new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID!, key_secret: process.env.RAZORPAY_KEY_SECRET! });

const PATIENT_CANCELLABLE = ["booked", "confirmed"];
const HOSPITAL_CANCELLABLE = ["booked", "confirmed", "arrived", "waiting", "scheduled"];
const statusIn = (list: string[]) => ({ $in: list.flatMap((s) => [s, s.charAt(0).toUpperCase() + s.slice(1)]) });

/** Slot start as a real instant. Dates are stored as the booked day at UTC midnight; times are Indian time ("03:10 PM"). */
export const slotStart = (date: any, startTime: any): Date | null => {
  const d = new Date(date);
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(String(startTime || "").trim());
  if (isNaN(d.getTime()) || !m) return null;
  let h = Number(m[1]) % 12;
  if (m[3].toUpperCase() === "PM") h += 12;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, Number(m[2])) - IST_OFFSET_MIN * 60000);
};

const rupees = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

export type CancelPreview = {
  canCancel: boolean;
  why?: string; // when canCancel is false
  refundAmount: number; // rupees, 0 when no refund
  refundEligible: boolean;
  message: string; // plain words for the confirm sheet
  hoursLeft: number | null;
};

/** What will happen if this booking is cancelled now. Pure — no database writes. */
export const previewCancel = (appt: any, initiator: CancelInitiator, now = new Date(), lang: PatientLang = "en"): CancelPreview => {
  const st = String(appt?.status || "").toLowerCase();
  const allowed = initiator === "patient" ? PATIENT_CANCELLABLE : HOSPITAL_CANCELLABLE;
  const start = slotStart(appt?.date, appt?.startTime);
  const hoursLeft = start ? (start.getTime() - now.getTime()) / 3600000 : null;
  const paid = appt?.paymentStatus === "Paid" && !!appt?.razorpayPaymentId && Number(appt?.consultationFee) > 0;
  const fee = paid ? Number(appt.consultationFee) : 0;

  if (st === "cancelled") return { canCancel: false, why: pm(lang, "alreadyCancelled"), refundAmount: 0, refundEligible: false, message: "", hoursLeft };
  if (!allowed.includes(st)) {
    return { canCancel: false, why: pm(lang, "startedOrDone"), refundAmount: 0, refundEligible: false, message: "", hoursLeft };
  }
  if (initiator === "patient" && hoursLeft !== null && hoursLeft <= 0) {
    return { canCancel: false, why: pm(lang, "timePassed"), refundAmount: 0, refundEligible: false, message: "", hoursLeft };
  }
  if (!paid) return { canCancel: true, refundAmount: 0, refundEligible: false, message: pm(lang, "nothingPaid"), hoursLeft };

  if (initiator === "hospital") {
    return { canCancel: true, refundAmount: fee, refundEligible: true, message: pm(lang, "hospitalFullRefund", { amt: rupees(fee) }), hoursLeft };
  }
  const inWindow = hoursLeft === null || hoursLeft >= REFUND_WINDOW_HOURS; // unknown time → favour the patient
  return inWindow
    ? { canCancel: true, refundAmount: fee, refundEligible: true, message: pm(lang, "fullRefund", { amt: rupees(fee) }), hoursLeft }
    : {
        canCancel: true,
        refundAmount: 0,
        refundEligible: false,
        message: pm(lang, "noRefundLate", { h: REFUND_WINDOW_HOURS, amt: rupees(fee) }),
        hoursLeft,
      };
};

/** Booking ids this user may act on (their own profile and family profiles under their login). */
export const patientProfileIds = async (userId: any) =>
  ((await (PatientProfile.find({ user: userId }) as any).unscoped().select("_id").lean()) as any[]).map((p) => String(p._id));

type SendResult = { status: "pending" | "processed" | "failed" | "released"; razorpayRefundId?: string; amount: number; error?: string };

/** Ask Razorpay to refund. Never throws. */
const sendRefund = async (appt: any, amount: number, initiator: CancelInitiator): Promise<SendResult> => {
  const paymentId = String(appt.razorpayPaymentId || "");
  if (isSimulationMode()) {
    // Developer machine without Razorpay keys: bookings were simulated, so is the refund.
    return { status: "processed", razorpayRefundId: `rfnd_sim_${Date.now()}`, amount };
  }
  try {
    const rp = razorpay();
    const payment: any = await rp.payments.fetch(paymentId);
    const refundablePaise = Math.max(0, Number(payment.amount || 0) - Number(payment.amount_refunded || 0));
    if (payment.status === "authorized") {
      // Never captured: Razorpay hands the money back to the bank on its own.
      return { status: "released", amount };
    }
    if (payment.status === "refunded" || refundablePaise === 0) {
      return { status: "processed", amount: Number(payment.amount_refunded || 0) / 100 };
    }
    if (payment.status !== "captured") return { status: "failed", amount, error: `Payment is ${payment.status}` };
    const paise = Math.min(Math.round(amount * 100), refundablePaise);
    const r: any = await rp.payments.refund(paymentId, {
      amount: paise,
      speed: "normal",
      receipt: String(appt.appointmentId || appt._id).slice(0, 40),
      notes: { appointmentId: String(appt.appointmentId || appt._id), cancelledBy: initiator },
    });
    return { status: r.status === "processed" ? "processed" : r.status === "failed" ? "failed" : "pending", razorpayRefundId: r.id, amount: paise / 100 };
  } catch (e: any) {
    const msg = e?.error?.description || e?.message || "Razorpay error";
    console.error("[Refund] Razorpay refund failed", appt.appointmentId, msg);
    return { status: "failed", amount, error: String(msg).slice(0, 300) };
  }
};

const refundSet = (r: SendResult, attempts: number) => {
  const set: any = {
    "refund.status": r.status,
    "refund.amount": r.amount,
    "refund.attempts": attempts,
  };
  if (r.razorpayRefundId) set["refund.razorpayRefundId"] = r.razorpayRefundId;
  if (r.status === "processed") {
    set["refund.processedAt"] = new Date();
    set.paymentStatus = "Refunded";
  }
  if (r.error) set["refund.lastError"] = r.error;
  return set;
};

export class CancelError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Cancel an app booking and start its refund.
 *  - patient: pass `patientUserId`; only their own (or family) bookings.
 *  - hospital: pass `hospitalId` (the staff member's hospital) unless `anyHospital` (master helpdesk).
 */
export const cancelMobileAppointment = async (opts: {
  id: string;
  initiator: CancelInitiator;
  patientUserId?: any;
  hospitalId?: any;
  anyHospital?: boolean;
  reason?: string;
  lang?: PatientLang;
}) => {
  const { id, initiator } = opts;
  const lang = opts.lang || "en";
  if (!mongoose.Types.ObjectId.isValid(String(id))) throw new CancelError(404, pm(lang, "notFound"));

  const scope: any = { _id: id };
  if (initiator === "patient") {
    const ids = await patientProfileIds(opts.patientUserId);
    scope.patient = { $in: ids };
  } else if (!opts.anyHospital) {
    if (!opts.hospitalId) throw new CancelError(403, "Choose a hospital first.");
    scope.hospital = opts.hospitalId;
  }

  const appt: any = await (MobileAppointment.findOne(scope) as any).unscoped().lean();
  if (!appt) throw new CancelError(404, pm(lang, "notFound"));

  const pv = previewCancel(appt, initiator, new Date(), lang);
  if (!pv.canCancel) throw new CancelError(409, pv.why || pm(lang, "cantCancel"));

  const now = new Date();
  const base: any = {
    status: "Cancelled",
    slotHeld: false,
    cancelledAt: now,
    cancelledBy: initiator,
    cancelReason: String(opts.reason || "").slice(0, 300) || undefined,
  };
  const paid = appt.paymentStatus === "Paid" && !!appt.razorpayPaymentId && Number(appt.consultationFee) > 0;
  if (paid) {
    base.refund = pv.refundEligible
      ? { status: "pending", amount: pv.refundAmount, initiatedAt: now, attempts: 0 }
      : { status: "not_eligible", amount: 0, reason: `Cancelled less than ${REFUND_WINDOW_HOURS} hours before the visit.` };
  }

  // Atomic claim: only one request can move it out of a cancellable status.
  const allowed = initiator === "patient" ? PATIENT_CANCELLABLE : HOSPITAL_CANCELLABLE;
  const claimed: any = await (
    MobileAppointment.findOneAndUpdate({ ...scope, status: statusIn(allowed) }, { $set: base }, { new: true }) as any
  )
    .unscoped()
    .lean();
  if (!claimed) throw new CancelError(409, pm(lang, "justChanged"));

  if (!paid || !pv.refundEligible) return { appointment: claimed, preview: pv };

  const r = await sendRefund(claimed, pv.refundAmount, initiator);
  const updated: any = await (
    MobileAppointment.findOneAndUpdate({ _id: claimed._id }, { $set: refundSet(r, 1) }, { new: true }) as any
  )
    .unscoped()
    .lean();
  return { appointment: updated || claimed, preview: pv };
};

/** Plain-words refund line for the patient app and hospital screens. */
export const refundSummary = (appt: any, lang: PatientLang = "en") => {
  const r = appt?.refund;
  if (!r?.status) return null;
  const amt = rupees(Number(r.amount || 0));
  switch (r.status) {
    case "processed":
      return { status: r.status, label: pm(lang, "refundedLabel"), detail: pm(lang, "refundedDetail", { amt }) };
    case "pending":
    case "retrying":
      return { status: "pending", label: pm(lang, "pendingLabel"), detail: pm(lang, "pendingDetail", { amt }) };
    case "released":
      return { status: r.status, label: pm(lang, "releasedLabel"), detail: pm(lang, "releasedDetail", { amt }) };
    case "failed":
      return { status: r.status, label: pm(lang, "failedLabel"), detail: pm(lang, "failedDetail", { amt }) };
    case "not_eligible":
      return { status: r.status, label: pm(lang, "noRefundLabel"), detail: pm(lang, "noRefundDetail", { h: REFUND_WINDOW_HOURS }) };
    default:
      return null;
  }
};

/**
 * Background job: confirm pending refunds with Razorpay and retry failed ones.
 * Safe with several server copies: each retry is claimed atomically first.
 */
export const processRefunds = async () => {
  if (isSimulationMode()) return;
  const rp = razorpay();

  const pending: any[] = await (MobileAppointment.find({ "refund.status": "pending", "refund.razorpayRefundId": { $exists: true } }) as any)
    .unscoped()
    .select("razorpayPaymentId refund appointmentId")
    .limit(100)
    .lean();
  for (const a of pending) {
    try {
      const r: any = await rp.payments.fetchRefund(a.razorpayPaymentId, a.refund.razorpayRefundId);
      if (r.status === "processed") {
        await (MobileAppointment.updateOne(
          { _id: a._id, "refund.status": "pending" },
          { $set: { "refund.status": "processed", "refund.processedAt": new Date(), paymentStatus: "Refunded" } },
        ) as any).unscoped();
      } else if (r.status === "failed") {
        await (MobileAppointment.updateOne(
          { _id: a._id, "refund.status": "pending" },
          { $set: { "refund.status": "failed", "refund.lastError": "Razorpay marked the refund as failed" }, $unset: { "refund.razorpayRefundId": "" } },
        ) as any).unscoped();
      }
    } catch (e: any) {
      console.error("[Refund] status check failed", a.appointmentId, e?.error?.description || e?.message);
    }
  }

  // Pending without a Razorpay id = the server stopped between the claim and the Razorpay call. Retry those too,
  // but only after a few minutes so we never race the request that is still running.
  const stale = new Date(Date.now() - 10 * 60000);
  const toRetry: any[] = await (
    MobileAppointment.find({
      $or: [
        { "refund.status": "failed" },
        { "refund.status": "pending", "refund.razorpayRefundId": { $exists: false }, "refund.initiatedAt": { $lt: stale } },
        { "refund.status": "retrying", updatedAt: { $lt: stale } }, // a retry cut off by a restart
      ],
      "refund.attempts": { $lt: MAX_ATTEMPTS },
    }) as any
  )
    .unscoped()
    .limit(50)
    .lean();
  for (const a of toRetry) {
    const attempts = Number(a.refund?.attempts || 0) + 1;
    const claimed: any = await (
      MobileAppointment.findOneAndUpdate(
        { _id: a._id, "refund.status": a.refund.status, "refund.attempts": a.refund.attempts ?? 0 },
        { $set: { "refund.status": "retrying" } },
        { new: true },
      ) as any
    )
      .unscoped()
      .lean();
    if (!claimed) continue;
    const r = await sendRefund(claimed, Number(claimed.refund.amount || claimed.consultationFee || 0), claimed.cancelledBy || "patient");
    await (MobileAppointment.updateOne({ _id: a._id }, { $set: refundSet(r, attempts) }) as any).unscoped();
  }
};

export const startRefundScheduler = () => {
  const tick = () => processRefunds().catch((e) => console.error("[Refund] job error", e?.message));
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 15 * 60 * 1000);
};
