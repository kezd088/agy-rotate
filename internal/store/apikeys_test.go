package store

import (
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestAPIKeys(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agy.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	a := model.APIKey{ID: "a", Key: "agy-a", Enabled: true, CreatedAt: at}
	b := model.APIKey{ID: "b", Key: "agy-b", Enabled: true, CreatedAt: at.Add(time.Second)}
	la, lb := model.KeyLabel{KeyID: "a", Name: "甲"}, model.KeyLabel{KeyID: "b", Name: "乙", Group: "组/下级"}
	if err := errors.Join(s.CreateAPIKey(ctx, b, lb), s.CreateAPIKey(ctx, a, la)); err != nil {
		t.Fatal(err)
	}
	// Key 没存成时，名称也不能留下。
	if err := s.CreateAPIKey(ctx, model.APIKey{ID: "c", Key: "agy-a", CreatedAt: at}, model.KeyLabel{KeyID: "c", Name: "丙"}); err == nil {
		t.Fatal("重复的 Key 应报错")
	}
	la.Name, la.Group = "甲二", "组"
	if err := errors.Join(s.SetAPIKeyEnabled(ctx, "a", false), s.PutKeyLabels(ctx, []model.KeyLabel{la})); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if s, err = Open(path); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	a.Enabled = false
	if got, err := s.ListAPIKeys(ctx); err != nil || !reflect.DeepEqual(got, []model.APIKey{a, b}) {
		t.Fatalf("重开后 %+v %v", got, err)
	}
	if got, err := s.ListKeyLabels(ctx); err != nil || !reflect.DeepEqual(got, []model.KeyLabel{la, lb}) {
		t.Fatalf("重开后名称 %+v %v", got, err)
	}
	if err := s.DeleteAPIKey(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAPIKey(ctx, "a"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("再删一次：%v", err)
	}
	if err := s.SetAPIKeyEnabled(ctx, "a", true); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("启用已删的：%v", err)
	}
}
