// API de l'Agent Statisticien : mêmes routes et mêmes règles que le serveur FastAPI v2.1, stockage dans Netlify Database (PostgreSQL).
import * as sec from "./security.mjs";
import * as stats from "./stats.mjs";
import * as agent from "./agent.mjs";
import { mailItems, sendMails } from "./mail.mjs";
import { env } from "./env.mjs";

const { HttpError } = sec;
import { extractTable } from "./extract.mjs";
export const VERSION = "2.1-netlify";
const MIN_ROWS = () => Number(env("MIN_ROWS") || 30);
const now = () => new Date().toISOString().slice(0, 19);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

// ---------- accès base ----------
/** Transaction : validée si tout va bien, annulée sinon. Les attentes de verrou sont bornées (5 s). */
async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5000ms'");
    await c.query("SET LOCAL statement_timeout = '8000ms'");
    const r = await fn(c);
    await c.query("COMMIT");
    return r;
  } catch (e) {
    try { await c.query("ROLLBACK"); } catch { /* connexion déjà perdue */ }
    throw e;
  } finally {
    c.release();
  }
}
const rows = async (c, sql, p = []) => (await c.query(sql, p)).rows;
const row = async (c, sql, p = []) => (await c.query(sql, p)).rows[0];

// ---------- validation (équivalent des modèles pydantic) ----------
const bad = (name) => new HttpError(422, `Champ invalide / Invalid field: ${name}`);
const S = (b, k, { min = 0, max = Infinity, opt = false, def } = {}) => {
  let v = b[k];
  if (v === undefined || v === null) { if (def !== undefined) return def; if (opt) return null; throw bad(k); }
  if (typeof v !== "string" || v.length < min || v.length > max) throw bad(k);
  return v;
};
const N = (b, k, { gt, ge, lt, int = false, opt = false, def } = {}) => {
  let v = b[k];
  if (v === undefined || v === null) { if (def !== undefined) return def; if (opt) return null; throw bad(k); }
  if (typeof v !== "number" || !Number.isFinite(v) || (int && !Number.isInteger(v))) throw bad(k);
  if ((gt !== undefined && !(v > gt)) || (ge !== undefined && !(v >= ge)) || (lt !== undefined && !(v < lt))) throw bad(k);
  return v;
};
const NL = (b, k) => { const v = b[k]; if (!Array.isArray(v) || v.some((x) => typeof x !== "number" || !Number.isFinite(x))) throw bad(k); return v; };

// ---------- authentification ----------
const DUMMY = { hash: null };
async function authenticate(req, pool) {
  const u = sec.readToken((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim());
  if (!u) throw new HttpError(401, "Connexion requise / Login required");
  const r = await row(pool, "SELECT role, org_id, email, pw FROM users WHERE id=$1", [u.uid]);
  if (!r) throw new HttpError(401, "Compte supprimé / Account deleted");
  if (u.pv !== sec.pv(r.pw)) throw new HttpError(401, "Session expirée (mot de passe modifié) / Session expired (password changed)");
  return { ...u, role: r.role, org: r.org_id, email: r.email };
}

// ---------- limitation des tentatives de connexion : 5 échecs en 15 minutes pour une même adresse ----------
const MAX_FAILS = 5, WINDOW = 900;
async function throttleWait(pool, key) {
  const t = Date.now() / 1000;
  await pool.query("DELETE FROM login_attempts WHERE ts < $1", [t - WINDOW]);
  const r = await rows(pool, "SELECT ts FROM login_attempts WHERE k=$1 ORDER BY ts", [key]);
  return r.length >= MAX_FAILS ? Math.ceil((WINDOW - (t - r[0].ts)) / 60) : 0;
}

// ---------- journal d'audit : une chaîne SHA-256 par organisation, écrite en base ----------
/** 3 essais ; en dernier recours, une ligne AUDIT_FALLBACK est écrite dans les journaux de la fonction Netlify (à rapprocher du journal une fois la base rétablie). */
async function audit(pool, u, action, params, result) {
  const ts = now();
  params = JSON.parse(JSON.stringify(params ?? null));
  result = JSON.parse(JSON.stringify(result ?? null));
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await tx(pool, async (c) => {
        await c.query("INSERT INTO audit_heads(org_id,n,h,ts) VALUES($1,0,'',$2) ON CONFLICT(org_id) DO NOTHING", [u.org, ts]);
        const head = await row(c, "SELECT n, h FROM audit_heads WHERE org_id=$1 FOR UPDATE", [u.org]);
        const h = sec.auditHash(sec.auditBody(ts, VERSION, u.org, u.email, action, params, result, head.h));
        await c.query("INSERT INTO audit_log(org_id,ts,ver,usr,action,params,result,prev,h) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [u.org, ts, VERSION, u.email, action, JSON.stringify(params), JSON.stringify(result), head.h, h]);
        await c.query("UPDATE audit_heads SET n=$1, h=$2, ts=$3 WHERE org_id=$4", [head.n + 1, h, ts, u.org]);
      });
      return;
    } catch (e) {
      if (attempt < 2) { await sleep(50 * (attempt + 1)); continue; }
      console.error("AUDIT_FALLBACK " + JSON.stringify({ ts, org: u.org, user: u.email, action, params, result, error: String(e.message || e) }));
    }
  }
}

// ---------- routes ----------
const ROUTES = [];
const route = (method, path, min, handler) => ROUTES.push({ method, path, min, handler });
const ok = { ok: true };

route("GET", "/health", null, () => ({ status: "ok", version: VERSION }));

route("POST", "/auth/register-org", null, async ({ b, pool }) => {
  const org = S(b, "org", { min: 2 }), email = S(b, "email").toLowerCase(), password = S(b, "password", { min: 8 });
  sec.secret();
  const pw = await sec.hashPw(password);
  const r = await tx(pool, async (c) => {
    if ((await row(c, "SELECT 1 AS x FROM users")) && env("ALLOW_SIGNUP") !== "1") throw new HttpError(403, "Inscription fermée / Signup closed");
    const o = await row(c, "INSERT INTO orgs(name) VALUES($1) RETURNING id", [org]);
    const u = await row(c, "INSERT INTO users(org_id,email,pw,role) VALUES($1,$2,$3,'admin') ON CONFLICT(email) DO NOTHING RETURNING id", [o.id, email, pw]);
    if (!u) throw new HttpError(409, "E-mail déjà utilisé / Email already used");
    return { id: u.id, org_id: o.id, role: "admin", email, pw };
  });
  return { token: sec.makeToken(r), role: "admin" };
});

route("POST", "/auth/login", null, async ({ b, pool }) => {
  const email = S(b, "email"), password = S(b, "password"), key = email.toLowerCase();
  sec.secret();
  const wait = await throttleWait(pool, key);
  if (wait) throw new HttpError(429, `Trop de tentatives : réessayez dans ${wait} min / Too many attempts: retry in ${wait} min`);
  const r = await row(pool, "SELECT * FROM users WHERE email=$1", [key]);
  DUMMY.hash ||= await sec.hashPw("dummy-password");
  const good = r ? await sec.checkPw(password, r.pw) : (await sec.checkPw(password, DUMMY.hash), false);  // même durée que le compte existe ou non
  if (!good) {
    await pool.query("INSERT INTO login_attempts(k,ts) VALUES($1,$2)", [key, Date.now() / 1000]);
    throw new HttpError(401, "Identifiants invalides / Invalid credentials");
  }
  await pool.query("DELETE FROM login_attempts WHERE k=$1", [key]);
  return { token: sec.makeToken(r), role: r.role };
});

route("GET", "/me", "any", ({ u }) => ({ email: u.email, role: u.role, org: u.org }));

route("POST", "/me/password", "any", async ({ b, u, pool }) => {
  const current = S(b, "current"), next = S(b, "new", { min: 8 });
  const r = await row(pool, "SELECT pw FROM users WHERE id=$1", [u.uid]);
  if (!(await sec.checkPw(current, r.pw))) throw new HttpError(401, "Mot de passe actuel incorrect / Current password is wrong");
  await pool.query("UPDATE users SET pw=$1 WHERE id=$2", [await sec.hashPw(next), u.uid]);
  await audit(pool, u, "change-password", {}, "ok");
  return ok;
});

const ROLE_MSG = "role: lecteur, analyste, validateur ou admin";
route("POST", "/users", "admin", async ({ b, u, pool }) => {
  const email = S(b, "email").toLowerCase(), password = S(b, "password", { min: 8 }), role = S(b, "role", { def: "lecteur" });
  if (!(role in sec.RANK)) throw new HttpError(422, ROLE_MSG);
  const r = await row(pool, "INSERT INTO users(org_id,email,pw,role) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO NOTHING RETURNING id", [u.org, email, await sec.hashPw(password), role]);
  if (!r) throw new HttpError(409, "E-mail déjà utilisé / Email already used");
  await audit(pool, u, "add-user", { email: b.email, role }, "ok");
  return ok;
});

route("GET", "/users", "admin", ({ u, pool }) => rows(pool, "SELECT email, role FROM users WHERE org_id=$1 ORDER BY id", [u.org]));

const admins = async (c, org) => (await row(c, "SELECT COUNT(*)::int AS n FROM users WHERE org_id=$1 AND role='admin'", [org])).n;

route("POST", "/users/update", "admin", async ({ b, u, pool }) => {
  const email = S(b, "email").toLowerCase(), role = S(b, "role", { opt: true }), password = S(b, "password", { opt: true });
  await tx(pool, async (c) => {
    const r = await row(c, "SELECT id, role FROM users WHERE email=$1 AND org_id=$2 FOR UPDATE", [email, u.org]);
    if (!r) throw new HttpError(404, "Compte introuvable / Account not found");
    if (role !== null) {
      if (!(role in sec.RANK)) throw new HttpError(422, ROLE_MSG);
      if (r.role === "admin" && role !== "admin" && (await admins(c, u.org)) <= 1) throw new HttpError(409, "Dernier administrateur / Last administrator");
      await c.query("UPDATE users SET role=$1 WHERE id=$2", [role, r.id]);
    }
    if (password) {
      if (password.length < 8) throw new HttpError(422, "Mot de passe : 8 caractères minimum / 8 characters minimum");
      await c.query("UPDATE users SET pw=$1 WHERE id=$2", [await sec.hashPw(password), r.id]);
    }
  });
  await audit(pool, u, "update-user", { email: b.email, role, password: Boolean(password) }, "ok");
  return ok;
});

route("POST", "/users/delete", "admin", async ({ b, u, pool }) => {
  const email = S(b, "email").toLowerCase();
  if (email === u.email) throw new HttpError(409, "Vous ne pouvez pas supprimer votre propre compte / You cannot delete your own account");
  await tx(pool, async (c) => {
    const r = await row(c, "SELECT id, role FROM users WHERE email=$1 AND org_id=$2 FOR UPDATE", [email, u.org]);
    if (!r) throw new HttpError(404, "Compte introuvable / Account not found");
    if (r.role === "admin" && (await admins(c, u.org)) <= 1) throw new HttpError(409, "Dernier administrateur / Last administrator");
    await c.query("DELETE FROM users WHERE id=$1", [r.id]);
  });
  await audit(pool, u, "delete-user", { email: b.email }, "ok");
  return ok;
});

route("GET", "/analyses", "lecteur", async ({ u, pool }) => {
  const r = await rows(pool, "SELECT a.id, a.module, a.title, a.ts, a.payload, u.email FROM analyses a LEFT JOIN users u ON u.id=a.user_id WHERE a.org_id=$1 ORDER BY a.id DESC LIMIT 50", [u.org]);
  return r.map((x) => ({ id: x.id, module: x.module, title: x.title, ts: x.ts, user: x.email, report: JSON.parse(x.payload).report }));
});

route("POST", "/analyses/delete", "admin", async ({ b, u, pool }) => {
  const id = N(b, "id", { int: true });
  const r = await pool.query("DELETE FROM analyses WHERE id=$1 AND org_id=$2 RETURNING id", [id, u.org]);
  if (!r.rows.length) throw new HttpError(404, "Analyse introuvable / Analysis not found");
  await audit(pool, u, "delete-analysis", { id }, "ok");
  return ok;
});

route("POST", "/analyses", "analyste", async ({ b, u, pool }) => {
  const module = S(b, "module"), title = S(b, "title", { min: 1, max: 120 }), ref = S(b, "ref", { max: 64, opt: true });
  if (!Array.isArray(b.report) || b.report.some((x) => typeof x !== "string")) throw bad("report");
  if (!["ong", "ins", "ban", "sco", "p1", "p2", "p3", "p4", "p5"].includes(module)) throw new HttpError(422, "module: ong, ins, ban, sco, p1, p2, p3, p4 ou p5");
  if (b.report.length > 300 || b.report.some((x) => x.length > 600)) throw new HttpError(422, "Rapport trop long / Report too long");
  const r = await row(pool, "INSERT INTO analyses(org_id,user_id,module,title,ts,payload,ref) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (org_id, ref) WHERE ref IS NOT NULL DO NOTHING RETURNING id",
    [u.org, u.uid, module, title.trim(), now(), JSON.stringify({ report: b.report, source: "device" }), ref]);
  if (!r) return { id: (await row(pool, "SELECT id FROM analyses WHERE org_id=$1 AND ref=$2", [u.org, ref])).id, duplicate: true };
  await audit(pool, u, "save-analysis", { module, title, lines: b.report.length }, { id: r.id });
  return { id: r.id };
});

route("GET", "/settings", "lecteur", async ({ u, pool }) => {
  const r = await row(pool, "SELECT threshold FROM org_settings WHERE org_id=$1", [u.org]);
  return { threshold: r ? r.threshold : null };
});

route("POST", "/settings", "admin", async ({ b, u, pool }) => {
  const threshold = N(b, "threshold", { opt: true });
  if (threshold !== null && threshold <= 0) throw new HttpError(422, "Seuil : nombre positif ou vide / Threshold: positive number or empty");
  await pool.query("INSERT INTO org_settings(org_id,threshold) VALUES($1,$2) ON CONFLICT(org_id) DO UPDATE SET threshold=EXCLUDED.threshold", [u.org, threshold]);
  await audit(pool, u, "set-threshold", { threshold }, "ok");
  return { threshold };
});

const notify = (c, org, uids, kind, did, extra) => Promise.all(uids.map((uid) =>
  c.query("INSERT INTO notifications(org_id,user_id,ts,kind,decision_id,extra) VALUES($1,$2,$3,$4,$5,$6)", [org, uid, now(), kind, did, JSON.stringify(extra)])));

route("GET", "/decisions", "lecteur", async ({ u, pool }) => {
  const list = await rows(pool,
    "SELECT d.id, d.dossier, d.proposal, d.amount, d.risk, d.note, d.status, d.created_ts, d.reviewed_ts, d.review_comment, d.analysis_id, d.needed, " +
    "a.title AS analysis_title, c.email AS creator, r.email AS reviewer FROM decisions d LEFT JOIN users c ON c.id=d.created_by " +
    "LEFT JOIN users r ON r.id=d.reviewer_id LEFT JOIN analyses a ON a.id=d.analysis_id WHERE d.org_id=$1 ORDER BY d.id DESC LIMIT 100", [u.org]);
  const revs = {};
  if (list.length) {
    const ids = list.map((x) => x.id);
    const rv = await rows(pool, `SELECT dr.decision_id, ru.email AS reviewer, dr.action, dr.ts, dr.comment FROM decision_reviews dr LEFT JOIN users ru ON ru.id=dr.reviewer_id WHERE dr.decision_id IN (${ids.map((_, i) => "$" + (i + 1)).join(",")}) ORDER BY dr.id`, ids);
    for (const x of rv) (revs[x.decision_id] ||= []).push({ reviewer: x.reviewer, action: x.action, ts: x.ts, comment: x.comment });
  }
  return list.map((x) => { const reviews = revs[x.id] || []; return { ...x, reviews, approvals: reviews.filter((v) => v.action === "approve").length }; });
});

route("POST", "/decisions", "analyste", async ({ b, u, pool }) => {
  const dossier = S(b, "dossier", { min: 1, max: 80 }), proposal = S(b, "proposal"), note = S(b, "note", { max: 1000, def: "" });
  const amount = N(b, "amount", { opt: true }), risk = N(b, "risk", { opt: true }), analysisId = N(b, "analysis_id", { int: true, opt: true }), ref = S(b, "ref", { max: 64, opt: true });
  if (!["accord", "refus"].includes(proposal)) throw new HttpError(422, "proposal: accord ou refus");
  if (risk !== null && !(risk >= 0 && risk <= 100)) throw new HttpError(422, "risque : entre 0 et 100 % / risk: between 0 and 100%");
  if (amount !== null && amount < 0) throw new HttpError(422, "montant négatif / negative amount");
  const out = await tx(pool, async (c) => {
    if (analysisId !== null && !(await row(c, "SELECT 1 AS x FROM analyses WHERE id=$1 AND org_id=$2", [analysisId, u.org]))) throw new HttpError(404, "Analyse introuvable / Analysis not found");
    const t = await row(c, "SELECT threshold FROM org_settings WHERE org_id=$1", [u.org]);
    const needed = t && t.threshold !== null && amount !== null && amount >= t.threshold ? 2 : 1;
    const d = await row(c, "INSERT INTO decisions(org_id,created_by,created_ts,dossier,proposal,amount,risk,analysis_id,note,status,needed,ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'en_attente',$10,$11) " +
      "ON CONFLICT (org_id, ref) WHERE ref IS NOT NULL DO NOTHING RETURNING id", [u.org, u.uid, now(), dossier.trim(), proposal, amount, risk, analysisId, note.trim(), needed, ref]);
    if (!d) return { dup: (await row(c, "SELECT id FROM decisions WHERE org_id=$1 AND ref=$2", [u.org, ref])).id };
    const vals = await rows(c, "SELECT id, email FROM users WHERE org_id=$1 AND id<>$2 AND role IN ('validateur','admin')", [u.org, u.uid]);
    const extra = { dossier: dossier.trim(), proposal, needed };
    await notify(c, u.org, vals.map((v) => v.id), "pending", d.id, extra);
    return { id: d.id, needed, vals, extra };
  });
  if (out.dup) return { id: out.dup, duplicate: true };
  await sendMails(mailItems("pending", out.extra, out.vals.map((v) => v.email)));
  await audit(pool, u, "decision-submit", { id: out.id, dossier: dossier.trim(), proposal, needed: out.needed }, "en_attente");
  return { id: out.id, needed: out.needed };
});

route("POST", "/decisions/review", "validateur", async ({ b, u, pool }) => {
  const id = N(b, "id", { int: true }), action = S(b, "action"), comment = S(b, "comment", { max: 1000, def: "" });
  if (!["approve", "reject"].includes(action)) throw new HttpError(422, "action: approve ou reject");
  if (action === "reject" && comment.trim().length < 3) throw new HttpError(422, "Motif du rejet obligatoire / Rejection reason required");
  const out = await tx(pool, async (c) => {
    // Verrou de la ligne : deux validateurs simultanés sont traités l'un après l'autre (le décompte des approbations reste exact).
    const r = await row(c, "SELECT id, created_by, status, needed, dossier, proposal FROM decisions WHERE id=$1 AND org_id=$2 FOR UPDATE", [id, u.org]);
    if (!r) throw new HttpError(404, "Décision introuvable / Decision not found");
    if (r.status !== "en_attente") throw new HttpError(409, "Décision déjà traitée / Already processed");
    if (r.created_by === u.uid) throw new HttpError(409, "Le validateur doit être une autre personne que l'auteur / The validator must be a different person than the author");
    const ins = await row(c, "INSERT INTO decision_reviews(decision_id,reviewer_id,ts,action,comment) VALUES($1,$2,$3,$4,$5) ON CONFLICT(decision_id, reviewer_id) DO NOTHING RETURNING id", [id, u.uid, now(), action, comment.trim()]);
    if (!ins) throw new HttpError(409, "Vous avez déjà donné votre avis sur cette demande / You already gave your opinion on this request");
    const approvals = (await row(c, "SELECT COUNT(*)::int AS n FROM decision_reviews WHERE decision_id=$1 AND action='approve'", [id])).n;
    const extra = { dossier: r.dossier, proposal: r.proposal, approvals, needed: r.needed };
    let final = null, kind = "step";
    if (action === "reject") { final = "rejetee"; kind = "rejected"; }
    else if (approvals >= r.needed) { final = "approuvee"; kind = "approved"; }
    if (final) await c.query("UPDATE decisions SET status=$1, reviewer_id=$2, reviewed_ts=$3, review_comment=$4 WHERE id=$5 AND status='en_attente'", [final, u.uid, now(), comment.trim(), id]);
    await notify(c, u.org, [r.created_by], kind, id, extra);
    const author = await row(c, "SELECT email FROM users WHERE id=$1", [r.created_by]);
    return { final, kind, approvals, needed: r.needed, extra, author };
  });
  if (out.author) await sendMails(mailItems(out.kind, out.extra, [out.author.email]));
  await audit(pool, u, "decision-" + action, { id, comment: comment.trim().slice(0, 200), step: `${out.approvals}/${out.needed}` }, out.final || "en_attente");
  return { ok: true, status: out.final || "en_attente", approvals: out.approvals, needed: out.needed };
});

route("POST", "/decisions/cancel", "analyste", async ({ b, u, pool }) => {
  const id = N(b, "id", { int: true });
  await tx(pool, async (c) => {
    const r = await row(c, "SELECT created_by, status FROM decisions WHERE id=$1 AND org_id=$2 FOR UPDATE", [id, u.org]);
    if (!r) throw new HttpError(404, "Décision introuvable / Decision not found");
    if (r.created_by !== u.uid) throw new HttpError(403, "Seul l'auteur peut annuler sa demande / Only the author can cancel");
    if (r.status !== "en_attente") throw new HttpError(409, "Décision déjà traitée / Already processed");
    await c.query("UPDATE decisions SET status='annulee', reviewed_ts=$1 WHERE id=$2 AND status='en_attente'", [now(), id]);
  });
  await audit(pool, u, "decision-cancel", { id }, "annulee");
  return ok;
});

route("GET", "/notifications", "lecteur", async ({ u, pool }) => {
  const r = await rows(pool, "SELECT id, ts, kind, decision_id, extra, is_read FROM notifications WHERE user_id=$1 AND org_id=$2 ORDER BY id DESC LIMIT 30", [u.uid, u.org]);
  const unread = (await row(pool, "SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND org_id=$2 AND is_read=0", [u.uid, u.org])).n;
  return { unread, items: r.map((x) => ({ id: x.id, ts: x.ts, kind: x.kind, decision_id: x.decision_id, extra: JSON.parse(x.extra || "{}"), read: Boolean(x.is_read) })) };
});

route("POST", "/notifications/read", "lecteur", async ({ b, u, pool }) => {
  const id = N(b, "id", { int: true, opt: true });
  if (id === null) await pool.query("UPDATE notifications SET is_read=1 WHERE user_id=$1 AND org_id=$2", [u.uid, u.org]);
  else await pool.query("UPDATE notifications SET is_read=1 WHERE id=$1 AND user_id=$2 AND org_id=$3", [id, u.uid, u.org]);
  return ok;
});

route("POST", "/agent/ask", "analyste", async ({ b, u, pool }) => {
  const question = S(b, "question", { min: 2, max: 1000 }), lang = S(b, "lang", { def: "fr" });
  const r = await agent.ask(question, lang);
  await pool.query("INSERT INTO messages(org_id,user_id,ts,q,a) VALUES($1,$2,$3,$4,$5)", [u.org, u.uid, now(), question, r.answer]);
  await audit(pool, u, "ask", { question }, { tool: r.tool, result: r.result, mode: r.mode });
  return r;
});

route("GET", "/history", "lecteur", ({ u, pool }) => rows(pool, "SELECT ts,q,a FROM messages WHERE org_id=$1 ORDER BY id DESC LIMIT 50", [u.org]));

route("POST", "/sample-size", "analyste", async ({ b, u, pool }) => {
  const confidence = N(b, "confidence", { int: true, def: 95 }), margin = N(b, "margin", { gt: 0, lt: 1 }), p = N(b, "p", { gt: 0, lt: 1, def: 0.5 }), population = N(b, "population", { int: true, gt: 0, opt: true });
  if (!(confidence in stats.Z)) throw new HttpError(422, "confidence: 90, 95 ou 99");
  const r = { n: stats.sampleSize(confidence, margin, p, population) };
  await audit(pool, u, "sample-size", { confidence, margin, p, population }, r);
  return r;
});

route("POST", "/par30", "analyste", async ({ b, u, pool }) => {
  const total = N(b, "total", { gt: 0 }), late = N(b, "late", { ge: 0 });
  const r = { par30_percent: stats.round(stats.par(total, late), 2) };
  await audit(pool, u, "par30", { total, late }, r);
  return r;
});

route("POST", "/compare", "analyste", async ({ b, u, pool }) => {
  const a = NL(b, "a"), bb = NL(b, "b");
  if (Math.min(a.length, bb.length) < MIN_ROWS()) throw new HttpError(422, `Au moins ${MIN_ROWS()} valeurs par groupe / at least ${MIN_ROWS()} values per group`);
  const r = stats.compare(a, bb);
  await audit(pool, u, "compare", { n_a: a.length, n_b: bb.length }, r);
  return r;
});

/** CSV minimal (RFC 4180 : guillemets, virgules et retours à la ligne dans les champs). */
function parseCsv(text) {
  const out = []; let cur = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { cur.push(f); f = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; cur.push(f); out.push(cur); cur = []; f = ""; }
    else f += ch;
  }
  if (f !== "" || cur.length) { cur.push(f); out.push(cur); }
  return out;
}

route("POST", "/describe-csv", "analyste", async ({ req, url, u, pool }) => {
  const column = url.searchParams.get("column");
  if (!column) throw bad("column");
  let file;
  try { file = (await req.formData()).get("file"); } catch { throw bad("file"); }
  if (!file || typeof file === "string") throw bad("file");
  const table = parseCsv((await file.text()).replace(/^\uFEFF/, "")).filter((r) => r.length > 1 || r[0] !== "");
  const head = table.shift() || [], idx = head.indexOf(column);
  if (idx < 0) throw new HttpError(422, `Colonne introuvable / column not found: ${column}`);
  const vals = table.map((r) => (r[idx] ?? "").trim()).map((s) => (s === "" ? NaN : Number(s)));
  const good = vals.filter((x) => Number.isFinite(x));
  const seen = new Set(); let dup = 0;
  for (const r of table) { const k = JSON.stringify(r); if (seen.has(k)) dup++; else seen.add(k); }
  const r = { ...stats.describe(good, MIN_ROWS()), missing: vals.length - good.length, duplicated_rows: dup };
  await audit(pool, u, "describe-csv", { file: file.name, column }, r);
  return r;
});

route("POST", "/extract", "analyste", async ({ b, u, pool }) => {
  const r = await extractTable(b, HttpError);
  await audit(pool, u, "extract", { type: b.type }, { lines: r.csv.split("\n").length });
  return r;
});

route("GET", "/audit", "admin", async ({ u, pool }) => {
  const r = await rows(pool, "SELECT ts, usr, action, params FROM audit_log WHERE org_id=$1 ORDER BY id DESC LIMIT 100", [u.org]);
  return r.map((x) => ({ ts: x.ts, user: x.usr, action: x.action, params: JSON.parse(x.params || "null") }));
});

route("GET", "/audit/verify", "admin", async ({ u, pool }) => {
  const list = await rows(pool, "SELECT id, ts, ver, usr, action, params, result, prev, h FROM audit_log WHERE org_id=$1 ORDER BY id", [u.org]);
  const head = await row(pool, "SELECT n, h FROM audit_heads WHERE org_id=$1", [u.org]);
  let chained = 0, prev = null, badId = null;
  for (const r of list) {
    if (r.h === null) { if (prev !== null) badId ??= r.id; continue; }
    chained++;
    let calc = null;
    try { calc = sec.auditHash(sec.auditBody(r.ts, r.ver, u.org, r.usr, r.action, JSON.parse(r.params), JSON.parse(r.result), r.prev || "")); } catch { /* ligne illisible : altérée */ }
    if (calc !== r.h || (prev !== null && (r.prev || "") !== prev)) badId ??= r.id;
    prev = r.h;
  }
  const headOk = head ? head.n === chained && head.h === (prev || "") : null;
  return { ok: badId === null && headOk !== false, lines: list.length, chained, first_bad_id: badId, head_ok: headOk, head: head ? { n: head.n, h: head.h } : null };
});

route("GET", "/audit/export", "admin", async ({ url, u, pool }) => {
  const after = Math.max(0, parseInt(url.searchParams.get("after") || "0", 10) || 0);
  const limit = Math.max(1, Math.min(parseInt(url.searchParams.get("limit") || "1000", 10) || 1000, 5000));
  const list = await rows(pool, "SELECT id, ts, ver, usr, action, params, result, prev, h FROM audit_log WHERE org_id=$1 AND id>$2 ORDER BY id LIMIT $3", [u.org, after, limit]);
  const head = await row(pool, "SELECT n, h FROM audit_heads WHERE org_id=$1", [u.org]);
  return { head: head ? { n: head.n, h: head.h } : null,
    entries: list.map((r) => ({ id: r.id, ts: r.ts, version: r.ver, user: r.usr, action: r.action, params: JSON.parse(r.params || "null"), result: JSON.parse(r.result || "null"), prev: r.prev, h: r.h })) };
});

// ---------- point d'entrée ----------
export async function handle(req, { pool }) {
  try {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
    const r = ROUTES.find((x) => x.method === req.method && x.path === path);
    if (!r) return json({ detail: ROUTES.some((x) => x.path === path) ? "Méthode non autorisée / Method not allowed" : "Introuvable / Not found" }, ROUTES.some((x) => x.path === path) ? 405 : 404);
    let u = null;
    if (r.min) {
      u = await authenticate(req, pool);
      if (r.min !== "any" && !sec.allowed(u.role, r.min)) throw new HttpError(403, "Droits insuffisants / Insufficient rights");
    }
    let b = {};
    if (req.method === "POST" && !(req.headers.get("content-type") || "").startsWith("multipart/")) {
      try { b = await req.json(); } catch { throw new HttpError(422, "Corps JSON invalide / Invalid JSON body"); }
      if (b === null || typeof b !== "object" || Array.isArray(b)) throw new HttpError(422, "Corps JSON invalide / Invalid JSON body");
    }
    return json(await r.handler({ req, url, b, u, pool }));
  } catch (e) {
    if (e instanceof HttpError) return json({ detail: e.detail }, e.status);
    console.error(e);
    return json({ detail: "Erreur serveur / Server error" }, 500);
  }
}
