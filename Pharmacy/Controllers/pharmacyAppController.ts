/**
 * Medicine ordering for the patient app (/api/mobile/pharmacy) and the pharmacist's review queue (/api/pharmacy/app-orders).
 *
 * Rules
 *  - Only products the pharmacy marked "OTC" can be bought straight away. Everything else (H, H1, G, unknown…)
 *    needs a prescription and a pharmacist's approval before the patient can pay.
 *  - Schedule X / NDPS medicines are never shown or sold in the app.
 *  - Prices are the pharmacy's MRP per pack, read on the server. Nothing is confirmed before payment.
 *  - Pickup only (no delivery). Stock is reserved at payment, taken from batches (earliest expiry first) at handover.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import crypto from "crypto";
import Product from "../Models/Product.js";
import PharmaProfile from "../Models/PharmaProfile.js";
import Batch from "../Models/Batch.js";
import PharmacyAppOrder from "../Models/PharmacyAppOrder.js";
import Hospital from "../../Hospital/Models/Hospital.js";
import HospitalCounter from "../../Hospital/Models/HospitalCounter.js";
import Patient from "../../Patient/Models/Patient.js";
import PatientProfile from "../../Patient/Models/PatientProfile.js";
import Prescription from "../../Prescription/Models/Prescription.js";
import Transaction from "../../Admin/Models/Transaction.js";
import { generateMrn } from "../../utils/idGenerator.js";
import { tenantLocalStorage } from "../../middleware/tenantPlugin.js";
import {
  getRazorpayInstance, isSimulationMode, paymentsMisconfigured, getOrderContext, verifySignature, simOrders, type OrderCtx,
} from "../../Appointment/Controllers/onlineBookingController.js";

const oid = (v: any) => new mongoose.Types.ObjectId(String(v));
const validId = (v: any) => mongoose.Types.ObjectId.isValid(String(v || ""));
const uidOf = (req: Request) => String((req as any).user?._id || "");
const runIn = <T,>(hospitalId: string, userId: string, fn: () => Promise<T>) =>
  tenantLocalStorage.run({ tenantId: oid(hospitalId), userId: oid(userId), role: "patient", isSuperAdmin: false } as any, fn);
const PAY_WINDOW_MIN = 30; // OTC price hold
const APPROVAL_VALID_H = 24; // pharmacist approval valid for
const MAX_PACKS = 10;

/** OTC only when the pharmacy explicitly marked it OTC. Schedule X / NDPS → never in the app. Everything else needs Rx. */
export const classify = (schedule: any): "otc" | "rx" | "blocked" => {
  const s = String(schedule || "").trim().toUpperCase().replace(/^SCHEDULE\s*/, "");
  if (/^X\b|NDPS|NARCOTIC|PSYCHOTROPIC/.test(s)) return "blocked";
  if (s === "OTC") return "otc";
  return "rx";
};

const emit = (req: Request, hospitalId: string, payload: any) => {
  try {
    const io = (req as any).io;
    io?.to(`hospital_${hospitalId}`).emit("pharmacy_app_order", payload);
    io?.to(`hospital_${hospitalId}_pharmacy`).emit("pharmacy_app_order", payload);
  } catch {}
};
/** Pharmacies that switched on app orders (and checked their OTC/H/X labels). */
const appPharmacies = async (hospitalId?: string) => {
  const q: any = { "appOrders.enabled": true };
  if (hospitalId) q.hospital = oid(hospitalId);
  return ((await (PharmaProfile.find(q).select("_id hospital") as any).unscoped().lean()) as any[]);
};
const sellable = (hospitalId: any) => ({
  hospital: oid(hospitalId),
  isActive: true,
  stock: { $gt: 0 },
  $or: [{ expiryDate: { $exists: false } }, { expiryDate: null }, { expiryDate: { $gt: new Date() } }],
});
const productView = (p: any) => ({
  id: String(p._id),
  name: p.brand || p.name,
  generic: p.generic || "",
  strength: p.strength || "",
  form: String(p.form || "").toLowerCase(),
  mrp: p.mrp,
  unitsPerPack: p.unitsPerPack || 1,
  kind: classify(p.schedule),
  inStock: Math.floor(p.stock || 0),
  image: p.image || (p.images || [])[0] || "",
});

/* ─────────────── Patient ─────────────── */

/** GET /stores — hospital pharmacies with something in stock */
export const pharmacyStores = async (_req: Request, res: Response) => {
  try {
    const ph = await appPharmacies();
    const ids: any[] = ph.length ? await (Product.distinct("hospital", { pharmacy: { $in: ph.map((p) => p._id) }, isActive: true, stock: { $gt: 0 } }) as any).unscoped() : [];
    const hs: any[] = await (Hospital.find({ _id: { $in: ids } }).select("name address city") as any).unscoped().lean();
    res.json({ stores: hs.map((h) => ({ id: String(h._id), name: h.name, address: h.address || "", city: h.city || "" })) });
  } catch (e) {
    console.error("[PharmacyApp] stores", e);
    res.status(500).json({ message: "Couldn’t load pharmacies." });
  }
};

/** GET /search?hospitalId=&q= */
export const pharmacySearch = async (req: Request, res: Response) => {
  try {
    const hospitalId = String(req.query.hospitalId || "");
    const q = String(req.query.q || "").trim().slice(0, 60);
    if (!validId(hospitalId)) return res.status(400).json({ message: "Choose a pharmacy." });
    if (q.length < 2) return res.json({ products: [] });
    const ph = await appPharmacies(hospitalId);
    if (!ph.length) return res.json({ products: [] });
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const rows: any[] = await (Product.find({ ...sellable(hospitalId), pharmacy: { $in: ph.map((p) => p._id) }, $and: [{ $or: [{ brand: rx }, { generic: rx }, { name: rx }] }] })
      .select("brand name generic strength form mrp unitsPerPack schedule stock image images")
      .limit(40) as any).unscoped().lean();
    res.json({ products: rows.map(productView).filter((p) => p.kind !== "blocked" && p.mrp > 0) });
  } catch (e) {
    console.error("[PharmacyApp] search", e);
    res.status(500).json({ message: "Couldn’t search medicines." });
  }
};

/** GET /prescriptions?hospitalId= — my recent prescriptions at this hospital (to attach to an Rx order) */
export const pharmacyMyPrescriptions = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const hospitalId = String(req.query.hospitalId || "");
    const since = new Date(Date.now() - 180 * 86400000);
    const q: any = { $or: [{ patient: oid(userId) }, { globalPatientId: oid(userId) }], createdAt: { $gte: since } };
    if (validId(hospitalId)) q.hospital = oid(hospitalId);
    const rows: any[] = await (Prescription.find(q)
      .select("medicines createdAt doctor diagnosis")
      .populate({ path: "doctor", select: "user", populate: { path: "user", select: "name" } })
      .sort({ createdAt: -1 })
      .limit(15) as any).unscoped().lean();
    res.json({
      prescriptions: rows
        .filter((r) => (r.medicines || []).length)
        .map((r) => ({ id: String(r._id), date: r.createdAt, doctor: r.doctor?.user?.name || "", medicines: (r.medicines || []).map((m: any) => m.name).filter(Boolean) })),
    });
  } catch (e) {
    console.error("[PharmacyApp] prescriptions", e);
    res.status(500).json({ message: "Couldn’t load your prescriptions." });
  }
};

const createPaymentOrder = async (order: any, userId: string, hospitalName: string) => {
  const patient: any = await (Patient.findById(userId).select("name mobile email") as any).unscoped().lean();
  const ctx: OrderCtx = {
    kind: "pharmacy", refId: String(order._id), userId, doctorId: "", hospitalId: String(order.hospital), fee: order.total, discount: 0, promo: "",
    amountPaise: Math.round(order.total * 100), name: String(patient?.name || "").slice(0, 120), contact: String(patient?.mobile || "").slice(0, 20),
    email: String(patient?.email || "").slice(0, 120), description: `Medicines${hospitalName ? ` at ${hospitalName}` : ""}`.slice(0, 120),
  };
  if (!isSimulationMode()) {
    const o: any = await getRazorpayInstance().orders.create({
      amount: ctx.amountPaise, currency: "INR", receipt: `rcpt_rx_${Date.now()}`,
      notes: { kind: "pharmacy", refId: String(order._id), userId, doctorId: "", hospitalId: String(order.hospital), fee: String(order.total), discount: "0", promo: "", name: ctx.name, contact: ctx.contact, email: ctx.email, description: ctx.description },
    });
    return { orderId: o.id as string, amount: ctx.amountPaise };
  }
  const id = `order_sim_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  simOrders.set(id, { ...ctx, at: Date.now() });
  return { orderId: id, amount: ctx.amountPaise };
};

/**
 * POST /order — { hospitalId, items: [{ productId, packs }], prescriptionId?, paperAtPickup? }
 * OTC-only → ready to pay now. Any Rx item → sent to the pharmacist first.
 */
export const pharmacyPlaceOrder = async (req: Request, res: Response) => {
  try {
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const userId = uidOf(req);
    const { hospitalId, items, prescriptionId, paperAtPickup } = req.body || {};
    if (!validId(hospitalId)) return res.status(400).json({ message: "Choose a pharmacy." });
    const wanted = (Array.isArray(items) ? items : [])
      .filter((x: any) => validId(x?.productId))
      .map((x: any) => ({ id: String(x.productId), packs: Math.floor(Number(x.packs)) }))
      .filter((x: any) => x.packs >= 1 && x.packs <= MAX_PACKS)
      .slice(0, 20);
    if (!wanted.length) return res.status(400).json({ message: "Your cart is empty." });

    const ph = await appPharmacies(hospitalId);
    if (!ph.length) return res.status(400).json({ message: "This pharmacy isn’t taking app orders right now." });
    const prods: any[] = await (Product.find({ _id: { $in: wanted.map((w: any) => oid(w.id)) }, pharmacy: { $in: ph.map((p) => p._id) }, ...sellable(hospitalId) }) as any).unscoped().lean();
    const byId = new Map(prods.map((p) => [String(p._id), p]));
    const lines: { product: any; name: string; generic: string; strength: string; form: string; schedule: string; kind: "otc" | "rx"; packs: number; mrp: number; amount: number }[] = [];
    for (const w of wanted) {
      const p = byId.get(w.id);
      if (!p) return res.status(400).json({ message: "Some medicines are no longer available. Please refresh your cart." });
      const kind = classify(p.schedule);
      if (kind === "blocked") return res.status(400).json({ message: `${p.brand || p.name} can’t be ordered in the app. Please visit the pharmacy with your prescription.` });
      if (!(p.mrp > 0)) return res.status(400).json({ message: `${p.brand || p.name} has no price yet. Please ask the pharmacy.` });
      if (w.packs > Math.floor(p.stock)) return res.status(400).json({ message: `Only ${Math.floor(p.stock)} pack(s) of ${p.brand || p.name} in stock.` });
      lines.push({ product: p._id, name: p.brand || p.name, generic: p.generic || "", strength: p.strength || "", form: p.form || "", schedule: p.schedule || "", kind, packs: w.packs, mrp: p.mrp, amount: Math.round(p.mrp * w.packs * 100) / 100 });
    }
    const pharmacy = prods[0].pharmacy;
    if (prods.some((p) => String(p.pharmacy) !== String(pharmacy))) return res.status(400).json({ message: "Please order from one pharmacy at a time." });
    const needsRx = lines.some((l) => l.kind === "rx");

    let rx: any = {};
    if (needsRx) {
      if (validId(prescriptionId)) {
        const pr: any = await (Prescription.findOne({ _id: prescriptionId, $or: [{ patient: oid(userId) }, { globalPatientId: oid(userId) }] }).select("_id") as any).unscoped().lean();
        if (!pr) return res.status(400).json({ message: "That prescription wasn’t found." });
        rx = { prescription: pr._id, paperAtPickup: false };
      } else if (paperAtPickup === true) {
        rx = { paperAtPickup: true };
      } else {
        return res.status(400).json({ code: "RX_NEEDED", message: "Some medicines need a prescription. Attach your doctor’s prescription or confirm you’ll show it at pickup." });
      }
    }

    const total = Math.round(lines.reduce((a, l) => a + l.amount, 0));
    const order: any = await runIn(String(hospitalId), userId, () =>
      PharmacyAppOrder.create({
        hospital: oid(hospitalId), pharmacy, patient: oid(userId), items: lines, total, needsRx, rx,
        status: needsRx ? "awaiting_pharmacist" : "awaiting_payment",
        payBy: needsRx ? undefined : new Date(Date.now() + PAY_WINDOW_MIN * 60000),
      } as any)
    );
    const hosp: any = await (Hospital.findById(hospitalId).select("name") as any).unscoped().lean();
    let pay: any = null;
    if (!needsRx) {
      pay = await createPaymentOrder(order, userId, hosp?.name || "");
      await (PharmacyAppOrder.updateOne({ _id: order._id }, { $set: { razorpayOrderId: pay.orderId } }) as any).unscoped();
    }
    emit(req, String(hospitalId), { type: needsRx ? "review_needed" : "created", orderId: String(order._id) });
    res.status(201).json({ order: await orderView(order._id), payment: pay });
  } catch (e) {
    console.error("[PharmacyApp] place", e);
    res.status(500).json({ message: "Couldn’t place your order." });
  }
};

/** POST /:id/pay — payment order for an approved Rx order */
export const pharmacyPay = async (req: Request, res: Response) => {
  try {
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const userId = uidOf(req);
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid order." });
    const o: any = await (PharmacyAppOrder.findOne({ _id: req.params.id, patient: userId }) as any).unscoped().lean();
    if (!o) return res.status(404).json({ message: "Order not found." });
    if (o.status !== "awaiting_payment") return res.status(400).json({ message: "This order isn’t waiting for payment." });
    if (o.payBy && new Date(o.payBy).getTime() < Date.now()) return res.status(400).json({ message: "This approval has expired. Please place the order again." });
    // Re-use the payment order already made for this order (a second one would make an earlier payment unmatchable)
    if (o.razorpayOrderId) {
      const ctx = await getOrderContext(String(o.razorpayOrderId));
      if (ctx && ctx.refId === String(o._id) && Math.round(ctx.amountPaise) === Math.round(o.total * 100)) {
        return res.json({ payment: { orderId: String(o.razorpayOrderId), amount: ctx.amountPaise }, order: await orderView(o._id) });
      }
    }
    const hosp: any = await (Hospital.findById(o.hospital).select("name") as any).unscoped().lean();
    const pay = await createPaymentOrder(o, userId, hosp?.name || "");
    await (PharmacyAppOrder.updateOne({ _id: o._id }, { $set: { razorpayOrderId: pay.orderId } }) as any).unscoped();
    res.json({ payment: pay, order: await orderView(o._id) });
  } catch (e) {
    console.error("[PharmacyApp] pay", e);
    res.status(500).json({ message: "Couldn’t start payment." });
  }
};

/** Reserve stock for every item; all-or-nothing. */
const reserveStock = async (items: any[]) => {
  const done: any[] = [];
  for (const it of items.filter((i) => !i.removed)) {
    const r: any = await (Product.updateOne({ _id: it.product, stock: { $gte: it.packs } }, { $inc: { stock: -it.packs } }) as any).unscoped();
    if (!r.modifiedCount) {
      for (const d of done) await (Product.updateOne({ _id: d.product }, { $inc: { stock: d.packs } }) as any).unscoped();
      return false;
    }
    done.push(it);
  }
  return true;
};
const releaseStock = async (items: any[]) => {
  for (const it of items.filter((i) => !i.removed)) await (Product.updateOne({ _id: it.product }, { $inc: { stock: it.packs } }) as any).unscoped();
};

/** POST /confirm — { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } */
export const pharmacyConfirm = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    const { orderId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
    if (!validId(orderId) || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) return res.status(400).json({ message: "Payment details are required." });
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const o: any = await (PharmacyAppOrder.findOne({ _id: orderId, patient: userId }) as any).unscoped().lean();
    if (!o) return res.status(404).json({ message: "Order not found." });
    if (o.status === "paid" && o.razorpayPaymentId === String(razorpayPaymentId)) return res.json({ order: await orderView(o._id) });
    if (o.status !== "awaiting_payment" || o.razorpayOrderId !== String(razorpayOrderId)) return res.status(400).json({ message: "Payment does not match this order." });
    const ctx = await getOrderContext(String(razorpayOrderId));
    if (!ctx || ctx.kind !== "pharmacy" || ctx.userId !== userId || ctx.refId !== String(o._id)) return res.status(400).json({ message: "Payment does not match this order." });
    if (!isSimulationMode() && !verifySignature(String(razorpayOrderId), String(razorpayPaymentId), String(razorpaySignature))) {
      return res.status(400).json({ message: "Payment verification failed." });
    }
    const used = await (PharmacyAppOrder.findOne({ razorpayPaymentId: String(razorpayPaymentId), _id: { $ne: o._id } }).select("_id") as any).unscoped().lean();
    if (used) return res.status(409).json({ message: "This payment has already been used." });

    const hospitalId = String(o.hospital);
    // Only the first confirm for this order may proceed (atomic status switch)
    const claim: any = await (PharmacyAppOrder.updateOne({ _id: o._id, status: "awaiting_payment" }, { $set: { status: "paid", razorpayPaymentId: String(razorpayPaymentId), paidAt: new Date() } }) as any).unscoped();
    if (!claim.modifiedCount) return res.json({ order: await orderView(o._id) });

    if (!(await reserveStock(o.items))) {
      await (PharmacyAppOrder.updateOne({ _id: o._id }, { $set: { status: "payment_conflict", statusNote: "Paid, but a medicine went out of stock — refund or arrange it" } }) as any).unscoped();
      emit(req, hospitalId, { type: "payment_conflict", orderId: String(o._id) });
      return res.status(409).json({ code: "OUT_OF_STOCK", message: "Your payment went through, but a medicine just went out of stock. The pharmacy has been told and will refund in full or arrange it for you." });
    }
    try {
      await (Patient.updateOne({ _id: userId }, { $addToSet: { hospitals: oid(hospitalId) } }) as any).unscoped();
      let profile: any = await (PatientProfile.findOne({ user: userId, hospital: hospitalId }) as any).unscoped();
      if (!profile) {
        const mrn = await generateMrn(hospitalId);
        profile = await runIn(hospitalId, userId, () => (PatientProfile as any).create({ user: userId, hospital: hospitalId, mrn }));
      }
      const day = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }).slice(0, 10);
      let token = "";
      try {
        const c: any = await HospitalCounter.findOneAndUpdate({ hospital: hospitalId, type: `PHARMA_APP_${day}` }, { $inc: { sequence: 1 } }, { upsert: true, new: true });
        token = `P-${String(c?.sequence || 1).padStart(2, "0")}`;
      } catch {}
      const paid = Math.round(ctx.amountPaise) / 100;
      const tx: any = await runIn(hospitalId, userId, () =>
        Transaction.create({
          user: oid(userId), userModel: "Patient", hospital: oid(hospitalId), subtotal: paid, amount: paid, type: "pharmacy",
          status: "completed", paymentMode: "upi", referenceId: o._id, date: new Date(), paidAmount: paid, balance: 0, patientType: "opd",
        } as any)
      );
      await (PharmacyAppOrder.updateOne({ _id: o._id }, { $set: { stockReserved: true, token, profile: profile._id, invoiceId: tx._id } }) as any).unscoped();
    } catch (inner) {
      console.error("[PharmacyApp] confirm after payment failed", inner);
      await (PharmacyAppOrder.updateOne({ _id: o._id }, { $set: { stockReserved: true, status: "payment_conflict", statusNote: "Paid, but the order didn’t finish — pack it by hand or refund" } }) as any).unscoped();
      emit(req, hospitalId, { type: "payment_conflict", orderId: String(o._id) });
      return res.status(500).json({ code: "PAID_NOT_FINISHED", message: "Your payment went through, but the order didn’t finish. The pharmacy has been told and will pack it or refund in full." });
    }
    emit(req, hospitalId, { type: "paid", orderId: String(o._id) });
    res.status(201).json({ order: await orderView(o._id) });
  } catch (e) {
    console.error("[PharmacyApp] confirm", e);
    res.status(500).json({ message: "Payment received but the order could not be completed. Please contact the pharmacy." });
  }
};

/** POST /:id/cancel — only before payment */
export const pharmacyCancel = async (req: Request, res: Response) => {
  try {
    const userId = uidOf(req);
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid order." });
    const r: any = await (PharmacyAppOrder.updateOne(
      { _id: req.params.id, patient: userId, status: { $in: ["awaiting_pharmacist", "awaiting_payment"] } },
      { $set: { status: "cancelled", statusNote: "Cancelled by patient before payment" } }
    ) as any).unscoped();
    if (!r.modifiedCount) return res.status(400).json({ message: "This order can’t be cancelled in the app. Please contact the pharmacy." });
    res.json({ order: await orderView(req.params.id) });
  } catch (e) {
    console.error("[PharmacyApp] cancel", e);
    res.status(500).json({ message: "Couldn’t cancel." });
  }
};

/** GET /my */
export const pharmacyMine = async (req: Request, res: Response) => {
  try {
    const rows: any[] = await (PharmacyAppOrder.find({ patient: uidOf(req) }).sort({ createdAt: -1 }).limit(30).select("_id") as any).unscoped().lean();
    res.json({ orders: (await Promise.all(rows.map((r) => orderView(r._id)))).filter(Boolean) });
  } catch (e) {
    console.error("[PharmacyApp] mine", e);
    res.status(500).json({ message: "Couldn’t load your orders." });
  }
};

const orderView = async (id: any) => {
  const o: any = await (PharmacyAppOrder.findById(id).populate("hospital", "name address").populate("profile", "mrn") as any).unscoped().lean();
  if (!o) return null;
  const live = (o.items || []).filter((i: any) => !i.removed);
  return {
    id: String(o._id),
    status: o.status,
    needsRx: !!o.needsRx,
    paperAtPickup: !!o.rx?.paperAtPickup,
    total: o.total,
    items: (o.items || []).map((i: any) => ({ name: i.name, strength: i.strength, form: String(i.form || "").toLowerCase(), kind: i.kind, packs: i.packs, mrp: i.mrp, amount: i.amount, removed: !!i.removed })),
    count: live.length,
    hospital: o.hospital?.name || "",
    address: o.hospital?.address || "",
    pharmacistNote: o.pharmacistNote || "",
    payBy: o.payBy || null,
    token: o.token || "",
    mrn: o.profile?.mrn || "",
    createdAt: o.createdAt,
    note: o.statusNote || "",
  };
};

/* ─────────────── Pharmacist (portal) ─────────────── */
const pharmaId = (req: any) => req.pharma?._id;

/** GET /app-orders?status= */
export const appOrdersList = async (req: any, res: Response) => {
  try {
    const status = String(req.query.status || "");
    const q: any = { pharmacy: pharmaId(req) };
    if (status === "active") q.status = { $in: ["awaiting_pharmacist", "awaiting_payment", "paid", "ready", "payment_conflict"] };
    else if (status) q.status = status;
    const rows: any[] = await PharmacyAppOrder.find(q)
      .populate({ path: "patient", select: "name mobile gender age", options: { unscoped: true } })
      .populate({ path: "profile", select: "mrn", options: { unscoped: true } })
      .populate({ path: "rx.prescription", select: "medicines createdAt doctor", options: { unscoped: true }, populate: { path: "doctor", select: "user", options: { unscoped: true }, populate: { path: "user", select: "name", options: { unscoped: true } } } })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({
      data: rows.map((o) => ({
        id: String(o._id),
        status: o.status,
        token: o.token || "",
        createdAt: o.createdAt,
        patient: o.patient?.name || "",
        mobile: o.patient?.mobile || "",
        age: o.patient?.age ?? null,
        gender: o.patient?.gender || "",
        mrn: o.profile?.mrn || "",
        total: o.total,
        needsRx: !!o.needsRx,
        paperAtPickup: !!o.rx?.paperAtPickup,
        prescription: o.rx?.prescription
          ? { date: o.rx.prescription.createdAt, doctor: o.rx.prescription.doctor?.user?.name || "", medicines: (o.rx.prescription.medicines || []).map((m: any) => [m.name, m.dosage, m.frequency || m.freq, m.duration].filter(Boolean).join(" · ")) }
          : null,
        items: o.items,
        pharmacistNote: o.pharmacistNote || "",
        note: o.statusNote || "",
        paid: !!o.razorpayPaymentId,
      })),
    });
  } catch (e) {
    console.error("[PharmacyApp] list", e);
    res.status(500).json({ message: "Couldn’t load app orders." });
  }
};

/** POST /app-orders/:id/review — { approve: boolean, note?, removeProductIds?: string[] } */
export const appOrderReview = async (req: any, res: Response) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid order." });
    const o: any = await PharmacyAppOrder.findOne({ _id: req.params.id, pharmacy: pharmaId(req) }).lean();
    if (!o) return res.status(404).json({ message: "Order not found." });
    if (o.status !== "awaiting_pharmacist") return res.status(400).json({ message: "This order isn’t waiting for review." });
    const note = String(req.body?.note || "").trim().slice(0, 300);
    if (!req.body?.approve) {
      if (!note) return res.status(400).json({ message: "Tell the patient why (it’s shown to them)." });
      await PharmacyAppOrder.updateOne({ _id: o._id }, { $set: { status: "rejected", pharmacistNote: note, reviewedBy: req.user?._id, reviewedAt: new Date() } });
      emit(req, String(o.hospital), { type: "rejected", orderId: String(o._id) });
      return res.json({ ok: true, status: "rejected" });
    }
    const remove = new Set((Array.isArray(req.body?.removeProductIds) ? req.body.removeProductIds : []).map(String));
    const items = (o.items || []).map((i: any) => ({ ...i, removed: remove.has(String(i.product)) }));
    const live = items.filter((i: any) => !i.removed);
    if (!live.length) return res.status(400).json({ message: "Nothing left to approve — reject the order instead." });
    if (remove.size && !note) return res.status(400).json({ message: "Tell the patient why items were removed." });
    const total = Math.round(live.reduce((a: number, i: any) => a + i.amount, 0));
    await PharmacyAppOrder.updateOne(
      { _id: o._id },
      { $set: { items, total, status: "awaiting_payment", pharmacistNote: note, reviewedBy: req.user?._id, reviewedAt: new Date(), payBy: new Date(Date.now() + APPROVAL_VALID_H * 3600000) } }
    );
    emit(req, String(o.hospital), { type: "approved", orderId: String(o._id) });
    res.json({ ok: true, status: "awaiting_payment", total });
  } catch (e) {
    console.error("[PharmacyApp] review", e);
    res.status(500).json({ message: "Couldn’t save the review." });
  }
};

/** Take handed-over packs from batches, earliest expiry first (mirrors counter billing). */
const consumeBatches = async (items: any[]) => {
  for (const it of items.filter((i) => !i.removed)) {
    let left = it.packs;
    const batches: any[] = await (Batch.find({ product: it.product, $expr: { $gt: ["$qtyReceived", "$qtySold"] } }).sort({ expiry: 1, grnDate: 1 }) as any).unscoped();
    for (const b of batches) {
      const take = Math.min(left, b.qtyReceived - b.qtySold);
      if (take <= 0) continue;
      await (Batch.updateOne({ _id: b._id }, { $inc: { qtySold: take } }) as any).unscoped();
      left -= take;
      if (left <= 0) break;
    }
  }
};

/** POST /app-orders/:id/status — { status: "ready" | "picked_up" | "cancelled", note? } */
export const appOrderStatus = async (req: any, res: Response) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ message: "Invalid order." });
    const to = String(req.body?.status || "");
    const o: any = await PharmacyAppOrder.findOne({ _id: req.params.id, pharmacy: pharmaId(req) }).lean();
    if (!o) return res.status(404).json({ message: "Order not found." });
    const allowed: Record<string, string[]> = { paid: ["ready", "cancelled"], ready: ["picked_up", "cancelled"], payment_conflict: ["cancelled"], awaiting_payment: ["cancelled"] };
    if (!(allowed[o.status] || []).includes(to)) return res.status(400).json({ message: `Can’t change a ${o.status} order to ${to}.` });
    const set: any = { status: to };
    if (to === "ready") set.readyAt = new Date();
    if (to === "picked_up") set.pickedUpAt = new Date();
    if (to === "cancelled") {
      set.stockReserved = false;
      set.statusNote = o.razorpayPaymentId ? "Cancelled by pharmacy — paid online, refund due" : String(req.body?.note || "Cancelled by pharmacy").slice(0, 200);
    }
    // Claim the change first, only if nobody changed the order meanwhile (e.g. the patient's payment landing now)
    const w: any = await PharmacyAppOrder.updateOne({ _id: o._id, status: o.status, stockReserved: !!o.stockReserved }, { $set: set });
    if (!w.modifiedCount) return res.status(409).json({ message: "This order just changed. Please refresh and try again." });
    // Side effects only after the claim succeeded
    if (to === "picked_up") await consumeBatches(o.items);
    if (to === "cancelled" && o.stockReserved) await releaseStock(o.items);
    emit(req, String(o.hospital), { type: to, orderId: String(o._id) });
    res.json({ ok: true, status: to, note: set.statusNote || "" });
  } catch (e) {
    console.error("[PharmacyApp] status", e);
    res.status(500).json({ message: "Couldn’t update the order." });
  }
};


/** GET /app-orders/settings — is this pharmacy taking app orders? */
export const appOrdersSettingsGet = async (req: any, res: Response) => {
  const p: any = await PharmaProfile.findById(pharmaId(req)).select("businessName appOrders").lean();
  if (!p) return res.status(404).json({ message: "Pharmacy not found." });
  const unlabelled = await Product.countDocuments({ pharmacy: pharmaId(req), isActive: true, stock: { $gt: 0 }, $or: [{ schedule: { $exists: false } }, { schedule: "" }, { schedule: null }] });
  res.json({ enabled: !!p.appOrders?.enabled, enabledAt: p.appOrders?.enabledAt || null, name: p.businessName || "", unlabelled });
};

/** PUT /app-orders/settings — { enabled, agree } */
export const appOrdersSettingsPut = async (req: any, res: Response) => {
  const enabled = req.body?.enabled === true;
  if (enabled && req.body?.agree !== true) {
    return res.status(400).json({ message: "Please confirm each medicine’s schedule (OTC / H / H1 / X) is set correctly and a registered pharmacist reviews prescription orders." });
  }
  const set: any = { "appOrders.enabled": enabled };
  if (enabled) Object.assign(set, { "appOrders.enabledAt": new Date(), "appOrders.enabledBy": req.user?._id });
  await PharmaProfile.updateOne({ _id: pharmaId(req) }, { $set: set });
  res.json({ ok: true, enabled });
};
