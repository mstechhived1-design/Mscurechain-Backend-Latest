/** Doctor-side video routes: /api/video/* */
import express from "express";
import { protect } from "../middleware/Auth/authMiddleware.js";
import { authorizeRoles } from "../middleware/Auth/roleMiddleware.js";
import { doctorVideoToday, doctorVideoJoin } from "./videoController.js";

const router = express.Router();
router.use(protect);
router.use(authorizeRoles("doctor"));
router.get("/doctor/today", doctorVideoToday);
router.post("/doctor/:id/join", doctorVideoJoin);
export default router;
