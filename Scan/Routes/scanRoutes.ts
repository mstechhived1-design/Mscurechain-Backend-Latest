/** Diagnostic centre portal routes: /api/scans/* (staff of the centre only). */
import express from "express";
import { protect } from "../../middleware/Auth/authMiddleware.js";
import { authorizeRoles } from "../../middleware/Auth/roleMiddleware.js";
import { resolveTenant, requireTenant } from "../../middleware/tenantMiddleware.js";
import {
  listMachines, createMachine, updateMachine,
  listServices, createService, updateService,
  listBookings, updateBookingStatus,
} from "../Controllers/scanPortalController.js";

const router = express.Router();
const wrap = (fn: any) => (req: any, res: any) =>
  Promise.resolve(fn(req, res)).catch((e: any) => {
    console.error("[Scan portal]", e);
    if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Please try again." });
  });

router.use(protect);
router.use(resolveTenant);
router.use(requireTenant);
router.use(authorizeRoles("lab", "radiology", "hospital-admin", "super-admin"));

router.get("/machines", wrap(listMachines));
router.post("/machines", wrap(createMachine));
router.put("/machines/:id", wrap(updateMachine));

router.get("/services", wrap(listServices));
router.post("/services", wrap(createService));
router.put("/services/:id", wrap(updateService));

router.get("/bookings", wrap(listBookings));
router.patch("/bookings/:id/status", wrap(updateBookingStatus));

export default router;
