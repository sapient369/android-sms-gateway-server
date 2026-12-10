package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
)

// Compare the JSON we read with the stored version to avoid losing a concurrent
// settings patch. D1 can't hold a SQL transaction across the Go-side merge.
func (r *repository) updateD1(settings *DeviceSettings) (*DeviceSettings, error) {
	const maxAttempts = 8
	for range maxAttempts {
		var before string
		err := r.db.Raw("SELECT settings FROM device_settings WHERE user_id = ?", settings.UserID).Row().Scan(&before)
		exists := err == nil
		if !exists && !errors.Is(err, sql.ErrNoRows) {
			return nil, fmt.Errorf("failed to read device settings: %w", err)
		}
		source := map[string]any{}
		if exists {
			if err := json.Unmarshal([]byte(before), &source); err != nil {
				return nil, fmt.Errorf("failed to decode device settings: %w", err)
			}
		}
		merged, err := appendMap(source, settings.Settings, rules)
		if err != nil {
			return nil, err
		}
		after, err := json.Marshal(merged)
		if err != nil {
			return nil, err
		}
		update := r.db.Exec(`INSERT INTO device_settings (user_id, settings) VALUES (?, ?)
			ON CONFLICT (user_id) DO UPDATE SET settings = excluded.settings WHERE device_settings.settings = ?`,
			settings.UserID, string(after), before)
		if update.Error != nil {
			return nil, fmt.Errorf("failed to write device settings: %w", update.Error)
		}
		if update.RowsAffected > 0 {
			settings.Settings = merged
			return settings, nil
		}
	}
	return nil, errors.New("device settings changed during update")
}
