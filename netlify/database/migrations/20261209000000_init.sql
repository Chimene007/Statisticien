-- Agent Statisticien : schéma initial pour Netlify Database (PostgreSQL).
-- Équivalent du schéma de la version serveur v2.1 (comptes, historique, analyses, décisions, notifications, journal d'audit chaîné).

CREATE TABLE orgs(
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE users(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  email TEXT NOT NULL UNIQUE,
  pw TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('lecteur','analyste','validateur','admin'))
);
CREATE INDEX users_org_role ON users(org_id, role);

CREATE TABLE messages(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  ts TEXT,
  q TEXT,
  a TEXT
);
CREATE INDEX messages_org ON messages(org_id, id);

CREATE TABLE analyses(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  module TEXT NOT NULL,
  title TEXT NOT NULL,
  ts TEXT,
  payload TEXT NOT NULL,
  ref TEXT
);
CREATE INDEX analyses_org ON analyses(org_id, id);
CREATE UNIQUE INDEX analyses_ref ON analyses(org_id, ref) WHERE ref IS NOT NULL;

CREATE TABLE decisions(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  created_by INTEGER NOT NULL,
  created_ts TEXT,
  dossier TEXT NOT NULL,
  proposal TEXT NOT NULL,
  amount DOUBLE PRECISION,
  risk DOUBLE PRECISION,
  analysis_id INTEGER,
  note TEXT,
  status TEXT NOT NULL,
  reviewer_id INTEGER,
  reviewed_ts TEXT,
  review_comment TEXT,
  needed INTEGER NOT NULL DEFAULT 1,
  ref TEXT
);
CREATE INDEX decisions_org ON decisions(org_id, id);
CREATE UNIQUE INDEX decisions_ref ON decisions(org_id, ref) WHERE ref IS NOT NULL;

CREATE TABLE decision_reviews(
  id SERIAL PRIMARY KEY,
  decision_id INTEGER NOT NULL,
  reviewer_id INTEGER NOT NULL,
  ts TEXT,
  action TEXT NOT NULL,
  comment TEXT
);
CREATE UNIQUE INDEX dr_unique ON decision_reviews(decision_id, reviewer_id);

CREATE TABLE org_settings(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL UNIQUE,
  threshold DOUBLE PRECISION
);

CREATE TABLE notifications(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  ts TEXT,
  kind TEXT NOT NULL,
  decision_id INTEGER,
  extra TEXT,
  is_read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_user ON notifications(user_id, id);

CREATE TABLE audit_log(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  ts TEXT,
  ver TEXT,
  usr TEXT,
  action TEXT NOT NULL,
  params TEXT,
  result TEXT,
  prev TEXT,
  h TEXT
);
CREATE INDEX audit_log_org ON audit_log(org_id, id);

CREATE TABLE audit_heads(
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL UNIQUE,
  n INTEGER NOT NULL,
  h TEXT NOT NULL,
  ts TEXT
);

CREATE TABLE login_attempts(
  id SERIAL PRIMARY KEY,
  k TEXT NOT NULL,
  ts DOUBLE PRECISION NOT NULL
);
CREATE INDEX login_attempts_k ON login_attempts(k);
CREATE INDEX login_attempts_ts ON login_attempts(ts);
