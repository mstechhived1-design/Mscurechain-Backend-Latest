/**
 * Scan booking for the patient app (mounted at /api/mobile/scan).
 * Flow: choose centre → scan → day → real free slot → safety & referral checks → slot held 10 min
 *       → pay → payment verified on the server → booking confirmed (token issued, centre notified live).
 * Nothing is confirmed before payment. Prices come only from the centre's price list.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import Hospital from "../../Hospital/Models/Hospital.js";
import HospitalCounter from "../../Hospital/Models/HospitalCounter.js";
import Patient from "../../Patient/Models/Patient.js";
import PatientProfile from "../../Patient/Models/PatientProfile.js";
import Transaction from "../../Admin/Models/Transaction.js";
import RadiologyOrder from "../../Prescription/Models/RadiologyOrder.js";
import { generateMrn } from "../../utils/idGenerator.js";
import { tenantLocalStorage } from "../../middleware/tenantPlugin.js";
import {
  getRazorpayInstance,
  isSimulationMode,
  paymentsMisconfigured,
  getOrderContext,
  verifySignature,
  simOrders,
  type OrderCtx,
} from "../../Appointment/Controllers/onlineBookingController.js";
import { ScanMachine, ScanService, ScanBooking, ScanSlotLock } from "../Models/ScanModels.js";
import { BOOK_DAYS, HOLD_MINUTES, addDays, freeStarts, inWindow, machineStarts, nowIST, quietHours, toMin } from "./scanSlots.js";

const oid = (v: any) => new mongoose.Types.ObjectId(String(v));
const validId = (v: any) => mongoose.Types.ObjectId.isValid(String(v || ""));
const uidOf = (req: Request) => String((req as any).user?._id || "");
const runIn = <T,>(hospitalId: string, userId: string, fn: () => Promise<T>) =>
  tenantLocalStorage.run({ tenantId: oid(hospitalId), userId: oid(userId), role: "patient", isSuperAdmin: false } as any, fn);

const REFERRAL_MODALITIES = new Set(["CT", "MRI"]);
const RADIATION = new Set(["X-ray", "CT", "Mammography", "DEXA"]);
const needsReferral = (s: any) => !!s.referralRequired || !!s.contrast || !!s.pregnancyScan || REFERRAL_MODALITIES.has(s.modality);
const needsSlots = (s: any) => (m: any) => Math.max(1, Math.ceil((Number(s.durationMinutes) || 15) / (Number(m.slotMinutes) || 15)));

const emit = (req: Request, hospitalId: string, payload: any) => {
  try {
    const io = (req as any).io;
    io?.to(`hospital_${hospitalId}`).emit("scan_booking_update", payload);
    io?.to(`hospital_${hospitalId}_lab`).emit("scan_booking_update", payload);
  } catch {}
};

const publicService = (s: any) => ({
  id: String(s._id),
  name: s.name,
  modality: s.modality,
  bodyPart: s.bodyPart || "",
  price: s.price,
  durationMinutes: s.durationMinutes,
  referralNeeded: needsReferral(s),
  contrast: !!s.contrast,
  pregnancyScan: !!s.pregnancyScan,
  fastingHours: s.fastingHours || 0,
  prep: s.prep || "",
});

const loadService = async (hospitalId: any, serviceId: any) => {
  if (!validId(hospitalId) || !validId(serviceId)) return null;
  return (ScanService.findOne({ _id: serviceId, hospital: hospitalId, isActive: true }) as any).unscoped().lean();
};
const loadMachines = async (hospitalId: any, modality: string) =>
  (ScanMachine.find({ hospital: hospitalId, modality, isActive: true, onlineBooking: { $ne: false } }).sort({ name: 1 }) as any).unscoped().lean();

/** GET /centers — centres that have at least one bookable scan and an online machine */
export const scanCenters = async (_req: Request, res: Response) => {
  try {
    const ids: any[] = await (ScanService.distinct("hospital", { isActive: true }) as any).unscoped();
    const withMachines: any[] = await (ScanMachine.distinct("hospital", { hospital: { $in: ids }, isActive: true, onlineBooking: { $ne: false } }) as any).unscoped();
    const hospitals: any[] = await (Hospital.find({ _id: { $in: withMachines } }).select("name address city logo") as any).unscoped().lean();
    res.json({ centers: hospitals.map((h) => ({ id: String(h._id), name: h.name, address: h.address || "", city: h.city || "", logo: h.logo || "" })) });
  } catch (e) {
    console.error("[Scan] centers", e);
    res.status(500).json({ message: "Couldn’t load diagnostic centres." });
  }
};

/** GET /catalog?hospitalId= — the centre's price list (only scans with an online machine) */
export const scanCatalog = async (req: Request, res: Response) => {
  try {
    const hospitalId = String(req.query.hospitalId || "");
    if (!validId(hospitalId)) return res.status(400).json({ message: "Choose a centre." });
    const [services, modalities]: any[] = await Promise.all([
      (ScanService.find({ hospital: hospitalId, isActive: true }).sort({ modality: 1, name: 1 }) as any).unscoped().lean(),
      (ScanMachine.distinct("modality", { hospital: hospitalId, isActive: true, onlineBooking: { $ne: false } }) as any).unscoped(),
    ]);
    const open = new Set(modalities);
    res.json({ services: services.filter((s: any) => open.has(s.modality)).map(publicService) });
  } catch (e) {
    console.error("[Scan] catalog", e);
    res.status(500).json({ message: "Couldn’t load the price list." });
  }
};

/** GET /days?hospitalId=&serviceId= — next 14 days with how many slots are free */
export const scanDays = async (req: Request, res: Response) => {
  try {
    const { hospitalId, serviceId } = req.query as any;
    const service = await loadService(hospitalId, serviceId);
    if (!service) return res.status(404).json({ message: "This scan isn’t available." });
    const machines = await loadMachines(hospitalId, service.modality);
    const today = nowIST().date;
    const days: { date: string; free: number }[] = [];
    for (let i = 0; i < BOOK_DAYS; i++) {
      const date = addDays(today, i);
      const free = machines.length ? (await freeStarts(machines, date, needsSlots(service))).length : 0;
      days.push({ date, free });
    }
    res.json({ days });
  } catch (e) {
    console.error("[Scan] days", e);
    res.status(500).json({ message: "Couldn’t load dates." });
  }
};

/** GET /slots?hospitalId=&serviceId=&date= — free start times right now, with "usually less busy" hints */
export const scanSlots = async (req: Request, res: Response) => {
  try {
    const { hospitalId, serviceId, date } = req.query as any;
    if (!inWindow(String(date))) return res.status(400).json({ message: "Pick a day within the next 2 weeks." });
    const service = await loadService(hospitalId, serviceId);
    if (!service) return res.status(404).json({ message: "This scan isn’t available." });
    const machines = await loadMachines(hospitalId, service.modality);
    const free = await freeStarts(machines, String(date), needsSlots(service));
    const quiet = await quietHours(String(hospitalId), service.modality);
    const slots = free.map((s) => ({
      start: s.start,
      end: s.end,
      machine: s.machineName,
      quiet: quiet ? quiet.has(Math.floor(toMin(s.start) / 60)) : false,
    }));
    const suggested = quiet ? slots.filter((s) => s.quiet).slice(0, 3).map((s) => s.start) : [];
    res.json({ slots, suggested, learned: !!quiet, at: new Date().toISOString() });
  } catch (e) {
    console.error("[Scan] slots", e);
    res.status(500).json({ message: "Couldn’t load times." });
  }
};

/** GET /referrals — the doctor's scan orders for this patient that aren't done yet */
export const scanReferrals = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const rows: any[] = await (RadiologyOrder.find({ patientId: userId, status: "Pending" })
      .select("modality bodyPart clinicalIndication createdAt hospital doctorId")
      .populate({ path: "doctorId", select: "user", populate: { path: "user", select: "name" } })
      .sort({ createdAt: -1 })
      .limit(20) as any).unscoped().lean();
    res.json({
      referrals: rows.map((r) => ({
        id: String(r._id),
        modality: r.modality,
        bodyPart: r.bodyPart || "",
        reason: r.clinicalIndication || "",
        doctor: r.doctorId?.user?.name || "",
        hospitalId: String(r.hospital || ""),
        date: r.createdAt,
      })),
    });
  } catch (e) {
    console.error("[Scan] referrals", e);
    res.status(500).json({ message: "Couldn’t load your doctor’s orders." });
  }
};

/** Release a booking's slot locks. */
const releaseLocks = (bookingId: any) => ScanSlotLock.deleteMany({ booking: bookingId });

/** Try to take all slots for a booking on one machine. Cleans expired holds first. Returns true when all were taken. */
const takeLocks = async (machineId: any, date: string, slots: string[], bookingId: any, expiresAt?: Date) => {
  await ScanSlotLock.deleteMany({ machine: machineId, date, slot: { $in: slots }, expiresAt: { $lte: new Date() } });
  const docs = slots.map((slot) => ({ machine: machineId, date, slot, booking: bookingId, ...(expiresAt ? { expiresAt } : {}) }));
  try {
    await ScanSlotLock.insertMany(docs, { ordered: true });
    return true;
  } catch {
    await ScanSlotLock.deleteMany({ booking: bookingId, machine: machineId, date, slot: { $in: slots } });
    return false;
  }
};

/**
 * POST /hold — { hospitalId, serviceId, date, start, referralOrderId?, referralDoctor?, pregnant?, implants? }
 * Checks the rules, holds the slot for 10 minutes and creates the payment order.
 */
export const scanHold = async (req: Request, res: Response) => {
  try {
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const userId = uidOf(req);
    const { hospitalId, serviceId, date, start, referralOrderId, referralDoctor, pregnant, implants } = req.body || {};
    if (!inWindow(String(date))) return res.status(400).json({ message: "Pick a day within the next 2 weeks." });
    const service: any = await loadService(hospitalId, serviceId);
    if (!service) return res.status(404).json({ message: "This scan isn’t available." });

    const patient: any = await (Patient.findById(userId).select("name mobile email gender age dateOfBirth") as any).unscoped().lean();
    const g = String(patient?.gender || "").toLowerCase();
    const age = patient?.age ?? (patient?.dateOfBirth ? Math.floor((Date.now() - new Date(patient.dateOfBirth).getTime()) / (365.25 * 86400000)) : null);
    const female = g.startsWith("f");

    // ── Safety rules ──
    if (service.pregnancyScan && !female) return res.status(400).json({ message: "This scan is for pregnancy care only." });
    if (RADIATION.has(service.modality) && female && (age === null || (age >= 12 && age <= 50))) {
      if (pregnant !== "no") {
        return res.status(400).json({ code: "PREGNANCY_CHECK", message: "If you are or might be pregnant, talk to your doctor before an X-ray or CT. It can’t be booked online." });
      }
    }
    if (service.modality === "MRI" && implants !== "no") {
      return res.status(400).json({ code: "IMPLANT_CHECK", message: "If you have a pacemaker, metal implant, clip or stent, please call the centre — MRI needs a safety check first." });
    }

    // ── Referral rules (CT, MRI, contrast and pregnancy scans need a doctor’s referral) ──
    let referral: any = { doctorName: "" };
    if (needsReferral(service)) {
      if (referralOrderId && validId(referralOrderId)) {
        const ord: any = await (RadiologyOrder.findOne({ _id: referralOrderId, patientId: userId, status: "Pending" }) as any).unscoped().lean();
        if (!ord) return res.status(400).json({ message: "That doctor’s order wasn’t found." });
        if (ord.modality !== service.modality) return res.status(400).json({ message: `Your doctor’s order is for ${ord.modality}, not ${service.modality}.` });
        referral = { orderId: ord._id, doctorName: "" };
      } else if (String(referralDoctor || "").trim().length >= 3) {
        referral = { doctorName: String(referralDoctor).trim().slice(0, 80) };
      } else {
        return res.status(400).json({ code: "REFERRAL_NEEDED", message: "This scan needs a doctor’s referral. Choose your doctor’s order or enter the referring doctor’s name." });
      }
    }

    // ── Find a free machine for this exact start ──
    const machines: any[] = await loadMachines(hospitalId, service.modality);
    const bookingId = new mongoose.Types.ObjectId();
    const holdUntil = new Date(Date.now() + HOLD_MINUTES * 60000);
    let chosen: { machine: any; slots: string[]; end: string } | null = null;
    for (const m of machines) {
      const cand = machineStarts(m, String(date), needsSlots(service)(m)).find((x) => x.start === String(start));
      if (!cand) continue;
      if (await takeLocks(m._id, String(date), cand.slots, bookingId, holdUntil)) {
        chosen = { machine: m, slots: cand.slots, end: cand.end };
        break;
      }
    }
    if (!chosen) return res.status(409).json({ code: "SLOT_TAKEN", message: "Someone just booked this time. Please pick another slot." });

    try {
      await runIn(String(hospitalId), userId, () =>
        ScanBooking.create({
          _id: bookingId,
          hospital: oid(hospitalId),
          patient: oid(userId),
          service: service._id,
          machine: chosen!.machine._id,
          serviceName: service.name,
          modality: service.modality,
          date: String(date),
          start: String(start),
          end: chosen!.end,
          slots: chosen!.slots,
          status: "held",
          holdExpiresAt: holdUntil,
          price: service.price,
          referral,
          safety: { pregnant: RADIATION.has(service.modality) && female ? "no" : "not_applicable", implants: service.modality === "MRI" ? "no" : "not_applicable" },
        } as any)
      );
    } catch (e) {
      await releaseLocks(bookingId);
      throw e;
    }

    // ── Payment order for the price on the centre's list ──
    const hosp: any = await (Hospital.findById(hospitalId).select("name") as any).unscoped().lean();
    const ctx: OrderCtx = {
      kind: "scan", refId: String(bookingId), userId, doctorId: "", hospitalId: String(hospitalId), fee: service.price, discount: 0, promo: "",
      amountPaise: Math.round(service.price * 100), name: String(patient?.name || "").slice(0, 120), contact: String(patient?.mobile || "").slice(0, 20),
      email: String(patient?.email || "").slice(0, 120), description: `${service.name}${hosp?.name ? ` at ${hosp.name}` : ""}`.slice(0, 120),
    };
    let orderId: string;
    if (!isSimulationMode()) {
      const order: any = await getRazorpayInstance().orders.create({
        amount: ctx.amountPaise, currency: "INR", receipt: `rcpt_scan_${Date.now()}`,
        notes: { kind: "scan", refId: String(bookingId), userId, doctorId: "", hospitalId: String(hospitalId), fee: String(service.price), discount: "0", promo: "", name: ctx.name, contact: ctx.contact, email: ctx.email, description: ctx.description },
      });
      orderId = order.id;
    } else {
      orderId = `order_sim_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      simOrders.set(orderId, { ...ctx, at: Date.now() });
    }
    await (ScanBooking.updateOne({ _id: bookingId }, { $set: { razorpayOrderId: orderId } }) as any).unscoped();
    emit(req, String(hospitalId), { type: "held", bookingId: String(bookingId), date: String(date), start: String(start) });

    res.status(201).json({
      bookingId: String(bookingId),
      orderId,
      amount: ctx.amountPaise,
      currency: "INR",
      holdExpiresAt: holdUntil.toISOString(),
      slot: { date: String(date), start: String(start), end: chosen.end, machine: chosen.machine.name },
      service: publicService(service),
      hospital: hosp?.name || "",
    });
  } catch (e) {
    console.error("[Scan] hold", e);
    res.status(500).json({ message: "Couldn’t hold this time. Please try again." });
  }
};

/** POST /release — { bookingId } patient backed out before paying */
export const scanRelease = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const { bookingId } = req.body || {};
    if (!validId(bookingId)) return res.status(400).json({ message: "Invalid booking." });
    const b: any = await (ScanBooking.findOne({ _id: bookingId, patient: userId, status: "held" }) as any).unscoped().lean();
    if (!b) return res.json({ ok: true });
    await (ScanBooking.updateOne({ _id: b._id }, { $set: { status: "cancelled", statusNote: "Released by patient before payment" } }) as any).unscoped();
    await releaseLocks(b._id);
    emit(req, String(b.hospital), { type: "released", bookingId: String(b._id) });
    res.json({ ok: true });
  } catch (e) {
    console.error("[Scan] release", e);
    res.status(500).json({ message: "Couldn’t release the slot." });
  }
};

/** POST /confirm — { bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature } */
export const scanConfirm = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const { bookingId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
    if (!validId(bookingId) || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return res.status(400).json({ message: "Payment details are required." });
    }
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });

    const b: any = await (ScanBooking.findOne({ _id: bookingId, patient: userId }) as any).unscoped().lean();
    if (!b) return res.status(404).json({ message: "Booking not found." });
    if (b.status === "confirmed" && b.razorpayPaymentId === String(razorpayPaymentId)) {
      return res.json({ booking: await bookingView(b._id) }); // repeated call after success
    }
    if (b.razorpayOrderId !== String(razorpayOrderId)) return res.status(400).json({ message: "Payment does not match this booking." });

    const ctx = await getOrderContext(String(razorpayOrderId));
    if (!ctx || ctx.kind !== "scan" || ctx.userId !== userId || ctx.refId !== String(b._id)) {
      return res.status(400).json({ message: "Payment does not match this booking." });
    }
    if (!isSimulationMode() && !verifySignature(String(razorpayOrderId), String(razorpayPaymentId), String(razorpaySignature))) {
      return res.status(400).json({ message: "Payment verification failed." });
    }
    const used = await (ScanBooking.findOne({ razorpayPaymentId: String(razorpayPaymentId), _id: { $ne: b._id } }).select("_id") as any).unscoped().lean();
    if (used) return res.status(409).json({ message: "This payment has already been used." });
    // Only a booking that is still waiting for payment can be confirmed (never a cancelled / no-show one)
    if (b.status !== "held") return res.status(400).json({ message: "This booking can’t be confirmed any more. Please contact the centre." });
    // Atomic claim: if two confirms race, only one continues
    const claim: any = await (ScanBooking.updateOne({ _id: b._id, status: "held" }, { $set: { status: "confirming", razorpayPaymentId: String(razorpayPaymentId) } }) as any).unscoped();
    if (!claim.modifiedCount) return res.json({ booking: await bookingView(b._id) });

    // Slot still ours? Make our live locks permanent in one step; expired ones may already belong to someone else.
    const now = new Date();
    const kept: any = await ScanSlotLock.updateMany(
      { booking: b._id, $or: [{ expiresAt: { $gt: now } }, { expiresAt: { $exists: false } }, { expiresAt: null }] },
      { $unset: { expiresAt: 1 } }
    );
    let ok = (b.slots || []).length > 0 && kept.matchedCount === (b.slots || []).length;
    if (!ok) {
      await releaseLocks(b._id);
      ok = await takeLocks(b.machine, b.date, b.slots, b._id); // re-take (permanently) if still free
    }
    const hospitalId = String(b.hospital);
    if (!ok) {
      await (ScanBooking.updateOne({ _id: b._id }, {
        $set: { status: "payment_conflict", razorpayPaymentId: String(razorpayPaymentId), statusNote: "Paid after the hold ran out and the time was taken — refund or rebook" },
      }) as any).unscoped();
      emit(req, hospitalId, { type: "payment_conflict", bookingId: String(b._id) });
      return res.status(409).json({
        code: "PAID_SLOT_LOST",
        message: "Your payment went through, but the time was taken while you were paying. The centre has been told and will rebook you or refund in full.",
      });
    }
    try {
    // Registered at this centre (MRN), token for the counter, bill
    await (Patient.updateOne({ _id: userId }, { $addToSet: { hospitals: oid(hospitalId) } }) as any).unscoped();
    let profile: any = await (PatientProfile.findOne({ user: userId, hospital: hospitalId }) as any).unscoped();
    if (!profile) {
      const mrn = await generateMrn(hospitalId);
      profile = await runIn(hospitalId, userId, () => (PatientProfile as any).create({ user: userId, hospital: hospitalId, mrn }));
    }
    let token = "";
    try {
      const counter: any = await HospitalCounter.findOneAndUpdate({ hospital: hospitalId, type: `SCAN_APP_${b.date}` }, { $inc: { sequence: 1 } }, { upsert: true, new: true });
      token = `S-${String(counter?.sequence || 1).padStart(2, "0")}`;
    } catch {}
    const paid = Math.round(ctx.amountPaise) / 100;
    const tx: any = await runIn(hospitalId, userId, () =>
      Transaction.create({
        user: oid(userId), userModel: "Patient", hospital: oid(hospitalId), subtotal: paid, amount: paid, type: "radiology",
        status: "completed", paymentMode: "upi", referenceId: b._id, date: new Date(), paidAmount: paid, balance: 0, patientType: "lab", // diagnostics
      } as any)
    );
    await (ScanBooking.updateOne({ _id: b._id }, {
      $set: { status: "confirmed", token, profile: profile._id, razorpayPaymentId: String(razorpayPaymentId), invoiceId: tx._id, confirmedAt: new Date() },
      $unset: { holdExpiresAt: 1 },
    }) as any).unscoped();
    } catch (inner) {
      // Paid and the time is kept, but finishing failed: flag it so the centre confirms by hand or refunds
      console.error("[Scan] confirm after payment failed", inner);
      await (ScanBooking.updateOne({ _id: b._id }, {
        $set: { status: "payment_conflict", razorpayPaymentId: String(razorpayPaymentId), statusNote: "Paid, but the booking didn’t finish — confirm by hand or refund" },
        $unset: { holdExpiresAt: 1 },
      }) as any).unscoped();
      emit(req, hospitalId, { type: "payment_conflict", bookingId: String(b._id) });
      return res.status(500).json({ code: "PAID_NOT_FINISHED", message: "Your payment went through, but the booking didn’t finish. The centre has been told and will confirm your time or refund in full." });
    }
    emit(req, hospitalId, { type: "confirmed", bookingId: String(b._id), date: b.date, start: b.start });
    res.status(201).json({ booking: await bookingView(b._id) });
  } catch (e) {
    console.error("[Scan] confirm", e);
    res.status(500).json({ message: "Payment received but the booking could not be completed. Please contact the centre." });
  }
};

const bookingView = async (id: any) => {
  const b: any = await (ScanBooking.findById(id)
    .populate("hospital", "name address")
    .populate("profile", "mrn")
    .populate("service", "fastingHours prep contrast") as any).unscoped().lean();
  if (!b) return null;
  return {
    id: String(b._id),
    status: b.status,
    token: b.token || "",
    scan: b.serviceName,
    modality: b.modality,
    date: b.date,
    start: b.start,
    end: b.end,
    hospital: b.hospital?.name || "",
    address: b.hospital?.address || "",
    mrn: b.profile?.mrn || "",
    price: b.price,
    fastingHours: b.service?.fastingHours || 0,
    prep: b.service?.prep || "",
    contrast: !!b.service?.contrast,
    referralDoctor: b.referral?.doctorName || "",
    referralOrder: !!b.referral?.orderId,
  };
};

/** GET /my — my scan bookings (paid ones, newest first) */
export const scanMine = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const rows: any[] = await (ScanBooking.find({ patient: userId, status: { $in: ["confirmed", "arrived", "completed", "no_show", "cancelled", "payment_conflict"] }, razorpayPaymentId: { $exists: true } })
      .sort({ date: -1, start: -1 })
      .limit(30)
      .select("_id") as any).unscoped().lean();
    res.json({ bookings: (await Promise.all(rows.map((r) => bookingView(r._id)))).filter(Boolean) });
  } catch (e) {
    console.error("[Scan] mine", e);
    res.status(500).json({ message: "Couldn’t load your scans." });
  }
};

