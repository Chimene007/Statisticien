import { env } from "./env.mjs";
// Notifications par e-mail (facultatif). Référence du dossier et état uniquement : jamais le montant, le risque ni la note.
const SUBJ = { pending: "Décision à valider / Decision to validate", step: "Première validation reçue / First validation received", approved: "Décision approuvée / Decision approved", rejected: "Décision rejetée / Decision rejected" };
const PROP = { accord: ["accord", "approve"], refus: ["refus", "decline"] };

export function mailItems(kind, e, emails) {
  const [pf, pe] = PROP[e.proposal] || ["", ""];
  const fr = { pending: `Une demande de décision attend votre validation (dossier : ${e.dossier}, proposition : ${pf}).`,
    step: `Votre demande (dossier : ${e.dossier}) a reçu ${e.approvals} validation(s) sur ${e.needed}.`,
    approved: `Votre demande (dossier : ${e.dossier}) a été approuvée.`, rejected: `Votre demande (dossier : ${e.dossier}) a été rejetée.` }[kind];
  const en = { pending: `A decision request is waiting for your validation (application: ${e.dossier}, proposal: ${pe}).`,
    step: `Your request (application: ${e.dossier}) has received ${e.approvals} of ${e.needed} validation(s).`,
    approved: `Your request (application: ${e.dossier}) has been approved.`, rejected: `Your request (application: ${e.dossier}) has been rejected.` }[kind];
  const url = env("BASE_URL") || env("URL") || "";
  const body = fr + "\n" + en + (url ? "\n\n" + url : "");
  return emails.map((to) => ({ to, subject: SUBJ[kind] + " : " + e.dossier, body }));
}

/** Attendu avant la réponse (une fonction serverless peut être gelée dès qu'elle répond). Ne bloque jamais la décision : toute erreur est seulement journalisée. */
export async function sendMails(items) {
  const host = env("SMTP_HOST");
  if (!host || !items.length) return;
  try {
    const { default: nodemailer } = await import("nodemailer");
    const mode = env("SMTP_TLS") || "starttls";
    const transport = nodemailer.createTransport({
      host, port: Number(env("SMTP_PORT") || 587), secure: mode === "ssl", requireTLS: mode === "starttls", ignoreTLS: mode === "none",
      auth: env("SMTP_USER") ? { user: env("SMTP_USER"), pass: env("SMTP_PASS") || "" } : undefined,
      connectionTimeout: 4000, greetingTimeout: 4000, socketTimeout: 4000,
    });
    const from = env("SMTP_FROM") || env("SMTP_USER") || "agent@localhost";
    const all = Promise.allSettled(items.map((m) => transport.sendMail({ from, to: m.to, subject: m.subject, text: m.body })));
    const res = await Promise.race([all, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
    if (res === "timeout") console.error("MAIL_ERROR délai dépassé (5 s)");
    else res.filter((x) => x.status === "rejected").forEach((x) => console.error("MAIL_ERROR", x.reason?.message || x.reason));
  } catch (e) {
    console.error("MAIL_ERROR", e.message);
  }
}
