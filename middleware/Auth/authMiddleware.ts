import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import User from "../../Auth/Models/User.js";
import SuperAdmin from "../../Auth/Models/SuperAdmin.js";
import Patient from "../../Patient/Models/Patient.js";
import redisService from "../../config/redis.js";
import { AuthRequest } from "../../Auth/types/index.js";
import { tokenService } from "../../Auth/Services/tokenService.js";

/** Updates a session's "last active" time at most every 10 minutes (fire-and-forget). */
const lastTouch = new Map<string, number>();
const TOUCH_EVERY_MS = 10 * 60 * 1000;
const touchSession = (userId: string, sid: string, lastActiveAt?: any) => {
  const now = Date.now();
  const prev = lastTouch.get(sid) || (lastActiveAt ? new Date(lastActiveAt).getTime() : 0);
  if (now - prev < TOUCH_EVERY_MS) return;
  lastTouch.set(sid, now);
  if (lastTouch.size > 50_000) lastTouch.clear();
  (Patient.updateOne(
    { _id: userId, "refreshTokens._id": sid },
    { $set: { "refreshTokens.$.lastActiveAt": new Date(now) } }
  ) as any)
    .unscoped()
    .catch(() => {});
};

export const protect = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  let token: string | undefined;

  // 1. Prioritize Authorization Header
  if (req.headers.authorization?.startsWith("Bearer ")) {
    token = req.headers.authorization.split(" ")[1];
  }
  // 2. Fallback to HttpOnly Cookie
  else if (req.cookies && req.cookies.accessToken) {
    token = req.cookies.accessToken;
  }

  if (!token) {
    return res.status(401).json({ message: "Not authorized, login required." });
  }

  try {
    const decoded: any = jwt.verify(token, process.env.JWT_SECRET as string);

    if (!decoded._id || !decoded.role) {
      return res
        .status(401)
        .json({ message: "Invalid session. Please log in again." });
    }

    const userId = decoded._id;

    // Fetch user (with cache)
    const cacheKey = `auth:user:v2:${userId}`;
    let user = await redisService.get<any>(cacheKey);

    if (!user) {
      const role = decoded.role?.toLowerCase().trim();
      if (role === "patient") {
        user = await (
          Patient.findById(userId).select("-password").lean() as any
        ).unscoped();
      } else if (role === "super-admin") {
        user = await SuperAdmin.findById(userId).select("-password").lean();
      } else {
        user = await (
          User.findById(userId).select("-password").lean() as any
        ).unscoped();
      }

      if (user) {
        user.id = user._id.toString();
        await redisService.set(cacheKey, user, 300); // 5 min
      }
    }

    if (!user || user.status !== "active") {
      tokenService.clearCookies(res, decoded.hospitalId, decoded.role);
      return res
        .status(401)
        .json({ message: "Account is inaccessible or revoked." });
    }

    // 🔐 Super admin: the token must name a session that still exists (signing out ends it at once).
    // Older admin tokens without a session id are refused, so they cannot outlive this change.
    if (String(decoded.role).toLowerCase() === "super-admin") {
      const sessions: any[] = Array.isArray(user.refreshTokens) ? user.refreshTokens : [];
      const live = decoded.sid && sessions.some((t: any) => String(t._id) === String(decoded.sid) && new Date(t.expiresAt).getTime() > Date.now());
      if (!live) {
        tokenService.clearCookies(res, decoded.hospitalId, decoded.role);
        return res.status(401).json({ message: "Session ended. Please log in again.", code: "SESSION_REVOKED" });
      }
    }

    // 🔐 Linked devices: a patient token must belong to a session that still exists
    if (String(decoded.role).toLowerCase() === "patient") {
      const sessions: any[] = Array.isArray(user.refreshTokens) ? user.refreshTokens : [];
      if (decoded.sid) {
        const session = sessions.find((t: any) => String(t._id) === String(decoded.sid) && new Date(t.expiresAt).getTime() > Date.now());
        if (!session) {
          tokenService.clearCookies(res, decoded.hospitalId, decoded.role);
          return res.status(401).json({ message: "This device was logged out.", code: "SESSION_REVOKED" });
        }
        touchSession(String(user._id), String(decoded.sid), session.lastActiveAt);
      } else if (user.sessionsRevokedBefore && (decoded.iat || 0) * 1000 < new Date(user.sessionsRevokedBefore).getTime()) {
        // older token without a session id, issued before "log out other devices"
        tokenService.clearCookies(res, decoded.hospitalId, decoded.role);
        return res.status(401).json({ message: "This device was logged out.", code: "SESSION_REVOKED" });
      }
    }

    // Attach user information
    (req as any).user = user;
    (req as any).user.decoded = decoded;

    return next();
  } catch (err: any) {
    if (err.name === "TokenExpiredError") {
      return res
        .status(401)
        .json({ message: "Session expired.", code: "TOKEN_EXPIRED" });
    }
    return res
      .status(401)
      .json({ message: "Invalid session.", code: "TOKEN_INVALID" });
  }
};

export const authorize = (...roles: string[]) => {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = (req as any).user;
    if (
      !user ||
      !roles
        .map((r) => r.trim().toLowerCase())
        .includes(user.role?.trim().toLowerCase())
    ) {
      return res.status(403).json({
        message: `Access denied. Your role is not authorized for this action.`,
      });
    }
    next();
  };
};

/** For the roles with session tracking: is the session this token names still there? */
const sessionStillLive = (decoded: any, user: any): boolean => {
  const role = String(decoded?.role || "").toLowerCase();
  if (role !== "super-admin" && role !== "patient") return true;
  const sessions: any[] = Array.isArray(user?.refreshTokens) ? user.refreshTokens : [];
  if (decoded.sid) {
    return sessions.some((t: any) => String(t._id) === String(decoded.sid) && new Date(t.expiresAt).getTime() > Date.now());
  }
  if (role === "super-admin") return false; // admin tokens must name a session
  return !(user?.sessionsRevokedBefore && (decoded.iat || 0) * 1000 < new Date(user.sessionsRevokedBefore).getTime());
};

export const optionalProtect = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  let token: string | undefined;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  }
  // 3. Fallback to HttpOnly Cookie (Crucial for session restoration when JS can't read token)
  else if (req.cookies && req.cookies.accessToken) {
    token = req.cookies.accessToken;
  }

  if (!token) {
    return next(); // Just continue to controller
  }

  try {
    const decoded: any = jwt.verify(token, process.env.JWT_SECRET as string);
    const userId = decoded._id;
    const cacheKey = `auth:user:v2:${userId}`;

    const cachedUser = await redisService.get<any>(cacheKey);
    if (cachedUser && cachedUser.status === "active") {
      // a signed-out session is treated as "not signed in"
      if (sessionStillLive(decoded, cachedUser)) (req as any).user = cachedUser;
      return next();
    }

    // Role-based lookup (simplified for optional)
    const role = decoded.role?.trim().toLowerCase();
    let user: any = null;

    if (role === "patient")
      user = await (Patient.findById(userId).lean() as any).unscoped();
    else if (role === "super-admin")
      user = await SuperAdmin.findById(userId).lean();
    else user = await (User.findById(userId).lean() as any).unscoped();

    if (user && user.status === "active" && sessionStillLive(decoded, user)) {
      user.id = user._id.toString();
      (req as any).user = user;
    }
    next();
  } catch (err) {
    next(); // Continue even on error, controller will handle missing user
  }
};
