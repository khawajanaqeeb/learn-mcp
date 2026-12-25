CREATE TABLE IF NOT EXISTS tenant_routing (
  org_id     TEXT NOT NULL PRIMARY KEY,
  tier       TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  db_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK (db_binding IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  updated_at TEXT NOT NULL
);
