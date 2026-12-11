ALTER TABLE dashboard_sms ADD COLUMN from_composer INTEGER NOT NULL DEFAULT 0 CHECK (from_composer IN (0, 1));

-- Before this migration only the dashboard composer saved outgoing text.
UPDATE dashboard_sms SET from_composer = 1 WHERE outbound_id IS NOT NULL AND body IS NOT NULL;

-- Recover recent API texts that the queue still holds in plaintext.
UPDATE dashboard_sms AS s SET body = json_extract(m.content, '$.text')
FROM messages AS m
WHERE s.outbound_id = m.id AND s.body IS NULL
  AND s.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days')
  AND m.type = 'Text' AND m.is_encrypted = 0 AND m.is_hashed = 0 AND m.deleted_at IS NULL
  AND CASE WHEN json_valid(m.content) THEN json_type(m.content, '$.text') END = 'text';

DROP TRIGGER dashboard_sms_outgoing;
CREATE TRIGGER dashboard_sms_outgoing AFTER INSERT ON message_recipients
WHEN NEW.phone_number GLOB '+[1-9]*' AND substr(NEW.phone_number, 2) NOT GLOB '*[^0-9]*'
BEGIN
    INSERT INTO dashboard_sms (user_id, number, direction, created_at, outbound_id, body)
    SELECT user_id, NEW.phone_number, 'outgoing', replace(substr(created_at, 1, 23), ' ', 'T') || 'Z', id,
        CASE WHEN type = 'Text' AND is_hashed = 0 AND json_valid(content)
             THEN CASE WHEN json_type(content, '$.text') = 'text' THEN json_extract(content, '$.text') END
        END
    FROM messages WHERE id = NEW.message_id AND is_encrypted = 0;
END;

DROP TRIGGER dashboard_capture_send;
CREATE TRIGGER dashboard_capture_send AFTER INSERT ON dashboard_sms
WHEN NEW.body IS NOT NULL AND EXISTS (
    SELECT 1 FROM messages m JOIN dashboard_send_requests r
      ON r.user_id = m.user_id AND r.request_id = m.ext_id AND r.device_id = m.device_id
    WHERE m.id = NEW.outbound_id AND r.number = NEW.number AND r.body = NEW.body
)
BEGIN
    UPDATE dashboard_sms SET from_composer = 1 WHERE id = NEW.id;
    DELETE FROM dashboard_send_requests WHERE user_id = NEW.user_id
      AND (device_id, request_id) = (SELECT device_id, ext_id FROM messages WHERE id = NEW.outbound_id);
END;
