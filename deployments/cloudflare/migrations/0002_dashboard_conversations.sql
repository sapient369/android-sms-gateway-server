CREATE TABLE dashboard_sms_hooks (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    capability_hash TEXT NOT NULL UNIQUE,
    ready_at INTEGER,
    import_requested_at INTEGER
);

CREATE TABLE dashboard_sms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
    body TEXT,
    created_at TEXT NOT NULL,
    outbound_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
    inbound_key TEXT,
    UNIQUE (outbound_id, number),
    UNIQUE (user_id, inbound_key)
);

CREATE INDEX dashboard_sms_by_number ON dashboard_sms(user_id, number, created_at DESC, id DESC);
CREATE INDEX dashboard_sms_retention ON dashboard_sms(created_at);

-- Capture the recipient before SMSGate hashes its processed records. API
-- submissions keep metadata here, including verification SMS from other sites.
CREATE TRIGGER dashboard_sms_outgoing AFTER INSERT ON message_recipients
WHEN NEW.phone_number GLOB '+[1-9]*' AND substr(NEW.phone_number, 2) NOT GLOB '*[^0-9]*'
BEGIN
    INSERT INTO dashboard_sms (user_id, number, direction, created_at, outbound_id)
    SELECT user_id, NEW.phone_number, 'outgoing', replace(substr(created_at, 1, 23), ' ', 'T') || 'Z', id
    FROM messages WHERE id = NEW.message_id AND is_encrypted = 0;
END;

INSERT INTO dashboard_sms (user_id, number, direction, created_at, outbound_id)
SELECT m.user_id, r.phone_number, 'outgoing', replace(substr(m.created_at, 1, 23), ' ', 'T') || 'Z', m.id
FROM messages m JOIN message_recipients r ON r.message_id = m.id
WHERE m.is_encrypted = 0 AND m.is_hashed = 0 AND r.phone_number GLOB '+[1-9]*'
  AND substr(r.phone_number, 2) NOT GLOB '*[^0-9]*'
  AND m.created_at >= strftime('%Y-%m-%d %H:%M:%f', 'now', '-30 days');
