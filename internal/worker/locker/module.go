package locker

import (
	"context"
	"database/sql"

	"github.com/android-sms-gateway/server/internal/d1"
	"github.com/go-core-fx/logger"
	"go.uber.org/fx"
	"gorm.io/gorm"
)

func Module() fx.Option {
	const timeoutSeconds = 10

	return fx.Module(
		"locker",
		logger.WithNamedLogger("locker"),
		fx.Provide(func(db *sql.DB, orm *gorm.DB) (Locker, error) {
			if d1.IsDB(orm) {
				return newD1Locker(db)
			}
			return NewMySQLLocker(db, "worker:", timeoutSeconds), nil
		}),
		fx.Invoke(func(locker Locker, lc fx.Lifecycle) {
			lc.Append(fx.Hook{
				OnStart: func(_ context.Context) error {
					return nil
				},
				OnStop: func(_ context.Context) error {
					return locker.Close()
				},
			})
		}),
	)
}
