/**
 * Diagnostic centre portal (mounted at /api/scans): machines & hours, price list, the day's bookings.
 * Runs in the staff member's hospital (tenant) context, so every query is limited to their own centre.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import { MODALITIES, ScanBooking, ScanMachine, ScanService, ScanSlotLock } from "../Models/ScanModels.js";
import { nowIST, toMin, validDate } from "./scanSlots.js";

const hid = (req: Request) => String((req as any).user?.hospital?._id || (req as any).user?.hospital || "");
const validId = (v: any) => mongoose.Types.ObjectId.isValid(String(v || ""));
const str = (v: any, max = 120) => String(v ?? "").trim().slice(0, max);
const num = (v: any, min: number, max: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const emit = (req: Request, hospitalId: string, payload: any) => {
  try {
    const io = (req as any).io;
    io?.to(`hospital_${hospitalId}`).emit("scan_booking_update", payload);
    io?.to(`hospital_${hospitalId}_lab`).emit("scan_booking_update", payload);
  } catch {}
};

/* ── Machines ── */
const machineBody = (b: any) => {
  const errors: string[] = [];
  const name = str(b.name, 80);
  if (!name) errors.push("Machine name is required.");
  if (!MODALITIES.includes(b.modality)) errors.push("Choose the scan type for this machine.");
  const slotMinutes = num(b.slotMinutes, 5, 240, 15);
  const hours = Array.isArray(b.hours) ? b.hours : [];
  const clean: { day: number; open: string; close: string }[] = [];
  for (const h of hours) {
    const day = Number(h?.day);
    const o = toMin(h?.open);
    const c = toMin(h?.close);
    if (!(day >= 0 && day <= 6) || !Number.isFinite(o) || !Number.isFinite(c) || c <= o) {
      errors.push("Each opening time needs a day and a closing time after the opening time.");
      break;
    }
    clean.push({ day, open: str(h.open, 5), close: str(h.close, 5) });
  }
  const closedDates = (Array.isArray(b.closedDates) ? b.closedDates : []).filter(validDate).slice(0, 120);
  return {
    errors,
    data: { name, modality: b.modality, room: str(b.room, 60), slotMinutes, hours: clean, closedDates, onlineBooking: b.onlineBooking !== false, isActive: b.isActive !== false },
  };
};

export const listMachines = async (req: Request, res: Response) => {
  const rows = await ScanMachine.find({ hospital: hid(req) }).sort({ isActive: -1, modality: 1, name: 1 }).lean();
  res.json({ data: rows, modalities: MODALITIES });
};
export const createMachine = async (req: Request, res: Response) => {
  const { errors, data } = machineBody(req.body || {});
  if (errors.length) return res.status(400).json({ message: errors[0], errors });
  const row = await ScanMachine.create({ ...data, hospital: hid(req) });
  res.status(201).json({ data: row });
};
export const updateMachine = async (req: Request, res: Response) => {
  if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid machine." });
  const { errors, data } = machineBody(req.body || {});
  if (errors.length) return res.status(400).json({ message: errors[0], errors });
  const row = await ScanMachine.findOneAndUpdate({ _id: req.params.id, hospital: hid(req) }, { $set: data }, { new: true });
  if (!row) return res.status(404).json({ message: "Machine not found." });
  res.json({ data: row });
};

/* ── Price list ── */
const serviceBody = (b: any) => {
  const errors: string[] = [];
  const name = str(b.name, 120);
  const price = Number(b.price);
  if (!name) errors.push("Scan name is required.");
  if (!MODALITIES.includes(b.modality)) errors.push("Choose the scan type.");
  if (!Number.isFinite(price) || price < 1) errors.push("Enter a price of at least ₹1.");
  return {
    errors,
    data: {
      name,
      modality: b.modality,
      bodyPart: str(b.bodyPart, 60),
      price: Math.round(price),
      durationMinutes: num(b.durationMinutes, 5, 480, 15),
      referralRequired: !!b.referralRequired,
      contrast: !!b.contrast,
      pregnancyScan: !!b.pregnancyScan,
      fastingHours: num(b.fastingHours, 0, 24, 0),
      prep: str(b.prep, 400),
      isActive: b.isActive !== false,
    },
  };
};
export const listServices = async (req: Request, res: Response) => {
  const rows = await ScanService.find({ hospital: hid(req) }).sort({ isActive: -1, modality: 1, name: 1 }).lean();
  res.json({ data: rows, modalities: MODALITIES });
};
export const createService = async (req: Request, res: Response) => {
  const { errors, data } = serviceBody(req.body || {});
  if (errors.length) return res.status(400).json({ message: errors[0], errors });
  const row = await ScanService.create({ ...data, hospital: hid(req) });
  res.status(201).json({ data: row });
};
export const updateService = async (req: Request, res: Response) => {
  if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid scan." });
  const { errors, data } = serviceBody(req.body || {});
  if (errors.length) return res.status(400).json({ message: errors[0], errors });
  const row = await ScanService.findOneAndUpdate({ _id: req.params.id, hospital: hid(req) }, { $set: data }, { new: true });
  if (!row) return res.status(404).json({ message: "Scan not found." });
  res.json({ data: row });
};

/* ── Bookings ── */
export const listBookings = async (req: Request, res: Response) => {
  const date = validDate(req.query.date) ? String(req.query.date) : nowIST().date;
  const rows: any[] = await ScanBooking.find({ hospital: hid(req), date, status: { $ne: "expired" } })
    .populate({ path: "patient", select: "name mobile gender age", options: { unscoped: true } })
    .populate({ path: "profile", select: "mrn", options: { unscoped: true } })
    .populate("machine", "name room")
    .sort({ start: 1 })
    .lean();
  // Unpaid holds that ran out are hidden (the slot is already free again)
  const now = Date.now();
  const data = rows
    .filter((b) => !(b.status === "held" && b.holdExpiresAt && new Date(b.holdExpiresAt).getTime() < now))
    .filter((b) => !(b.status === "cancelled" && !b.razorpayPaymentId))
    .map((b) => ({
      id: String(b._id),
      token: b.token || "",
      status: b.status,
      start: b.start,
      end: b.end,
      scan: b.serviceName,
      modality: b.modality,
      machine: b.machine?.name || "",
      room: b.machine?.room || "",
      patient: b.patient?.name || "",
      mobile: b.patient?.mobile || "",
      gender: b.patient?.gender || "",
      age: b.patient?.age ?? null,
      mrn: b.profile?.mrn || "",
      price: b.price,
      paid: !!b.razorpayPaymentId,
      referralDoctor: b.referral?.doctorName || "",
      referralOrder: !!b.referral?.orderId,
      holdExpiresAt: b.holdExpiresAt || null,
      note: b.statusNote || "",
    }));
  res.json({ date, data });
};

const NEXT: Record<string, string[]> = {
  confirmed: ["arrived", "no_show", "cancelled"],
  arrived: ["completed", "cancelled"],
  payment_conflict: ["cancelled"],
};
export const updateBookingStatus = async (req: Request, res: Response) => {
  if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid booking." });
  const status = String(req.body?.status || "");
  const b: any = await ScanBooking.findOne({ _id: req.params.id, hospital: hid(req) }).lean();
  if (!b) return res.status(404).json({ message: "Booking not found." });
  if (!(NEXT[b.status] || []).includes(status)) return res.status(400).json({ message: `Can’t change a ${b.status} booking to ${status}.` });
  const note =
    status === "cancelled" && b.razorpayPaymentId
      ? "Cancelled by centre — paid online, refund due"
      : str(req.body?.note, 200);
  await ScanBooking.updateOne({ _id: b._id }, { $set: { status, statusNote: note } });
  if (status === "cancelled" || status === "no_show") await ScanSlotLock.deleteMany({ booking: b._id });
  emit(req, hid(req), { type: status, bookingId: String(b._id) });
  res.json({ ok: true, status, note });
};
