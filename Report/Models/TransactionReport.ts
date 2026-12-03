import mongoose, { Schema, Document, Types } from "mongoose";

export interface ITransactionReport extends Document {
  patient: Types.ObjectId;
  hospital: Types.ObjectId;
  reportData: any; // JSON containing all charges (doctors, admissions, meds, etc.)
  totals: {
    grandTotal: number;
    totalPaid: number;
    balance: number;
    discount?: number;
    discountName?: string;
    discountReason?: string;
  };
  generatedBy: string;
  date: Date;
  isOPD?: boolean;
  admission?: Types.ObjectId;
  admissionId?: string;
  templateFormat?: string;
  isEdited?: boolean;
  editReason?: string;
  editedAt?: Date;
  editedBy?: Types.ObjectId;
}

const transactionReportSchema = new Schema<ITransactionReport>({
  patient: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Patient",
    required: true,
  },
  hospital: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Hospital",
    required: true,
  },
  reportData: {
    type: Schema.Types.Mixed,
    required: true,
  },
  totals: {
    grandTotal: { type: Number, required: true },
    totalPaid: { type: Number, required: true },
    balance: { type: Number, required: true },
    discount: { type: Number, default: 0 },
    discountName: { type: String, trim: true },
    discountReason: { type: String, trim: true },
  },
  generatedBy: {
    type: String,
    required: true,
  },
  date: {
    type: Date,
    default: Date.now,
  },
  isOPD: { type: Boolean },
  admission: { type: mongoose.Schema.Types.ObjectId, ref: "IPDAdmission" },
  admissionId: { type: String },
  templateFormat: { type: String, default: "standard" },
  isEdited: { type: Boolean, default: false },
  editReason: { type: String },
  editedAt: { type: Date },
  editedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

import multiTenancyPlugin from "../../middleware/tenantPlugin.js";
transactionReportSchema.plugin(multiTenancyPlugin);

const TransactionReport = mongoose.model<ITransactionReport>("TransactionReport", transactionReportSchema);
export default TransactionReport;
