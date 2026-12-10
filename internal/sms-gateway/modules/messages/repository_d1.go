package messages

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"

	"github.com/android-sms-gateway/server/internal/d1"
	"gorm.io/gorm"
)

func (r *Repository) insertD1(message *messageModel) error {
	statements := []d1.Statement{d1.SQL(`INSERT INTO messages
		(user_id, device_id, ext_id, type, content, state, valid_until, schedule_at, sim_number,
		with_delivery_report, priority, is_hashed, is_encrypted)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		message.UserID, message.DeviceID, message.ExtID, message.Type, message.Content, message.State,
		message.ValidUntil, message.ScheduleAt, message.SimNumber, message.WithDeliveryReport,
		message.Priority, message.IsHashed, message.IsEncrypted)}
	for _, recipient := range message.Recipients {
		statements = append(statements, d1.SQL(`INSERT INTO message_recipients (message_id, phone_number, state, error)
			SELECT id, ?, ?, ? FROM messages WHERE ext_id = ? AND device_id = ?
			ON CONFLICT (message_id, phone_number) DO NOTHING`,
			recipient.PhoneNumber, recipient.State, recipient.Error, message.ExtID, message.DeviceID))
	}
	for _, state := range message.States {
		statements = append(statements, d1.SQL(`INSERT INTO message_states (message_id, state, updated_at)
			SELECT id, ?, ? FROM messages WHERE ext_id = ? AND device_id = ?
			ON CONFLICT (message_id, state) DO NOTHING`, state.State, state.UpdatedAt, message.ExtID, message.DeviceID))
	}
	results, err := d1.Batch(context.Background(), r.db, statements...)
	if errors.Is(err, gorm.ErrDuplicatedKey) {
		return ErrMessageAlreadyExists
	}
	if err != nil {
		return fmt.Errorf("failed to insert message: %w", err)
	}
	message.ID = uint64(results[0].LastID)
	return r.loadCreatedAt(message)
}

func (r *Repository) updateStateD1(message *messageModel) error {
	statements := []d1.Statement{d1.SQL("UPDATE messages SET state = ? WHERE id = ?", message.State, message.ID)}
	for _, state := range message.States {
		statements = append(statements, d1.SQL(`INSERT INTO message_states (message_id, state, updated_at)
			VALUES (?, ?, ?) ON CONFLICT (message_id, state) DO NOTHING`, message.ID, state.State, state.UpdatedAt))
	}
	for _, recipient := range message.Recipients {
		statements = append(statements, d1.SQL(`UPDATE message_recipients SET state = ?, error = ?
			WHERE message_id = ? AND phone_number = ?`, recipient.State, recipient.Error, message.ID, recipient.PhoneNumber))
	}
	if _, err := d1.Batch(context.Background(), r.db, statements...); err != nil {
		return fmt.Errorf("failed to update message state: %w", err)
	}
	return nil
}

func (r *Repository) hashProcessedD1(ctx context.Context, ids []uint64) (int64, error) {
	const pageSize = 75
	var updated int64
	hashPage := func(filter []uint64, after uint64) (uint64, error) {
		var messages []struct {
			ID      uint64
			Content *string
		}
		query := r.db.WithContext(ctx).Table("messages").
			Select(`id, coalesce(json_extract(content, '$.text'), json_extract(content, '$.data'),
				json_extract(content, '$.subject'), json_extract(content, '$.attachments')) AS content`).
			Where("id > ? AND is_hashed = 0 AND is_encrypted = 0 AND state NOT IN ('Pending','Cancelling')", after).
			Order("id").Limit(pageSize)
		if len(filter) > 0 {
			query = query.Where("id IN ?", filter)
		}
		if err := query.Find(&messages).Error; err != nil {
			return 0, err
		}
		for _, message := range messages {
			if message.Content == nil {
				continue
			}
			var recipients []messageRecipientModel
			if err := r.db.WithContext(ctx).Where("message_id = ?", message.ID).Find(&recipients).Error; err != nil {
				return 0, err
			}
			if len(recipients) == 0 {
				continue
			}
			statements := make([]d1.Statement, 0, len(recipients)+1)
			for _, recipient := range recipients {
				hash := sha256.Sum256([]byte(recipient.PhoneNumber))
				statements = append(statements, d1.SQL(`UPDATE message_recipients SET phone_number = ? WHERE id = ?
					AND EXISTS (SELECT 1 FROM messages WHERE id = ? AND is_hashed = 0 AND is_encrypted = 0
					AND state NOT IN ('Pending','Cancelling'))`, fmt.Sprintf("%x", hash[:8]), recipient.ID, message.ID))
			}
			hash := sha256.Sum256([]byte(*message.Content))
			statements = append(statements, d1.SQL(`UPDATE messages SET content = ?, is_hashed = 1
				WHERE id = ? AND is_hashed = 0 AND is_encrypted = 0 AND state NOT IN ('Pending','Cancelling')`,
				fmt.Sprintf("%x", hash), message.ID))
			results, err := d1.Batch(ctx, r.db, statements...)
			if err != nil {
				return 0, err
			}
			updated += results[len(results)-1].Changes
		}
		if len(messages) < pageSize {
			return 0, nil
		}
		return messages[len(messages)-1].ID, nil
	}
	if len(ids) > 0 {
		for chunk := range slices.Chunk(ids, pageSize) {
			if _, err := hashPage(chunk, 0); err != nil {
				return updated, err
			}
		}
		return updated, nil
	}
	var after uint64
	for {
		next, err := hashPage(nil, after)
		if err != nil || next == 0 {
			return updated, err
		}
		after = next
	}
}
