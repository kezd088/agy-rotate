package web

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

func TestStateIncludesKeyUsage(t *testing.T) {
	now := time.Date(2026, 12, 31, 10, 0, 0, 0, time.UTC)
	views := []model.KeyUsageView{{
		Key: "sk-a…mnop", KeyID: "abc", Active: true,
		Today:      model.KeyUsageCounts{Requests: 2, TotalTokens: 10},
		Models:     []model.KeyModelUsage{{Model: "m", KeyUsageCounts: model.KeyUsageCounts{Requests: 2, TotalTokens: 10}}},
		LastUsedAt: now,
	}}
	e := newEnv(t, func(cfg *Config) {
		cfg.KeyUsage = func(context.Context) ([]model.KeyUsageView, error) { return views, nil }
	})
	e.ctl.state = model.State{Now: now, Threshold: 0.1, Accounts: []model.AccountView{}, Events: []model.Event{}}
	rec := e.do("GET", "/api/state", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d：%s", rec.Code, rec.Body.String())
	}
	got := decode[struct {
		model.State
		KeyUsage []model.KeyUsageView `json:"keyUsage"`
	}](t, rec)
	if len(got.KeyUsage) != 1 || got.KeyUsage[0].Key != "sk-a…mnop" || got.KeyUsage[0].Today.Requests != 2 {
		t.Fatalf("keyUsage 不符: %+v", got.KeyUsage)
	}
	if got.Threshold != 0.1 || !got.Now.Equal(now) {
		t.Fatalf("State 字段丢了: %+v", got.State)
	}
}

func TestStateKeyUsageErrorAndAbsent(t *testing.T) {
	e := newEnv(t, func(cfg *Config) {
		cfg.KeyUsage = func(context.Context) ([]model.KeyUsageView, error) { return nil, errors.New("db down") }
	})
	rec := e.do("GET", "/api/state", "", false)
	if rec.Code == http.StatusOK {
		t.Fatalf("用量读取失败应返回错误: %d %s", rec.Code, rec.Body.String())
	}

	// 不配置 KeyUsage 时不带 keyUsage 字段。
	e = newEnv(t, nil)
	rec = e.do("GET", "/api/state", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 %d", rec.Code)
	}
	raw := decode[map[string]any](t, rec)
	if _, ok := raw["keyUsage"]; ok {
		t.Fatalf("未配置 KeyUsage 不应返回 keyUsage: %v", raw)
	}
}

type fakeKeys struct {
	calls []string
	err   error
}

func (f *fakeKeys) Secrets() map[string]string { return map[string]string{"k1": "agy-full-secret"} }

func (f *fakeKeys) Create(_ context.Context, name, group string) (model.APIKey, error) {
	f.calls = append(f.calls, "create "+name+" "+group)
	return model.APIKey{ID: "k1", Key: "agy-full-secret"}, f.err
}

func (f *fakeKeys) SetLabel(_ context.Context, id string, name, group *string) error {
	say := func(s *string) string {
		if s == nil {
			return "不动"
		}
		return *s
	}
	f.calls = append(f.calls, "label "+id+" "+say(name)+" "+say(group))
	return f.err
}

func (f *fakeKeys) SetGroup(_ context.Context, ids []string, group string) error {
	f.calls = append(f.calls, "set "+strings.Join(ids, ",")+" "+group)
	return f.err
}

func (f *fakeKeys) RenameGroup(_ context.Context, from, to string) error {
	f.calls = append(f.calls, "group "+from+" "+to)
	return f.err
}

func (f *fakeKeys) SetEnabled(_ context.Context, id string, enabled bool) error {
	f.calls = append(f.calls, fmt.Sprintf("enabled %s %v", id, enabled))
	return f.err
}

func (f *fakeKeys) Delete(_ context.Context, id string) error {
	f.calls = append(f.calls, "delete "+id)
	return f.err
}

func TestKeyRoutes(t *testing.T) {
	keys := &fakeKeys{}
	var logs bytes.Buffer
	e := newEnv(t, func(cfg *Config) {
		cfg.Keys = keys
		cfg.Log = slog.New(slog.NewTextHandler(&logs, nil))
	})
	routes := []struct{ method, path, body, call string }{
		{"POST", "/api/keys", `{"name":"测试","group":"甲/乙"}`, "create 测试 甲/乙"},
		{"POST", "/api/keys/k1/label", `{"name":"新名","group":"丙"}`, "label k1 新名 丙"},
		{"POST", "/api/keys/k1/label", `{"name":"新名"}`, "label k1 新名 不动"},
		{"POST", "/api/key-groups/set", `{"ids":["k1","k2"],"group":"丙"}`, "set k1,k2 丙"},
		{"POST", "/api/key-groups/rename", `{"from":"丙","to":"丁"}`, "group 丙 丁"},
		{"POST", "/api/keys/k1/enabled", `{"enabled":false}`, "enabled k1 false"},
		{"DELETE", "/api/keys/k1", "", "delete k1"},
	}
	for _, r := range routes {
		if rec := e.do(r.method, r.path, r.body, false); rec.Code != http.StatusForbidden || len(keys.calls) != 0 {
			t.Fatalf("%s %s 没带请求头：%d，调用 %v", r.method, r.path, rec.Code, keys.calls)
		}
	}
	for i, r := range routes {
		rec := e.do(r.method, r.path, r.body, true)
		if rec.Code != http.StatusOK || len(keys.calls) != i+1 || keys.calls[i] != r.call {
			t.Fatalf("%s %s：%d %s，调用 %v", r.method, r.path, rec.Code, rec.Body.String(), keys.calls)
		}
		if i == 0 {
			if got := decode[map[string]string](t, rec); got["key"] != "agy-full-secret" || got["keyId"] != "k1" || len(got) != 2 {
				t.Fatalf("新建返回 %v", got)
			}
			if rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("带完整 Key 的响应不该被缓存")
			}
		}
	}
	if rec := e.do("GET", "/api/keys", "", false); rec.Code == http.StatusOK || strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("没设登录时不该给完整 Key：%d", rec.Code)
	}
	if strings.Contains(logs.String(), "secret") {
		t.Fatalf("日志里有 Key：%s", logs.String())
	}
	if rec := e.do("POST", "/api/keys/k1/enabled", `{}`, true); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 enabled：%d", rec.Code)
	}
	keys.err = model.ErrNotFound
	if rec := e.do("DELETE", "/api/keys/nope", "", true); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的 Key：%d", rec.Code)
	}
	keys.err = fmt.Errorf("%w: 重名", model.ErrInvalid)
	if rec := e.do("POST", "/api/keys", `{"name":"测试"}`, true); rec.Code != http.StatusBadRequest {
		t.Fatalf("无效名称：%d", rec.Code)
	}
}

func TestKeyRoutesNeedLogin(t *testing.T) {
	keys := &fakeKeys{}
	e := newAuthedEnv(t, "test-password-1")
	e.srv.cfg.Keys = keys
	e.h = e.srv.routes()
	if rec := doAuthReq(e, "GET", "/api/keys", nil, ""); rec.Code != http.StatusUnauthorized || strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("未登录取完整 Key：%d", rec.Code)
	}
	_, in := mustAuthLogin(t, e, "test-password-1")
	rec := doAuthReq(e, "GET", "/api/keys", in, "")
	if got := decode[map[string]string](t, rec); got["k1"] != "agy-full-secret" || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("登录后取完整 Key：%v，%v", got, rec.Header())
	}
	for _, r := range [][2]string{{"POST", "/api/keys"}, {"POST", "/api/keys/k1/label"}, {"POST", "/api/key-groups/set"}, {"POST", "/api/key-groups/rename"}, {"POST", "/api/keys/k1/enabled"}, {"DELETE", "/api/keys/k1"}} {
		if rec := doAuthReq(e, r[0], r[1], nil, ""); rec.Code != http.StatusUnauthorized {
			t.Errorf("%s %s 未登录：%d", r[0], r[1], rec.Code)
		}
		if _, cookies := mustAuthLogin(t, e, "test-password-1"); doAuthReq(e, r[0], r[1], cookies, "").Code != http.StatusForbidden {
			t.Errorf("%s %s 登录了但没带 CSRF，应拒绝", r[0], r[1])
		}
	}
	if len(keys.calls) != 0 {
		t.Fatalf("被拒的请求仍然执行了：%v", keys.calls)
	}
}

type fakeCalls struct{ got model.CallFilter }

func (f *fakeCalls) ListCalls(_ context.Context, got model.CallFilter) (model.CallPage, error) {
	f.got = got
	return model.CallPage{Calls: []model.Call{{ID: 1, KeyID: "k1", Failed: true, Status: 403, Error: "没有权限"}}, Total: 1, Errors: 1}, nil
}

func (f *fakeCalls) CallHours(_ context.Context, since, until time.Time) ([]model.CallHour, error) {
	return []model.CallHour{{Time: since}, {Time: until}}, nil
}

func TestListCalls(t *testing.T) {
	calls := &fakeCalls{}
	if e := newEnv(t, func(cfg *Config) { cfg.Calls = calls }); e.do("GET", "/api/calls", "", false).Code != http.StatusNotFound ||
		e.do("GET", "/api/calls/hours", "", false).Code != http.StatusNotFound {
		t.Fatal("没设登录时不该给调用记录")
	}
	e := newAuthedEnv(t, "test-password-1")
	e.srv.cfg.Calls = calls
	e.h = e.srv.routes()
	if rec := doAuthReq(e, "GET", "/api/calls", nil, ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录取调用记录：%d", rec.Code)
	}
	_, in := mustAuthLogin(t, e, "test-password-1")
	get := func(target string) *httptest.ResponseRecorder { return doAuthReq(e, "GET", target, in, "") }
	rec := get("/api/calls?key=k1&key=k2&model=m&result=failed&days=7&q=+x+&limit=99999")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "没有权限") {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
	got := calls.got
	if strings.Join(got.KeyIDs, ",") != "k1,k2" || strings.Join(got.Models, ",") != "m" || got.Query != "x" || got.Failed == nil || !*got.Failed ||
		got.Limit != maxCalls || time.Since(got.Since) > 7*24*time.Hour || time.Since(got.Since) < 6*24*time.Hour {
		t.Fatalf("条件 %+v", got)
	}
	get("/api/calls?days=abc&limit=-1")
	if got := calls.got; got.Failed != nil || got.Limit != defaultCalls || time.Since(got.Since) < 13*24*time.Hour {
		t.Fatalf("默认条件 %+v", got)
	}
	if rec := get("/api/calls/hours"); rec.Code != http.StatusOK || len(decode[[]model.CallHour](t, rec)) != 2 {
		t.Fatalf("%d %s", rec.Code, rec.Body)
	}
}

func TestOperationsRecorded(t *testing.T) {
	var said []string
	keys := &fakeKeys{}
	e := newEnv(t, func(cfg *Config) {
		cfg.Keys = keys
		cfg.KeyUsage = func(context.Context) ([]model.KeyUsageView, error) {
			return []model.KeyUsageView{{KeyID: "k1", Name: "测试", Key: "agy-…cret"}, {KeyID: "k2", Key: "agy-…wxyz"}, {KeyID: "k3", Key: "abc…"}}, nil
		}
		cfg.AddEvent = func(_ context.Context, e model.Event) (int64, error) {
			if e.Kind != model.EventOperate || e.Time.IsZero() {
				t.Errorf("事件 %+v", e)
			}
			said = append(said, e.Detail)
			return 1, nil
		}
	})
	e.do("POST", "/api/keys", `{"name":"测试","group":"甲"}`, true)
	e.do("POST", "/api/keys/k1/label", `{"group":""}`, true)
	e.do("POST", "/api/key-groups/set", `{"ids":["k1","k2"],"group":"丙"}`, true)
	e.do("POST", "/api/key-groups/rename", `{"from":"丙","to":"丁"}`, true)
	e.do("POST", "/api/keys/k2/enabled", `{"enabled":false}`, true)
	e.do("DELETE", "/api/keys/k1", "", true)
	e.do("POST", "/api/keys/k3/enabled", `{"enabled":true}`, true)
	e.do("POST", "/api/settings", `{"threshold":0.2}`, true)
	want := []string{
		"新建 Key「测试」，分组「甲」", "Key「测试」 移出分组", "Key「测试」、Key「agy-…wxyz」 移到分组「丙」", "分组「丙」改名为「丁」",
		"停用 Key「agy-…wxyz」", "删除 Key「测试」", "启用 Key k3", "换号阈值改为 20%",
	}
	if strings.Join(said, "|") != strings.Join(want, "|") {
		t.Fatalf("记了 %q", said)
	}
	keys.err = model.ErrNotFound
	e.do("DELETE", "/api/keys/k1", "", true)
	if len(said) != len(want) {
		t.Fatalf("没做成的不该记：%q", said[len(want):])
	}
}

func TestMachineOperationsRecorded(t *testing.T) {
	var said []string
	e := newEnv(t, func(cfg *Config) {
		cfg.AddEvent = func(_ context.Context, e model.Event) (int64, error) {
			said = append(said, e.Detail)
			return 1, nil
		}
	})
	status, body := http.StatusOK, ""
	h := e.srv.recordMachines(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		w.WriteHeader(status)
	}))
	do := func(method, path, body string) {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(method, path, strings.NewReader(body)))
	}
	do("POST", "/api/admin/machines/m1/enabled", `{"enabled":true}`)
	if body != `{"enabled":true}` {
		t.Fatalf("请求体没传下去：%q", body)
	}
	do("DELETE", "/api/admin/machines/m1", "")
	do("GET", "/api/admin/machines", "")
	status = http.StatusNotFound
	do("DELETE", "/api/admin/machines/m2", "")
	if strings.Join(said, "|") != "启用接入机器 m1|删除接入机器 m1" {
		t.Fatalf("记了 %q", said)
	}
}

func TestFaviconWithoutLogin(t *testing.T) {
	e := newAuthedEnv(t, "test-password-1")
	for _, path := range []string{"/favicon.ico", "/static/favicon.ico", "/static/favicon.svg"} {
		if rec := doAuthReq(e, "GET", path, nil, ""); rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "image/") || rec.Body.Len() == 0 {
			t.Errorf("%s 没登录也要拿得到图标：%d %s", path, rec.Code, rec.Header().Get("Content-Type"))
		}
	}
}
