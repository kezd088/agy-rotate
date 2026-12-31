package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

const accountCols = `email, refresh_token, access_token, access_expiry, project, tier_id, tier_name, paid_tier,
	status, status_detail, validation_url, enabled, note, quota, checked_at, last_used_at, created_at, updated_at, proxy_url,
	priority, max_concurrency, weight, load_factor, routing_off`

func scanAccount(row interface{ Scan(...any) error }) (model.Account, error) {
	var (
		a                                                     model.Account
		quota                                                 sql.NullString
		accessExpiry, checkedAt, lastUsedAt, created, updated sql.NullInt64
	)
	err := row.Scan(&a.Email, &a.RefreshToken, &a.AccessToken, &accessExpiry, &a.Project, &a.TierID, &a.TierName,
		&a.PaidTier, &a.Status, &a.StatusDetail, &a.ValidationURL, &a.Enabled, &a.Note, &quota,
		&checkedAt, &lastUsedAt, &created, &updated, &a.ProxyURL, &a.Priority, &a.MaxConcurrency, &a.Weight, &a.LoadFactor, &a.RoutingOff)
	if err != nil {
		return model.Account{}, err
	}
	if quota.Valid {
		a.Quota = new(model.Quota)
		if err := json.Unmarshal([]byte(quota.String), a.Quota); err != nil {
			return model.Account{}, fmt.Errorf("store: 解析 %s 的额度数据: %w", a.Email, err)
		}
	}
	a.AccessExpiry = fromNanos(accessExpiry)
	a.CheckedAt = fromNanos(checkedAt)
	a.LastUsedAt = fromNanos(lastUsedAt)
	a.CreatedAt = fromNanos(created)
	a.UpdatedAt = fromNanos(updated)
	return a, nil
}

// ListAccounts 按 Email 排序返回全部账号。
func (s *Store) ListAccounts(ctx context.Context) ([]model.Account, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+accountCols+` FROM accounts ORDER BY email`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Account{}
	for rows.Next() {
		a, err := scanAccount(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *Store) GetAccount(ctx context.Context, email string) (model.Account, error) {
	a, err := scanAccount(s.db.QueryRowContext(ctx, `SELECT `+accountCols+` FROM accounts WHERE email = ?`, email))
	if errors.Is(err, sql.ErrNoRows) {
		return model.Account{}, model.ErrNotFound
	}
	return a, err
}

func (s *Store) UpsertAccount(ctx context.Context, a model.Account) error {
	return upsertAccount(ctx, s.db, a)
}

func (s *Store) UpsertAccounts(ctx context.Context, accounts []model.Account) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		for _, a := range accounts {
			if err := upsertAccount(ctx, tx, a); err != nil {
				return err
			}
		}
		return nil
	})
}

type executor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func upsertAccount(ctx context.Context, db executor, a model.Account) error {
	var quota any
	if a.Quota != nil {
		b, err := json.Marshal(a.Quota)
		if err != nil {
			return err
		}
		quota = string(b)
	}
	_, err := db.ExecContext(ctx, `REPLACE INTO accounts (`+accountCols+`)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.Email, a.RefreshToken, a.AccessToken, nanos(a.AccessExpiry), a.Project, a.TierID, a.TierName,
		a.PaidTier, a.Status, a.StatusDetail, a.ValidationURL, a.Enabled, a.Note, quota,
		nanos(a.CheckedAt), nanos(a.LastUsedAt), nanos(a.CreatedAt), nanos(a.UpdatedAt), a.ProxyURL,
		a.Priority, a.MaxConcurrency, a.Weight, a.LoadFactor, a.RoutingOff)
	return err
}

func (s *Store) DeleteAccount(ctx context.Context, email string) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM accounts WHERE email = ?`, email)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return model.ErrNotFound
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM cooldowns WHERE email = ?`, email); err != nil {
			return err
		}
		for _, g := range model.Groups {
			if _, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ? AND value = ?`, g.CurrentKey(), email); err != nil {
				return err
			}
		}
		return nil
	})
}

// ListCooldowns 按 (Email, Group) 排序返回全部冷却记录，包括已过期的。
func (s *Store) ListCooldowns(ctx context.Context) ([]model.Cooldown, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT email, grp, until, reason FROM cooldowns ORDER BY email, grp`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.Cooldown{}
	for rows.Next() {
		var (
			c     model.Cooldown
			until sql.NullInt64
		)
		if err := rows.Scan(&c.Email, &c.Group, &until, &c.Reason); err != nil {
			return nil, err
		}
		c.Until = fromNanos(until)
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) PutCooldown(ctx context.Context, c model.Cooldown) error {
	_, err := s.db.ExecContext(ctx, `REPLACE INTO cooldowns (email, grp, until, reason) VALUES (?, ?, ?, ?)`,
		c.Email, c.Group, nanos(c.Until), c.Reason)
	return err
}

func (s *Store) DeleteCooldown(ctx context.Context, email string, g model.Group) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM cooldowns WHERE email = ? AND grp = ?`, email, g)
	return err
}

func (s *Store) AddEvent(ctx context.Context, e model.Event) (int64, error) {
	res, err := s.db.ExecContext(ctx, `INSERT INTO events (time, kind, email, grp, detail) VALUES (?, ?, ?, ?, ?)`,
		nanos(e.Time), e.Kind, e.Email, e.Group, e.Detail)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// RecentEvents 按时间倒序（同一时间按 ID 倒序）返回最近 limit 条；limit <= 0 时返回空。
func (s *Store) RecentEvents(ctx context.Context, limit int) ([]model.Event, error) {
	out := []model.Event{}
	if limit <= 0 {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, time, kind, email, grp, detail FROM events ORDER BY time DESC, id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			e  model.Event
			at sql.NullInt64
		)
		if err := rows.Scan(&e.ID, &at, &e.Kind, &e.Email, &e.Group, &e.Detail); err != nil {
			return nil, err
		}
		e.Time = fromNanos(at)
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) AddRequest(ctx context.Context, r model.RequestLog) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO requests
		(time, email, model, grp, method, status, duration_ms, try, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		nanos(r.Time), r.Email, r.Model, r.Group, r.Method, r.Status, r.DurationMS, r.Try, r.Via)
	return err
}

// AddKeyUsage 把用量增量累加到 (KeyID, Day, Model) 行；last_used_at 取较新的时间。
func (s *Store) AddKeyUsage(ctx context.Context, u model.KeyUsage) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO key_usage
		(key_id, day, model, requests, errors, prompt_tokens, completion_tokens, total_tokens, last_used_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (key_id, day, model) DO UPDATE SET
			requests = requests + excluded.requests,
			errors = errors + excluded.errors,
			prompt_tokens = prompt_tokens + excluded.prompt_tokens,
			completion_tokens = completion_tokens + excluded.completion_tokens,
			total_tokens = total_tokens + excluded.total_tokens,
			last_used_at = MAX(COALESCE(last_used_at, excluded.last_used_at), COALESCE(excluded.last_used_at, last_used_at))`,
		u.KeyID, u.Day, u.Model, u.Requests, u.Errors, u.PromptTokens, u.CompletionTokens, u.TotalTokens, nanos(u.LastUsedAt))
	return err
}

// ListKeyUsage 返回全部 Key 用量行，按 KeyID、日期、模型排序。
func (s *Store) ListKeyUsage(ctx context.Context) ([]model.KeyUsage, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT key_id, day, model, requests, errors, prompt_tokens, completion_tokens, total_tokens, last_used_at
		FROM key_usage ORDER BY key_id, day, model`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []model.KeyUsage{}
	for rows.Next() {
		var (
			u        model.KeyUsage
			lastUsed sql.NullInt64
		)
		if err := rows.Scan(&u.KeyID, &u.Day, &u.Model, &u.Requests, &u.Errors, &u.PromptTokens, &u.CompletionTokens, &u.TotalTokens, &lastUsed); err != nil {
			return nil, err
		}
		u.LastUsedAt = fromNanos(lastUsed)
		out = append(out, u)
	}
	return out, rows.Err()
}

// RequestCounts 统计时间不早于 since 的请求；since 为零值时统计全部。
func (s *Store) RequestCounts(ctx context.Context, since time.Time) (map[string]model.RequestCount, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT email, COUNT(*), SUM(status >= 400 OR status = 0)
		FROM requests WHERE time >= ? GROUP BY email`, bound(since))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]model.RequestCount{}
	for rows.Next() {
		var (
			email string
			c     model.RequestCount
		)
		if err := rows.Scan(&email, &c.Total, &c.Errors); err != nil {
			return nil, err
		}
		out[email] = c
	}
	return out, rows.Err()
}

// LastUses 返回每个分组最近一次成功的请求用的账号。
func (s *Store) LastUses(ctx context.Context) (map[model.Group]model.LastUse, error) {
	// SQLite 里和 MAX 一起取的列来自最大的那一行
	rows, err := s.db.QueryContext(ctx, `SELECT grp, email, MAX(time) FROM requests
		WHERE grp != '' AND status BETWEEN 200 AND 299 GROUP BY grp`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[model.Group]model.LastUse{}
	for rows.Next() {
		var (
			g  model.Group
			u  model.LastUse
			at sql.NullInt64
		)
		if err := rows.Scan(&g, &u.Email, &at); err != nil {
			return nil, err
		}
		u.Time = fromNanos(at)
		out[g] = u
	}
	return out, rows.Err()
}

func (s *Store) AddCall(ctx context.Context, c model.Call) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO calls
		(time, key_id, model, email, status, failed, duration_ms, first_ms, prompt_tokens, completion_tokens, total_tokens, error)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		nanos(c.Time), c.KeyID, c.Model, c.Email, c.Status, c.Failed, c.DurationMS, c.FirstMS,
		c.PromptTokens, c.CompletionTokens, c.TotalTokens, c.Error)
	return err
}

// ListCalls 按时间倒序返回符合条件的调用，和总数。
func (s *Store) ListCalls(ctx context.Context, f model.CallFilter) (model.CallPage, error) {
	page := model.CallPage{Calls: []model.Call{}}
	where, args := "time >= ?", []any{bound(f.Since)}
	in := func(column string, values []string) {
		if len(values) == 0 {
			return
		}
		where += " AND " + column + " IN (?" + strings.Repeat(", ?", len(values)-1) + ")"
		for _, v := range values {
			args = append(args, v)
		}
	}
	in("key_id", f.KeyIDs)
	in("model", f.Models)
	if f.Query != "" {
		where += " AND instr(lower(model || char(10) || email || char(10) || error), lower(?)) > 0"
		args = append(args, f.Query)
	}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*), COALESCE(SUM(failed), 0) FROM calls WHERE `+where, args...).
		Scan(&page.Total, &page.Errors); err != nil {
		return page, err
	}
	if f.Failed != nil {
		where += " AND failed = ?"
		args = append(args, *f.Failed)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id, time, key_id, model, email, status, failed, duration_ms, first_ms,
		prompt_tokens, completion_tokens, total_tokens, error FROM calls
		WHERE `+where+` ORDER BY time DESC, id DESC LIMIT ?`, append(args, f.Limit)...)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var (
			c  model.Call
			at sql.NullInt64
		)
		if err := rows.Scan(&c.ID, &at, &c.KeyID, &c.Model, &c.Email, &c.Status, &c.Failed, &c.DurationMS, &c.FirstMS,
			&c.PromptTokens, &c.CompletionTokens, &c.TotalTokens, &c.Error); err != nil {
			return page, err
		}
		c.Time = fromNanos(at)
		page.Calls = append(page.Calls, c)
	}
	return page, rows.Err()
}

// CallHours 返回 since 到 until 每小时的调用，没有调用的小时也有一条；早于第一条记录的小时不返回。
func (s *Store) CallHours(ctx context.Context, since, until time.Time) ([]model.CallHour, error) {
	out := []model.CallHour{}
	var first sql.NullInt64
	if err := s.db.QueryRowContext(ctx, `SELECT MIN(time) FROM calls`).Scan(&first); err != nil || !first.Valid {
		return out, err
	}
	at := since.Truncate(time.Hour)
	if from := fromNanos(first).Truncate(time.Hour); from.After(at) {
		at = from
	}
	rows, err := s.db.QueryContext(ctx, `SELECT time / ?, COUNT(*), SUM(failed),
		CAST(COALESCE(AVG(CASE WHEN NOT failed AND first_ms > 0 THEN first_ms END), 0) AS INTEGER)
		FROM calls WHERE time >= ? GROUP BY 1`, int64(time.Hour), bound(at))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	got := map[int64]model.CallHour{}
	for rows.Next() {
		var (
			hour int64
			h    model.CallHour
		)
		if err := rows.Scan(&hour, &h.Requests, &h.Errors, &h.FirstMS); err != nil {
			return nil, err
		}
		got[hour] = h
	}
	for ; !at.After(until); at = at.Add(time.Hour) {
		h := got[at.UnixNano()/int64(time.Hour)]
		h.Time = at
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *Store) Prune(ctx context.Context, before time.Time) error {
	at := bound(before)
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM requests WHERE time < ?`, at); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM calls WHERE time < ?`, at); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM events WHERE time < ?`, at)
		return err
	})
}

func (s *Store) GetSetting(ctx context.Context, key string) (string, error) {
	var v string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key = ?`, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return v, err
}

const setSettingSQL = `REPLACE INTO settings (key, value) VALUES (?, ?)`

func (s *Store) SetCurrent(ctx context.Context, groups []model.Group, email string) error {
	return s.inTx(ctx, func(tx *sql.Tx) error {
		for _, g := range groups {
			if _, err := tx.ExecContext(ctx, setSettingSQL, g.CurrentKey(), email); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, setSettingSQL, key, value)
	return err
}
