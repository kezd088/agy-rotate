package store

import (
	"context"
	"database/sql"

	"github.com/riba2534/agy-rotate/internal/model"
)

// ListAPIKeys 返回看板里新建的调用方 Key，按创建先后排。
func (s *Store) ListAPIKeys(ctx context.Context) ([]model.APIKey, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, key_hash, masked, enabled, created_at FROM api_keys ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.APIKey{}
	for rows.Next() {
		var (
			k       model.APIKey
			created sql.NullInt64
		)
		if err := rows.Scan(&k.ID, &k.Name, &k.Hash, &k.Masked, &k.Enabled, &created); err != nil {
			return nil, err
		}
		k.CreatedAt = fromNanos(created)
		out = append(out, k)
	}
	return out, rows.Err()
}

func (s *Store) CreateAPIKey(ctx context.Context, k model.APIKey) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO api_keys (id, name, key_hash, masked, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		k.ID, k.Name, k.Hash, k.Masked, k.Enabled, nanos(k.CreatedAt))
	return err
}

func (s *Store) SetAPIKeyEnabled(ctx context.Context, id string, enabled bool) error {
	return s.execOne(ctx, `UPDATE api_keys SET enabled = ? WHERE id = ?`, enabled, id)
}

func (s *Store) DeleteAPIKey(ctx context.Context, id string) error {
	return s.execOne(ctx, `DELETE FROM api_keys WHERE id = ?`, id)
}

// execOne 执行只该改到一行的语句，一行都没改到时返回 ErrNotFound。
func (s *Store) execOne(ctx context.Context, query string, args ...any) error {
	res, err := s.db.ExecContext(ctx, query, args...)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return model.ErrNotFound
	}
	return nil
}
