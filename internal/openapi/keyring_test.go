package openapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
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

	saved, err := ring.Create(ctx, " 测试 ", " 甲 / 乙 ")
	if err != nil {
		t.Fatal(err)
	}
	key := saved.Key
	if !strings.HasPrefix(key, "agy-") || len(key) != 47 || saved.ID != KeyID(key) {
		t.Fatalf("新建的 Key 不符：长度 %d %+v", len(key), saved)
	}
	want("新建后马上能用", key, http.StatusOK)
	want("配置里的照常", "fixed-key-0001", http.StatusOK)

	for _, bad := range []string{"", "  ", "测试", "正式站", "a\nb", strings.Repeat("长", 41)} {
		if _, err := ring.Create(ctx, bad, ""); !errors.Is(err, model.ErrInvalid) {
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

	if views[0].Name != "正式站" || views[1].Name != "测试" || views[1].Group != "甲/乙" {
		t.Fatalf("名称、分组不符：%+v", views)
	}
	if got := ring.Secrets(); got[fixed] != "fixed-key-0001" || got[saved.ID] != key {
		t.Fatalf("完整 Key 取不全：%d 把", len(got))
	}

	// 改名、分组两种 Key 都行，Key 本身不变。
	if err := ring.SetLabel(ctx, fixed, ptr("SPEED"), ptr("甲/丙")); err != nil {
		t.Fatal(err)
	}
	want("改名后", "fixed-key-0001", http.StatusOK)
	if err := ring.SetLabel(ctx, saved.ID, ptr("SPEED"), ptr("")); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("改成别人的名称：%v", err)
	}
	// 两个页面各改一项，后存的不盖掉先存的
	if err := errors.Join(ring.SetLabel(ctx, fixed, ptr("新名"), nil), ring.SetLabel(ctx, fixed, nil, ptr("甲/丙"))); err != nil || ring.labels[fixed].Name != "新名" {
		t.Fatalf("各改一项：%v %+v", err, ring.labels[fixed])
	}
	if err := ring.SetLabel(ctx, fixed, ptr("SPEED"), nil); err != nil || ring.labels[fixed].Group != "甲/丙" {
		t.Fatalf("只改名称动了分组：%v %+v", err, ring.labels[fixed])
	}
	if err := ring.SetLabel(ctx, "nope", ptr("x"), ptr("")); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("不存在的 Key：%v", err)
	}
	for _, bad := range []string{"1/2/3/4/5", strings.Repeat("长", 21), "a\nb"} {
		if err := ring.SetLabel(ctx, saved.ID, ptr("测试"), ptr(bad)); !errors.Is(err, model.ErrInvalid) {
			t.Errorf("分组 %q 应被拒：%v", bad, err)
		}
	}
	// 上级改名，下级跟着走；名字只是开头一样的不动。
	if _, err := ring.Create(ctx, "旁边的", "甲二"); err != nil {
		t.Fatal(err)
	}
	if err := ring.RenameGroup(ctx, "甲", "总/甲"); err != nil {
		t.Fatal(err)
	}
	if err := ring.RenameGroup(ctx, "总", "总/甲"); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("改成自己下面已有的分组：%v", err)
	}
	if err := ring.RenameGroup(ctx, "甲二", "总"); !errors.Is(err, model.ErrInvalid) {
		t.Fatalf("改成已有的分组：%v", err)
	}
	if err := ring.RenameGroup(ctx, "甲", "x"); !errors.Is(err, model.ErrNotFound) {
		t.Fatalf("改不存在的分组：%v", err)
	}
	again, err = NewKeyRing(ctx, []string{"正式站=fixed-key-0001"}, st)
	if err != nil {
		t.Fatal(err)
	}
	groups := map[string]string{}
	for _, v := range again.Views(nil, time.Now()) {
		groups[v.Name] = v.Group
	}
	if len(groups) != 3 || groups["SPEED"] != "总/甲/丙" || groups["测试"] != "总/甲/乙" || groups["旁边的"] != "甲二" {
		t.Fatalf("重启后分组 %v", groups)
	}

	if err := ring.SetGroup(ctx, []string{fixed, "没有的"}, "丁"); !errors.Is(err, model.ErrNotFound) || ring.labels[fixed].Group == "丁" {
		t.Fatalf("有一把不存在时应都不改：%v %+v", err, ring.labels[fixed])
	}
	if err := ring.SetGroup(ctx, []string{fixed}, " 丁 / 戊 "); err != nil {
		t.Fatal(err)
	}
	if l := ring.labels[fixed]; l.Group != "丁/戊" || l.Name != "SPEED" {
		t.Fatalf("一起改分组：%+v", l)
	}

	if err := ring.Delete(ctx, saved.ID); err != nil {
		t.Fatal(err)
	}
	want("删除后", key, http.StatusUnauthorized)
	used := ring.Views([]model.KeyUsage{{KeyID: saved.ID, Day: "2026-12-31", Model: "m", Requests: 3}}, time.Now())
	if last := used[len(used)-1]; last.Active || last.Managed || last.Name != "测试" || last.Group != "总/甲/乙" {
		t.Fatalf("删掉的那行认不出是谁：%+v", last)
	}
	if _, err := ring.Create(ctx, "测试", ""); err != nil {
		t.Fatalf("删掉后名称应能再用：%v", err)
	}
}

func ptr(s string) *string { return &s }
