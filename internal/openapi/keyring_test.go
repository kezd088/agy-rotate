package openapi

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/store"
)

func TestKeyRing(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "agy.db")
	st, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ring, err := NewKeyRing(ctx, []string{"正式站=fixed-key-0001"}, st)
	if err != nil {
		t.Fatal(err)
	}
	h := New(Config{Ring: ring})
	want := func(step, key string, code int) {
		t.Helper()
		req := httptest.NewRequest("GET", "/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+key)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != code {
			t.Fatalf("%s：%d，应为 %d", step, rec.Code, code)
		}
	}

	key, saved, err := ring.Create(ctx, " 测试 ")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(key, "agy-") || len(key) != 47 || saved.Name != "测试" || saved.ID != KeyID(key) {
		t.Fatalf("新建的 Key 不符：长度 %d %+v", len(key), saved)
	}
	want("新建后马上能用", key, http.StatusOK)
	want("配置里的照常", "fixed-key-0001", http.StatusOK)
	want("哈希不能当 Key 用", saved.Hash, http.StatusUnauthorized)

	for _, bad := range []string{"", "  ", "测试", "正式站", "a\nb", strings.Repeat("长", 41)} {
		if _, _, err := ring.Create(ctx, bad); !errors.Is(err, model.ErrInvalid) {
			t.Errorf("名称 %q 应被拒：%v", bad, err)
		}
	}

	if err := ring.SetEnabled(ctx, saved.ID, false); err != nil {
		t.Fatal(err)
	}
	want("停用后", key, http.StatusUnauthorized)
	again, err := NewKeyRing(ctx, nil, st)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := again.match(key); ok {
		t.Fatal("重启后停用失效了")
	}
	if err := ring.SetEnabled(ctx, saved.ID, true); err != nil {
		t.Fatal(err)
	}
	want("再启用", key, http.StatusOK)

	// 配置里的 Key 停不掉也删不掉。
	fixed := KeyID("fixed-key-0001")
	if err := ring.SetEnabled(ctx, fixed, false); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("停用配置里的：%v", err)
	}
	if err := ring.Delete(ctx, fixed); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("删除配置里的：%v", err)
	}
	want("配置里的还在", "fixed-key-0001", http.StatusOK)

	views := ring.Views([]model.KeyUsage{{KeyID: saved.ID, Day: "2026-12-31", Model: "m", Requests: 3}}, time.Now())
	if len(views) != 2 || views[0].Managed || !views[0].Active || !views[1].Managed || views[1].Total.Requests != 3 || views[1].Key != MaskKey(key) {
		t.Fatalf("视图不符：%+v", views)
	}

	db, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(db, []byte(key)) || !bytes.Contains(db, []byte(saved.Hash)) {
		t.Fatal("库里应只有哈希，没有明文")
	}

	if err := ring.Delete(ctx, saved.ID); err != nil {
		t.Fatal(err)
	}
	want("删除后", key, http.StatusUnauthorized)
	if _, _, err := ring.Create(ctx, "测试"); err != nil {
		t.Fatalf("删掉后名称应能再用：%v", err)
	}
}
