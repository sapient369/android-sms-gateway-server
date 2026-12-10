CREATE TABLE mcp_keys (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    secret_hash TEXT NOT NULL UNIQUE,
    prefix TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER
);

CREATE INDEX mcp_keys_owner ON mcp_keys(owner_id, created_at DESC);

CREATE TABLE mcp_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_id TEXT NOT NULL REFERENCES mcp_keys(id) ON DELETE CASCADE,
    account_id TEXT,
    tool TEXT NOT NULL,
    succeeded INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX mcp_activity_date ON mcp_activity(created_at DESC, id DESC);
