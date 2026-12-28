package pool

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/store"
)

// 在独立 SQLite 连接上拒绝指定语句，覆盖事务中途失败和重新加载。
type controlDB struct {
	t   *testing.T
	st  *store.Store
	db  *sql.DB
	api *fakeAPI
}

func newControlDB(t *testing.T, emails ...string) *controlDB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "pool.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	d := &controlDB{t, st, db, newFakeAPI(&clock{t: t0})}
	for _, email := range emails {
		d.must(st.UpsertAccount(t.Context(), acct(email, pro(1, 1))))
	}
	return d
}

func (d *controlDB) must(err error) {
	d.t.Helper()
	if err != nil {
		d.t.Fatal(err)
	}
}

func (d *controlDB) pool() *Pool {
	d.t.Helper()
	p, err := New(d.st, d.api, Config{Now: d.api.clk.Now}, nil)
	d.must(err)
	p.gap = 0
	d.t.Cleanup(p.shutdown)
	return p
}

func (d *controlDB) reject(event string) func() {
	d.t.Helper()
	_, err := d.db.Exec("CREATE TRIGGER reject_write BEFORE " + event + " BEGIN SELECT RAISE(ABORT, 'write failed'); END")
	d.must(err)
	return func() {
		_, err := d.db.Exec("DROP TRIGGER reject_write")
		d.must(err)
	}
}

func TestSetCurrentWriteFailure(t *testing.T) {
	for _, key := range []string{"current.gemini", "current.3p"} {
		t.Run(key, func(t *testing.T) {
			ctx := t.Context()
			d := newControlDB(t, "a", "b")
			p := d.pool()
			d.must(p.SetCurrent(ctx, "a"))
			check := func(p *Pool, email string, events int) {
				t.Helper()
				s, err := p.State(ctx)
				d.must(err)
				eq(t, "切换事件数", len(s.Events), events)
				for _, g := range model.Groups {
					eq(t, string(g)+" 当前账号", s.Current[g], email)
					l, err := p.Pick(ctx, g, nil)
					d.must(err)
					eq(t, string(g)+" 选号", l.Email, email)
				}
			}
			restore := d.reject("INSERT ON settings WHEN NEW.key='" + key + "'")
			if err := p.SetCurrent(ctx, "b"); err == nil {
				t.Fatal("切号写入失败应报错")
			}
			check(p, "a", 2)
			check(d.pool(), "a", 2)
			restore()
			d.must(p.SetCurrent(ctx, "b"))
			d.must(p.SetCurrent(ctx, "b"))
			check(p, "b", 4)
			check(d.pool(), "b", 4)
		})
	}
}

func TestPickWriteFailureThenManualSwitch(t *testing.T) {
	ctx := t.Context()
	d := newControlDB(t, "a")
	p := d.pool()
	restore := d.reject("INSERT ON settings")
	l, err := p.Pick(ctx, gem, nil)
	d.must(err)
	eq(t, "请求仍能选号", l.Email, "a")
	s, err := p.State(ctx)
	d.must(err)
	eq(t, "未落盘不切换", s.Current[gem], "")
	eq(t, "无切换事件", len(s.Events), 0)
	restore()
	d.must(p.SetCurrent(ctx, "a"))
	s, err = d.pool().State(ctx)
	d.must(err)
	eq(t, "手动切换后重载", s.Current[gem], "a")
}

func TestImportWriteFailure(t *testing.T) {
	ctx := t.Context()
	d := newControlDB(t, "old")
	p := d.pool()
	items := []model.ImportItem{
		{Email: "old", Note: "新备注", RefreshToken: rtPrefix + "old#new"},
		{Email: "z", RefreshToken: rtPrefix + "z"},
		{Email: "y", RefreshToken: rtPrefix + "y"},
		{Email: "a", RefreshToken: rtPrefix + "a"},
	}
	restore := d.reject("INSERT ON accounts WHEN NEW.email='y'")
	res, err := p.Import(ctx, items)
	if err == nil {
		t.Fatal("导入写入失败应报错")
	}
	p.tasks.Wait()
	for _, pool := range []*Pool{p, d.pool()} {
		s, err := pool.State(ctx)
		d.must(err)
		eqSlice(t, "失败后只保留原账号", names(s.Accounts), []string{"old"})
		eq(t, "不改旧备注", s.Accounts[0].Note, "")
		eq(t, "不更新旧授权", pool.accounts["old"].RefreshToken == rtPrefix+"old", true)
		eq(t, "无导入事件", len(s.Events), 0)
		if _, err := pool.Pick(ctx, gem, []string{"old"}); !errors.Is(err, model.ErrNoAccount) {
			t.Fatalf("未提交账号不应承接请求: %v", err)
		}
	}
	eq(t, "失败不计入导入数", res.Added+res.Updated, 0)
	eq(t, "不触发后台复查", d.api.quotaCount("z"), 0)
	restore()
	res, err = p.Import(ctx, items)
	d.must(err)
	p.tasks.Wait()
	eq(t, "重试新增", res.Added, 3)
	eq(t, "重试更新", res.Updated, 1)
	s, err := d.pool().State(ctx)
	d.must(err)
	eq(t, "重载后账号数", len(s.Accounts), 4)
}

func TestRemoveAccountWriteFailure(t *testing.T) {
	for _, event := range []string{"DELETE ON accounts", "DELETE ON cooldowns", "DELETE ON settings"} {
		t.Run(event, func(t *testing.T) {
			ctx := t.Context()
			d := newControlDB(t, "a")
			p := d.pool()
			d.must(p.SetCurrent(ctx, "a"))
			p.cooldown("a", p3, t0.Add(time.Hour), "test", false)
			restore := d.reject(event)
			if err := p.RemoveAccount(ctx, "a"); err == nil {
				t.Fatal("删除写入失败应报错")
			}
			for _, pool := range []*Pool{p, d.pool()} {
				s, err := pool.State(ctx)
				d.must(err)
				eqSlice(t, "账号保留", names(s.Accounts), []string{"a"})
				eq(t, "冷却保留", len(s.Accounts[0].Cooldowns), 1)
				eq(t, "当前账号保留", s.Current[gem], "a")
				eq(t, "无删除事件", len(s.Events), 3)
				l, err := pool.Pick(ctx, gem, nil)
				d.must(err)
				eq(t, "仍能选号", l.Email, "a")
			}
			restore()
			d.must(p.RemoveAccount(ctx, "a"))
			for _, pool := range []*Pool{p, d.pool()} {
				s, err := pool.State(ctx)
				d.must(err)
				eq(t, "重试后已删除", len(s.Accounts), 0)
				eq(t, "清理冷却", len(pool.cooldowns), 0)
				eq(t, "清理所有当前分组", len(s.Current), 0)
				eq(t, "仅一次删除事件", len(s.Events), 4)
			}
		})
	}
}

// pauseBatchStore 在提交前暂停写入，模拟 SQLite 等待写锁。
type pauseBatchStore struct {
	*fakeStore
	entered chan struct{}
	resume  chan struct{}
}

func (s *pauseBatchStore) UpsertAccounts(ctx context.Context, batch []model.Account) error {
	close(s.entered)
	<-s.resume
	return s.fakeStore.UpsertAccounts(ctx, batch)
}

func TestImportPublishesAfterCommit(t *testing.T) {
	ctx := t.Context()
	st := &pauseBatchStore{newFakeStore(), make(chan struct{}), make(chan struct{})}
	st.accounts["z"] = acct("z", pro(1, 1))
	clk := &clock{t: t0}
	p, err := New(st, newFakeAPI(clk), Config{Now: clk.Now}, nil)
	if err != nil {
		t.Fatal(err)
	}
	p.gap = 0
	t.Cleanup(p.shutdown)
	done := make(chan error, 1)
	go func() {
		_, err := p.Import(ctx, []model.ImportItem{{Email: "z", Note: "new"}, {Email: "a", RefreshToken: rtPrefix + "a"}})
		done <- err
	}()
	select {
	case <-st.entered:
	case err := <-done:
		t.Fatalf("没有写入整批: %v", err)
	case <-time.After(5 * time.Second):
		close(st.resume)
		t.Fatal("等待整批写入超时")
	}
	if !p.mu.TryLock() {
		close(st.resume)
		t.Fatal("数据库写入不应占用账号池主锁")
	}
	orig := p.accounts["z"]
	note := orig.Note
	p.mu.Unlock()
	// 写入挂起时，元数据请求只应选到原有账号。
	lease, pickErr := p.Pick(ctx, "", nil)
	close(st.resume)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if pickErr != nil {
		t.Fatal(pickErr)
	}
	p.tasks.Wait()
	eq(t, "只看到原账号", lease.Email, "z")
	eq(t, "原备注未变", note, "")
	eq(t, "原实例保留", orig == p.accounts["z"], true)
	eq(t, "提交后更新备注", orig.Note, "new")
	eq(t, "提交后新增账号", p.accounts["a"] != nil, true)
}

func TestImportPrecheckWriteFailure(t *testing.T) {
	ctx := t.Context()
	d := newControlDB(t, "old")
	d.api.clk.Advance(2 * time.Hour)
	d.api.newRT["old"] = rtPrefix + "old#new"
	p := d.pool()
	items := []model.ImportItem{{Email: "old", Note: "new"}, {Email: "b", RefreshToken: rtPrefix + "b"}}
	before := *p.accounts["old"]
	restore := d.reject("INSERT ON accounts WHEN NEW.email='b'")
	if _, err := p.Import(ctx, items); err == nil {
		t.Fatal("应返回保存错误")
	}
	eq(t, "预检不提前更新旧账号", *p.accounts["old"] == before, true)
	eq(t, "预检不单独落盘", reflect.DeepEqual(*d.pool().accounts["old"], before), true)
	restore()
	if _, err := p.Import(ctx, items); err != nil {
		t.Fatal(err)
	}
	p.tasks.Wait()
	old := d.pool().accounts["old"]
	eq(t, "备注", old.Note, "new")
	eq(t, "一同保存预检返回的新授权", old.RefreshToken == d.api.newRT["old"], true)
}

func TestImportRejectsReplacedSource(t *testing.T) {
	ctx := t.Context()
	e := newEnv(t, []model.Account{acct("a", nil)})
	e.clk.Advance(2 * time.Hour)
	e.api.set(func(f *fakeAPI) { f.newRT["a"] = rtPrefix + "a#rotated" })
	kept, skipped := e.p.filterPaid(ctx, []model.ImportItem{{Email: "a", Note: "old"}})
	eq(t, "通过预检", len(skipped), 0)
	if err := e.p.RemoveAccount(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.p.AddAccount(ctx, model.OAuthToken{Email: "a", RefreshToken: rtPrefix + "a", AccessToken: atPrefix + "a#0", Expiry: e.clk.Now().Add(time.Hour)}, "new"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.p.upsert(ctx, kept); !errors.Is(err, model.ErrConflict) {
		t.Fatalf("应拒绝旧实例的导入: %v", err)
	}
	eq(t, "新实例保留备注", e.st.account(t, "a").Note, "new")
	eq(t, "新实例保留授权", e.st.account(t, "a").RefreshToken == rtPrefix+"a", true)
}

func TestImportPrecheckInvalidGrant(t *testing.T) {
	for _, borrowed := range []bool{false, true} {
		item := model.ImportItem{Email: "a", Note: "new"}
		if !borrowed {
			item.RefreshToken = rtPrefix + "a#bad"
		}
		d := newControlDB(t, "a")
		d.api.clk.Advance(2 * time.Hour)
		d.api.refreshErr["a"] = invalidGrant()
		p := d.pool()
		restore := d.reject("INSERT ON accounts")
		res, err := p.Import(t.Context(), []model.ImportItem{item})
		d.must(err)
		restore()
		eq(t, "跳过无效授权", len(res.Skipped), 1)
		eq(t, "只有池内授权失效才保护性停用", p.accounts["a"].Status == model.StatusReauthRequired, borrowed)
		eq(t, "跳过原因保留上游错误", strings.Contains(res.Skipped[0].Reason, "invalid_grant"), true)
		eq(t, "仅更新池内状态时需要报告保存错误", strings.Contains(res.Skipped[0].Reason, "write failed"), borrowed)
	}
}
