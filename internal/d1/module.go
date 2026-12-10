package d1

import (
	"context"
	"database/sql"
	"os"

	"github.com/capcom6/go-infra-fx/db"
	"go.uber.org/fx"
	"gorm.io/gorm"
)

func StorageModule() fx.Option {
	endpoint := os.Getenv("DATABASE__D1_ENDPOINT")
	if endpoint == "" {
		return db.Module
	}
	return fx.Provide(func(lc fx.Lifecycle) (*sql.DB, *gorm.DB, error) {
		pool, orm, err := Open(endpoint)
		if err != nil {
			return nil, nil, err
		}
		lc.Append(fx.Hook{OnStop: func(context.Context) error { return pool.Close() }})
		return pool, orm, nil
	})
}
