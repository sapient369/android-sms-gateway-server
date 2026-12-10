-- Pin an unconfirmed dashboard submission to its original device and payload.
CREATE TABLE dashboard_send_requests (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    number TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, request_id)
);
CREATE INDEX dashboard_send_expiry ON dashboard_send_requests(created_at);

-- The queue and its transcript commit in the same D1 transaction. Only a
-- matching dashboard request may contribute plaintext to the archive.
CREATE TRIGGER dashboard_capture_send AFTER INSERT ON dashboard_sms
WHEN NEW.outbound_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM messages m JOIN dashboard_send_requests r
      ON r.user_id = m.user_id AND r.request_id = m.ext_id AND r.device_id = m.device_id
    WHERE m.id = NEW.outbound_id AND r.number = NEW.number
)
BEGIN
    UPDATE dashboard_sms SET body = (
        SELECT r.body FROM messages m JOIN dashboard_send_requests r
          ON r.user_id = m.user_id AND r.request_id = m.ext_id AND r.device_id = m.device_id
        WHERE m.id = NEW.outbound_id AND r.number = NEW.number AND m.type = 'Text'
          AND m.is_encrypted = 0 AND json_extract(m.content, '$.text') = r.body
    ) WHERE id = NEW.id;
    DELETE FROM dashboard_send_requests WHERE user_id = NEW.user_id
      AND (device_id, request_id) = (SELECT device_id, ext_id FROM messages WHERE id = NEW.outbound_id);
END;
