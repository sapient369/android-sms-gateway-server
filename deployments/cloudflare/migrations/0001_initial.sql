CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    password_hash TEXT NOT NULL,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000')
);

CREATE TABLE devices (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT,
    auth_token TEXT NOT NULL UNIQUE,
    push_token TEXT,
    push_token_type TEXT,
    last_seen TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sim_cards TEXT,
    public_key TEXT,
    key_version INTEGER,
    deleted_at TEXT,
    state TEXT NOT NULL DEFAULT 'Active' CHECK (state IN ('Active', 'Disabled')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000')
);
CREATE INDEX devices_user ON devices(user_id);
CREATE INDEX devices_last_seen ON devices(last_seen);

CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    ext_id TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'Text' CHECK (type IN ('Text', 'Data', 'Mms')),
    content TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'Pending',
    valid_until TEXT,
    schedule_at TEXT,
    sim_number INTEGER,
    with_delivery_report INTEGER NOT NULL DEFAULT 0,
    priority INTEGER NOT NULL DEFAULT 0,
    is_hashed INTEGER NOT NULL DEFAULT 0,
    is_encrypted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    deleted_at TEXT,
    UNIQUE (ext_id, device_id)
);
CREATE INDEX messages_user_created ON messages(user_id, created_at, id);
CREATE INDEX messages_device_queue ON messages(device_id, state, schedule_at, priority, id);

CREATE TABLE message_recipients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    phone_number TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'Pending',
    error TEXT,
    UNIQUE (message_id, phone_number)
);

CREATE TABLE message_states (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    UNIQUE (message_id, state)
);

CREATE TABLE webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ext_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    event TEXT NOT NULL,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    UNIQUE (user_id, ext_id)
);
CREATE INDEX webhooks_device ON webhooks(device_id);

CREATE TABLE device_settings (
    user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    settings TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000')
);

CREATE TABLE tokens (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_use TEXT NOT NULL DEFAULT 'access' CHECK (token_use IN ('access', 'refresh')),
    parent_jti TEXT,
    rotated_to TEXT,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000')
);
CREATE INDEX tokens_user ON tokens(user_id);
CREATE INDEX tokens_parent ON tokens(parent_jti);
CREATE INDEX tokens_expires ON tokens(expires_at);

CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ext_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipient TEXT,
    sim_number INTEGER,
    content TEXT NOT NULL,
    is_encrypted INTEGER NOT NULL DEFAULT 1,
    received_at TEXT NOT NULL,
    uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000'),
    ingest_id TEXT,
    UNIQUE (ext_id, device_id)
);
CREATE INDEX inbox_device_received ON inbox(device_id, received_at);
CREATE INDEX inbox_received ON inbox(received_at);

CREATE TABLE inbox_attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
    part_id INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER,
    data BLOB NOT NULL,
    UNIQUE (message_id, part_id)
);

CREATE TABLE worker_locks (
    name TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TRIGGER users_update_time AFTER UPDATE ON users FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE users SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE id = NEW.id;
END;
CREATE TRIGGER devices_update_time AFTER UPDATE ON devices FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE devices SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE id = NEW.id;
END;
CREATE TRIGGER messages_update_time AFTER UPDATE ON messages FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE messages SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE id = NEW.id;
END;
CREATE TRIGGER webhooks_update_time AFTER UPDATE ON webhooks FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE webhooks SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE id = NEW.id;
END;
CREATE TRIGGER device_settings_update_time AFTER UPDATE ON device_settings FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE device_settings SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE user_id = NEW.user_id;
END;
CREATE TRIGGER tokens_update_time AFTER UPDATE ON tokens FOR EACH ROW
WHEN NEW.updated_at = OLD.updated_at BEGIN
    UPDATE tokens SET updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') || '000000' WHERE id = NEW.id;
END;
