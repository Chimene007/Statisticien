document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const v = (id) => document.getElementById(id).value, info = document.getElementById("info");
  info.textContent = "Patientez…";
  try {
    const r = await fetch("/api/auth/register-org", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ org: v("org"), email: v("email"), password: v("password") }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.detail || j.error || "Erreur " + r.status);
    info.textContent = "Administrateur créé. ";
    const a = document.createElement("a"); a.href = "/"; a.textContent = "Se connecter"; info.append(a);
  } catch (err) { info.textContent = err.message; }
};
