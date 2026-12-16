import express from "express";
import { getHealthTrends } from "../../Patient/Controllers/healthTrendsController.js";
import { getCheckupStatus } from "../../Patient/Controllers/checkupController.js";
import { getCaregiverOverview } from "../../Patient/Controllers/caregiverController.js";
import { getDischargePlan } from "../../Patient/Controllers/dischargePlanController.js";
import { pharmacyStores, pharmacySearch, pharmacyMyPrescriptions, pharmacyPlaceOrder, pharmacyPay, pharmacyConfirm, pharmacyCancel, pharmacyMine } from "../../Pharmacy/Controllers/pharmacyAppController.js";
import { videoStatus, patientVideo } from "../../Video/videoController.js";
import { sosNearby, sosSend, sosActive, sosCancel } from "../../Sos/sosController.js";
import { abhaStatus, abhaSendOtp, abhaVerifyOtp, abhaSelect, abhaUnlink } from "../../Abha/abhaController.js";
import { scanCenters, scanCatalog, scanDays, scanSlots, scanReferrals, scanHold, scanRelease, scanConfirm, scanMine } from "../../Scan/Controllers/scanPatientController.js";
import { visitsToRate, rateVisit } from "../Controllers/visitRatingController.js";
import {
  bookOnlineAppointment,
  getOnlineAvailability,
  getMyMobileAppointments,
  createMobileOrder,
  verifyMobilePayment,
  renderMobileCheckoutPage,
  getMobileQuote,
  labHospitals,
  labCatalog,
  labQuote,
  labCreateOrder,
  labBook,
} from "../Controllers/onlineBookingController.js";
import { cancelPreview, cancelMine } from "../Controllers/mobileCancelController.js";
import { protect } from "../../middleware/Auth/authMiddleware.js";
import { authorizeRoles } from "../../middleware/Auth/roleMiddleware.js";
import { resolveTenant } from "../../middleware/tenantMiddleware.js";

const router = express.Router();

// ── PUBLIC (no auth) ──────────────────────────────────────────────────────────
// Renders the HTML checkout page inside the in-app WebView
// Must be public because WebView doesn't send JWT headers
router.get("/checkout", renderMobileCheckoutPage);

// ── PROTECTED (patient JWT required) ─────────────────────────────────────────
router.use(protect);
router.use(resolveTenant);

// Availability check — any authenticated user can view
router.get("/availability", getOnlineAvailability);

// Payment order creation — patient only
// Server-side price preview (fee + promo)
router.post("/quote", authorizeRoles("patient"), getMobileQuote);

router.post("/create-order", authorizeRoles("patient"), createMobileOrder);

// Payment signature verification — patient only
router.post("/verify-payment", authorizeRoles("patient"), verifyMobilePayment);

// Final appointment booking (after payment verified) — patient only
router.post("/book", authorizeRoles("patient"), bookOnlineAppointment);

// Cancel your own app booking (refund per the 24-hour policy)
router.get("/appointments/:id/cancel-preview", authorizeRoles("patient"), cancelPreview);
router.post("/appointments/:id/cancel", authorizeRoles("patient"), cancelMine);

// Lab test self-booking (patient)
router.get("/lab/hospitals", authorizeRoles("patient"), labHospitals);
router.get("/lab/catalog", authorizeRoles("patient"), labCatalog);
router.post("/lab/quote", authorizeRoles("patient"), labQuote);
router.post("/lab/create-order", authorizeRoles("patient"), labCreateOrder);
router.post("/lab/book", authorizeRoles("patient"), labBook);

// Health trends (lab values + vitals over time)
router.get("/trends", authorizeRoles("patient"), getHealthTrends);
// Yearly check-up status (last lab test / last visit)
router.get("/checkup", authorizeRoles("patient"), getCheckupStatus);
// Caregiver view: every family member on this phone number at a glance
router.get("/caregiver", authorizeRoles("patient"), getCaregiverOverview);
// After-discharge plan (latest discharge in the last 90 days)
router.get("/discharge-plan", authorizeRoles("patient"), getDischargePlan);

// Scan booking (X-ray, USG, CT, MRI…): real machine slots, held while paying, confirmed only after payment
router.get("/scan/centers", authorizeRoles("patient"), scanCenters);
router.get("/scan/catalog", authorizeRoles("patient"), scanCatalog);
router.get("/scan/days", authorizeRoles("patient"), scanDays);
router.get("/scan/slots", authorizeRoles("patient"), scanSlots);
router.get("/scan/referrals", authorizeRoles("patient"), scanReferrals);
router.get("/scan/my", authorizeRoles("patient"), scanMine);
router.post("/scan/hold", authorizeRoles("patient"), scanHold);
router.post("/scan/release", authorizeRoles("patient"), scanRelease);
router.post("/scan/confirm", authorizeRoles("patient"), scanConfirm);

// Medicines: OTC now, prescription items after pharmacist approval, Schedule X never; pickup at the hospital pharmacy
router.get("/pharmacy/stores", authorizeRoles("patient"), pharmacyStores);
router.get("/pharmacy/search", authorizeRoles("patient"), pharmacySearch);
router.get("/pharmacy/prescriptions", authorizeRoles("patient"), pharmacyMyPrescriptions);
router.get("/pharmacy/my", authorizeRoles("patient"), pharmacyMine);
router.post("/pharmacy/order", authorizeRoles("patient"), pharmacyPlaceOrder);
router.post("/pharmacy/confirm", authorizeRoles("patient"), pharmacyConfirm);
router.post("/pharmacy/:id/pay", authorizeRoles("patient"), pharmacyPay);
router.post("/pharmacy/:id/cancel", authorizeRoles("patient"), pharmacyCancel);

// ABHA (Health ID) linking — off until ABDM credentials are set
router.get("/abha/status", authorizeRoles("patient"), abhaStatus);
router.post("/abha/otp", authorizeRoles("patient"), abhaSendOtp);
router.post("/abha/verify", authorizeRoles("patient"), abhaVerifyOtp);
router.post("/abha/select", authorizeRoles("patient"), abhaSelect);
router.delete("/abha/link", authorizeRoles("patient"), abhaUnlink);

// Video follow-ups (own Jitsi server; off until JITSI_BASE_URL is set)
router.get("/video/status", authorizeRoles("patient"), videoStatus);
router.get("/video/:id", authorizeRoles("patient"), patientVideo);

// App SOS → nearest partner hospitals that opted in (108 is always offered first in the app)
router.get("/sos/nearby", authorizeRoles("patient"), sosNearby);
router.get("/sos/active", authorizeRoles("patient"), sosActive);
router.post("/sos/send", authorizeRoles("patient"), sosSend);
router.post("/sos/:id/cancel", authorizeRoles("patient"), sosCancel);

// Real ratings after completed visits
router.get("/visits/to-rate", authorizeRoles("patient"), visitsToRate);
router.post("/visits/:id/rating", authorizeRoles("patient"), rateVisit);

// Patient's own appointment history
router.get("/my-appointments", authorizeRoles("patient"), getMyMobileAppointments);

export default router;
