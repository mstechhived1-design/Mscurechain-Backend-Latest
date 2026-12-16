/**
 * Medicine order placed by a patient in the MSCureChain app, collected at the hospital pharmacy.
 *  - OTC-only order: priced from the pharmacy's MRP → patient pays → pharmacy packs → pickup.
 *  - Any prescription (Schedule H/H1/G…) item: the pharmacist must approve first, then the patient pays.
 *  - Schedule X (and NDPS) medicines are never sold in the app.
 * Stock is reserved when payment is confirmed and taken from batches (earliest expiry first) at handover.
 */
import mongoose, { Schema } from "mongoose";
import multiTenancyPlugin from "../../middleware/tenantPlugin.js";

const itemSchema = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    name: { type: String, required: true },
    generic: { type: String, default: "" },
    strength: { type: String, default: "" },
    form: { type: String, default: "" },
    schedule: { type: String, default: "" },
    kind: { type: String, enum: ["otc", "rx"], required: true },
    packs: { type: Number, required: true, min: 1 },
    mrp: { type: Number, required: true }, // per pack
    amount: { type: Number, required: true },
    removed: { type: Boolean, default: false }, // pharmacist removed it
  },
  { _id: false }
);

const orderSchema = new Schema(
  {
    hospital: { type: Schema.Types.ObjectId, ref: "Hospital", required: true },
    pharmacy: { type: Schema.Types.ObjectId, ref: "PharmaProfile", required: true },
    patient: { type: Schema.Types.ObjectId, ref: "Patient", required: true, index: true },
    profile: { type: Schema.Types.ObjectId, ref: "PatientProfile" },
    items: { type: [itemSchema], default: [] },
    total: { type: Number, required: true },
    needsRx: { type: Boolean, default: false },
    rx: {
      prescription: { type: Schema.Types.ObjectId, ref: "Prescription" },
      paperAtPickup: { type: Boolean, default: false },
    },
    status: {
      type: String,
      enum: ["awaiting_pharmacist", "awaiting_payment", "rejected", "paid", "ready", "picked_up", "cancelled", "payment_conflict"],
      index: true,
    },
    pharmacistNote: { type: String, default: "" },
    reviewedBy: { type: Schema.Types.ObjectId, ref: "User" },
    reviewedAt: { type: Date },
    payBy: { type: Date }, // approval / price valid until
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, index: true, sparse: true },
    paidAt: { type: Date },
    stockReserved: { type: Boolean, default: false },
    token: { type: String, default: "" },
    invoiceId: { type: Schema.Types.ObjectId, ref: "Transaction" },
    readyAt: { type: Date },
    pickedUpAt: { type: Date },
    statusNote: { type: String, default: "" },
  },
  { timestamps: true }
);
orderSchema.index({ pharmacy: 1, status: 1, createdAt: -1 });
orderSchema.plugin(multiTenancyPlugin);

export default mongoose.model("PharmacyAppOrder", orderSchema);
