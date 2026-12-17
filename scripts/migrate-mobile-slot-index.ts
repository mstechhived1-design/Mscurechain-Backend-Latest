/**
 * One-time migration: let cancelled app bookings release their slot.
 *
 * Before: a unique index on (doctor, hospital, date, startTime) covered EVERY row, cancelled ones too,
 * so after a cancel the free-looking slot could not be booked again (the patient paid, then saving failed).
 * After: the unique index only covers rows that still hold the slot (slotHeld: true).
 *
 * Safe to run more than once. Prints what it would do with --dry-run.
 *   npx tsx scripts/migrate-mobile-slot-index.ts --dry-run
 *   npx tsx scripts/migrate-mobile-slot-index.ts
 */
import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();
const DRY = process.argv.includes("--dry-run");
const OLD = "doctor_1_hospital_1_date_1_startTime_1";
const NEW = "unique_live_slot";
const KEY = { doctor: 1, hospital: 1, date: 1, startTime: 1 } as const;
const CANCELLED = { status: { $in: ["Cancelled", "cancelled"] } };

const run = async () => {
  const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGO_URI is not set");
  await mongoose.connect(uri);
  const c = mongoose.connection.db!.collection("mobileappointments");
  console.log(`Database: ${mongoose.connection.db!.databaseName}${DRY ? "  (dry run — nothing is changed)" : ""}`);

  const live = await c.countDocuments({ ...{ status: { $nin: ["Cancelled", "cancelled"] } }, slotHeld: { $ne: true } });
  const cancelled = await c.countDocuments({ ...CANCELLED, slotHeld: { $ne: false } });
  console.log(`1. Mark ${live} active booking(s) as holding their slot, ${cancelled} cancelled booking(s) as released.`);

  // Two active bookings on one slot would block the new unique index. Report them instead of guessing.
  const clashes = await c
    .aggregate([
      { $match: { status: { $nin: ["Cancelled", "cancelled"] } } },
      { $group: { _id: { d: "$doctor", h: "$hospital", t: "$date", s: "$startTime" }, n: { $sum: 1 }, ids: { $push: "$appointmentId" } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();
  if (clashes.length) {
    console.error("Stopped: these active bookings share a slot. Sort them out first:", JSON.stringify(clashes.map((x) => x.ids)));
    process.exitCode = 1;
    return;
  }

  const names = (await c.indexes()).map((i) => i.name);
  console.log(`2. ${names.includes(OLD) ? `Drop old index ${OLD}` : `Old index already gone`}.`);
  console.log(`3. ${names.includes(NEW) ? `New index ${NEW} already exists` : `Create ${NEW} (unique while slotHeld is true)`}.`);
  if (DRY) return;

  await c.updateMany({ status: { $nin: ["Cancelled", "cancelled"] } }, { $set: { slotHeld: true } });
  await c.updateMany(CANCELLED, { $set: { slotHeld: false } });
  // Create the new index first (different name), then drop the old one, so the slot is never unguarded.
  const create = () => c.createIndex(KEY, { unique: true, partialFilterExpression: { slotHeld: true }, name: NEW });
  if (!names.includes(NEW)) {
    try {
      await create();
    } catch (e: any) {
      // Older servers refuse a second index on the same fields: swap them (a brief unguarded moment).
      if (![85, 86].includes(e?.code) || !names.includes(OLD)) throw e;
      await c.dropIndex(OLD);
      await create();
      console.log("Swapped indexes.");
      console.log("Done.");
      return;
    }
  }
  if (names.includes(OLD)) await c.dropIndex(OLD);
  console.log("Done.");
};

run()
  .catch((e) => {
    console.error("Migration failed:", e.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
