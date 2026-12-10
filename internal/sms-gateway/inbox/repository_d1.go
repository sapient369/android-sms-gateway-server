package inbox

import (
	"context"
	"fmt"

	"github.com/android-sms-gateway/server/internal/d1"
	"github.com/google/uuid"
)

func (r *Repository) insertD1(ctx context.Context, messages []*messageModel) error {
	batchID, err := uuid.NewRandom()
	if err != nil {
		return err
	}
	statements := make([]d1.Statement, 0, len(messages))
	for index, msg := range messages {
		ingestID := fmt.Sprintf("%s:%d", batchID, index)
		statements = append(statements, d1.SQL(`INSERT INTO inbox
			(ext_id, device_id, type, sender, recipient, sim_number, content, is_encrypted, received_at, ingest_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (ext_id, device_id) DO NOTHING`, msg.ExtID,
			msg.DeviceID, msg.Type, msg.Sender, msg.Recipient, msg.SimNumber, msg.Content, msg.IsEncrypted,
			msg.ReceivedAt, ingestID))
		for _, attachment := range msg.Attachments {
			statements = append(statements, d1.SQL(`INSERT INTO inbox_attachments
				(message_id, part_id, content_type, name, size, data)
				SELECT id, ?, ?, ?, ?, ? FROM inbox WHERE ext_id = ? AND device_id = ? AND ingest_id = ?`,
				attachment.PartID, attachment.ContentType, attachment.Name, attachment.Size, attachment.Data,
				msg.ExtID, msg.DeviceID, ingestID))
		}
	}
	if _, err := d1.Batch(ctx, r.db, statements...); err != nil {
		return fmt.Errorf("failed to insert inbox message batch: %w", err)
	}
	return nil
}
