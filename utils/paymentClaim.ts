/**
 * One payment = one booking, even when two requests arrive at the same moment.
 * claimPayment() inserts a document whose _id is the Razorpay order id; MongoDB's unique _id makes the
 * second insert fail, so only one request can go on to create the booking.
 * If the request that won then fails (any 4xx/5xx response), the claim is released so the patient can retry
 * with the same payment.
 */
import mongoose, { Schema } from "mongoose";
import type { Response } from "express";

const claimSchema = new Schema(
  {
    _id: { type: String, required: true }, // "rzp:<razorpayOrderId>"
    kind: { type: String, default: "" },
    paymentId: { type: String, default: "" },
    userId: { type: String, default: "" },
  },
  { timestamps: true, versionKey: false }
);
const PaymentClaim = (mongoose.models.PaymentClaim as any) || mongoose.model("PaymentClaim", claimSchema);

/** true = this request owns the payment; false = another request already used it. */
export const claimPayment = async (res: Response, orderId: string, info: { kind: string; paymentId: string; userId: string }) => {
  const _id = `rzp:${orderId}`;
  try {
    await PaymentClaim.collection.insertOne({ _id, ...info, createdAt: new Date() } as any);
  } catch (e: any) {
    if (e?.code === 11000) return false;
    throw e;
  }
  res.on("finish", () => {
    if (res.statusCode >= 400) PaymentClaim.collection.deleteOne({ _id } as any).catch(() => {});
  });
  return true;
};

export default PaymentClaim;
