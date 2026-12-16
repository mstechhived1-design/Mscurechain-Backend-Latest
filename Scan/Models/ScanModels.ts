/**
 * Diagnostic scan booking (X-ray, USG, CT, MRI, Doppler, …).
 *  - ScanMachine: a machine/room with weekly opening hours and a slot length — set by the centre in the portal.
 *  - ScanService: the centre's price list (what can be booked, price, how long it takes, rules).
 *  - ScanBooking: a patient's booking. Starts "held" for a few minutes while paying; "confirmed" only after verified payment.
 *  - ScanSlotLock: one document per machine time slot in use. A unique index makes double-booking impossible,
 *    even when two patients tap the same slot at the same moment. Held locks expire on their own (TTL).
 */
import mongoose, { Schema } from "mongoose";
import multiTenancyPlugin from "../../middleware/tenantPlugin.js";

export const MODALITIES = ["X-ray", "USG", "CT", "MRI", "Doppler", "Mammography", "ECHO", "DEXA", "Other"] as const;
const tenant = { includeGlobal: false, requireTenant: true };

/* ── Machine ── */
const hoursSchema = new Schema(
  {
    day: { type: Number, min: 0, max: 6, required: true }, // 0 = Sunday
    open: { type: String, required: true }, // "09:00"
    close: { type: String, required: true }, // "17:00"
  },
  { _id: false }
);
const machineSchema = new Schema(
  {
    hospital: { type: Schema.Types.ObjectId, ref: "Hospital", required: true },
    name: { type: String, required: true, trim: true },
    modality: { type: String, enum: MODALITIES, required: true },
    room: { type: String, default: "" },
    slotMinutes: { type: Number, default: 15, min: 5, max: 240 },
    hours: { type: [hoursSchema], default: [] },
    closedDates: { type: [String], default: [] }, // "YYYY-MM-DD"
    onlineBooking: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
machineSchema.index({ hospital: 1, modality: 1, isActive: 1 });
machineSchema.plugin(multiTenancyPlugin, tenant);
export const ScanMachine = mongoose.model("ScanMachine", machineSchema);

/* ── Price list ── */
const serviceSchema = new Schema(
  {
    hospital: { type: Schema.Types.ObjectId, ref: "Hospital", required: true },
    name: { type: String, required: true, trim: true },
    modality: { type: String, enum: MODALITIES, required: true },
    bodyPart: { type: String, default: "" },
    price: { type: Number, required: true, min: 1 },
    durationMinutes: { type: Number, default: 15, min: 5, max: 480 },
    referralRequired: { type: Boolean, default: false },
    contrast: { type: Boolean, default: false },
    pregnancyScan: { type: Boolean, default: false }, // obstetric USG — PCPNDT: Form F at the centre, referral needed
    fastingHours: { type: Number, default: 0, min: 0, max: 24 },
    prep: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);
serviceSchema.index({ hospital: 1, modality: 1, isActive: 1 });
serviceSchema.plugin(multiTenancyPlugin, tenant);
export const ScanService = mongoose.model("ScanService", serviceSchema);

/* ── Booking ── */
const bookingSchema = new Schema(
  {
    hospital: { type: Schema.Types.ObjectId, ref: "Hospital", required: true },
    patient: { type: Schema.Types.ObjectId, ref: "Patient", required: true, index: true },
    profile: { type: Schema.Types.ObjectId, ref: "PatientProfile" },
    service: { type: Schema.Types.ObjectId, ref: "ScanService", required: true },
    machine: { type: Schema.Types.ObjectId, ref: "ScanMachine", required: true },
    serviceName: { type: String, default: "" },
    modality: { type: String, default: "" },
    date: { type: String, required: true }, // "YYYY-MM-DD" (India time)
    start: { type: String, required: true }, // "HH:mm"
    end: { type: String, required: true },
    slots: { type: [String], default: [] },
    status: {
      type: String,
      enum: ["held", "confirming", "confirmed", "arrived", "completed", "no_show", "cancelled", "expired", "payment_conflict"],
      default: "held",
      index: true,
    },
    holdExpiresAt: { type: Date },
    price: { type: Number, required: true },
    referral: {
      orderId: { type: Schema.Types.ObjectId, ref: "RadiologyOrder" },
      doctorName: { type: String, default: "" },
    },
    safety: {
      pregnant: { type: String, default: "" }, // "no" | "not_applicable"
      implants: { type: String, default: "" },
    },
    token: { type: String, default: "" },
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, index: true, sparse: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Transaction" },
    confirmedAt: { type: Date },
    statusNote: { type: String, default: "" },
  },
  { timestamps: true }
);
bookingSchema.index({ hospital: 1, date: 1, status: 1 });
bookingSchema.index({ machine: 1, date: 1 });
bookingSchema.plugin(multiTenancyPlugin, tenant);
export const ScanBooking = mongoose.model("ScanBooking", bookingSchema);

/* ── Slot locks (no tenant plugin: checked by machine id, written only by the booking code) ── */
const lockSchema = new Schema({
  machine: { type: Schema.Types.ObjectId, required: true },
  date: { type: String, required: true },
  slot: { type: String, required: true },
  booking: { type: Schema.Types.ObjectId, required: true, index: true },
  expiresAt: { type: Date }, // set while "held"; removed once paid
});
lockSchema.index({ machine: 1, date: 1, slot: 1 }, { unique: true });
lockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const ScanSlotLock = mongoose.model("ScanSlotLock", lockSchema);
