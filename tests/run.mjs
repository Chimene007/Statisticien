// Lancer : node tests/run.mjs   (Node 22.13 ou plus ; aucune dépendance à installer)
process.env.SECRET = "test-secret-0123456789abcdef";
process.env.ALLOW_SIGNUP = "0";
import assert from "node:assert/strict";
import { handle } from "../netlify/lib/app.mjs";
import * as sec from "../netlify/lib/security.mjs";
import * as stats from "../netlify/lib/stats.mjs";
import { createPool } from "./sqlite-pool.mjs";

const pool = createPool();
let passed = 0;
const test = async (name, fn) => { try { await fn(); passed++; console.log("OK  ", name); } catch (e) { console.error("FAIL", name, "\n    ", e.message); process.exitCode = 1; } };
const call = async (method, path, { token, body, form } = {}) => {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  let init = { method, headers };
  if (form) init.body = form; else if (body !== undefined) { headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
  const res = await handle(new Request("https://site.test" + path, init), { pool });
  return { status: res.status, data: await res.json() };
};

let admin, analyste, valid1, valid2, lecteur;
const login = async (email, password) => (await call("POST", "/api/auth/login", { body: { email, password } })).data.token;

await test("health", async () => { const r = await call("GET", "/api/health"); assert.equal(r.status, 200); assert.equal(r.data.status, "ok"); });

await test("inscription de la première organisation, puis inscription fermée", async () => {
  const r = await call("POST", "/api/auth/register-org", { body: { org: "Ma PME", email: "Admin@Exemple.org", password: "motdepasse-long" } });
  assert.equal(r.status, 200); assert.equal(r.data.role, "admin"); admin = r.data.token;
  const again = await call("POST", "/api/auth/register-org", { body: { org: "Autre", email: "x@y.org", password: "motdepasse-long" } });
  assert.equal(again.status, 403);
  assert.equal((await call("POST", "/api/auth/register-org", { body: { org: "A", email: "x", password: "court" } })).status, 422);
});

await test("connexion : bon mot de passe, mauvais mot de passe, route protégée", async () => {
  assert.equal((await call("GET", "/api/me")).status, 401);
  assert.equal((await call("GET", "/api/me", { token: "n.importe" })).status, 401);
  const me = await call("GET", "/api/me", { token: admin });
  assert.deepEqual([me.data.email, me.data.role], ["admin@exemple.org", "admin"]);
  assert.equal((await call("POST", "/api/auth/login", { body: { email: "admin@exemple.org", password: "faux-faux-faux" } })).status, 401);
});

await test("comptes : création, rôles, doublon, dernier administrateur", async () => {
  for (const [e, role] of [["analyste@e.org", "analyste"], ["val1@e.org", "validateur"], ["val2@e.org", "validateur"], ["lecteur@e.org", "lecteur"]])
    assert.equal((await call("POST", "/api/users", { token: admin, body: { email: e, password: "motdepasse-long", role } })).status, 200);
  assert.equal((await call("POST", "/api/users", { token: admin, body: { email: "LECTEUR@e.org", password: "motdepasse-long" } })).status, 409);
  assert.equal((await call("POST", "/api/users", { token: admin, body: { email: "z@e.org", password: "motdepasse-long", role: "dieu" } })).status, 422);
  analyste = await login("analyste@e.org", "motdepasse-long"); valid1 = await login("val1@e.org", "motdepasse-long");
  valid2 = await login("val2@e.org", "motdepasse-long"); lecteur = await login("lecteur@e.org", "motdepasse-long");
  assert.equal((await call("GET", "/api/users", { token: analyste })).status, 403);
  assert.equal((await call("GET", "/api/users", { token: admin })).data.length, 5);
  assert.equal((await call("POST", "/api/users/update", { token: admin, body: { email: "admin@exemple.org", role: "lecteur" } })).status, 409);
  assert.equal((await call("POST", "/api/users/delete", { token: admin, body: { email: "admin@exemple.org" } })).status, 409);
});

await test("droits : le lecteur ne peut ni interroger l'agent ni créer", async () => {
  assert.equal((await call("POST", "/api/agent/ask", { token: lecteur, body: { question: "bonjour" } })).status, 403);
  assert.equal((await call("POST", "/api/analyses", { token: lecteur, body: { module: "p1", title: "t", report: ["a"] } })).status, 403);
  assert.equal((await call("GET", "/api/history", { token: lecteur })).status, 200);
});

await test("agent à règles : taille d'échantillon, PAR30, définition, aide", async () => {
  const a = await call("POST", "/api/agent/ask", { token: analyste, body: { question: "taille d'échantillon confiance 95 marge 5", lang: "fr" } });
  assert.equal(a.data.result.n, 385); assert.equal(a.data.mode, "rules"); assert.match(a.data.answer, /385/);
  const p = await call("POST", "/api/agent/ask", { token: analyste, body: { question: "PAR30 encours 100000000 retard 4800000" } });
  assert.equal(p.data.result.par30_percent, 4.8); assert.match(p.data.answer, /4,8/);
  const e = await call("POST", "/api/agent/ask", { token: analyste, body: { question: "sample size confidence 95 margin 5", lang: "en" } });
  assert.match(e.data.answer, /385 units/);
  assert.match((await call("POST", "/api/agent/ask", { token: analyste, body: { question: "c'est quoi la médiane ?" } })).data.answer, /médiane/);
  assert.match((await call("POST", "/api/agent/ask", { token: analyste, body: { question: "taille d'échantillon confiance 80 marge 5" } })).data.answer, /invalides/);
  assert.equal((await call("GET", "/api/history", { token: analyste })).data.length, 5);
});

await test("agent LLM simulé : appel d'outil puis réponse ; panne -> repli sur les règles", async () => {
  process.env.GEMINI_API_KEY = "cle-factice";
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 1) return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "t1", name: "sample_size", args: { confidence: 95, margin: 5 } }, thoughtSignature: "sig" }] } }] }));
    assert.equal(body.contents[1].parts[0].thoughtSignature, "sig");
    const last = body.contents.at(-1).parts[0].functionResponse;
    assert.equal(last.id, "t1"); assert.equal(last.response.n, 385);
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Il faut 385 personnes." }] } }] }));
  };
  try {
    const r = await call("POST", "/api/agent/ask", { token: analyste, body: { question: "combien de personnes interroger ?" } });
    assert.equal(r.data.mode, "llm"); assert.equal(r.data.tool, "sample_size"); assert.equal(r.data.answer, "Il faut 385 personnes.");
    globalThis.fetch = async () => new Response("boom", { status: 500 });
    const f = await call("POST", "/api/agent/ask", { token: analyste, body: { question: "taille d'échantillon marge 5" } });
    assert.equal(f.status, 200); assert.equal(f.data.mode, "rules");
  } finally { globalThis.fetch = real; delete process.env.GEMINI_API_KEY; }
});

await test("analyses : enregistrement, idempotence par ref, liste, suppression réservée à l'admin", async () => {
  const a = await call("POST", "/api/analyses", { token: analyste, body: { module: "p1", title: "Ventes T3", report: ["ligne 1", "ligne 2"], ref: "abc-1" } });
  const dup = await call("POST", "/api/analyses", { token: analyste, body: { module: "p1", title: "Ventes T3", report: ["ligne 1", "ligne 2"], ref: "abc-1" } });
  assert.equal(dup.data.id, a.data.id); assert.equal(dup.data.duplicate, true);
  assert.equal((await call("POST", "/api/analyses", { token: analyste, body: { module: "zz", title: "t", report: [] } })).status, 422);
  const list = await call("GET", "/api/analyses", { token: lecteur });
  assert.equal(list.data.length, 1); assert.deepEqual(list.data[0].report, ["ligne 1", "ligne 2"]); assert.equal(list.data[0].user, "analyste@e.org");
  assert.equal((await call("POST", "/api/analyses/delete", { token: analyste, body: { id: a.data.id } })).status, 403);
  const b = await call("POST", "/api/analyses", { token: analyste, body: { module: "p2", title: "Stocks", report: ["x"] } });
  assert.equal((await call("POST", "/api/analyses/delete", { token: admin, body: { id: b.data.id } })).status, 200);
  assert.equal((await call("POST", "/api/analyses/delete", { token: admin, body: { id: b.data.id } })).status, 404);
});

let dec1, dec2;
await test("décisions : seuil, double validation, auteur exclu, rejet motivé, annulation", async () => {
  assert.equal((await call("POST", "/api/settings", { token: admin, body: { threshold: 1000000 } })).status, 200);
  assert.equal((await call("GET", "/api/settings", { token: lecteur })).data.threshold, 1000000);
  const small = await call("POST", "/api/decisions", { token: analyste, body: { dossier: "D-001", proposal: "accord", amount: 50000, risk: 4.5, ref: "r1" } });
  assert.equal(small.data.needed, 1);
  const big = await call("POST", "/api/decisions", { token: analyste, body: { dossier: "D-002", proposal: "accord", amount: 2500000, risk: 12 } });
  assert.equal(big.data.needed, 2); dec1 = small.data.id; dec2 = big.data.id;
  assert.equal((await call("POST", "/api/decisions", { token: analyste, body: { dossier: "D-001", proposal: "accord", amount: 50000, ref: "r1" } })).data.duplicate, true);
  assert.equal((await call("POST", "/api/decisions", { token: analyste, body: { dossier: "X", proposal: "peut-etre" } })).status, 422);
  assert.equal((await call("POST", "/api/decisions", { token: analyste, body: { dossier: "X", proposal: "accord", risk: 140 } })).status, 422);
  assert.equal((await call("POST", "/api/decisions/review", { token: analyste, body: { id: dec1, action: "approve" } })).status, 403);   // analyste : pas validateur
  assert.equal((await call("POST", "/api/decisions/review", { token: valid1, body: { id: dec1, action: "reject" } })).status, 422);      // motif obligatoire
  const r1 = await call("POST", "/api/decisions/review", { token: valid1, body: { id: dec1, action: "approve" } });
  assert.deepEqual([r1.data.status, r1.data.approvals], ["approuvee", 1]);
  assert.equal((await call("POST", "/api/decisions/review", { token: valid2, body: { id: dec1, action: "approve" } })).status, 409);       // déjà traitée
  const s1 = await call("POST", "/api/decisions/review", { token: valid1, body: { id: dec2, action: "approve" } });
  assert.deepEqual([s1.data.status, s1.data.approvals, s1.data.needed], ["en_attente", 1, 2]);
  assert.equal((await call("POST", "/api/decisions/review", { token: valid1, body: { id: dec2, action: "approve" } })).status, 409);       // même validateur
  const s2 = await call("POST", "/api/decisions/review", { token: valid2, body: { id: dec2, action: "approve" } });
  assert.equal(s2.data.status, "approuvee");
  const own = await call("POST", "/api/decisions", { token: admin, body: { dossier: "D-003", proposal: "refus", amount: 10 } });
  assert.equal((await call("POST", "/api/decisions/review", { token: admin, body: { id: own.data.id, action: "approve" } })).status, 409); // auteur
  const rej = await call("POST", "/api/decisions/review", { token: valid1, body: { id: own.data.id, action: "reject", comment: "Dossier incomplet" } });
  assert.equal(rej.data.status, "rejetee");
  const c = await call("POST", "/api/decisions", { token: analyste, body: { dossier: "D-004", proposal: "accord", amount: 1 } });
  assert.equal((await call("POST", "/api/decisions/cancel", { token: valid1, body: { id: c.data.id } })).status, 403);
  assert.equal((await call("POST", "/api/decisions/cancel", { token: analyste, body: { id: c.data.id } })).status, 200);
  const list = (await call("GET", "/api/decisions", { token: lecteur })).data;
  const d2 = list.find((x) => x.id === dec2);
  assert.equal(d2.approvals, 2); assert.equal(d2.reviews.length, 2); assert.equal(d2.creator, "analyste@e.org");
  assert.equal(list.find((x) => x.id === c.data.id).status, "annulee");
});

await test("notifications : compteur, lecture", async () => {
  const n = await call("GET", "/api/notifications", { token: analyste });
  assert.ok(n.data.unread >= 3); assert.equal(n.data.items[0].read, false);
  await call("POST", "/api/notifications/read", { token: analyste, body: { id: n.data.items[0].id } });
  assert.equal((await call("GET", "/api/notifications", { token: analyste })).data.unread, n.data.unread - 1);
  await call("POST", "/api/notifications/read", { token: analyste, body: {} });
  assert.equal((await call("GET", "/api/notifications", { token: analyste })).data.unread, 0);
  const v = await call("GET", "/api/notifications", { token: valid2 });
  assert.equal(v.data.items.some((x) => x.kind === "pending"), true);
});

await test("calculs : sample-size, par30, compare (référence scipy), describe-csv", async () => {
  assert.equal((await call("POST", "/api/sample-size", { token: analyste, body: { confidence: 95, margin: 0.05 } })).data.n, 385);
  assert.equal((await call("POST", "/api/sample-size", { token: analyste, body: { confidence: 99, margin: 0.03, population: 5000 } })).data.n, 1347);
  assert.equal((await call("POST", "/api/sample-size", { token: analyste, body: { confidence: 80, margin: 0.05 } })).status, 422);
  assert.equal((await call("POST", "/api/par30", { token: analyste, body: { total: 100000000, late: 4800000 } })).data.par30_percent, 4.8);
  assert.equal((await call("POST", "/api/par30", { token: analyste, body: { total: 0, late: 1 } })).status, 422);
  const a = [100.61,106.97,93.09,105.29,113.89,106.17,123.43,86.72,101.01,89.42,88.25,97.24,103.32,106.28,107.62,133.51,112.94,76.08,103.07,90.65,92.26,119.59,96.66,70.73,104.66,95.63,82.38,86.18,90.62,99.65,93.6,101.07,127.54,88.0,87.89,96.26,116.43,89.41,121.51,80.38];
  const b = [85.29,106.8,89.0,94.4,117.93,123.93,110.51,101.96,137.57,116.86,102.83,134.71,88.17,111.62,122.51,107.75,95.36,115.71,96.11,94.9,85.5,136.7,95.91,133.41,116.37,102.26,122.69,113.99,110.89,77.72,109.56,127.67,118.72,129.9,140.79];
  const c = await call("POST", "/api/compare", { token: analyste, body: { a, b } });
  assert.ok(Math.abs(c.data.t - -3.087936319949995) < 1e-9, "t " + c.data.t);
  assert.ok(Math.abs(c.data.p_value - 0.0029356349264424383) < 1e-10, "p " + c.data.p_value);
  assert.equal((await call("POST", "/api/compare", { token: analyste, body: { a: [1, 2], b: [3, 4] } })).status, 422);
  const csv = "id,montant\n1,10\n2,20\n3,\n4,abc\n5,40\n1,10\n";
  const fd = new FormData(); fd.append("file", new File([csv], "ventes.csv", { type: "text/csv" }));
  const d = await call("POST", "/api/describe-csv?column=montant", { token: analyste, form: fd });
  assert.equal(d.data.n, 4); assert.equal(d.data.missing, 2); assert.equal(d.data.reliable, false); assert.equal(d.data.mean, 20); assert.equal(d.data.median, 15);
  const fd2 = new FormData(); fd2.append("file", new File([csv], "v.csv"));
  assert.equal((await call("POST", "/api/describe-csv?column=nope", { token: analyste, form: fd2 })).status, 422);
});

await test("journal d'audit : chaîne valide, export, puis altération détectée", async () => {
  const v = await call("GET", "/api/audit/verify", { token: admin });
  assert.equal(v.data.ok, true); assert.equal(v.data.head_ok, true); assert.ok(v.data.chained >= 15);
  assert.equal((await call("GET", "/api/audit", { token: analyste })).status, 403);
  const ex = await call("GET", "/api/audit/export?after=0&limit=5", { token: admin });
  assert.equal(ex.data.entries.length, 5); assert.equal(ex.data.head.n, v.data.chained);
  const all = await call("GET", "/api/audit", { token: admin });
  assert.equal(all.data[0].action !== undefined, true);
  pool.db.exec("UPDATE audit_log SET params='{\"id\": 999}' WHERE id=3");
  const t1 = await call("GET", "/api/audit/verify", { token: admin });
  assert.equal(t1.data.ok, false); assert.equal(t1.data.first_bad_id, 3);
  pool.db.exec("UPDATE audit_log SET params='{\"id\": 999}' WHERE id=3".replace("999", "0"));
  const last = pool.db.prepare("SELECT MAX(id) m FROM audit_log").get().m;
  pool.db.exec(`DELETE FROM audit_log WHERE id=${last}`);
  const t2 = await call("GET", "/api/audit/verify", { token: admin });
  assert.equal(t2.data.ok, false); assert.equal(t2.data.head_ok, false);  // fin du journal tronquée
});

await test("changement de mot de passe : l'ancien jeton cesse de fonctionner", async () => {
  assert.equal((await call("POST", "/api/me/password", { token: lecteur, body: { current: "faux-faux-faux", new: "nouveau-mot-de-passe" } })).status, 401);
  assert.equal((await call("POST", "/api/me/password", { token: lecteur, body: { current: "motdepasse-long", new: "nouveau-mot-de-passe" } })).status, 200);
  assert.equal((await call("GET", "/api/me", { token: lecteur })).status, 401);
  assert.equal((await login("lecteur@e.org", "nouveau-mot-de-passe")).length > 20, true);
});

await test("blocage des connexions : 5 échecs, puis 429", async () => {
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/api/auth/login", { body: { email: "val2@e.org", password: "mauvais-mot-de-passe" } })).status, 401);
  const r = await call("POST", "/api/auth/login", { body: { email: "val2@e.org", password: "motdepasse-long" } });
  assert.equal(r.status, 429); assert.match(r.data.detail, /Trop de tentatives/);
  assert.equal((await call("POST", "/api/auth/login", { body: { email: "val1@e.org", password: "motdepasse-long" } })).status, 200);
});

await test("suppression d'un compte : son jeton est refusé", async () => {
  assert.equal((await call("POST", "/api/users/delete", { token: admin, body: { email: "val1@e.org" } })).status, 200);
  assert.equal((await call("GET", "/api/me", { token: valid1 })).status, 401);
  assert.equal((await call("POST", "/api/users/delete", { token: admin, body: { email: "val1@e.org" } })).status, 404);
});

await test("compatibilité avec la version Python : hash scrypt et jeton signés par security.py", async () => {
  const pyHash = "439f09e0036e789c08b71a21d41e45ee:7c818415c082095e604790ae3c59ace1dd6567e3386c87cfd732f1bbbf9595a40ba09cc4d3fc3a42c99f61b6d229a2a7b060f8bbadb54c42f25ba602dce2d717";
  assert.equal(await sec.checkPw("Mot-de-passe-test-1", pyHash), true);
  assert.equal(await sec.checkPw("autre", pyHash), false);
  assert.equal(sec.pv(pyHash), "314022bd4ea0");
  const pyTok = "eyJ1aWQiOiA3LCAib3JnIjogMywgInJvbGUiOiAiYW5hbHlzdGUiLCAiZW1haWwiOiAicHlAZXhhbXBsZS5vcmciLCAicHYiOiAiMzE0MDIyYmQ0ZWEwIiwgImV4cCI6IDI3OTY3OTM1NjV9.11fe4053ff70e03a34bcc2e7a7a9f226e62c8bbd859b48cddae7f76176e2d9c2";
  const t = sec.readToken(pyTok);
  assert.deepEqual([t.uid, t.org, t.role, t.email], [7, 3, "analyste", "py@example.org"]);
  assert.equal(sec.readToken(pyTok.slice(0, -1) + "0"), null);
  const mine = sec.makeToken({ id: 1, org_id: 1, role: "admin", email: "a@b.c", pw: "x" });
  assert.equal(sec.readToken(mine).uid, 1);
});

await test("routes inconnues, méthode incorrecte, corps invalide", async () => {
  assert.equal((await call("GET", "/api/nimporte")).status, 404);
  assert.equal((await call("GET", "/api/auth/login")).status, 405);
  const res = await handle(new Request("https://site.test/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: "{pas du json" }), { pool });
  assert.equal(res.status, 422);
});

console.log(`\n${passed} tests réussis` + (process.exitCode ? " — AU MOINS UN ÉCHEC" : ""));
