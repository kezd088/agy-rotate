package store

import (
	"context"
	"database/sql"

	"github.com/riba2534/agy-rotate/internal/model"
)

// ListAPIKeys 返回看板里新建的调用方 Key，按创建先后排。
func (s *Store) ListAPIKeys(ctx context.Context) ([]model.APIKey, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, key, enabled, created_at FROM api_keys ORDER BY created_at, id`)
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
		if err := rows.Scan(&k.ID, &k.Key, &k.Enabled, &created); err != nil {
			return nil, err
		}
		k.CreatedAt = fromNanos(created)
		out = append(out, k)
	}
	return out, rows.Err()
}

// CreateAPIKey 把 Key 和它的名称、分组一起存下。
func (s *Store) CreateAPIKey(ctx context.Context, k model.APIKey, label model.KeyLabel) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO api_keys (id, key, enabled, created_at) VALUES (?, ?, ?, ?)`,
			k.ID, k.Key, k.Enabled, nanos(k.CreatedAt)); err != nil {
			return err
		}
		return putKeyLabel(ctx, tx, label)
	})
}

func (s *Store) SetAPIKeyEnabled(ctx context.Context, id string, enabled bool) error {
	return s.execOne(ctx, `UPDATE api_keys SET enabled = ? WHERE id = ?`, enabled, id)
}

func (s *Store) DeleteAPIKey(ctx context.Context, id string) error {
	return s.execOne(ctx, `DELETE FROM api_keys WHERE id = ?`, id)
}

func (s *Store) ListKeyLabels(ctx context.Context) ([]model.KeyLabel, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT key_id, name, grp FROM key_labels ORDER BY key_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.KeyLabel{}
	for rows.Next() {
		var l model.KeyLabel
		if err := rows.Scan(&l.KeyID, &l.Name, &l.Group); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// PutKeyLabels 一次存下几把 Key 的名称和分组，要么都成，要么都不变。
func (s *Store) PutKeyLabels(ctx context.Context, labels []model.KeyLabel) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		for _, l := range labels {
			if err := putKeyLabel(ctx, tx, l); err != nil {
				return err
			}
		}
		return nil
	})
}

func putKeyLabel(ctx context.Context, tx *sql.Tx, l model.KeyLabel) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO key_labels (key_id, name, grp) VALUES (?, ?, ?)
		ON CONFLICT (key_id) DO UPDATE SET name = excluded.name, grp = excluded.grp`, l.KeyID, l.Name, l.Group)
	return err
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
