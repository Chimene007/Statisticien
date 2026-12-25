// Variables d'environnement : Netlify.env dans une fonction Netlify (méthode recommandée), process.env en local et dans les tests.
export const env = (name, fallback = "") => globalThis.Netlify?.env?.get(name) ?? process.env[name] ?? fallback;
