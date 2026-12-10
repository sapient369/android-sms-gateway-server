// Package d1 connects the gateway's database layer to a private Worker binding.
package d1

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"gorm.io/driver/sqlite"
	"gorm.io/gorm"
)

const Dialect = "d1"

const timestampFormat = "2006-01-02 15:04:05.000000000"

// Statement is one parameterized SQLite statement in an atomic D1 batch.
type Statement struct {
	SQL  string `json:"sql"`
	Args []any  `json:"args,omitempty"`
}

func SQL(query string, args ...any) Statement {
	return Statement{SQL: query, Args: args}
}

type Result struct {
	Columns []string            `json:"columns"`
	Rows    [][]json.RawMessage `json:"rows"`
	Changes int64               `json:"changes"`
	LastID  int64               `json:"lastId"`
}

type client struct {
	endpoint string
	http     *http.Client
}

func Open(endpoint string) (*sql.DB, *gorm.DB, error) {
	address, err := url.Parse(endpoint)
	if err != nil || (address.Scheme != "http" && address.Scheme != "https") || address.Host == "" || address.User != nil {
		return nil, nil, errors.New("invalid D1 binding endpoint")
	}
	pool := sql.OpenDB(&connector{client{endpoint: address.String(), http: &http.Client{Timeout: 30 * time.Second}}})
	orm, err := gorm.Open(dialector{sqlite.Dialector{Conn: pool}}, &gorm.Config{
		SkipDefaultTransaction: true,
		NowFunc:                func() time.Time { return time.Now().UTC() },
	})
	if err != nil {
		_ = pool.Close()
		return nil, nil, fmt.Errorf("open D1: %w", err)
	}
	return pool, orm, nil
}

type dialector struct{ sqlite.Dialector }

func (dialector) Name() string { return Dialect }

func IsDB(db *gorm.DB) bool { return db.Dialector.Name() == Dialect }

// Batch runs all statements together. Interactive database/sql transactions
// deliberately aren't supported because D1 transactions are scoped to a batch.
func Batch(ctx context.Context, db *gorm.DB, statements ...Statement) ([]Result, error) {
	pool, err := db.DB()
	if err != nil {
		return nil, err
	}
	connection, ok := pool.Driver().(*connector)
	if !ok {
		return nil, errors.New("D1 batch requires a D1 connection")
	}
	return connection.run(ctx, statements)
}

func (c client) run(ctx context.Context, statements []Statement) ([]Result, error) {
	if len(statements) == 0 {
		return nil, nil
	}
	for i := range statements {
		args := make([]any, len(statements[i].Args))
		for j, input := range statements[i].Args {
			value, err := driver.DefaultParameterConverter.ConvertValue(input)
			if err != nil {
				return nil, fmt.Errorf("convert D1 parameter: %w", err)
			}
			switch value := value.(type) {
			case time.Time:
				args[j] = value.UTC().Format(timestampFormat)
			case []byte:
				args[j] = struct {
					Bytes []byte `json:"bytes"`
				}{Bytes: value}
			default:
				args[j] = value
			}
		}
		statements[i].Args = args
	}
	body, err := json.Marshal(statements)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := c.http.Do(request)
	if err != nil {
		return nil, fmt.Errorf("reach D1 binding: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusConflict {
		return nil, gorm.ErrDuplicatedKey
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("D1 statement failed (HTTP %d)", response.StatusCode)
	}
	var results []Result
	if err := json.NewDecoder(response.Body).Decode(&results); err != nil {
		return nil, fmt.Errorf("decode D1 results: %w", err)
	}
	if len(results) != len(statements) {
		return nil, errors.New("unexpected D1 result count")
	}
	return results, nil
}

type connector struct{ client }

func (c *connector) Connect(context.Context) (driver.Conn, error) { return &conn{c.client}, nil }
func (c *connector) Driver() driver.Driver                        { return c }
func (c *connector) Open(string) (driver.Conn, error)             { return c.Connect(context.Background()) }

type conn struct{ client }

func (c *conn) Close() error { return nil }

func (c *conn) Prepare(string) (driver.Stmt, error) {
	return nil, errors.New("use D1 query parameters directly")
}

func (c *conn) Begin() (driver.Tx, error) { return nil, errors.New("use a D1 batch for transactions") }

func (c *conn) Ping(ctx context.Context) error {
	_, err := c.run(ctx, []Statement{SQL("SELECT 1")})
	return err
}

func (c *conn) QueryContext(ctx context.Context, query string, params []driver.NamedValue) (driver.Rows, error) {
	// GORM probes sqlite_version() to decide whether to use RETURNING. D1
	// supports RETURNING but blocks this introspection function.
	if strings.EqualFold(strings.TrimSpace(query), "select sqlite_version()") {
		query = "SELECT '3.35.0'"
	}
	results, err := c.run(ctx, []Statement{SQL(query, values(params)...)})
	if err != nil {
		return nil, err
	}
	return &rows{result: results[0]}, nil
}

func (c *conn) ExecContext(ctx context.Context, query string, params []driver.NamedValue) (driver.Result, error) {
	results, err := c.run(ctx, []Statement{SQL(query, values(params)...)})
	if err != nil {
		return nil, err
	}
	return results[0], nil
}

func values(params []driver.NamedValue) []any {
	args := make([]any, len(params))
	for i, param := range params {
		args[i] = param.Value
	}
	return args
}

func (r Result) LastInsertId() (int64, error) { return r.LastID, nil }
func (r Result) RowsAffected() (int64, error) { return r.Changes, nil }

type rows struct {
	result Result
	next   int
}

func (r *rows) Columns() []string { return r.result.Columns }
func (r *rows) Close() error      { return nil }

func (r *rows) Next(dest []driver.Value) error {
	if r.next >= len(r.result.Rows) {
		return io.EOF
	}
	row := r.result.Rows[r.next]
	r.next++
	if len(row) != len(dest) {
		return errors.New("unexpected D1 row width")
	}
	for i, raw := range row {
		value, err := decodeValue(r.result.Columns[i], raw)
		if err != nil {
			return err
		}
		dest[i] = value
	}
	return nil
}

func decodeValue(column string, raw json.RawMessage) (driver.Value, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	switch value := value.(type) {
	case nil, bool:
		return value, nil
	case json.Number:
		if integer, err := value.Int64(); err == nil {
			return integer, nil
		}
		return value.Float64()
	case string:
		_, name, aliased := strings.Cut(column, "__")
		if aliased {
			column = name
		}
		switch column {
		case "created_at", "updated_at", "deleted_at", "last_seen", "valid_until", "schedule_at", "expires_at", "revoked_at", "received_at", "uploaded_at":
			return time.Parse(timestampFormat, value)
		default:
			return value, nil
		}
	case []any:
		var blob []uint8
		if err := json.Unmarshal(raw, &blob); err != nil {
			return nil, err
		}
		return blob, nil
	default:
		return nil, fmt.Errorf("unsupported D1 column %q", column)
	}
}
