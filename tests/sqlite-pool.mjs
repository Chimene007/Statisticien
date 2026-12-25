// Banc d'essai local : une base SQLite en mémoire (node:sqlite) qui imite l'interface pg.Pool.
// Ce n'est PAS PostgreSQL : il vérifie la logique de l'API (routes, droits, règles métier, chaîne d'audit), pas les verrous ni la concurrence.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export function createPool() {
  const db = new DatabaseSync(":memory:");
  const schema = readFileSync(new URL("../netlify/database/migrations/20261209000000_init.sql", import.meta.url), "utf8")
    .replace(/SERIAL PRIMARY KEY/g, "INTEGER PRIMARY KEY AUTOINCREMENT").replace(/DOUBLE PRECISION/g, "REAL");
  db.exec(schema);
  const query = async (text, params = []) => {
    const t = text.trim();
    if (/^SET LOCAL/i.test(t)) return { rows: [], rowCount: 0 };
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(t)) { db.exec(t); return { rows: [], rowCount: 0 }; }
    const sql = t.replace(/\$(\d+)/g, "?$1").replace(/\s+FOR UPDATE/gi, "").replace(/::(int|text)\b/gi, "");
    try {
      const rows = db.prepare(sql).all(...params.map((p) => (p === undefined ? null : p)));
      return { rows, rowCount: rows.length };
    } catch (e) {
      if (/UNIQUE constraint failed/.test(e.message)) e.code = "23505";
      throw e;
    }
  };
  return { query, connect: async () => ({ query, release() {} }), db };
}
