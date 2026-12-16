/** Slot maths for scan machines. All dates/times are India time ("YYYY-MM-DD", "HH:mm"). */
import mongoose from "mongoose";
import { ScanSlotLock, ScanBooking } from "../Models/ScanModels.js";

export const BOOK_DAYS = 14; // how far ahead patients can book
export const HOLD_MINUTES = 10; // time to finish payment
export const LEAD_MINUTES = 30; // earliest slot today = now + 30 min

export const toMin = (hhmm: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
export const fromMin = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

/** Now in India: { date: "YYYY-MM-DD", minutes } */
export const nowIST = () => {
  const s = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Kolkata" }); // "2026-12-06 15:31:00"
  const [d, t] = s.split(" ");
  return { date: d, minutes: toMin(t.slice(0, 5)) };
};
export const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
export const validDate = (s: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || "")) && !isNaN(new Date(`${s}T00:00:00Z`).getTime());

/** Is this day inside the booking window (today … today+13)? */
export const inWindow = (date: string) => {
  const today = nowIST().date;
  return validDate(date) && date >= today && date <= addDays(today, BOOK_DAYS - 1);
};

/** Possible start times for one machine on one day, for a service needing `need` consecutive slots. */
export const machineStarts = (machine: any, date: string, need: number): { start: string; slots: string[]; end: string }[] => {
  if (!machine?.isActive || machine.onlineBooking === false) return [];
  if ((machine.closedDates || []).includes(date)) return [];
  const step = Number(machine.slotMinutes) || 15;
  const out: { start: string; slots: string[]; end: string }[] = [];
  const now = nowIST();
  for (const h of (machine.hours || []).filter((x: any) => x.day === weekday(date))) {
    const open = toMin(h.open);
    const close = toMin(h.close);
    if (!Number.isFinite(open) || !Number.isFinite(close) || close <= open) continue;
    for (let t = open; t + need * step <= close; t += step) {
      if (date === now.date && t < now.minutes + LEAD_MINUTES) continue;
      const slots = Array.from({ length: need }, (_, i) => fromMin(t + i * step));
      out.push({ start: fromMin(t), slots, end: fromMin(t + need * step) });
    }
  }
  return out;
};

/** Slot times already in use on these machines for this day (expired holds don't count). */
export const takenSlots = async (machineIds: any[], date: string) => {
  const locks: any[] = await ScanSlotLock.find({
    machine: { $in: machineIds },
    date,
    $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  })
    .select("machine slot")
    .lean();
  const set = new Set<string>();
  for (const l of locks) set.add(`${l.machine}|${l.slot}`);
  return set;
};

/** Free starts across machines, one entry per start time (first free machine wins). */
export const freeStarts = async (machines: any[], date: string, need: (m: any) => number) => {
  const taken = await takenSlots(machines.map((m) => m._id), date);
  const byStart = new Map<string, { start: string; end: string; machineId: string; machineName: string; slots: string[] }>();
  for (const m of machines) {
    for (const s of machineStarts(m, date, need(m))) {
      if (s.slots.some((x) => taken.has(`${m._id}|${x}`))) continue;
      if (!byStart.has(s.start)) byStart.set(s.start, { start: s.start, end: s.end, machineId: String(m._id), machineName: m.name, slots: s.slots });
    }
  }
  return [...byStart.values()].sort((a, b) => toMin(a.start) - toMin(b.start));
};

/**
 * "Usually less busy" hours, learned from this centre's real past bookings for this kind of scan.
 * Needs at least 20 past bookings; otherwise returns null and the app shows no suggestion.
 */
export const quietHours = async (hospitalId: string, modality: string): Promise<Set<number> | null> => {
  const since = new Date(Date.now() - 60 * 86400000);
  const rows: any[] = await (ScanBooking.aggregate([
    {
      $match: {
        hospital: new mongoose.Types.ObjectId(hospitalId),
        modality,
        status: { $in: ["confirmed", "arrived", "completed"] },
        createdAt: { $gte: since },
      },
    },
    { $group: { _id: { $substrBytes: ["$start", 0, 2] }, n: { $sum: 1 } } },
  ]) as any);
  const total = rows.reduce((a, r) => a + r.n, 0);
  if (total < 20) return null;
  const sorted = rows.map((r) => ({ h: Number(r._id), n: r.n })).sort((a, b) => a.n - b.n);
  const cut = sorted[Math.floor(sorted.length / 3)]?.n ?? 0;
  const quiet = new Set<number>();
  // Hours with no bookings at all are only "quiet" if the centre was open then; the caller intersects with real slots.
  for (let h = 0; h < 24; h++) {
    const r = sorted.find((x) => x.h === h);
    if (!r || r.n <= cut) quiet.add(h);
  }
  return quiet;
};
