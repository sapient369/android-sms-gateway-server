-- The existing Go gateway uses the auto-generated ID as its conflict target.
-- API replacements identify a webhook by (user_id, ext_id) instead.
CREATE TRIGGER webhook_replace_by_account
BEFORE INSERT ON webhooks
WHEN EXISTS (SELECT 1 FROM webhooks WHERE user_id = NEW.user_id AND ext_id = NEW.ext_id)
BEGIN
    UPDATE webhooks SET
        device_id = NEW.device_id,
        url = NEW.url,
        event = NEW.event,
        deleted_at = NEW.deleted_at,
        updated_at = NEW.updated_at
    WHERE user_id = NEW.user_id AND ext_id = NEW.ext_id;
    SELECT RAISE(IGNORE);
END;
