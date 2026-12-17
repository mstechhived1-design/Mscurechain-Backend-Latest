/** Hospital admin: switch app SOS alerts on/off — /api/sos-settings */
import express from "express";
import { protect } from "../middleware/Auth/authMiddleware.js";
import { authorizeRoles } from "../middleware/Auth/roleMiddleware.js";
import { resolveTenant } from "../middleware/tenantMiddleware.js";
import { sosSettingsGet, sosSettingsPut } from "./sosController.js";

const router = express.Router();
const wrap = (fn: any) => (req: any, res: any) => Promise.resolve(fn(req, res)).catch((e: any) => { console.error("[SOS settings]", e); if (!res.headersSent) res.status(500).json({ message: "Something went wrong." }); });
router.use(protect, resolveTenant, authorizeRoles("hospital-admin"));
router.get("/", wrap(sosSettingsGet));
router.put("/", wrap(sosSettingsPut));
export default router;
