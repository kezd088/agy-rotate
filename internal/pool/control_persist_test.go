package pool

import (
	"database/sql"
	"errors"
	"path/filepath"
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
