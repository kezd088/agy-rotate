package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

var ctx = context.Background()

func openTest(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "agy.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// utc 把账号里的全部时间转成 UTC，便于用 DeepEqual 比较（时区不同但时刻相同视为相等）。
func utc(a model.Account) model.Account {
	a.AccessExpiry = a.AccessExpiry.UTC()
	a.CheckedAt = a.CheckedAt.UTC()
	a.LastUsedAt = a.LastUsedAt.UTC()
	a.CreatedAt = a.CreatedAt.UTC()
	a.UpdatedAt = a.UpdatedAt.UTC()
	if a.Quota != nil {
		q := model.Quota{FetchedAt: a.Quota.FetchedAt.UTC()}
		for _, g := range a.Quota.Groups {
			g.Buckets = append([]model.Bucket(nil), g.Buckets...)
			for i := range g.Buckets {
				g.Buckets[i].ResetTime = g.Buckets[i].ResetTime.UTC()
			}
			q.Groups = append(q.Groups, g)
		}
		a.Quota = &q
	}
	return a
}

func sampleAccount(email string) model.Account {
	cst := time.FixedZone("CST", 8*3600)
	base := time.Date(2026, 12, 20, 18, 30, 15, 123456789, cst)
	return model.Account{
		Email:          email,
		RefreshToken:   "1//refresh-" + email,
		AccessToken:    "ya29.access-" + email,
		AccessExpiry:   base.Add(time.Hour),
		Project:        "proj-123",
		TierID:         "g1-pro-tier",
		TierName:       "Gemini Code Assist Pro",
		PaidTier:       "Google AI Pro",
		Status:         model.StatusValidationRequired,
		StatusDetail:   "需要验证",
		ValidationURL:  "https://accounts.google.com/verify",
		Enabled:        true,
		Note:           "P20 印度",
		Priority:       3,
		MaxConcurrency: 5,
		Weight:         4,
		LoadFactor:     1.5,
		RoutingOff:     true,
		Quota: &model.Quota{FetchedAt: base, Groups: []model.GroupQuota{
			{Group: model.GroupGemini, DisplayName: "Gemini Models", Buckets: []model.Bucket{
				{BucketID: "gemini-weekly", Window: "weekly", Remaining: 0.99943167, ResetTime: base.Add(72 * time.Hour)},
				{BucketID: "gemini-5h", Window: "5h", Remaining: 1, ResetTime: base.Add(5 * time.Hour)},
			}},
			{Group: model.Group3P, DisplayName: "Claude and GPT models", Buckets: []model.Bucket{
				{BucketID: "3p-weekly", Window: "weekly", Remaining: 0.25},
			}},
		}},
		CheckedAt:  base.Add(-time.Minute),
		LastUsedAt: time.Now(), // 带单调时钟读数
		CreatedAt:  base.Add(-48 * time.Hour),
		UpdatedAt:  base,
	}
}

func TestAccountRoundTrip(t *testing.T) {
	s := openTest(t)
	want := sampleAccount("a@x.com")
	if err := s.UpsertAccount(ctx, want); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetAccount(ctx, "a@x.com")
	if err != nil {
		t.Fatal(err)
	}
	if !got.LastUsedAt.Equal(want.LastUsedAt) || !got.Quota.Groups[0].Buckets[0].ResetTime.Equal(want.Quota.Groups[0].Buckets[0].ResetTime) {
		t.Fatalf("时间不相等: %v vs %v", got.LastUsedAt, want.LastUsedAt)
	}
	if !reflect.DeepEqual(utc(got), utc(want)) {
		t.Fatalf("往返不一致:\n got %+v\nwant %+v", utc(got), utc(want))
	}

	// 零值时间和 nil Quota 也能原样读回。
	bare := model.Account{Email: "b@x.com", Status: model.StatusActive}
	if err := s.UpsertAccount(ctx, bare); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetAccount(ctx, "b@x.com"); err != nil || !reflect.DeepEqual(got, bare) {
		t.Fatalf("got %+v err %v", got, err)
	}

	if _, err := s.GetAccount(ctx, "none@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("want ErrNotFound, got %v", err)
	}
}

func TestUpsertOverwritesAndListSorted(t *testing.T) {
	s := openTest(t)
	for _, e := range []string{"c@x.com", "a@x.com", "B@x.com"} {
		if err := s.UpsertAccount(ctx, sampleAccount(e)); err != nil {
			t.Fatal(err)
		}
	}
	// 整行覆盖：没给的字段（Quota、时间、令牌）也被清空。
	replaced := model.Account{Email: "a@x.com", RefreshToken: "new", Status: model.StatusActive, Note: "换了"}
	if err := s.UpsertAccount(ctx, replaced); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetAccount(ctx, "a@x.com")
	if err != nil || !reflect.DeepEqual(got, replaced) {
		t.Fatalf("got %+v err %v", got, err)
	}

	list, err := s.ListAccounts(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var emails []string
	for _, a := range list {
		emails = append(emails, a.Email)
	}
	if want := []string{"B@x.com", "a@x.com", "c@x.com"}; !reflect.DeepEqual(emails, want) {
		t.Fatalf("顺序 %v, want %v（邮箱按原样存储、按字节排序）", emails, want)
	}
}

func TestDeleteAccountCascadesCooldowns(t *testing.T) {
	s := openTest(t)
	until := time.Date(2026, 12, 21, 0, 0, 0, 0, time.UTC)
	for _, e := range []string{"a@x.com", "b@x.com"} {
		if err := s.UpsertAccount(ctx, sampleAccount(e)); err != nil {
			t.Fatal(err)
		}
		for _, g := range model.Groups {
			if err := s.PutCooldown(ctx, model.Cooldown{Email: e, Group: g, Until: until, Reason: "429"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := s.DeleteAccount(ctx, "a@x.com"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetAccount(ctx, "a@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("删除后仍能读到: %v", err)
	}
	cds, err := s.ListCooldowns(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(cds) != 2 || cds[0].Email != "b@x.com" || cds[1].Email != "b@x.com" {
		t.Fatalf("冷却没有随账号删除: %+v", cds)
	}
	if err := s.DeleteAccount(ctx, "a@x.com"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("重复删除应返回 ErrNotFound，got %v", err)
	}
}

func TestCooldownPutOverwritesAndDelete(t *testing.T) {
	s := openTest(t)
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 1, time.UTC)
	put := func(c model.Cooldown) {
		t.Helper()
		if err := s.PutCooldown(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	put(model.Cooldown{Email: "a@x.com", Group: model.GroupGemini, Until: t0, Reason: "first"})
	put(model.Cooldown{Email: "a@x.com", Group: model.GroupGemini, Until: t0.Add(time.Hour), Reason: "second"})
	put(model.Cooldown{Email: "a@x.com", Group: model.Group3P, Until: t0, Reason: "3p"})

	want := []model.Cooldown{
		{Email: "a@x.com", Group: model.Group3P, Until: t0, Reason: "3p"},
		{Email: "a@x.com", Group: model.GroupGemini, Until: t0.Add(time.Hour), Reason: "second"},
	}
	if got, err := s.ListCooldowns(ctx); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v err %v", got, err)
	}

	if err := s.DeleteCooldown(ctx, "a@x.com", model.Group3P); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteCooldown(ctx, "none@x.com", model.Group3P); err != nil {
		t.Fatalf("删除不存在的冷却不应报错: %v", err)
	}
	if got, err := s.ListCooldowns(ctx); err != nil || !reflect.DeepEqual(got, want[1:]) {
		t.Fatalf("got %+v err %v", got, err)
	}
}

func TestRecentEventsOrderAndLimit(t *testing.T) {
	s := openTest(t)
	t0 := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	add := func(at time.Time, detail string) int64 {
		t.Helper()
		id, err := s.AddEvent(ctx, model.Event{ID: 999, Time: at, Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: detail})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	add(t0, "e1")
	id2 := add(t0.Add(2*time.Second), "e2")
	id3 := add(t0.Add(time.Second), "e3")
	id4 := add(t0.Add(2*time.Second), "e4") // 与 e2 同一时间，ID 更大
	if id2 == 999 || id4 <= id3 || id3 <= id2 {
		t.Fatalf("ID 应忽略传入值并递增: %d %d %d", id2, id3, id4)
	}

	got, err := s.RecentEvents(ctx, 3)
	if err != nil {
		t.Fatal(err)
	}
	want := []model.Event{
		{ID: id4, Time: t0.Add(2 * time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e4"},
		{ID: id2, Time: t0.Add(2 * time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e2"},
		{ID: id3, Time: t0.Add(time.Second), Kind: model.EventSwitch, Email: "a@x.com", Group: model.Group3P, Detail: "e3"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
	if got, err := s.RecentEvents(ctx, 0); err != nil || len(got) != 0 {
		t.Fatalf("limit 0: got %+v err %v", got, err)
	}
	if got, err := s.RecentEvents(ctx, 100); err != nil || len(got) != 4 {
		t.Fatalf("limit 100: got %d err %v", len(got), err)
	}
}

func TestRequestCountsAndPrune(t *testing.T) {
	s := openTest(t)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	since := now.Add(-24 * time.Hour)
	reqs := []struct {
		email  string
		at     time.Time
		status int
	}{
		{"a@x.com", now, 200},
		{"a@x.com", now.Add(-time.Hour), 429},
		{"a@x.com", now.Add(-2 * time.Hour), 0}, // 网络错误
		{"a@x.com", since, 399},                 // 恰好在 since，计入
		{"a@x.com", since.Add(-time.Nanosecond), 500},
		{"b@x.com", now, 500},
		{"b@x.com", now, 204},
		{"c@x.com", since.Add(-time.Hour), 200},
	}
	for _, r := range reqs {
		err := s.AddRequest(ctx, model.RequestLog{Time: r.at, Email: r.email, Model: "gemini-3-pro", Group: model.GroupGemini,
			Method: "streamGenerateContent", Status: r.status, DurationMS: 120, Try: 1, Via: "mitm"})
		if err != nil {
			t.Fatal(err)
		}
	}
	want := map[string]model.RequestCount{
		"a@x.com": {Total: 4, Errors: 2},
		"b@x.com": {Total: 2, Errors: 1},
	}
	if got, err := s.RequestCounts(ctx, since); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v err %v", got, err)
	}

	for _, at := range []time.Time{since.Add(-time.Second), since} {
		if _, err := s.AddEvent(ctx, model.Event{Time: at, Kind: model.EventError, Detail: "x"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.Prune(ctx, since); err != nil {
		t.Fatal(err)
	}
	if got, err := s.RequestCounts(ctx, time.Time{}); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("Prune 后应只剩 since 之后的请求: got %+v err %v", got, err)
	}
	if evs, err := s.RecentEvents(ctx, 10); err != nil || len(evs) != 1 || !evs[0].Time.Equal(since) {
		t.Fatalf("Prune 后事件: %+v err %v", evs, err)
	}
}

func TestCallsAndLastUses(t *testing.T) {
	s := openTest(t)
	now := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	ok := model.Call{Time: now, KeyID: "k1", Model: "m", Email: "a@x.com", Status: 200, DurationMS: 900, FirstMS: 300, PromptTokens: 3, CompletionTokens: 2, TotalTokens: 5}
	bad := model.Call{Time: now.Add(time.Minute), KeyID: "k1", Model: "m", Status: 403, Failed: true, Error: "没有权限"}
	other := model.Call{Time: now.Add(2 * time.Minute), KeyID: "k2", Status: 503, Failed: true, Error: "没有可用账号"}
	for _, c := range []model.Call{ok, bad, other} {
		if err := s.AddCall(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	list := func(f model.CallFilter) []model.Call {
		t.Helper()
		f.Limit = 10
		got, err := s.ListCalls(ctx, f)
		if err != nil {
			t.Fatal(err)
		}
		for i := range got.Calls {
			got.Calls[i].ID = 0
		}
		return got.Calls
	}
	yes, no := true, false
	for _, tc := range []struct {
		f    model.CallFilter
		want []model.Call
	}{
		{model.CallFilter{}, []model.Call{other, bad, ok}},
		{model.CallFilter{KeyIDs: []string{"k1"}}, []model.Call{bad, ok}},
		{model.CallFilter{KeyIDs: []string{"k1", "k2"}, Models: []string{"m"}}, []model.Call{bad, ok}},
		{model.CallFilter{Query: "A@X"}, []model.Call{ok}},
		{model.CallFilter{Query: "%"}, []model.Call{}},
		{model.CallFilter{Failed: &no}, []model.Call{ok}},
		{model.CallFilter{KeyIDs: []string{"k1"}, Failed: &yes}, []model.Call{bad}},
		{model.CallFilter{Since: now.Add(90 * time.Second)}, []model.Call{other}},
	} {
		if got := list(tc.f); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%+v：got %+v", tc.f, got)
		}
	}
	if err := s.Prune(ctx, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if got := list(model.CallFilter{}); len(got) != 2 {
		t.Fatalf("Prune 后 %+v", got)
	}

	for _, r := range []model.RequestLog{
		{Time: now, Email: "a@x.com", Group: model.GroupGemini, Status: 200},
		{Time: now.Add(time.Minute), Email: "b@x.com", Group: model.GroupGemini, Status: 200},
		{Time: now.Add(2 * time.Minute), Email: "c@x.com", Group: model.GroupGemini, Status: 429},
		{Time: now.Add(3 * time.Minute), Email: "d@x.com", Status: 200},
	} {
		if err := s.AddRequest(ctx, r); err != nil {
			t.Fatal(err)
		}
	}
	want := map[model.Group]model.LastUse{model.GroupGemini: {Email: "b@x.com", Time: now.Add(time.Minute)}}
	if got, err := s.LastUses(ctx); err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("LastUses = %+v, %v", got, err)
	}
}

func TestSettings(t *testing.T) {
	s := openTest(t)
	if v, err := s.GetSetting(ctx, "threshold"); err != nil || v != "" {
		t.Fatalf("不存在时应返回空: %q %v", v, err)
	}
	for _, v := range []string{"0.1", "0.2"} {
		if err := s.SetSetting(ctx, "threshold", v); err != nil {
			t.Fatal(err)
		}
		if got, err := s.GetSetting(ctx, "threshold"); err != nil || got != v {
			t.Fatalf("got %q %v, want %q", got, err, v)
		}
	}
}

func TestFilePermissions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	path := filepath.Join(dir, "agy.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, dir, 0o700)
	assertMode(t, path, 0o600)

	// 已存在的宽权限文件也会被收紧。
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	assertMode(t, path, 0o600)
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := fi.Mode().Perm(); got != want {
		t.Fatalf("%s 权限 %o, want %o", path, got, want)
	}
}

func TestReopenKeepsDataAndSchemaVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agy.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertAccount(ctx, sampleAccount("a@x.com")); err != nil {
		t.Fatal(err)
	}
	if err := s.SetSetting(ctx, "current.gemini", "a@x.com"); err != nil {
		t.Fatal(err)
	}
	s.Close()

	// 迁移不带 IF NOT EXISTS，重复执行会因表已存在而让 Open 失败。
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil || v != len(migrations) {
		t.Fatalf("user_version = %d err %v, want %d", v, err, len(migrations))
	}
	var mode string
	if err := s.db.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil || mode != "delete" {
		t.Fatalf("journal_mode = %q err %v, want delete", mode, err)
	}
	if _, err := s.GetAccount(ctx, "a@x.com"); err != nil {
		t.Fatal(err)
	}
	if v, err := s.GetSetting(ctx, "current.gemini"); err != nil || v != "a@x.com" {
		t.Fatalf("got %q %v", v, err)
	}

	// 比程序新的数据库版本拒绝打开。
	if _, err := s.db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", len(migrations)+1)); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err := Open(path); err == nil {
		s.Close()
		t.Fatal("打开更新版本的数据库应报错")
	}
}

func TestConcurrentAccess(t *testing.T) {
	s := openTest(t)
	now := time.Now()
	var wg sync.WaitGroup
	errs := make(chan error, 50)
	for i := range 50 {
		wg.Go(func() {
			email := fmt.Sprintf("u%d@x.com", i%10)
			for j := range 20 {
				var err error
				switch j % 6 {
				case 0:
					err = s.UpsertAccount(ctx, sampleAccount(email))
				case 1:
					_, err = s.ListAccounts(ctx)
				case 2:
					err = s.PutCooldown(ctx, model.Cooldown{Email: email, Group: model.GroupGemini, Until: now, Reason: "429"})
				case 3:
					_, err = s.AddEvent(ctx, model.Event{Time: now, Kind: model.EventSwitch, Email: email})
				case 4:
					err = s.AddRequest(ctx, model.RequestLog{Time: now, Email: email, Status: 200})
				case 5:
					if _, err = s.RequestCounts(ctx, now.Add(-time.Hour)); err == nil {
						err = s.DeleteAccount(ctx, email)
						if errors.Is(err, model.ErrNotFound) {
							err = nil
						}
					}
				}
				if err != nil {
					errs <- fmt.Errorf("goroutine %d step %d: %w", i, j, err)
					return
				}
			}
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
	counts, err := s.RequestCounts(ctx, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for _, c := range counts {
		total += c.Total
	}
	if want := 50 * 3; total != want { // 每个 goroutine 20 步里有 3 次 AddRequest
		t.Fatalf("请求总数 %d, want %d", total, want)
	}
}

func TestKeyUsageUpsertAndList(t *testing.T) {
	s := openTest(t)
	t1 := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Hour)
	base := model.KeyUsage{KeyID: "kid1", Day: "2026-12-31", Model: "m-a", Requests: 1, Errors: 0, PromptTokens: 3, CompletionTokens: 2, TotalTokens: 5, LastUsedAt: t1}
	if err := s.AddKeyUsage(ctx, base); err != nil {
		t.Fatal(err)
	}
	// 同 (key, day, model) 再记一次：累加，last_used_at 取较新的。
	next := model.KeyUsage{KeyID: "kid1", Day: "2026-12-31", Model: "m-a", Requests: 1, Errors: 1, PromptTokens: 4, CompletionTokens: 1, TotalTokens: 5, LastUsedAt: t2}
	if err := s.AddKeyUsage(ctx, next); err != nil {
		t.Fatal(err)
	}
	// 更早的时间不会把 last_used_at 改小。
	older := model.KeyUsage{KeyID: "kid1", Day: "2026-12-31", Model: "m-a", Requests: 1, LastUsedAt: t1.Add(-time.Hour)}
	if err := s.AddKeyUsage(ctx, older); err != nil {
		t.Fatal(err)
	}
	if err := s.AddKeyUsage(ctx, model.KeyUsage{KeyID: "kid1", Day: "2026-12-30", Model: "m-b", Requests: 2, TotalTokens: 9, LastUsedAt: t2}); err != nil {
		t.Fatal(err)
	}
	got, err := s.ListKeyUsage(ctx)
	if err != nil {
		t.Fatal(err)
	}
	want := []model.KeyUsage{
		{KeyID: "kid1", Day: "2026-12-30", Model: "m-b", Requests: 2, TotalTokens: 9, LastUsedAt: t2},
		{KeyID: "kid1", Day: "2026-12-31", Model: "m-a", Requests: 3, Errors: 1, PromptTokens: 7, CompletionTokens: 3, TotalTokens: 10, LastUsedAt: t2},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}

	// 重新打开仍保留，版本号和 migrations 一致。
	path := filepath.Join(t.TempDir(), "k.db")
	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := s2.AddKeyUsage(ctx, base); err != nil {
		t.Fatal(err)
	}
	s2.Close()
	s3, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s3.Close()
	var v int
	if err := s3.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil || v != len(migrations) {
		t.Fatalf("user_version=%d err=%v", v, err)
	}
	if rows, err := s3.ListKeyUsage(ctx); err != nil || len(rows) != 1 || rows[0].TotalTokens != 5 {
		t.Fatalf("重开后: %+v err %v", rows, err)
	}
}

func TestCallTotalsAndHours(t *testing.T) {
	s := openTest(t)
	now := time.Date(2026, 12, 31, 10, 30, 0, 0, time.UTC)
	if got, err := s.CallHours(ctx, now.Add(-23*time.Hour), now); err != nil || len(got) != 0 {
		t.Fatalf("还没有记录：%v %v", got, err)
	}
	for _, c := range []model.Call{
		{Time: now.Add(-3 * time.Hour), KeyID: "k1", FirstMS: 100},
		{Time: now.Add(-3 * time.Hour), KeyID: "k1", FirstMS: 300},
		{Time: now.Add(-3 * time.Hour), KeyID: "k1", FirstMS: 9000, Failed: true},
		{Time: now, KeyID: "k1", Failed: true},
	} {
		if err := s.AddCall(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	yes := true
	page, err := s.ListCalls(ctx, model.CallFilter{Failed: &yes, Limit: 1})
	if err != nil || len(page.Calls) != 1 || page.Total != 4 || page.Errors != 2 {
		t.Fatalf("总数不受条数和成败影响：%+v %v", page, err)
	}
	got, err := s.CallHours(ctx, now.Add(-23*time.Hour), now)
	if err != nil {
		t.Fatal(err)
	}
	at := func(h int) time.Time { return time.Date(2026, 12, 31, h, 0, 0, 0, time.UTC) }
	want := []model.CallHour{{Time: at(7), Requests: 3, Errors: 1, FirstMS: 200}, {Time: at(8)}, {Time: at(9)}, {Time: at(10), Requests: 1, Errors: 1}}
	if len(got) != len(want) {
		t.Fatalf("got %+v", got)
	}
	for i, w := range want {
		if g := got[i]; !g.Time.Equal(w.Time) || g.Requests != w.Requests || g.Errors != w.Errors || g.FirstMS != w.FirstMS {
			t.Errorf("第 %d 个 %+v，要 %+v", i, g, w)
		}
	}
}

// 旧版数据库（user_version=5，没有 proxy_url、priority 等调度列）打开后自动迁移，原账号和设置都在，代理为空、权重默认 1、其余调度字段为默认。
func TestMigrationAddsProxyColumnKeepsOldAccounts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations[:5] {
		if _, err := db.ExecContext(ctx, m); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.ExecContext(ctx, "PRAGMA user_version = 5"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO accounts
		(email, refresh_token, access_token, access_expiry, project, tier_id, tier_name, paid_tier, status, status_detail,
		 validation_url, enabled, note, quota, checked_at, last_used_at, created_at, updated_at)
		VALUES ('old@example.com', 'rt-old', 'at-old', NULL, 'proj-old', 'g1-pro-tier', 'Pro', 'Google AI Pro', 'active', '',
		 '', 1, '旧号', NULL, NULL, NULL, 1766000000000000000, 1766000000000000000)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO settings (key, value) VALUES ('current.gemini', 'old@example.com')`); err != nil {
		t.Fatal(err)
	}
	db.Close()

	s, err := Open(path)
	if err != nil {
		t.Fatalf("打开旧库迁移失败：%v", err)
	}
	defer s.Close()
	var v int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&v); err != nil || v != len(migrations) {
		t.Fatalf("user_version = %d err %v, want %d", v, err, len(migrations))
	}
	a, err := s.GetAccount(ctx, "old@example.com")
	if err != nil {
		t.Fatalf("迁移后原账号不见了：%v", err)
	}
	if a.ProxyURL != "" || a.Priority != 0 || a.MaxConcurrency != 0 || a.Weight != 1 || a.LoadFactor != 0 || a.RoutingOff ||
		a.RefreshToken != "rt-old" || a.Note != "旧号" || !a.Enabled || a.Status != model.StatusActive {
		t.Fatalf("迁移后账号内容不对：%+v", a)
	}
	if got, _ := s.GetSetting(ctx, "current.gemini"); got != "old@example.com" {
		t.Fatalf("迁移后设置丢了：%q", got)
	}

	// 代理地址、优先级、最大并发能写进去、读回来。
	a.ProxyURL = "http://u:p@127.0.0.1:18080"
	a.Priority = 2
	a.MaxConcurrency = 4
	a.Weight = 3
	a.LoadFactor = 2.5
	a.RoutingOff = true
	if err := s.UpsertAccount(ctx, a); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetAccount(ctx, "old@example.com"); err != nil || got.ProxyURL != a.ProxyURL || got.Priority != 2 ||
		got.MaxConcurrency != 4 || got.Weight != 3 || got.LoadFactor != 2.5 || !got.RoutingOff {
		t.Fatalf("代理/调度字段往返失败：%+v err %v", got, err)
	}
}
