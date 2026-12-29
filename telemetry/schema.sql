CREATE TABLE IF NOT EXISTS pings (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  threebot TEXT NOT NULL,
  t3code TEXT,
  node TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  bots TEXT NOT NULL,
  routines TEXT,
  projects INTEGER NOT NULL,
  auto_update INTEGER NOT NULL,
  fresh_session_routines INTEGER NOT NULL,
  PRIMARY KEY (day, install_id)
);
CREATE TABLE IF NOT EXISTS tokens (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  model TEXT NOT NULL,
  turns INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_input_tokens INTEGER NOT NULL,
  cache_creation_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  PRIMARY KEY (day, install_id, model)
);
CREATE INDEX IF NOT EXISTS tokens_day_model ON tokens (day, model);
