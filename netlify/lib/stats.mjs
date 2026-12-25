// Calculs déterministes : l'IA explique, elle ne calcule jamais.
export const Z = { 90: 1.645, 95: 1.96, 99: 2.576 };

export function sampleSize(confidence, margin, p = 0.5, population = null) {
  const z = Z[confidence];
  if (z === undefined) throw new Error("confidence: 90, 95 ou 99");
  let n = (z * z * p * (1 - p)) / (margin * margin);
  if (population) n = n / (1 + (n - 1) / population);
  return Math.ceil(n);
}

export const par = (total, late) => (late / total) * 100;

/** Arrondi à n décimales (sur la valeur binaire exacte, comme round() de Python). */
export const round = (x, d = 2) => Number(x.toFixed(d));

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const variance = (a) => { const m = mean(a); return a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1); };
const median = (a) => { const s = [...a].sort((x, y) => x - y), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

export function describe(values, minRows = 30) {
  const n = values.length;
  const out = { n, reliable: n >= minRows };
  if (n >= 2) Object.assign(out, { mean: mean(values), median: median(values), std: Math.sqrt(variance(values)) });
  if (!out.reliable) out.warning = `Moins de ${minRows} lignes : résultat peu fiable.`;
  return out;
}

// --- Test t de Welch (valeur p exacte via la bêta incomplète régularisée) ---
function lgamma(x) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x, t = x + 5.5;
  t -= (x + 0.5) * Math.log(t);
  let s = 1.000000000190015;
  for (const k of c) s += k / ++y;
  return -t + Math.log((2.5066282746310005 * s) / x);
}
function betacf(a, b, x) {
  const TINY = 1e-300;
  let qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - (qab * x) / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 500; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  return h;
}
function ibeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

export function compare(a, b) {
  const na = a.length, nb = b.length, va = variance(a) / na, vb = variance(b) / nb;
  const t = (mean(a) - mean(b)) / Math.sqrt(va + vb);
  const df = (va + vb) ** 2 / (va ** 2 / (na - 1) + vb ** 2 / (nb - 1));
  const p = ibeta(df / (df + t * t), df / 2, 0.5);
  return { test: "Welch t-test", t, p_value: p, note: "Une différence n'est pas une cause prouvée." };
}
