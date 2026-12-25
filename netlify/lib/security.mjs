// Comptes, jetons et mots de passe : modules Node natifs uniquement (scrypt, HMAC).
// Formats compatibles avec la version Python (hash « sel:clé » scrypt N=2^14 r=8 p=1, jeton « corps.signature »).
import crypto from "node:crypto";
import { promisify } from "node:util";
import { env } from "./env.mjs";

const scrypt = promisify(crypto.scrypt);

export class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

export const RANK = { lecteur: 0, analyste: 1, validateur: 2, admin: 3 };
export const allowed = (role, minimum) => (RANK[role] ?? -1) >= RANK[minimum];

export function secret() {
  const s = env("SECRET") || "";
  if (s.length < 16 || s === "change-me-long-random-string") {
    throw new HttpError(500, "SECRET non configuré (16 caractères minimum) / SECRET not configured (16 characters minimum)");
  }
  return s;
}

const SCRYPT = { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const dk = await scrypt(pw, salt, 64, SCRYPT);
  return salt.toString("hex") + ":" + dk.toString("hex");
}

export async function checkPw(pw, stored) {
  try {
    const [salt, dk] = String(stored).split(":");
    const expected = Buffer.from(dk, "hex");
    const got = await scrypt(pw, Buffer.from(salt, "hex"), expected.length, SCRYPT);
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

/** Empreinte du mot de passe : un changement de mot de passe invalide les jetons déjà émis. */
export const pv = (storedPw) => crypto.createHash("sha256").update(storedPw || "").digest("hex").slice(0, 12);

const sign = (body) => crypto.createHmac("sha256", secret()).update(body).digest("hex");

export function makeToken(user, ttl = 12 * 3600) {
  const payload = { uid: user.id, org: user.org_id, role: user.role, email: user.email, pv: pv(user.pw || ""), exp: Math.floor(Date.now() / 1000) + ttl };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
  return `${body}.${sign(body)}`;
}

export function readToken(token) {
  try {
    const parts = String(token).split(".");
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const good = sign(body);
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return data.exp > Date.now() / 1000 ? data : null;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return null;
  }
}

// --- Journal d'audit : sérialisation canonique (clés triées, séparateurs « , » et « : ») ---
export function canon(v) {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return "[" + v.map(canon).join(", ") + "]";
  if (typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ": " + canon(v[k])).join(", ") + "}";
  return JSON.stringify(v);
}
export const auditBody = (ts, ver, org, usr, action, params, result, prev) => ({ ts, version: ver, org, user: usr, action, params, result, prev });
export const auditHash = (body) => crypto.createHash("sha256").update(body.prev + canon(body)).digest("hex");
