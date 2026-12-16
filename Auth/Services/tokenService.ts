import jwt from "jsonwebtoken";
import { Request, Response } from "express";
import crypto from "crypto";

export interface TokenPayload {
  _id: string;
  id?: string;           // backward compat alias
  role: string;
  hospital?: string;     // primary hospital (legacy)
  hospitalId?: string;   // alias for middleware
  hospitals: string[];
  sid?: string;          // session id = the refresh-token entry's _id (linked devices)
}

const IS_PRODUCTION = process.env.NODE_ENV === "production";

/**
 * TOKEN SERVICE - Simple & Stable
 * Centralises JWT signing/verification and cookie management.
 *
 * Architecture (Unified 1-year / 365d session from login across Web, .exe & .apk):
 *  - Access token  : 365 d  · httpOnly: false (readable for Bearer header recovery)
 *  - Refresh token : 365 d  · httpOnly: true  · SameSite=None+Secure on HTTPS cross-site
 *  - CSRF token    : 365 d  · httpOnly: false · JS reads it
 */
const YEAR_IN_MS = 365 * 86_400 * 1_000;
const YEAR_IN_SECONDS = 365 * 86_400;

class TokenService {
  private readonly ACCESS_SECRET: string;
  private readonly REFRESH_SECRET: string;
  private readonly ACCESS_EXPIRY: string;
  private readonly REFRESH_EXPIRY: string;
  private readonly ISSUER:   string = "mscurechain-api";
  private readonly AUDIENCE: string = "mscurechain-app";

  constructor() {
    // prefer explicit env values
    const jwtSecret = process.env.JWT_SECRET;
    const jwtRefreshSecret = process.env.JWT_REFRESH_SECRET;

    // In production we require secrets to be set
    const isTest = process.env.NODE_ENV === "test";

    if (!jwtSecret) {
      if (isTest) {
        // fallback to stable test secret (non-sensitive, only used in test runs)
        this.ACCESS_SECRET = "mscurechain-test-access-secret";
      } else {
        throw new Error("JWT_SECRET must be set in environment variables.");
      }
    } else {
      this.ACCESS_SECRET = jwtSecret;
    }

    if (!jwtRefreshSecret) {
      if (isTest) {
        this.REFRESH_SECRET = "mscurechain-test-refresh-secret";
      } else {
        throw new Error("JWT_REFRESH_SECRET must be set in environment variables.");
      }
    } else {
      this.REFRESH_SECRET = jwtRefreshSecret;
    }

    // Unified 365d session lifetime across web, desktop (.exe), and mobile (.apk)
    // unless explicitly overridden via SESSION_EXPIRY_OVERRIDE.
    this.ACCESS_EXPIRY  = process.env.SESSION_EXPIRY_OVERRIDE || "365d";
    this.REFRESH_EXPIRY = process.env.SESSION_EXPIRY_OVERRIDE || "365d";
  }

  // ─── Token generation ────────────────────────────────────────────────────

  generateTokens(payload: TokenPayload, _isNative = false, customExpirySeconds?: number) {
    const enriched = {
      ...payload,
      id:  payload._id,   // copy _id → id for legacy middleware
      iss: this.ISSUER,
      aud: this.AUDIENCE,
    };

    const accessExpiry = customExpirySeconds ? Math.max(60, Math.floor(customExpirySeconds)) : this.ACCESS_EXPIRY;
    const refreshExpiry = customExpirySeconds ? Math.max(60, Math.floor(customExpirySeconds)) : this.REFRESH_EXPIRY;

    const accessToken = jwt.sign(enriched, this.ACCESS_SECRET, {
      expiresIn: accessExpiry as any,
    });

    const refreshToken = jwt.sign(enriched, this.REFRESH_SECRET, {
      expiresIn: refreshExpiry as any,
    });

    return { accessToken, refreshToken };
  }

  // ─── Token verification ──────────────────────────────────────────────────

  verifyAccessToken(token: string): TokenPayload {
    const decoded = jwt.verify(token, this.ACCESS_SECRET, {
      issuer:   this.ISSUER,
      audience: this.AUDIENCE,
    }) as TokenPayload;

    if (!decoded._id) {
      throw new Error("Invalid token claims");
    }
    return decoded;
  }

  verifyRefreshToken(token: string): TokenPayload {
    return jwt.verify(token, this.REFRESH_SECRET, {
      issuer:   this.ISSUER,
      audience: this.AUDIENCE,
    }) as TokenPayload;
  }

  // ─── Security helpers ────────────────────────────────────────────────────

  /**
   * SHA-256 hash of any string (used for refresh tokens).
   */
  hashToken(token: string): string {
    return crypto.createHash("sha256").update(token).digest("hex");
  }

  getClientIp(req: Request): string {
    const forwarded = req.headers["x-forwarded-for"];
    if (forwarded) {
      const ip = (typeof forwarded === "string" ? forwarded.split(",")[0] : forwarded[0]).trim();
      return ip.startsWith("::ffff:") ? ip.substring(7) : ip;
    }
    const remoteAddr = req.socket.remoteAddress || "0.0.0.0";
    return remoteAddr.startsWith("::ffff:") ? remoteAddr.substring(7) : remoteAddr;
  }

  // ─── Cookie management ───────────────────────────────────────────────────

  private buildCookieOptions(
    httpOnly: boolean,
    maxAge: number,
    req?: Request
  ) {
    const domain = process.env.COOKIE_DOMAIN;
    const host = (req?.headers?.host || req?.hostname || "").toLowerCase();
    const origin = String(req?.headers?.origin || "").toLowerCase();
    const isLocalHost =
      (!host && (!domain || domain.includes("localhost") || domain.includes("127.0.0.1"))) ||
      host.includes("localhost") ||
      host.includes("127.0.0.1");
    const isHttps =
      Boolean(req?.secure) ||
      String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase().includes("https") ||
      origin.startsWith("https://");

    const secure = !isLocalHost && (IS_PRODUCTION || isHttps);
    const sameSite: "none" | "lax" = secure ? "none" : "lax";

    return {
      httpOnly,
      secure,
      sameSite,
      maxAge,
      path: "/",
      ...(domain && { domain }),
    };
  }

  setRefreshCookie(
    res: Response,
    token: string,
    role?: string | null,
    _isNative = false,
    req?: Request,
    customExpiryMs?: number
  ) {
    const maxAge = customExpiryMs ?? this.parseExpiryToMs(this.REFRESH_EXPIRY);
    const options = this.buildCookieOptions(true, maxAge, req);

    res.cookie("refreshToken", token, options);
    if (role) {
      res.cookie(`refreshToken_${role.replace("-", "_")}`, token, options);
    }
  }

  setAccessCookie(
    res:        Response,
    token:      string,
    hospitalId?: string | null,
    role?:       string | null,
    _isNative = false,
    req?:       Request,
    customExpiryMs?: number
  ) {
    // Access token MUST be httpOnly:false so apiClient can read it for Bearer recovery.
    const maxAge = customExpiryMs ?? this.parseExpiryToMs(this.ACCESS_EXPIRY);
    const options = this.buildCookieOptions(false, maxAge, req);

    res.cookie("accessToken", token, options);
    if (hospitalId && hospitalId !== "global") {
      res.cookie(`accessToken_${hospitalId}`, token, options);
    }
    if (role) {
      res.cookie(`accessToken_${role.replace("-", "_")}`, token, options);
    }
  }

  setCsrfCookie(
    res:        Response,
    token:      string,
    hospitalId?: string | null,
    role?:       string | null,
    _isNative = false,
    req?:       Request,
    customExpiryMs?: number
  ) {
    const maxAge = customExpiryMs ?? this.parseExpiryToMs(this.REFRESH_EXPIRY);
    const options = this.buildCookieOptions(false, maxAge, req);

    res.cookie("csrf_token", token, options);
    if (hospitalId && hospitalId !== "global") {
      res.cookie(`csrf_token_${hospitalId}`, token, options);
    }
    if (role) {
      res.cookie(`csrf_token_${role.replace("-", "_")}`, token, options);
    }
  }

  clearCookies(
    res:        Response,
    hospitalId?: string | null,
    role?:       string | null,
    req?:       Request
  ) {
    const { maxAge: _ignored, httpOnly: _h, ...options } = this.buildCookieOptions(false, 0, req);

    res.clearCookie("refreshToken",  options);
    res.clearCookie("csrf_token",    options);
    res.clearCookie("accessToken",   options);

    if (hospitalId && hospitalId !== "global") {
      res.clearCookie(`accessToken_${hospitalId}`,  options);
      res.clearCookie(`csrf_token_${hospitalId}`,   options);
    }
    
    if (role) {
      const r = role.replace("-", "_");
      res.clearCookie(`accessToken_${r}`,    options);
      res.clearCookie(`csrf_token_${r}`,     options);
      res.clearCookie(`refreshToken_${r}`,   options);
    }
  }

  // ─── Expiry helpers ──────────────────────────────────────────────────────

  getRefreshExpiryMs(_isNative = false):      number { return this.parseExpiryToMs(this.REFRESH_EXPIRY); }
  getRefreshExpirySeconds(_isNative = false): number { return Math.floor(this.getRefreshExpiryMs() / 1000); }
  getAccessExpirySeconds(_isNative = false):  number { return Math.floor(this.parseExpiryToMs(this.ACCESS_EXPIRY) / 1000); }

  private parseExpiryToMs(expiry: string): number {
    const unit  = expiry.slice(-1);
    const value = parseInt(expiry.slice(0, -1), 10);
    switch (unit) {
      case "s": return value * 1_000;
      case "m": return value * 60 * 1_000;
      case "h": return value * 3_600 * 1_000;
      case "d": return value * 86_400 * 1_000;
      default:  return YEAR_IN_MS || (YEAR_IN_SECONDS * 1_000);
    }
  }
}

export const tokenService = new TokenService();
export default tokenService;
