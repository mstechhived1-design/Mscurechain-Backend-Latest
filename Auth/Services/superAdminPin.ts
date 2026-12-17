import crypto from "crypto";

/**
 * Super admin security PIN (second step of the admin sign-in).
 * The PIN lives only in the environment (SUPER_ADMIN_PIN, exactly 4 digits) and is never written to the
 * code or the database. If it is not set, admin sign-in is refused rather than falling back to a default.
 */
export const PIN_PENDING = "pending";

export const getSuperAdminPin = (): string | null => {
  const pin = (process.env.SUPER_ADMIN_PIN || "").trim();
  return /^\d{4}$/.test(pin) ? pin : null;
};

/** Constant-time comparison, so response timing gives nothing away. */
export const superAdminPinMatches = (input: unknown): boolean => {
  const pin = getSuperAdminPin();
  if (!pin || typeof input !== "string") return false;
  const a = crypto.createHash("sha256").update(input.trim()).digest();
  const b = crypto.createHash("sha256").update(pin).digest();
  return crypto.timingSafeEqual(a, b);
};

/** Super admin sessions are short; everyone else keeps the app-wide session length. */
export const superAdminSessionSeconds = (): number => {
  const hours = Number(process.env.SUPER_ADMIN_SESSION_HOURS);
  return Math.round((Number.isFinite(hours) && hours > 0 && hours <= 720 ? hours : 12) * 3600);
};

export const PIN_NOT_SET_MESSAGE = "Admin sign-in is not set up on this server. Ask the system owner to set SUPER_ADMIN_PIN.";
