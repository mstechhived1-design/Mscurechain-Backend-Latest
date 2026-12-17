import { Request, Response } from "express";
import MobileAppointment from "../Models/MobileAppointment.js";
import DoctorProfile from "../../Doctor/Models/DoctorProfile.js";
import Hospital from "../../Hospital/Models/Hospital.js";
import HospitalCounter from "../../Hospital/Models/HospitalCounter.js";
import PatientProfile from "../../Patient/Models/PatientProfile.js";
import Patient from "../../Patient/Models/Patient.js";
import Leave from "../../Leave/Models/Leave.js";
import MasterDoctorLeave from "../../MasterHelpdesk/Models/MasterDoctorLeave.js";
import crypto from "crypto";
import dotenv from "dotenv";
import mongoose from "mongoose";
import Razorpay from "razorpay";
import Transaction from "../../Admin/Models/Transaction.js";
import { generateTransactionId, generateReceiptNumber, generateMrn } from "../../utils/idGenerator.js";
import LabTest from "../../Lab/Models/LabTest.js";
import LabPackage from "../../Lab/Models/LabPackage.js";
import LabOrder from "../../Lab/Models/LabOrder.js";
import LabOrderStatusHistory from "../../Lab/Models/LabOrderStatusHistory.js";
import labService from "../../services/lab.service.js";
import redisService from "../../config/redis.js";
import { tenantLocalStorage } from "../../middleware/tenantPlugin.js";
import { videoEnabled } from "../../Video/videoController.js";
import { claimPayment } from "../../utils/paymentClaim.js";

dotenv.config();

// ─── Real Razorpay Instance (Live Keys from .env) ─────────────────────────────
const getRazorpayInstance = () => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    throw new Error(
      "Razorpay keys are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env"
    );
  }

  return new Razorpay({ key_id: keyId, key_secret: keySecret });
};

// ─── Payment mode & server-side pricing ───────────────────────────────────────
/**
 * Simulation mode = no Razorpay keys. Only then are simulated orders/payments accepted.
 * In production, missing keys disable payments instead of silently simulating them.
 */
const isSimulationMode = () => !process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET;
// Simulated payments only on a developer machine; anywhere else, missing keys switch payments off
const paymentsMisconfigured = () => isSimulationMode() && !["development", "test"].includes(String(process.env.NODE_ENV || ""));

/** Promo codes are checked here, never in the app. MOBILE_PROMO_CODES="SAVE15:15,OTHER:10" (percent). Empty string = no promos. */
const getPromoTable = (): Record<string, number> => {
  const raw = process.env.MOBILE_PROMO_CODES ?? "SAVE15:15";
  const table: Record<string, number> = {};
  raw.split(",").map((x) => x.trim()).filter(Boolean).forEach((pair) => {
    const [code, pct] = pair.split(":");
    const n = Number(pct);
    if (code && Number.isFinite(n) && n > 0 && n < 100) table[code.trim().toUpperCase()] = n;
  });
  return table;
};

class QuoteError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Price comes from the doctor's record (+ optional server-validated promo). The client never sets the amount. */
const computeQuote = async (doctorId: any, promoCode?: any, hospitalId?: any) => {
  if (!doctorId || !mongoose.Types.ObjectId.isValid(String(doctorId))) {
    throw new QuoteError(400, "INVALID_DOCTOR", "A valid doctor is required.");
  }
  const doctor: any = await (DoctorProfile.findById(doctorId).select("consultationFee hospital user") as any).unscoped();
  if (!doctor) throw new QuoteError(404, "DOCTOR_NOT_FOUND", "Doctor not found.");
  if (hospitalId !== undefined && String(doctor.hospital || "") !== String(hospitalId || "")) {
    throw new QuoteError(400, "WRONG_HOSPITAL", "This doctor doesn’t practise at the chosen hospital.");
  }
  const fee = Number(doctor.consultationFee);
  if (!Number.isFinite(fee) || fee <= 0) {
    throw new QuoteError(400, "FEE_NOT_SET", "This doctor's consultation fee isn't set yet. Please contact the hospital to book.");
  }
  let discount = 0;
  let promo = "";
  if (promoCode && String(promoCode).trim()) {
    const code = String(promoCode).trim().toUpperCase();
    const pct = getPromoTable()[code];
    if (!pct) throw new QuoteError(400, "INVALID_PROMO", "This promo code doesn't exist or has expired.");
    discount = Math.round((fee * pct) / 100);
    promo = code;
  }
  const total = Math.max(1, fee - discount);
  return { fee, discount, total, promo, promoPercent: promo ? getPromoTable()[promo] : 0 };
};

// Simulation-only order store (dev without Razorpay keys). Live orders keep their context in Razorpay order notes.
export type OrderCtx = { kind?: "consult" | "lab" | "scan" | "pharmacy"; refId?: string; userId: string; doctorId: string; hospitalId: string; fee: number; discount: number; promo: string; amountPaise: number; name: string; contact: string; email: string; description: string };
const simOrders = new Map<string, OrderCtx & { at: number }>();
const SIM_TTL_MS = 2 * 60 * 60 * 1000;

/** Order context from the server's own records — never from the client. */
const getOrderContext = async (orderId: string): Promise<OrderCtx | null> => {
  if (!orderId) return null;
  if (orderId.startsWith("order_sim_")) {
    if (!isSimulationMode()) return null; // simulated orders are invalid when live keys exist
    const c = simOrders.get(orderId);
    if (!c || Date.now() - c.at > SIM_TTL_MS) return null;
    return c;
  }
  if (isSimulationMode()) return null;
  try {
    const order: any = await getRazorpayInstance().orders.fetch(orderId);
    const n = order?.notes || {};
    return {
      kind: n.kind === "lab" ? "lab" : n.kind === "scan" ? "scan" : n.kind === "pharmacy" ? "pharmacy" : "consult",
      refId: String(n.refId || ""),
      userId: String(n.userId || ""),
      doctorId: String(n.doctorId || ""),
      hospitalId: String(n.hospitalId || ""),
      fee: Number(n.fee || 0),
      discount: Number(n.discount || 0),
      promo: String(n.promo || ""),
      amountPaise: Number(order.amount),
      name: String(n.name || ""),
      contact: String(n.contact || ""),
      email: String(n.email || ""),
      description: String(n.description || "Consultation fee"),
    };
  } catch (e) {
    console.error("[Mobile Razorpay] Could not fetch order", orderId, (e as any)?.message);
    return null;
  }
};

const verifySignature = (orderId: string, paymentId: string, signature: string) => {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keySecret || !orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ─── POST /api/mobile/quote ───────────────────────────────────────────────────
/** Server-side price preview (fee, promo discount, total) for the payment screen. */
export const getMobileQuote = async (req: Request, res: Response) => {
  try {
    const q = await computeQuote(req.body?.doctorId, req.body?.promoCode);
    res.status(200).json(q);
  } catch (error: any) {
    if (error instanceof QuoteError) return res.status(error.status).json({ code: error.code, message: error.message });
    console.error("[Mobile Razorpay] quote error:", error);
    res.status(500).json({ message: "Could not calculate the price." });
  }
};

// ─── POST /api/mobile/create-order ────────────────────────────────────────────
/**
 * Creates a Razorpay order for an appointment booking.
 * Body: { doctorId, hospitalId, promoCode? } — the amount is calculated here, any client "amount" is ignored.
 */
export const createMobileOrder = async (req: Request, res: Response) => {
  try {
    if (paymentsMisconfigured()) {
      return res.status(503).json({ message: "Online payments are not available right now." });
    }
    const userId = String((req as any).user?._id || "");
    if (!userId) return res.status(401).json({ message: "Authentication expired. Please log in again." });

    const { doctorId, hospitalId, promoCode } = req.body || {};
    if (!hospitalId || !mongoose.Types.ObjectId.isValid(String(hospitalId))) {
      return res.status(400).json({ message: "A valid hospital is required." });
    }
    const quote = await computeQuote(doctorId, promoCode, hospitalId);

    // Prefill for the checkout page, from our own records (not from the client / URL)
    const user: any = await (Patient.findById(userId).select("name mobile email") as any).unscoped().lean();
    const doctor: any = await (DoctorProfile.findById(doctorId).populate("user", "name") as any).unscoped().lean();
    const ctx: OrderCtx = {
      userId,
      doctorId: String(doctorId),
      hospitalId: String(hospitalId),
      fee: quote.fee,
      discount: quote.discount,
      promo: quote.promo,
      amountPaise: Math.round(quote.total * 100),
      name: String(user?.name || "").slice(0, 120),
      contact: String(user?.mobile || "").slice(0, 20),
      email: String(user?.email || "").slice(0, 120),
      description: `Consultation${doctor?.user?.name ? ` with Dr. ${String(doctor.user.name).replace(/^Dr\.?\s*/i, "")}` : ""}`.slice(0, 120),
    };
    const currency = "INR";
    const receipt = `rcpt_mob_${Date.now()}`;
    let orderId: string;

    if (!isSimulationMode()) {
      const order: any = await getRazorpayInstance().orders.create({
        amount: ctx.amountPaise,
        currency,
        receipt,
        notes: {
          userId: ctx.userId,
          doctorId: ctx.doctorId,
          hospitalId: ctx.hospitalId,
          fee: String(ctx.fee),
          discount: String(ctx.discount),
          promo: ctx.promo,
          name: ctx.name,
          contact: ctx.contact,
          email: ctx.email,
          description: ctx.description,
        },
      });
      orderId = order.id;
      console.log(`[Mobile Razorpay] Live order ${orderId} for ₹${quote.total}`);
    } else {
      orderId = `order_sim_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      simOrders.set(orderId, { ...ctx, at: Date.now() });
      console.log(`[Mobile Razorpay] Simulation order ${orderId} for ₹${quote.total} (no Razorpay keys)`);
    }

    res.status(200).json({ orderId, amount: ctx.amountPaise, currency, receipt, quote });
  } catch (error: any) {
    if (error instanceof QuoteError) return res.status(error.status).json({ code: error.code, message: error.message });
    console.error("[Mobile Razorpay] createMobileOrder error:", error);
    res.status(500).json({ message: "Failed to create payment order." });
  }
};

// ─── POST /api/mobile/verify-payment ──────────────────────────────────────────
/**
 * Verifies the Razorpay payment signature. Simulated payments are accepted only in simulation mode.
 */
export const verifyMobilePayment = async (req: Request, res: Response) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: "Missing payment verification details." });
    }
    const ctx = await getOrderContext(String(razorpay_order_id));
    if (!ctx || ctx.userId !== String((req as any).user?._id)) {
      return res.status(400).json({ status: "error", message: "Unknown payment order." });
    }
    if (isSimulationMode()) {
      if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
      console.log(`[Mobile Razorpay] Simulation payment accepted: ${razorpay_payment_id}`);
      return res.status(200).json({ status: "ok", simulated: true });
    }
    if (!verifySignature(String(razorpay_order_id), String(razorpay_payment_id), String(razorpay_signature))) {
      console.error("[Mobile Razorpay] Signature mismatch for order:", razorpay_order_id);
      return res.status(400).json({ status: "error", message: "Payment verification failed. Invalid signature." });
    }
    res.status(200).json({ status: "ok" });
  } catch (error: any) {
    console.error("[Mobile Razorpay] verifyMobilePayment error:", error);
    res.status(500).json({ message: "Payment verification failed." });
  }
};

// ─── GET /api/mobile/checkout ──────────────────────────────────────────────────
/**
 * Renders a self-contained HTML page with Razorpay checkout.
 * The mobile app opens this in a WebView. On success/cancel, the page
 * redirects to the deep-link scheme: mscurechain-patient://payment-result?...
 */
export const renderMobileCheckoutPage = async (req: Request, res: Response) => {
  try {
    const orderId = String(req.query.orderId || "");
    const themeColor = /^#[0-9a-fA-F]{6}$/.test(String(req.query.themeColor || "")) ? String(req.query.themeColor) : "#2563EB";
    const ctx = /^order_[A-Za-z0-9_]+$/.test(orderId) ? await getOrderContext(orderId) : null;
    if (!ctx) {
      return res.status(400).send("<h2>This payment link is invalid or has expired. Please go back and try again.</h2>");
    }
    const amount = ctx.amountPaise;
    const razorpayKey = process.env.RAZORPAY_KEY_ID || "rzp_test_simulated_dev";
    const successDeepLink = `mscurechain-patient://payment-result`;
    const cancelDeepLink = `mscurechain-patient://payment-result`;
    const isSimulated = isSimulationMode();

    // Escape everything that goes into HTML; JSON-encode everything that goes into JS
    const esc = (v: any) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as any)[c]);
    const js = (v: any) => JSON.stringify(v ?? "").replace(/</g, "\\u003c");
    const displayName = ctx.name;
    const name = ctx.name, email = ctx.email, contact = ctx.contact, description = ctx.description;
    const rupees = Math.round(Number(amount) / 100).toLocaleString("en-IN");

    console.log(`[Mobile Razorpay] Rendering checkout for order ${orderId}, ₹${rupees}, simulated: ${isSimulated}`);

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
  <title>Secure Payment</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: linear-gradient(135deg, #0F172A 0%, #1E293B 100%);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .card {
      background: #fff;
      border-radius: 20px;
      padding: 30px 22px;
      text-align: center;
      max-width: 360px;
      width: 100%;
      box-shadow: 0 20px 60px rgba(0,0,0,0.4);
    }
    .logo { font-size: 36px; margin-bottom: 8px; }
    h1 { color: #0F172A; font-size: 20px; font-weight: 800; margin-bottom: 4px; }
    p { color: #64748B; font-size: 13px; margin-bottom: 18px; line-height: 1.5; }
    .badge-test {
      display: inline-block;
      background: #FEF3C7;
      color: #B45309;
      font-size: 10px;
      font-weight: 800;
      padding: 3px 8px;
      border-radius: 20px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 8px;
    }
    .amount {
      background: #EFF6FF;
      border-radius: 12px;
      padding: 14px;
      margin-bottom: 18px;
    }
    .amount-label { color: #64748B; font-size: 11px; font-weight: 600; letter-spacing: 1px; text-transform: uppercase; }
    .amount-value { color: #0284C7; font-size: 30px; font-weight: 900; margin-top: 4px; }
    .patient-box {
      font-size: 12px;
      color: #334155;
      background: #F8FAFC;
      border: 1px solid #E2E8F0;
      border-radius: 10px;
      padding: 10px;
      margin-bottom: 18px;
      text-align: left;
    }
    .btn-pay {
      background: #0D9488;
      color: #ffffff;
      border: none;
      border-radius: 12px;
      padding: 14px;
      font-size: 15px;
      font-weight: 800;
      width: 100%;
      cursor: pointer;
      box-shadow: 0 4px 12px rgba(13, 148, 136, 0.3);
    }
    .btn-pay:hover { background: #0F766E; }
    .btn-cancel {
      background: transparent;
      border: none;
      color: #94A3B8;
      font-size: 12px;
      font-weight: 600;
      margin-top: 12px;
      cursor: pointer;
    }
    .spinner {
      width: 44px; height: 44px;
      border: 4px solid #E2E8F0;
      border-top: 4px solid #0D9488;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      margin: 0 auto 16px;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .loading-text { color: #64748B; font-size: 14px; font-weight: 600; }
    .status-icon { font-size: 52px; margin-bottom: 12px; }
    .status-title { font-size: 20px; font-weight: 800; margin-bottom: 6px; }
    .status-sub { color: #64748B; font-size: 13px; }
    #result-view { display: none; }
    #loading-view { display: none; }
  </style>
</head>
<body>
<div class="card">
  <div id="initial-view">
    <div class="logo">🏥</div>
    ${isSimulated ? '<span class="badge-test">Sandbox Test Simulation</span>' : ''}
    <h1>MSCureChain Pay</h1>
    <p>${isSimulated ? 'Testing mode: Complete without live cards' : 'Secure payment powered by Razorpay'}</p>
    <div class="amount">
      <div class="amount-label">Amount to Pay</div>
      <div class="amount-value">₹${rupees}</div>
    </div>

    <div class="patient-box">
      <div><strong>Patient:</strong> ${esc(displayName || 'Patient')}</div>
      <div><strong>Order:</strong> ${esc(orderId)}</div>
    </div>

    ${isSimulated ? `
      <button type="button" id="btn-complete-pay" class="btn-pay" onclick="simulateSuccess()">
        ⚡ Complete Test Payment (₹${rupees})
      </button>
      <button type="button" id="btn-cancel-pay" class="btn-cancel" onclick="cancelPayment()">Cancel Booking</button>
    ` : `
      <div id="loading-spinner">
        <div class="spinner"></div>
        <p style="color:#64748B;font-size:12px;">Opening Razorpay gateway...</p>
      </div>
    `}
  </div>

  <div id="loading-view">
    <div class="spinner"></div>
    <div class="loading-text">Processing appointment...</div>
  </div>

  <div id="result-view">
    <div class="status-icon" id="result-icon"></div>
    <div class="status-title" id="result-title"></div>
    <div class="status-sub" id="result-sub"></div>
  </div>
</div>

${!isSimulated ? '<script src="https://checkout.razorpay.com/v1/checkout.js"></script>' : ''}

<script>
  // Web app: checkout runs in a popup window. Bridge the app messages to the window that opened it, then close.
  (function () {
    if (window.ReactNativeWebView || !window.opener) return;
    window.ReactNativeWebView = {
      postMessage: function (str) {
        try { window.opener.postMessage({ source: 'msc-checkout', data: str }, '*'); } catch (e) {}
        setTimeout(function () { try { window.close(); } catch (e) {} }, 400);
      }
    };
  })();

  function cancelPayment() {
    try {
      if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'PAYMENT_CANCELLED' }));
      }
    } catch (e) {}
    window.location.href = "${cancelDeepLink}?status=cancelled";
  }

  function simulateSuccess() {
    var initView = document.getElementById('initial-view');
    var loadView = document.getElementById('loading-view');
    if (initView) initView.style.display = 'none';
    if (loadView) loadView.style.display = 'block';

    var simPaymentId = "pay_sim_" + Date.now();
    var payload = {
      type: 'PAYMENT_SUCCESS',
      razorpay_payment_id: simPaymentId,
      razorpay_order_id: ${js(orderId)},
      razorpay_signature: "sim"
    };

    var payloadStr = JSON.stringify(payload);

    // Try posting message immediately and with slight delay
    function sendMsg() {
      try {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(payloadStr);
          return true;
        }
      } catch (err) {}
      return false;
    }

    sendMsg();
    setTimeout(sendMsg, 300);

    // Fallback deep-link navigation if WebView captures URLs
    setTimeout(function() {
      window.location.href = "${successDeepLink}?status=success&payment_id=" + encodeURIComponent(simPaymentId) + "&order_id=" + encodeURIComponent(${js(orderId)}) + "&signature=sim";
    }, 600);
  }

  function showResult(success, title, sub) {
    document.getElementById('loading-view').style.display = 'none';
    document.getElementById('initial-view').style.display = 'none';
    document.getElementById('result-view').style.display = 'block';
    
    var icon = document.getElementById('result-icon');
    icon.innerHTML = success ? '✅' : '❌';
    icon.style.color = success ? '#22C55E' : '#EF4444';
    
    document.getElementById('result-title').innerText = title;
    document.getElementById('result-sub').innerText = sub;
  }

  var initAttempts = 0;
  function initializeRazorpay() {
    console.log("Initializing Razorpay... Attempt " + (++initAttempts));
    
    if (typeof Razorpay === 'undefined') {
      if (initAttempts < 10) {
        setTimeout(initializeRazorpay, 1000);
      } else {
        console.error("Razorpay script failed to load after 10 attempts");
      }
      return;
    }

    try {
      var options = {
        key: ${js(razorpayKey)},
        amount: ${Number(amount)},
        currency: "INR",
        name: "MSCureChain",
        description: ${js(description || "Booking Payment")},
        order_id: ${js(orderId)},
        prefill: { name: ${js(name)}, email: ${js(email)}, contact: ${js(contact)} },
        theme: { color: ${js(themeColor)} },
        modal: {
          ondismiss: function() {
            if (window.ReactNativeWebView) {
              window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'PAYMENT_CANCELLED' }));
            }
          }
        },
        handler: function(res) {
          document.getElementById('initial-view').style.display = 'none';
          document.getElementById('loading-view').style.display = 'block';
          if (window.ReactNativeWebView) {
            window.ReactNativeWebView.postMessage(JSON.stringify({
              type: 'PAYMENT_SUCCESS',
              razorpay_payment_id: res.razorpay_payment_id,
              razorpay_order_id: res.razorpay_order_id,
              razorpay_signature: res.razorpay_signature
            }));
          }
        }
      };

      console.log("Calling rzp.open()...");
      var rzp = new Razorpay(options);
      rzp.on('payment.failed', function(res) {
        if (window.ReactNativeWebView) {
          window.ReactNativeWebView.postMessage(JSON.stringify({
            type: 'PAYMENT_FAILED',
            error: res.error.description
          }));
        }
      });
      rzp.open();
    } catch (e) {
      console.warn("Razorpay failed to open:", e);
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'PAYMENT_FAILED', error: 'Could not open the payment gateway. Please try again.' }));
      }
    }
  }

  window.onerror = function(message, source, lineno, colno, error) {
    if ("${isSimulated}" === "true") return true;
    console.error("Global Error: " + message + " at " + lineno + ":" + colno);
    return false;
  };

  document.addEventListener('DOMContentLoaded', function() {
    console.log("DOM Content Loaded. Mode: ${isSimulated ? 'Simulation' : 'Live Razorpay'}");
    
    var payBtn = document.getElementById('btn-complete-pay');
    if (payBtn) {
      payBtn.addEventListener('click', function(e) {
        e.preventDefault();
        simulateSuccess();
      });
      payBtn.addEventListener('touchend', function(e) {
        e.preventDefault();
        simulateSuccess();
      });
    }

    var cancelBtn = document.getElementById('btn-cancel-pay');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function(e) {
        e.preventDefault();
        cancelPayment();
      });
      cancelBtn.addEventListener('touchend', function(e) {
        e.preventDefault();
        cancelPayment();
      });
    }

    if ("${isSimulated}" !== "true") {
      setTimeout(initializeRazorpay, 500);
    }
  });
</script>
</body>
</html>
    `;

    res.setHeader("Content-Type", "text/html");
    res.send(html);
  } catch (error: any) {
    console.error("[Mobile Razorpay] renderMobileCheckoutPage error:", error);
    res.status(500).send("<h2>Server error while loading payment page.</h2>");
  }
};

// ─── GET /api/mobile/availability ─────────────────────────────────────────────

/**
 * GET /api/mobile/availability
 * Fetch 5-min granular slots for a doctor.
 */
export const getOnlineAvailability = async (req: Request, res: Response) => {
  try {
    const { doctorId, hospitalId, date } = req.query;
    if (!doctorId || !hospitalId || !date) {
      return res.status(400).json({ message: "Missing required parameters" });
    }

    // .unscoped() bypasses the multi-tenancy guard — mobile patients are cross-tenant
    const doctor: any = await (DoctorProfile.findById(doctorId) as any).unscoped();
    if (!doctor) return res.status(404).json({ message: "Doctor not found" });


    // Check Leave (Both legacy and MasterHelpdesk models)
    const searchDate = new Date(date as string);
    const dayStart = new Date(searchDate.setHours(0, 0, 0, 0));
    const dayEnd = new Date(searchDate.setHours(23, 59, 59, 999));

    const doctorUserId = doctor.user;

    const [oldLeave, masterLeave] = await Promise.all([
      (Leave.findOne({
        requester: doctorUserId,
        startDate: { $lte: dayEnd },
        endDate: { $gte: dayStart },
        status: "approved",
      }) as any).unscoped(),
      MasterDoctorLeave.findOne({
        doctor: doctorUserId,
        startDate: { $lte: dayEnd },
        endDate: { $gte: dayStart },
        status: "approved",
      })
    ]);

    if (oldLeave || masterLeave) {
      return res.json({ slots: [], isLeave: true, message: "Doctor is on leave" });
    }

    // Generate Hourly Blocks & Check Bookings
    const blocks: Array<{
      timeSlot: string;
      totalCapacity: number;
      availableCount: number;
      isFull: boolean;
      subSlots: Array<{ startTime: string; endTime: string; isBooked: boolean }>;
    }> = [];
    // One query for the whole day (was one query per 5-minute slot = 96 round trips → very slow).
    // MobileAppointment has no tenant plugin — no .unscoped() needed
    const bookedRows: any[] = await MobileAppointment.find({
      doctor: doctorId,
      hospital: hospitalId,
      date: new Date(date as string),
      status: { $nin: ["Cancelled"] },
    }).select("startTime").lean();
    const bookedTimes = new Set(bookedRows.map((r) => r.startTime));

    // Standard hours 9 AM - 5 PM for now, can be dynamic based on doctor.availability
    for (let h = 9; h < 17; h++) {
      const startH = h > 12 ? h - 12 : h;
      const ampm = h >= 12 ? "PM" : "AM";
      const endH = (h + 1) > 12 ? (h + 1) - 12 : (h + 1);
      const endAmpm = (h + 1) >= 12 ? "PM" : "AM";
      const blockLabel = `${startH}:00 ${ampm} - ${endH}:00 ${endAmpm}`;

      // Generate 12 sub-slots (5 mins each)
      const subSlots: Array<{ startTime: string; endTime: string; isBooked: boolean }> = [];
      for (let m = 0; m < 60; m += 5) {
        const mm = m.toString().padStart(2, "0");
        const nextM = (m + 5);
        const nextMM = nextM === 60 ? "00" : nextM.toString().padStart(2, "0");
        const nextH = nextM === 60 ? (h + 1 > 12 ? h + 1 - 12 : h + 1) : startH;
        const nextAmpm = nextM === 60 ? (h + 1 >= 12 ? "PM" : "AM") : ampm;

        const subStartTime = `${startH}:${mm} ${ampm}`;
        const subEndTime = `${nextH}:${nextMM} ${nextAmpm}`;

        const isBooked = bookedTimes.has(subStartTime);

        subSlots.push({
          startTime: subStartTime,
          endTime: subEndTime,
          isBooked: !!isBooked
        });
      }

      blocks.push({
        timeSlot: blockLabel,
        totalCapacity: 12,
        availableCount: subSlots.filter(s => !s.isBooked).length,
        isFull: subSlots.every(s => s.isBooked),
        subSlots
      });
    }

    res.json({ slots: blocks });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ─── POST /api/mobile/book ─────────────────────────────────────────────────────

/**
 * POST /api/mobile/book
 * Creates a MobileAppointment after payment is verified.
 */
export const bookOnlineAppointment = async (req: Request, res: Response) => {
  try {
    const {
      doctorId, hospitalId, date, startTime, endTime, hourlyBlock,
      appointmentType, mode, symptoms, notes, vitals,
      paymentMethod,
      razorpayOrderId, razorpayPaymentId, razorpaySignature
    } = req.body;

    if (!doctorId || !hospitalId || !date || !startTime || !endTime || !hourlyBlock) {
      return res.status(400).json({ message: "Missing required fields" });
    }

    if (!(req as any).user?._id) {
      return res.status(401).json({ message: "Authentication expired. Please log in again." });
    }
    
    // .unscoped() bypasses the multi-tenancy guard — mobile patients are cross-tenant
    const doctor: any = await (DoctorProfile.findById(doctorId) as any).unscoped();
    if (!doctor) return res.status(404).json({ message: "Doctor not found" });

    // 🔐 Payment check FIRST (before any patient record is created) against OUR order record (amount, user, doctor) — never trust client values
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return res.status(400).json({ message: "Payment details are required to complete booking." });
    }
    if (paymentsMisconfigured()) {
      return res.status(503).json({ message: "Online payments are not available right now." });
    }
    const orderCtx = await getOrderContext(String(razorpayOrderId));
    if (
      !orderCtx ||
      orderCtx.userId !== String((req as any).user?._id) ||
      (orderCtx.kind && orderCtx.kind !== "consult") ||
      orderCtx.doctorId !== String(doctorId) ||
      orderCtx.hospitalId !== String(hospitalId)
    ) {
      return res.status(400).json({ message: "Payment does not match this booking." });
    }
    if (!isSimulationMode() && !verifySignature(String(razorpayOrderId), String(razorpayPaymentId), String(razorpaySignature))) {
      console.error("[Mobile Book] Signature mismatch — rejecting booking.");
      return res.status(400).json({ message: "Payment verification failed. Cannot create appointment." });
    }
    // One payment = one booking
    const alreadyUsed = await MobileAppointment.findOne({
      $or: [{ razorpayPaymentId: String(razorpayPaymentId) }, { razorpayOrderId: String(razorpayOrderId) }],
    }).select("_id").lean();
    if (alreadyUsed) {
      return res.status(409).json({ message: "This payment has already been used for a booking." });
    }
    // Atomic: two requests with the same payment at the same moment → only one continues
    if (!(await claimPayment(res, String(razorpayOrderId), { kind: "consult", paymentId: String(razorpayPaymentId), userId: String((req as any).user?._id || "") }))) {
      return res.status(409).json({ message: "This payment has already been used for a booking." });
    }


    console.log(`[Mobile Book] Booking attempt for User: ${(req as any).user?._id}`);
    
    let patient: any = await (PatientProfile.findOne({ 
      user: (req as any).user?._id,
      hospital: hospitalId 
    }) as any).unscoped();
    
    if (!patient) {
      // Check if user has any existing profile to grab details from
      const anyProfile = await (PatientProfile.findOne({ user: (req as any).user?._id }) as any).unscoped();
      const userDoc = await (Patient.findById((req as any).user?._id) as any).unscoped();
      
      try {
        console.log(`[Mobile Book] PatientProfile missing for hospital ${hospitalId}. Attempting auto-creation...`);
        const sequentialMrn = await generateMrn(hospitalId);
        patient = await (PatientProfile as any).create({
          user: (req as any).user?._id,
          hospital: hospitalId, 
          mrn: sequentialMrn,
          gender: userDoc?.gender ? (userDoc.gender.toLowerCase() === 'male' || userDoc.gender.toLowerCase() === 'female' ? userDoc.gender.toLowerCase() : 'other') : (anyProfile?.gender || undefined),
          dob: userDoc?.dateOfBirth || (userDoc?.dob ? new Date(userDoc.dob) : anyProfile?.dob),
          age: userDoc?.age || anyProfile?.age,
          address: userDoc?.address || anyProfile?.address,
          GuardianName: userDoc?.GuardianName || userDoc?.fatherName || anyProfile?.GuardianName,
          honorific: userDoc?.honorific || anyProfile?.honorific,
        });
        console.log(`[Mobile Book] Successfully created auto-profile ID: ${patient._id}`);
      } catch (profileErr: any) {
        console.error(`[Mobile Book] CRITICAL: Failed to auto-create PatientProfile: ${profileErr.message}`);
        // If profile creation failed, fallback to any existing profile so booking is never blocked
        if (anyProfile) {
          patient = anyProfile;
        } else {
          return res.status(500).json({ 
            message: "Could not initialize patient profile.",
            error: profileErr.message 
          });
        }
      }
    } else {
       console.log(`[Mobile Book] Found existing profile ID: ${patient._id}`);
    }

    // 🔐 LEAVE CHECK: Ensure doctor hasn't gone on leave since availability check
    const bookingDate = new Date(date as string);
    const dayStart = new Date(bookingDate.setHours(0, 0, 0, 0));
    const dayEnd = new Date(bookingDate.setHours(23, 59, 59, 999));

    const doctorUserId = doctor.user;
    const [onOldLeave, onMasterLeave] = await Promise.all([
      (Leave.findOne({
        requester: doctorUserId,
        startDate: { $lte: dayEnd },
        endDate: { $gte: dayStart },
        status: "approved",
      }) as any).unscoped(),
      MasterDoctorLeave.findOne({
        doctor: doctorUserId,
        startDate: { $lte: dayEnd },
        endDate: { $gte: dayStart },
        status: "approved",
      })
    ]);

    if (onOldLeave || onMasterLeave) {
      return res.status(400).json({ message: "Doctor is on leave for the selected date." });
    }

    // Concurrency Check — prevent double booking
    // MobileAppointment has no tenant plugin — query directly, no .unscoped() needed
    const existing = await MobileAppointment.findOne({
      doctor: new mongoose.Types.ObjectId(doctorId as string),
      hospital: new mongoose.Types.ObjectId(hospitalId as string),
      date: new Date(date as string),
      startTime,
      status: { $nin: ["Cancelled"] }
    }).lean();

    if (existing) {
      return res.status(409).json({ message: "This exact time slot was just booked by another patient." });
    }

    const hospitalDoc = await Hospital.findById(hospitalId).select("name");
    const hospitalName = hospitalDoc?.name || "HOSPITAL";
    const transactionId = await generateTransactionId(new mongoose.Types.ObjectId(hospitalId as string), hospitalName, "APT");

    // Amount actually charged, from the server-side order
    const feePaid = Math.round(orderCtx.amountPaise) / 100;

    const targetDateString = typeof date === "string"
      ? date.split("T")[0]
      : new Date(date as string).toISOString().split("T")[0];
    const counterKey = `DOCTOR_QUEUE_${doctorId}_${targetDateString}`;

    let generatedTokenNumber = "01";
    try {
      const counter = await HospitalCounter.findOneAndUpdate(
        { hospital: hospitalId, type: counterKey },
        { $inc: { sequence: 1 } },
        { upsert: true, new: true }
      );
      if (counter && counter.sequence) {
        generatedTokenNumber = String(counter.sequence).padStart(2, "0");
      }
    } catch (cErr) {
      console.warn("[Mobile Book] Counter increment error, falling back to 01:", cErr);
    }

    const newAppointment = await MobileAppointment.create({
      appointmentId: transactionId,
      token_number: generatedTokenNumber,
      patient: patient?._id,
      doctor: doctorId,
      hospital: hospitalId,
      date: new Date(date as string),
      startTime,
      endTime,
      hourlyBlock,
      appointmentType: appointmentType || "Consultation",
      mode: mode === "online" && videoEnabled() && /follow/i.test(String(appointmentType || "")) ? "online" : "offline",
      symptoms: Array.isArray(symptoms) ? symptoms : [symptoms],
      notes,
      vitals,
      consultationFee: feePaid,
      paymentStatus: "Paid",
      paymentMethod: paymentMethod || "upi",
      razorpayOrderId,
      razorpayPaymentId,
      status: "Booked",
      mrn: patient?.mrn || await generateMrn(hospitalId),
      tenantId: hospitalId
    });


    console.log(`[Mobile Book] Appointment created: ${newAppointment.appointmentId} with token #${generatedTokenNumber}`);

    // Emit real-time queue update to TV display and patient socket
    try {
      const { emitQueueUpdate } = await import("../../config/tvSocketHandler.js");
      const { getIO } = await import("../../config/socket.js");
      const io = (req as any).io || getIO();
      if (io) {
        await emitQueueUpdate(io, doctorId as any, hospitalId as any);
      }
    } catch (wsErr) {
      console.warn("[Mobile Book] Queue update emit failed:", wsErr);
    }

    // --- CREATE TRANSACTION RECORD ---
    try {
      const hospitalDoc = await Hospital.findById(hospitalId).select("name");
      const hospitalName = hospitalDoc?.name || "Hospital";

      const transId = transactionId;
      const rcptNo = transId;
      const resolvedMode = (paymentMethod || "upi").toLowerCase();

      await Transaction.create({
        user: (req as any).user._id,
        userModel: "Patient",
        hospital: hospitalId,
        amount: feePaid,
        type: "appointment_booking",
        status: "completed",
        referenceId: newAppointment._id,
        transactionId: transId,
        receiptNumber: rcptNo,
        date: new Date(),
        paymentMode: resolvedMode,
        paymentDetails: {
          [resolvedMode]: feePaid
        }
      });
      console.log(`[Mobile Book] Transaction created for ${newAppointment.appointmentId}`);
    } catch (tErr) {
      console.error("[Mobile Book] Transaction Log Failed:", tErr);
      // Don't fail the whole booking if transaction log fails, but log it
    }

    res.status(201).json({
      message: "Appointment booked successfully",
      appointment: newAppointment
    });
  } catch (error: any) {
    console.error("[Mobile Book] Error:", error);
    res.status(500).json({ message: error.message });
  }
};

// ─── GET /api/mobile/my-appointments ──────────────────────────────────────────

/**
 * GET /api/mobile/my-appointments
 */
export const getMyMobileAppointments = async (req: Request, res: Response) => {
  try {
    const patient = await (PatientProfile.findOne({ user: (req as any).user?._id }) as any).unscoped();
    if (!patient) return res.status(404).json({ message: "Patient profile not found" });

    // MobileAppointment HAS the tenant plugin — MUST use .unscoped() to see bookings from all hospitals
    const appointments = await (MobileAppointment.find({ patient: patient._id }) as any)
      .unscoped()
      .populate({
        path: "doctor",
        model: "DoctorProfile",
        options: { unscoped: true },
        populate: {
          path: "user",
          model: "User",
          select: "name email mobile",
        },
      })
      .populate("hospital", "name address logo city")
      .sort({ date: -1, startTime: -1 });

    res.json(appointments);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};


// ═══════════════════════════════════════════════════════════════════════════════
// LAB TEST SELF-BOOKING (patient app)
//  - Only tests/packages with a confirmed price (not priceReviewRequired, price > 0) can be booked.
//  - Price is calculated here; the cart lives server-side keyed by the payment order.
//  - After payment: a normal LabOrder ("prescribed", paid) lands in the hospital lab's existing queue.
// ═══════════════════════════════════════════════════════════════════════════════
const LAB_CART_PREFIX = "labcart:v1:";
const oid = (v: any) => new mongoose.Types.ObjectId(String(v));
const validId = (v: any) => mongoose.Types.ObjectId.isValid(String(v || ""));
const bookableTest = { isActive: { $ne: false }, priceReviewRequired: { $ne: true }, price: { $gt: 0 } };
/** Fasting if the lab marked it, or the test name itself says so (e.g. "Fasting Blood Sugar (FBS)"). */
const needsFasting = (t: any) => !!t?.fastingRequired || /\bfasting\b|\bFBS\b/i.test(String(t?.testName || t?.name || ""));

/** GET /api/mobile/lab/hospitals — hospitals that have bookable lab tests. */
export const labHospitals = async (_req: Request, res: Response) => {
  try {
    const ids: any[] = await (LabTest.distinct("hospital", { ...bookableTest, hospital: { $ne: null } }) as any).unscoped();
    const hospitals = await Hospital.find({ _id: { $in: ids } }).select("name address city logo").lean();
    res.json({ hospitals: hospitals.map((h: any) => ({ id: String(h._id), name: h.name, address: [h.address, h.city].filter(Boolean).join(", "), logo: h.logo || null })) });
  } catch (err) {
    console.error("[Lab booking] hospitals error:", err);
    res.status(500).json({ message: "Could not load labs." });
  }
};

/** GET /api/mobile/lab/catalog?hospitalId= — bookable tests and packages. */
export const labCatalog = async (req: Request, res: Response) => {
  try {
    const hospitalId = String(req.query.hospitalId || "");
    if (!validId(hospitalId)) return res.status(400).json({ message: "Choose a hospital." });
    const tests: any[] = await (LabTest.find({ hospital: oid(hospitalId), ...bookableTest })
      .select("testName name price sampleType fastingRequired turnaroundTime category")
      .sort({ testName: 1 }) as any).unscoped().lean();
    const pkgs: any[] = await (LabPackage.find({ hospital: oid(hospitalId), isActive: { $ne: false }, packagePrice: { $gt: 0 } })
      .select("name description packagePrice tests")
      .populate({ path: "tests", select: "testName name fastingRequired", options: { unscoped: true } }) as any).unscoped().lean();
    res.json({
      tests: tests.map((t) => ({
        id: String(t._id), name: t.testName || t.name, price: t.price, sampleType: t.sampleType || "", fasting: needsFasting(t),
        turnaround: t.turnaroundTime || "", category: t.category || "",
      })),
      packages: pkgs.map((p) => ({
        id: String(p._id), name: p.name, description: p.description || "", price: p.packagePrice,
        tests: (p.tests || []).map((t: any) => t?.testName || t?.name).filter(Boolean),
        fasting: (p.tests || []).some((t: any) => needsFasting(t)),
      })),
    });
  } catch (err) {
    console.error("[Lab booking] catalog error:", err);
    res.status(500).json({ message: "Could not load the test list." });
  }
};

class LabQuoteError extends Error { status = 400; }

/** Server-side price for a cart. Packages are charged at their package price. */
const quoteLabCart = async (hospitalId: string, testIds: any[] = [], packageIds: any[] = []) => {
  if (!validId(hospitalId)) throw new LabQuoteError("Choose a hospital.");
  const tIds = [...new Set((testIds || []).map(String))].filter(validId);
  const pIds = [...new Set((packageIds || []).map(String))].filter(validId);
  if (!tIds.length && !pIds.length) throw new LabQuoteError("Add at least one test.");
  if (tIds.length + pIds.length > 40) throw new LabQuoteError("Too many items in one booking.");
  const tests: any[] = await (LabTest.find({ _id: { $in: tIds.map(oid) }, hospital: oid(hospitalId), ...bookableTest }) as any).unscoped().lean();
  if (tests.length !== tIds.length) throw new LabQuoteError("Some tests are no longer available. Please refresh.");
  const pkgs: any[] = await (LabPackage.find({ _id: { $in: pIds.map(oid) }, hospital: oid(hospitalId), isActive: { $ne: false }, packagePrice: { $gt: 0 } })
    .populate({ path: "tests", options: { unscoped: true } }) as any).unscoped().lean();
  if (pkgs.length !== pIds.length) throw new LabQuoteError("Some packages are no longer available. Please refresh.");

  const lines: { kind: "test" | "package"; id: string; name: string; price: number }[] = [];
  const orderTests: { test: any; testName: string; status: string; cost: number }[] = [];
  let subtotal = 0, discount = 0;
  tests.forEach((t) => {
    lines.push({ kind: "test", id: String(t._id), name: t.testName || t.name, price: t.price });
    orderTests.push({ test: t._id, testName: t.testName || t.name, status: "pending", cost: t.price });
    subtotal += t.price;
  });
  const discountNames: string[] = [];
  pkgs.forEach((p) => {
    lines.push({ kind: "package", id: String(p._id), name: p.name, price: p.packagePrice });
    const members = (p.tests || []).filter(Boolean);
    const memberSum = members.reduce((a: number, t: any) => a + (Number(t.price) || 0), 0);
    members.forEach((t: any) => orderTests.push({ test: t._id, testName: t.testName || t.name, status: "pending", cost: Number(t.price) || 0 }));
    subtotal += memberSum || p.packagePrice;
    if (memberSum > p.packagePrice) {
      discount += memberSum - p.packagePrice;
      discountNames.push(`Package: ${p.name}`);
    }
  });
  const total = Math.max(1, Math.round(lines.reduce((a, l) => a + l.price, 0)));
  const fasting = tests.some((t) => needsFasting(t)) || pkgs.some((p) => (p.tests || []).some((t: any) => needsFasting(t)));
  return { hospitalId, lines, orderTests, subtotal: Math.round(subtotal), discount: Math.round(discount), discountName: discountNames.join(", "), total, fasting };
};

/** POST /api/mobile/lab/quote — { hospitalId, testIds[], packageIds[] } */
export const labQuote = async (req: Request, res: Response) => {
  try {
    const q = await quoteLabCart(req.body?.hospitalId, req.body?.testIds, req.body?.packageIds);
    res.json({ lines: q.lines, total: q.total, fasting: q.fasting });
  } catch (err: any) {
    if (err instanceof LabQuoteError) return res.status(400).json({ message: err.message });
    console.error("[Lab booking] quote error:", err);
    res.status(500).json({ message: "Could not calculate the price." });
  }
};

const visitDayOk = (iso: any) => {
  const d = new Date(String(iso || ""));
  if (isNaN(d.getTime())) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const max = new Date(today.getTime() + 14 * 86400000);
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  return day >= today && day <= max ? day : null;
};

/** POST /api/mobile/lab/create-order — { hospitalId, testIds[], packageIds[], visitDate } */
export const labCreateOrder = async (req: Request, res: Response) => {
  try {
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const userId = String((req as any).user?._id || "");
    const visit = visitDayOk(req.body?.visitDate);
    if (!visit) return res.status(400).json({ message: "Choose a visit day within the next 2 weeks." });
    const q = await quoteLabCart(req.body?.hospitalId, req.body?.testIds, req.body?.packageIds);
    const user: any = await (Patient.findById(userId).select("name mobile email") as any).unscoped().lean();
    const hosp: any = await Hospital.findById(q.hospitalId).select("name").lean();
    const ctx: OrderCtx = {
      kind: "lab", userId, doctorId: "", hospitalId: q.hospitalId, fee: q.total, discount: 0, promo: "",
      amountPaise: q.total * 100, name: String(user?.name || "").slice(0, 120), contact: String(user?.mobile || "").slice(0, 20),
      email: String(user?.email || "").slice(0, 120), description: `Lab tests${hosp?.name ? ` at ${hosp.name}` : ""}`.slice(0, 120),
    };
    let orderId: string;
    if (!isSimulationMode()) {
      const order: any = await getRazorpayInstance().orders.create({
        amount: ctx.amountPaise, currency: "INR", receipt: `rcpt_lab_${Date.now()}`,
        notes: { kind: "lab", userId, doctorId: "", hospitalId: q.hospitalId, fee: String(q.total), discount: "0", promo: "", name: ctx.name, contact: ctx.contact, email: ctx.email, description: ctx.description },
      });
      orderId = order.id;
    } else {
      orderId = `order_sim_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      simOrders.set(orderId, { ...ctx, at: Date.now() });
    }
    // Cart kept on the server, tied to this payment order
    await redisService.set(LAB_CART_PREFIX + orderId, { ...q, visitDate: visit.toISOString(), userId }, 3 * 3600);
    res.json({ orderId, amount: ctx.amountPaise, currency: "INR", quote: { lines: q.lines, total: q.total, fasting: q.fasting } });
  } catch (err: any) {
    if (err instanceof LabQuoteError) return res.status(400).json({ message: err.message });
    console.error("[Lab booking] create-order error:", err);
    res.status(500).json({ message: "Failed to create payment order." });
  }
};

/** POST /api/mobile/lab/book — { razorpayOrderId, razorpayPaymentId, razorpaySignature } → LabOrder in the hospital queue */
export const labBook = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id || "");
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body || {};
    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) return res.status(400).json({ message: "Payment details are required." });
    if (paymentsMisconfigured()) return res.status(503).json({ message: "Online payments are not available right now." });
    const ctx = await getOrderContext(String(razorpayOrderId));
    const cart: any = await redisService.get(LAB_CART_PREFIX + String(razorpayOrderId));
    if (!ctx || ctx.kind !== "lab" || ctx.userId !== userId || !cart || cart.userId !== userId) {
      return res.status(400).json({ message: "Payment does not match this booking." });
    }
    if (!isSimulationMode() && !verifySignature(String(razorpayOrderId), String(razorpayPaymentId), String(razorpaySignature))) {
      return res.status(400).json({ message: "Payment verification failed." });
    }
    const used = await (LabOrder.findOne({ $or: [{ razorpayPaymentId: String(razorpayPaymentId) }, { razorpayOrderId: String(razorpayOrderId) }] }).select("_id") as any).unscoped().lean();
    if (used) return res.status(409).json({ message: "This payment has already been used." });
    if (!(await claimPayment(res, String(razorpayOrderId), { kind: "lab", paymentId: String(razorpayPaymentId), userId }))) {
      return res.status(409).json({ message: "This payment has already been used." });
    }

    const hospitalId = String(cart.hospitalId);
    const paid = Math.round(ctx.amountPaise) / 100;
    const runInHospital = <T,>(fn: () => Promise<T>) =>
      tenantLocalStorage.run({ tenantId: oid(hospitalId), userId: oid(userId), role: "patient", isSuperAdmin: false }, fn);

    // Patient must be registered at this hospital (MRN) — same as front-desk lab orders
    await (Patient.updateOne({ _id: userId }, { $addToSet: { hospitals: oid(hospitalId) } }) as any).unscoped();
    let profile: any = await (PatientProfile.findOne({ user: userId, hospital: hospitalId }) as any).unscoped();
    if (!profile) {
      const mrn = await generateMrn(hospitalId);
      profile = await runInHospital(() => (PatientProfile as any).create({ user: userId, hospital: hospitalId, mrn }));
    }

    // Token for the lab counter (per hospital per day)
    const dayKey = new Date().toISOString().slice(0, 10);
    let token = "";
    try {
      const counter: any = await HospitalCounter.findOneAndUpdate(
        { hospital: hospitalId, type: `LAB_APP_${dayKey}` }, { $inc: { sequence: 1 } }, { upsert: true, new: true }
      );
      token = `L-${String(counter?.sequence || 1).padStart(2, "0")}`;
    } catch {}

    const order: any = await runInHospital(() =>
      LabOrder.create({
        patient: oid(userId), globalPatientId: oid(userId), hospital: oid(hospitalId), doctor: null,
        tokenNumber: token || undefined, tests: cart.orderTests, subtotal: cart.subtotal, discountAmount: cart.discount || 0,
        discountName: cart.discountName || undefined, totalAmount: paid, paymentStatus: "paid", status: "prescribed",
        detailedStatus: "Ordered", priority: "routine", source: "patient_app", preferredVisitDate: new Date(cart.visitDate),
        razorpayOrderId: String(razorpayOrderId), razorpayPaymentId: String(razorpayPaymentId),
      } as any)
    );
    const tx: any = await runInHospital(() =>
      Transaction.create({
        user: oid(userId), userModel: "Patient", hospital: oid(hospitalId), subtotal: cart.subtotal, discountAmount: cart.discount || 0,
        discountName: cart.discountName || undefined, amount: paid, type: "lab_test", status: "completed", paymentMode: "upi",
        referenceId: order._id, date: new Date(), paidAmount: paid, balance: 0, patientType: "lab",
      } as any)
    );
    await (LabOrder.updateOne({ _id: order._id }, { $set: { invoiceId: tx._id } }) as any).unscoped();
    try {
      await runInHospital(() => LabOrderStatusHistory.create({ labOrderId: order._id, hospital: oid(hospitalId), status: "Ordered", changedBy: oid(userId), remarks: "Booked and paid by patient in the MSCureChain app" } as any));
    } catch {}
    await redisService.del(LAB_CART_PREFIX + String(razorpayOrderId));
    try {
      await labService.clearDashboardCache(hospitalId);
      const io = (req as any).io;
      io?.to(`hospital_${hospitalId}`).emit("new_lab_order", { orderId: order._id });
      io?.to(`hospital_${hospitalId}_lab`).emit("new_lab_order", { orderId: order._id });
    } catch {}

    const hosp: any = await Hospital.findById(hospitalId).select("name address").lean();
    res.status(201).json({
      booking: {
        id: String(order._id), token, sampleId: order.sampleId || "", hospital: hosp?.name || "", address: hosp?.address || "",
        visitDate: cart.visitDate, total: paid, fasting: !!cart.fasting, items: cart.lines, mrn: profile?.mrn || "",
      },
    });
  } catch (err) {
    console.error("[Lab booking] book error:", err);
    res.status(500).json({ message: "Payment received but the booking could not be completed. Please contact the hospital." });
  }
};

// Shared with the scan booking module (same payment rules: server-priced, verified before anything is confirmed)
export { getRazorpayInstance, isSimulationMode, paymentsMisconfigured, getOrderContext, verifySignature, simOrders };
