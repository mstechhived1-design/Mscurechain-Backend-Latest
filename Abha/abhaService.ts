/**
 * ABDM (Ayushman Bharat Digital Mission) — link a patient's existing ABHA number using mobile OTP.
 *
 * SWITCHED OFF until NHA gives sandbox/production credentials:
 *   ABDM_CLIENT_ID, ABDM_CLIENT_SECRET            (required to switch on)
 *   ABDM_GATEWAY_URL   default https://dev.abdm.gov.in          (session token)
 *   ABDM_ABHA_URL      default https://abhasbx.abdm.gov.in      (ABHA profile APIs)
 *   ABDM_CM_ID         default sbx                               (X-CM-ID header)
 *
 * ⚠ The paths below follow the ABDM v3 sandbox APIs as we understand them, but could not be checked against
 *   the official docs (they need a sandbox login). Confirm every path, header and body in PATHS against the
 *   docs NHA gives you before switching this on. They can be overridden with ABDM_PATH_* env vars without code changes.
 *
 * Never stores or logs Aadhaar, OTPs or ABDM tokens. Only the ABHA number/address and basic profile are kept.
 */
import axios from "axios";
import crypto from "crypto";

const env = (k: string, d = "") => String(process.env[k] ?? d).trim();
const cfg = () => ({
  clientId: env("ABDM_CLIENT_ID"),
  clientSecret: env("ABDM_CLIENT_SECRET"),
  gateway: env("ABDM_GATEWAY_URL", "https://dev.abdm.gov.in").replace(/\/$/, ""),
  abha: env("ABDM_ABHA_URL", "https://abhasbx.abdm.gov.in").replace(/\/$/, ""),
  cmId: env("ABDM_CM_ID", "sbx"),
});
export const PATHS = {
  session: () => env("ABDM_PATH_SESSION", "/api/hiecm/gateway/v3/sessions"),
  certificate: () => env("ABDM_PATH_CERT", "/abha/api/v3/profile/public/certificate"),
  loginRequestOtp: () => env("ABDM_PATH_LOGIN_OTP", "/abha/api/v3/profile/login/request/otp"),
  loginVerify: () => env("ABDM_PATH_LOGIN_VERIFY", "/abha/api/v3/profile/login/verify"),
  loginVerifyUser: () => env("ABDM_PATH_LOGIN_USER", "/abha/api/v3/profile/login/verify/user"),
  profile: () => env("ABDM_PATH_PROFILE", "/abha/api/v3/profile/account"),
};

export const abhaEnabled = () => !!(cfg().clientId && cfg().clientSecret);

export class AbhaError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const headers = (extra: Record<string, string> = {}) => ({
  "Content-Type": "application/json",
  "REQUEST-ID": crypto.randomUUID(),
  TIMESTAMP: new Date().toISOString(),
  "X-CM-ID": cfg().cmId,
  ...extra,
});

/** ABDM error → a short message we can show the patient (never the raw response). */
const fail = (e: any, fallback: string): never => {
  const st = Number(e?.response?.status || 0);
  if (st === 401 || st === 403) throw new AbhaError(502, "ABHA service rejected our connection. Please try later.");
  if (st === 400 || st === 422) throw new AbhaError(400, fallback);
  if (st === 429) throw new AbhaError(429, "Too many attempts. Please wait a few minutes.");
  throw new AbhaError(502, "ABHA service isn’t responding. Please try later.");
};

let session: { token: string; until: number } | null = null;
const sessionToken = async () => {
  if (session && session.until > Date.now() + 30000) return session.token;
  const c = cfg();
  try {
    const r = await axios.post(`${c.gateway}${PATHS.session()}`, { clientId: c.clientId, clientSecret: c.clientSecret, grantType: "client_credentials" }, { headers: headers(), timeout: 15000 });
    const token = r.data?.accessToken;
    if (!token) throw new Error("no token");
    session = { token, until: Date.now() + Number(r.data?.expiresIn || 600) * 1000 };
    return token;
  } catch (e) {
    return fail(e, "Couldn’t connect to ABHA.");
  }
};

let cert: { pem: string; until: number } | null = null;
const publicKey = async () => {
  if (cert && cert.until > Date.now()) return cert.pem;
  try {
    const r = await axios.get(`${cfg().abha}${PATHS.certificate()}`, { headers: headers({ Authorization: `Bearer ${await sessionToken()}` }), timeout: 15000 });
    const raw = String(r.data?.publicKey || r.data || "").trim();
    const pem = raw.includes("BEGIN") ? raw : `-----BEGIN PUBLIC KEY-----\n${raw.replace(/(.{64})/g, "$1\n")}\n-----END PUBLIC KEY-----`;
    cert = { pem, until: Date.now() + 6 * 3600 * 1000 };
    return pem;
  } catch (e) {
    return fail(e, "Couldn’t connect to ABHA.");
  }
};
/** RSA/ECB/OAEPWithSHA-1AndMGF1Padding, base64 — as ABDM v3 asks for OTPs and login IDs. */
export const encryptForAbdm = (pem: string, text: string) =>
  crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" }, Buffer.from(text, "utf8")).toString("base64");

/** Step 1: send an OTP to the mobile number linked with ABHA. Returns ABDM's txnId. */
export const requestMobileOtp = async (mobile: string) => {
  const pem = await publicKey();
  try {
    const r = await axios.post(
      `${cfg().abha}${PATHS.loginRequestOtp()}`,
      { scope: ["abha-login", "mobile-verify"], loginHint: "mobile", loginId: encryptForAbdm(pem, mobile), otpSystem: "abdm" },
      { headers: headers({ Authorization: `Bearer ${await sessionToken()}` }), timeout: 15000 }
    );
    if (!r.data?.txnId) throw new Error("no txnId");
    return String(r.data.txnId);
  } catch (e) {
    return fail(e, "Couldn’t send the OTP. Check the mobile number linked with your ABHA.");
  }
};

/** Step 2: verify the OTP. Returns a short-lived token and the ABHA accounts on that mobile. */
export const verifyMobileOtp = async (txnId: string, otp: string) => {
  const pem = await publicKey();
  try {
    const r = await axios.post(
      `${cfg().abha}${PATHS.loginVerify()}`,
      { scope: ["abha-login", "mobile-verify"], authData: { authMethods: ["otp"], otp: { txnId, otpValue: encryptForAbdm(pem, otp) } } },
      { headers: headers({ Authorization: `Bearer ${await sessionToken()}` }), timeout: 15000 }
    );
    const accounts = (r.data?.accounts || []).map((a: any) => ({
      abhaNumber: String(a.ABHANumber || a.abhaNumber || ""),
      name: String(a.name || ""),
      abhaAddress: String(a.preferredAbhaAddress || a.abhaAddress || ""),
      gender: String(a.gender || ""),
      yearOfBirth: String(a.yearOfBirth || ""),
    })).filter((a: any) => a.abhaNumber);
    return { token: String(r.data?.token || ""), txnId: String(r.data?.txnId || txnId), accounts };
  } catch (e) {
    return fail(e, "That OTP didn’t work. Please check it and try again.");
  }
};

/** Step 3: choose one ABHA account and read its profile. */
export const selectAccount = async (txnId: string, tToken: string, abhaNumber: string) => {
  try {
    const r = await axios.post(
      `${cfg().abha}${PATHS.loginVerifyUser()}`,
      { ABHANumber: abhaNumber, txnId },
      { headers: headers({ Authorization: `Bearer ${await sessionToken()}`, "T-token": `Bearer ${tToken}` }), timeout: 15000 }
    );
    const xToken = String(r.data?.token || "");
    if (!xToken) throw new Error("no token");
    const p = await axios.get(`${cfg().abha}${PATHS.profile()}`, {
      headers: headers({ Authorization: `Bearer ${await sessionToken()}`, "X-token": `Bearer ${xToken}` }),
      timeout: 15000,
    });
    const d = p.data || {};
    return {
      abhaNumber: String(d.ABHANumber || abhaNumber),
      abhaAddress: String(d.preferredAbhaAddress || d.abhaAddress || ""),
      name: String(d.name || [d.firstName, d.middleName, d.lastName].filter(Boolean).join(" ")),
      gender: String(d.gender || ""),
      yearOfBirth: String(d.yearOfBirth || ""),
    };
  } catch (e) {
    return fail(e, "Couldn’t open that ABHA account. Please try again.");
  }
};
