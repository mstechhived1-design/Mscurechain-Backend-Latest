/**
 * Health trends for the patient app: numeric lab results and booking vitals over time.
 * Only real recorded values are returned; non-numeric results ("Positive", "Nil") are skipped.
 * Normal range comes from the lab's own range text or the test's configured range — never guessed.
 */
import { Request, Response } from "express";
import mongoose from "mongoose";
import LabOrder from "../../Lab/Models/LabOrder.js";
import LabTest from "../../Lab/Models/LabTest.js";
import MobileAppointment from "../../Appointment/Models/MobileAppointment.js";
import PatientProfile from "../Models/PatientProfile.js";
import Patient from "../Models/Patient.js";

type Point = { date: string; value: number; source: string };
type Series = { key: string; name: string; unit: string; low?: number; high?: number; group: "lab" | "vitals"; points: Point[] };

const num = (v: any): number | null => {
  const m = /^\s*[<>]?\s*(-?\d+(?:\.\d+)?)\s*[a-zA-Z/%µ°]*\s*$/.exec(String(v ?? ""));
  return m ? Number(m[1]) : null;
};
const parseRange = (r: any): { low?: number; high?: number } => {
  const s = String(r || "");
  let m = /(-?\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  if (m) return { low: Number(m[1]), high: Number(m[2]) };
  m = /^\s*(?:<|≤|upto|up to|below)\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  if (m) return { high: Number(m[1]) };
  m = /^\s*(?:>|≥|above)\s*(-?\d+(?:\.\d+)?)/i.exec(s);
  if (m) return { low: Number(m[1]) };
  return {};
};
const keyOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** GET /api/mobile/trends */
export const getHealthTrends = async (req: Request, res: Response) => {
  try {
    const userId = String((req as any).user?._id || "");
    const uid = new mongoose.Types.ObjectId(userId);
    const patient: any = await (Patient.findById(userId).select("gender") as any).unscoped().lean();
    const g = String(patient?.gender || "").toLowerCase();
    const rangeKey = g.startsWith("f") ? "female" : g.startsWith("m") ? "male" : "";

    const series = new Map<string, Series>();
    const add = (key: string, name: string, unit: string, date: any, value: number, source: string, group: Series["group"], range?: { low?: number; high?: number }) => {
      const d = new Date(date);
      if (isNaN(d.getTime()) || !Number.isFinite(value)) return;
      let sr = series.get(key);
      if (!sr) {
        sr = { key, name, unit: unit || "", group, points: [], ...(range || {}) };
        series.set(key, sr);
      }
      if (!sr.unit && unit) sr.unit = unit;
      if (sr.low === undefined && range?.low !== undefined) sr.low = range.low;
      if (sr.high === undefined && range?.high !== undefined) sr.high = range.high;
      sr.points.push({ date: d.toISOString(), value, source });
    };

    // ── Lab results (completed orders) ──
    const orders: any[] = await (LabOrder.find({ $or: [{ patient: uid }, { globalPatientId: uid }], status: "completed" })
      .select("tests completedAt resultsEnteredAt createdAt hospital")
      .populate("hospital", "name")
      .sort({ completedAt: 1, createdAt: 1 })
      .limit(300) as any).unscoped().lean();
    const testIds = [...new Set(orders.flatMap((o) => (o.tests || []).map((t: any) => String(t.test || "")).filter(Boolean)))];
    const testDocs: any[] = testIds.length
      ? await (LabTest.find({ _id: { $in: testIds.map((x) => new mongoose.Types.ObjectId(x)) } }).select("unit normalRanges") as any).unscoped().lean()
      : [];
    const testInfo = new Map(testDocs.map((t) => [String(t._id), t]));

    for (const o of orders) {
      const when = o.resultsEnteredAt || o.completedAt || o.createdAt;
      const src = o.hospital?.name || "Lab";
      for (const t of o.tests || []) {
        const subs = (t.subTests || []).filter((s: any) => s?.name);
        if (subs.length) {
          for (const s of subs) {
            const v = num(s.result);
            if (v === null) continue;
            add(keyOf(s.name), s.name, s.unit || "", when, v, src, "lab", parseRange(s.range));
          }
        } else {
          const v = num(t.result);
          if (v === null || !t.testName) continue;
          const info: any = testInfo.get(String(t.test || ""));
          const nr = info?.normalRanges?.[rangeKey] || info?.normalRanges?.male || {};
          const range = Number.isFinite(nr.min) || Number.isFinite(nr.max) ? { low: nr.min ?? undefined, high: nr.max ?? undefined } : parseRange(nr.text);
          add(keyOf(t.testName), t.testName, info?.unit || "", when, v, src, "lab", range);
        }
      }
    }

    // ── Vitals the patient entered when booking ──
    const profiles: any[] = await (PatientProfile.find({ user: userId }).select("_id") as any).unscoped().lean();
    if (profiles.length) {
      const apts: any[] = await (MobileAppointment.find({ patient: { $in: profiles.map((p) => p._id) }, vitals: { $exists: true } })
        .select("vitals date")
        .sort({ date: 1 })
        .limit(300) as any).unscoped().lean();
      for (const a of apts) {
        const v = a.vitals || {};
        const w = num(v.weight); if (w !== null) add("weight", "Weight", "kg", a.date, w, "Booking", "vitals");
        const bp = /(\d{2,3})\s*\/\s*(\d{2,3})/.exec(String(v.bp || ""));
        if (bp) {
          add("bp systolic", "BP · systolic (upper)", "mmHg", a.date, Number(bp[1]), "Booking", "vitals", { high: 120 });
          add("bp diastolic", "BP · diastolic (lower)", "mmHg", a.date, Number(bp[2]), "Booking", "vitals", { high: 80 });
        }
        const p = num(v.pulse); if (p !== null) add("pulse", "Pulse", "bpm", a.date, p, "Booking", "vitals", { low: 60, high: 100 });
        const s = num(v.spO2); if (s !== null) add("spo2", "SpO₂", "%", a.date, s, "Booking", "vitals", { low: 95 });
      }
    }

    const out = [...series.values()]
      .map((s) => ({ ...s, points: s.points.sort((a, b) => a.date.localeCompare(b.date)) }))
      .sort((a, b) => b.points.length - a.points.length || a.name.localeCompare(b.name));
    res.json({ series: out });
  } catch (err) {
    console.error("[Trends] error:", err);
    res.status(500).json({ message: "Could not load your trends." });
  }
};
