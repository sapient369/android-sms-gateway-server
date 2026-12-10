package locker

import (
	"context"
	"database/sql"
	"time"

	"github.com/google/uuid"
)

type d1Locker struct {
	db    *sql.DB
	owner string
}

func newD1Locker(db *sql.DB) (Locker, error) {
	owner, err := uuid.NewRandom()
	if err != nil {
		return nil, err
	}
	return &d1Locker{db: db, owner: owner.String()}, nil
}

func (l *d1Locker) AcquireLock(ctx context.Context, key string) error {
	const lease = time.Hour
	now := time.Now()
	result, err := l.db.ExecContext(ctx, `INSERT INTO worker_locks (name, owner, expires_at) VALUES (?, ?, ?)
		ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
		WHERE worker_locks.expires_at <= ?`, key, l.owner, now.Add(lease).Unix(), now.Unix())
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err == nil && changed == 0 {
		return ErrLockNotAcquired
	}
	return err
}

func (l *d1Locker) ReleaseLock(ctx context.Context, key string) error {
	_, err := l.db.ExecContext(ctx, "DELETE FROM worker_locks WHERE name = ? AND owner = ?", key, l.owner)
	return err
}

func (l *d1Locker) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := l.db.ExecContext(ctx, "DELETE FROM worker_locks WHERE owner = ?", l.owner)
	return err
}
