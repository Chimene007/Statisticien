import { getDatabase } from "@netlify/database";
import { handle } from "../lib/app.mjs";

let db;
export default async (req) => {
  db ||= getDatabase();  // client PostgreSQL configuré automatiquement par Netlify (production, aperçu de déploiement ou local)
  return handle(req, { pool: db.pool });
};

// Toutes les routes /api/* arrivent ici : le site (public/index.html) et l'application mobile n'ont rien à changer.
export const config = { path: "/api/*" };
