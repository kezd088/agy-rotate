package pool

import (
	"database/sql"
	"path/filepath"
	"testing"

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
