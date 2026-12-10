package jwt

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/android-sms-gateway/server/internal/d1"
	"gorm.io/gorm"
)

func (r *Repository) nowExpression() any {
	if d1.IsDB(r.db) {
		return time.Now().UTC()
	}
	return gorm.Expr("NOW()")
}

func (r *Repository) rotateD1(ctx context.Context, currentJTI string, nextRefresh, nextAccess tokenModel) error {
	now := time.Now().UTC()
	statements := []d1.Statement{d1.SQL(`UPDATE tokens SET revoked_at = ?, rotated_to = ?
		WHERE id = ? AND token_use = 'refresh' AND revoked_at IS NULL AND expires_at >= ?`,
		now, nextRefresh.ID, currentJTI, now)}
	for _, next := range []tokenModel{nextRefresh, nextAccess} {
		statements = append(statements, d1.SQL(`INSERT INTO tokens (id, user_id, token_use, parent_jti, expires_at)
			SELECT ?, ?, ?, ?, ? FROM tokens WHERE id = ? AND rotated_to = ?`,
			next.ID, next.UserID, next.TokenUse, next.ParentJTI, next.ExpiresAt, currentJTI, nextRefresh.ID))
	}
	results, err := d1.Batch(ctx, r.db, statements...)
	if err != nil {
		return fmt.Errorf("can't rotate refresh token: %w", err)
	}
	if results[0].Changes > 0 {
		return nil
	}
	var current tokenModel
	err = r.db.WithContext(ctx).Where("id = ? AND token_use = ?", currentJTI, refreshToken).First(&current).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return ErrInvalidToken
	}
	if err != nil {
		return fmt.Errorf("can't read refresh token: %w", err)
	}
	if current.RevokedAt != nil {
		return ErrTokenReplay
	}
	return ErrInvalidToken
}
