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
	a := model.APIKey{ID: "a", Name: "甲", Hash: "ha", Masked: "agy-…aaaa", Enabled: true, CreatedAt: at}
	b := model.APIKey{ID: "b", Name: "乙", Hash: "hb", Masked: "agy-…bbbb", Enabled: true, CreatedAt: at.Add(time.Second)}
	for _, k := range []model.APIKey{b, a} {
		if err := s.CreateAPIKey(ctx, k); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.CreateAPIKey(ctx, model.APIKey{ID: "c", Name: "甲", Hash: "hc", CreatedAt: at}); err == nil {
		t.Fatal("重名应报错")
	}
	if err := s.SetAPIKeyEnabled(ctx, "a", false); err != nil {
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
	if err := s.DeleteAPIKey(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAPIKey(ctx, "a"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("再删一次：%v", err)
	}
	if err := s.SetAPIKeyEnabled(ctx, "a", true); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("启用已删的：%v", err)
	}
	if got, _ := s.ListAPIKeys(ctx); len(got) != 1 || got[0].ID != "b" {
		t.Fatalf("删后 %+v", got)
	}
}
