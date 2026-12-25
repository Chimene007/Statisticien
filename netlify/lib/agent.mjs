// Agent conversationnel : le modèle comprend et explique, les outils calculent.
import * as stats from "./stats.mjs";
import { env } from "./env.mjs";

const TOOLS = [
  { name: "sample_size", description: "Taille d'échantillon d'une enquête / survey sample size.",
    parameters: { type: "object", properties: { confidence: { type: "integer", description: "90, 95 ou 99" }, margin: { type: "number", description: "ex. 0.05" } }, required: ["margin"] } },
  { name: "par30", description: "Portefeuille à risque à 30 jours en % / PAR30 in percent.",
    parameters: { type: "object", properties: { total: { type: "number" }, late: { type: "number" } }, required: ["total", "late"] } },
];
const SYSTEM = "Tu es un statisticien expert pour décideurs d'Afrique de l'Ouest. Réponds dans la langue de l'utilisateur, simplement. Ne calcule JAMAIS toi-même : appelle les outils. Indique toujours les limites, ne conclus pas à une cause sans protocole adapté, et rappelle que la décision finale est humaine. Si les données manquent, pose une seule question.";

const T = {
  fr: { ss: (n, c, m) => `Il faut enquêter ${n} unités (confiance ${c} %, marge d’erreur ${m} %).`, par: (v) => `Le PAR30 est de ${v} % du portefeuille.`, lim: " Limite : résultat à confirmer, la décision reste humaine." },
  en: { ss: (n, c, m) => `You need to survey ${n} units (confidence ${c}%, margin of error ${m}%).`, par: (v) => `PAR30 is ${v}% of the portfolio.`, lim: " Limit: confirm the result; the decision stays human." },
};
const HELP = {
  fr: "Je sais : calculer une taille d’échantillon (ex. « taille d’échantillon confiance 95 marge 5 »), calculer le PAR30 (ex. « PAR30 encours 100000000 retard 4800000 ») et expliquer des notions : statistiques, moyenne, médiane, écart-type, échantillon, confiance, causalité.",
  en: "I can: compute a sample size (e.g. “sample size confidence 95 margin 5”), compute PAR30 (e.g. “PAR30 total 100000000 late 4800000”) and explain notions: statistics, mean, median, standard deviation, sample, confidence, causation.",
};
const BAD = {
  fr: "Valeurs invalides : confiance 90, 95 ou 99 ; marge supérieure à 0 ; encours supérieur à 0.",
  en: "Invalid values: confidence 90, 95 or 99; margin above 0; total above 0.",
};
const QW = /c.est quoi|c quoi|qu.est.ce|what is|what.s|définition|definition|explique|explain|define|signifie/;
const PRE = [
  { re: /^(?=\S{8,}$)(?=.*[a-z])(?=.*\d)\S+$/, fr: "Ceci ressemble à un mot de passe. Ne le saisissez pas ici : il se tape dans le formulaire de connexion.", en: "That looks like a password. Don’t type it here: it goes in the login form." },
  { re: /^(bonjour|salut|bonsoir|coucou|hello|hi|hey)\b/, fr: "Bonjour ! Je suis votre statisticien. Demandez-moi une taille d’échantillon, un PAR30, ou « c’est quoi la moyenne ? ».", en: "Hello! I’m your statistician. Ask me for a sample size, a PAR30, or “what is the mean?”." },
  { re: /^(ok|okay|d.accord|merci|thanks|thank you|super|parfait|cool)\b/, fr: "Avec plaisir. Une autre question ?", en: "My pleasure. Another question?" },
  { re: /que sais|que peux|sais faire|what can you|\bhelp\b|\baide\b/, fr: HELP.fr, en: HELP.en },
];
const DEFS = [
  { re: /statistique|statistics/, fr: "La statistique sert à résumer des données et à décider malgré l’incertitude : moyennes, écarts, comparaisons, et estimations avec une marge d’erreur.", en: "Statistics summarises data and supports decisions despite uncertainty: means, spreads, comparisons, and estimates with a margin of error." },
  { re: /moyenne|\bmean\b|average/, fr: "La moyenne est la somme des valeurs divisée par leur nombre. Elle est sensible aux valeurs extrêmes ; la médiane résiste mieux.", en: "The mean is the sum of the values divided by their number. It is sensitive to extreme values; the median is more robust." },
  { re: /médiane|mediane|median/, fr: "La médiane est la valeur qui sépare les données en deux moitiés égales. Utile quand quelques valeurs sont très grandes (revenus, ventes).", en: "The median is the value that splits the data into two equal halves. Useful when a few values are very large (income, sales)." },
  { re: /écart.type|ecart|standard deviation/, fr: "L’écart-type mesure à quel point les valeurs s’éloignent de la moyenne : petit = valeurs groupées, grand = valeurs dispersées.", en: "The standard deviation measures how far values spread from the mean: small = clustered, large = dispersed." },
  { re: /par ?30|par ?90|portefeuille à risque/, fr: "Le PAR30 est la part du portefeuille de crédit en retard de plus de 30 jours (PAR90 : plus de 90 jours). C’est un indicateur de qualité du portefeuille.", en: "PAR30 is the share of the loan portfolio overdue by more than 30 days (PAR90: more than 90 days). It is a portfolio quality indicator." },
  { re: /échantillon|echantillon|sample/, fr: "Un échantillon est un petit groupe interrogé pour représenter tout le monde. Plus la marge d’erreur voulue est faible, plus il doit être grand.", en: "A sample is a small group surveyed to represent everyone. The smaller the margin of error you want, the larger it must be." },
  { re: /causalit|corrélation|correlation|causation/, fr: "Deux choses qui varient ensemble (corrélation) ne sont pas forcément liées par une cause. Prouver une cause demande un protocole adapté, par exemple un groupe témoin.", en: "Two things that vary together (correlation) are not necessarily causally linked. Proving a cause needs a suitable design, such as a control group." },
  { re: /confiance|confidence|marge d.erreur|margin of error/, fr: "Le niveau de confiance (souvent 95 %) dit à quelle fréquence la méthode donne un intervalle qui contient la vraie valeur. La marge d’erreur est la largeur de cette incertitude.", en: "The confidence level (often 95%) says how often the method gives an interval containing the true value. The margin of error is the width of that uncertainty." },
];

export function runTool(name, a) {
  if (name === "sample_size") {
    const c = Math.trunc(Number(a.confidence ?? 95));
    let m = Number(a.margin);
    if (!(m > 0)) throw new Error("margin > 0");
    m = m > 1 ? m / 100 : m;
    return { n: stats.sampleSize(c, m), confidence: c, margin_percent: stats.round(m * 100, 2) };
  }
  if (name === "par30") {
    const total = Number(a.total), late = Number(a.late);
    if (!(total > 0) || !(late >= 0)) throw new Error("total > 0, late >= 0");
    return { par30_percent: stats.round(stats.par(total, late), 2) };
  }
  throw new Error(name);
}

const nums = (q) => (q.toLowerCase().replace(/par30/g, "").replace(/ /g, "").match(/\d+(?:[.,]\d+)?/g) || []).map((x) => parseFloat(x.replace(",", ".")));
const dec = (x, lang) => (lang === "fr" ? String(x).replace(".", ",") : String(x));

const safeTool = (name, a) => { try { return runTool(name, a); } catch (e) { return { error: String(e.message || e) }; } };

export function rules(q, lang) {
  const t = T[lang], low = q.toLowerCase().trim(), n = nums(q);
  for (const it of PRE) if (it.re.test(low)) return { answer: it[lang], tool: null, result: null };
  if (/par ?30/.test(low) && n.length >= 2) {
    if (n[0] <= 0 || n[1] < 0) return { answer: BAD[lang], tool: null, result: null };
    const r = runTool("par30", { total: n[0], late: n[1] });
    return { answer: t.par(dec(r.par30_percent, lang)) + t.lim, tool: "par30", result: r };
  }
  const asks = QW.test(low);
  if (/échantillon|echantillon|sample/.test(low) && (n.length || !asks)) {
    const [c, m] = n.length >= 2 ? [Math.trunc(n[0]), n[1]] : [95, n.length ? n[0] : 5];
    if (!(c in stats.Z) || m <= 0) return { answer: BAD[lang], tool: null, result: null };
    const r = runTool("sample_size", { confidence: c, margin: m });
    return { answer: t.ss(r.n, r.confidence, dec(r.margin_percent, lang)) + t.lim, tool: "sample_size", result: r };
  }
  for (const it of DEFS) if (it.re.test(low) && (asks || low.split(/\s+/).length <= 3)) return { answer: it[lang], tool: null, result: null };
  return { answer: HELP[lang], tool: null, result: null };
}

/** Un appel de fonction Netlify est limité dans le temps : au-delà du budget (LLM_BUDGET_MS, 25 s par défaut ; la limite d’une fonction synchrone est de 60 s), l'agent à règles prend le relais. */
export async function ask(question, lang = "fr") {
  lang = lang in T ? lang : "fr";
  const key = env("GEMINI_API_KEY").trim();
  if (!key) return { ...rules(question, lang), mode: "rules" };
  const deadline = Date.now() + Number(env("LLM_BUDGET_MS") || 25000);
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(env("GEMINI_MODEL") || "gemini-3.5-flash-lite") + ":generateContent";
  const contents = [{ role: "user", parts: [{ text: question }] }];
  const used = [];
  try {
    for (let i = 0; i < 4; i++) {
      const left = deadline - Date.now();
      if (left < 500) throw new Error("budget de temps épuisé");
      const r = await fetch(url, {
        method: "POST", signal: AbortSignal.timeout(left),
        headers: { "x-goog-api-key": key, "content-type": "application/json" },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents, tools: [{ functionDeclarations: TOOLS }], generationConfig: { maxOutputTokens: 4000 } }),
      });
      if (!r.ok) throw new Error("API " + r.status);
      const content = (await r.json()).candidates?.[0]?.content;
      const parts = content?.parts || [];
      const calls = parts.filter((p) => p.functionCall);
      if (!calls.length) {
        const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
        if (!text) throw new Error("réponse vide");
        return { answer: text, tool: used.length ? used[used.length - 1] : null, result: null, mode: "llm" };
      }
      contents.push(content); // renvoyé tel quel : contient la signature de raisonnement exigée par Gemini
      contents.push({ role: "user", parts: calls.map(({ functionCall: c }) => { used.push(c.name); return { functionResponse: { ...(c.id ? { id: c.id } : {}), name: c.name, response: safeTool(c.name, c.args || {}) } }; }) });
    }
  } catch (e) {
    console.error("agent LLM indisponible, repli sur l'agent à règles :", e.message);
  }
  return { ...rules(question, lang), mode: "rules" };
}
