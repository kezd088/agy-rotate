package openapi

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/proxy"
)

type fakeUsageStore struct {
	mu   sync.Mutex
	rows []model.KeyUsage
	made []model.Call
	err  error
}

func (f *fakeUsageStore) AddKeyUsage(_ context.Context, u model.KeyUsage) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows = append(f.rows, u)
	return f.err
}

func (f *fakeUsageStore) AddCall(_ context.Context, c model.Call) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.made = append(f.made, c)
	return f.err
}

func (f *fakeUsageStore) all() []model.KeyUsage {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]model.KeyUsage(nil), f.rows...)
}

func testHandlerWithUsage(t *testing.T, upstreamURL string, keys []string) (http.Handler, *fakeUsageStore) {
	t.Helper()
	us := &fakeUsageStore{}
	fwd := proxy.NewForwarder(proxy.Config{
		Rotator:     &fakeRotator{},
		Log:         slog.New(slog.DiscardHandler),
		UpstreamURL: func(string) string { return upstreamURL },
	})
	return New(Config{Forwarder: fwd, Keys: keys, Usage: us, Log: slog.New(slog.DiscardHandler)}), us
}

func TestKeyUsageRecordedOnChatSuccess(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"response":{"candidates":[{"content":{"parts":[{"text":"你好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}}`)
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k-one", "k-two"})

	// 用第二把 key，确认归属到匹配的那一把。
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gemini-helium-high","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer k-two")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	rows := us.all()
	if len(rows) != 1 {
		t.Fatalf("应记 1 条，got %d: %+v", len(rows), rows)
	}
	u := rows[0]
	if u.KeyID != KeyID("k-two") || u.Model != "gemini-helium-high" || u.Requests != 1 || u.Errors != 0 {
		t.Fatalf("记录不符: %+v", u)
	}
	if u.PromptTokens != 3 || u.CompletionTokens != 2 || u.TotalTokens != 5 {
		t.Fatalf("tokens 不符: %+v", u)
	}
	if u.Day != time.Now().Format("2006-01-02") || u.LastUsedAt.IsZero() {
		t.Fatalf("日期/时间不符: %+v", u)
	}
	if strings.Contains(u.KeyID, "k-two") {
		t.Fatalf("KeyID 不能含明文 Key: %q", u.KeyID)
	}
}

func TestKeyUsageRecordedOnChatStreamSuccess(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"hi\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":4,\"candidatesTokenCount\":6,\"totalTokenCount\":10}}\n\n")
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gemini-helium-high","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	rows := us.all()
	if len(rows) != 1 {
		t.Fatalf("应记 1 条，got %d", len(rows))
	}
	if rows[0].Requests != 1 || rows[0].Errors != 0 || rows[0].TotalTokens != 10 {
		t.Fatalf("记录不符: %+v", rows[0])
	}
}

func TestKeyUsageRecordedOnErrors(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, `{"error":{"message":"quota exhausted","status":"RESOURCE_EXHAUSTED"}}`)
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})

	// 上游 429：记错误，模型名照请求体。
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gemini-helium-high","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status=%d", w.Code)
	}

	// 请求体不合法：记错误，模型名为空。
	req = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`not json`))
	req.Header.Set("Authorization", "Bearer k")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d", w.Code)
	}

	// 没有 key：不记。
	req = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status=%d", w.Code)
	}

	rows := us.all()
	if len(rows) != 2 {
		t.Fatalf("应记 2 条，got %d: %+v", len(rows), rows)
	}
	if rows[0].Model != "gemini-helium-high" || rows[0].Requests != 1 || rows[0].Errors != 1 || rows[0].TotalTokens != 0 {
		t.Fatalf("上游错误记录不符: %+v", rows[0])
	}
	if rows[1].Model != "" || rows[1].Requests != 1 || rows[1].Errors != 1 {
		t.Fatalf("解析错误记录不符: %+v", rows[1])
	}
	// 调用记录和用量一一对应，写明用了谁、为什么错
	if len(us.made) != 2 {
		t.Fatalf("应有 2 条调用记录: %+v", us.made)
	}
	if c := us.made[0]; !c.Failed || c.Status != 429 || c.KeyID != KeyID("k") || c.Email != "secret@example.com" || c.Error != "quota exhausted" {
		t.Fatalf("上游错误的调用记录: %+v", c)
	}
	if c := us.made[1]; !c.Failed || c.Status != 400 || c.Email != "" || c.Error != "请求体必须是 JSON 对象" {
		t.Fatalf("请求不合法的调用记录: %+v", c)
	}
}

func TestCallKeepsNoContent(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"response":{"candidates":[{"content":{"parts":[{"text":"回答内容"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}}`)
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gemini-helium-high","messages":[{"role":"user","content":"提问内容"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	h.ServeHTTP(httptest.NewRecorder(), req)
	if len(us.made) != 1 {
		t.Fatalf("应有 1 条: %+v", us.made)
	}
	c := us.made[0]
	if c.Failed || c.Error != "" || c.Status != 200 || c.TotalTokens != 5 || c.Model != "gemini-helium-high" {
		t.Fatalf("成功的调用记录: %+v", c)
	}
	if b, _ := json.Marshal(c); strings.Contains(string(b), "内容") {
		t.Fatalf("调用记录不能有提问和回答: %s", b)
	}
}

func TestCallErrorKeepsNoBody(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		io.WriteString(w, `{"echo":"提问内容"}`)
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"gemini-helium-high","messages":[{"role":"user","content":"提问内容"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	h.ServeHTTP(httptest.NewRecorder(), req)
	if len(us.made) != 1 || !us.made[0].Failed || us.made[0].Error != "上游返回 HTTP 400" {
		t.Fatalf("上游没给说明时只记状态: %+v", us.made)
	}
}

func TestKeyUsageNotRecordedForModelsOrMethods(t *testing.T) {
	h, us := testHandlerWithUsage(t, "http://127.0.0.1:1", []string{"k"})
	req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d", w.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "/v1/chat/completions", nil)
	req.Header.Set("Authorization", "Bearer k")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status=%d", w.Code)
	}
	if rows := us.all(); len(rows) != 0 {
		t.Fatalf("/v1/models 和错误方法不应记用量: %+v", rows)
	}
}

func TestKeyUsageViewsWindowsAndAggregation(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	rows := []model.KeyUsage{
		// k1：今天两个模型、3 天前一个、8 天前一个（只进累计）
		{KeyID: KeyID("k1"), Day: "2026-12-31", Model: "m-a", Requests: 2, Errors: 1, PromptTokens: 10, CompletionTokens: 5, TotalTokens: 15, LastUsedAt: now.Add(-time.Minute)},
		{KeyID: KeyID("k1"), Day: "2026-12-31", Model: "m-b", Requests: 1, PromptTokens: 4, CompletionTokens: 1, TotalTokens: 5, LastUsedAt: now.Add(-time.Hour)},
		{KeyID: KeyID("k1"), Day: "2026-12-28", Model: "m-a", Requests: 3, Errors: 2, PromptTokens: 30, CompletionTokens: 10, TotalTokens: 40, LastUsedAt: now.Add(-72 * time.Hour)},
		{KeyID: KeyID("k1"), Day: "2026-12-23", Model: "m-c", Requests: 5, PromptTokens: 100, CompletionTokens: 50, TotalTokens: 150, LastUsedAt: now.Add(-8 * 24 * time.Hour)},
		// 已移除的 key
		{KeyID: "deadbeefdeadbeef", Day: "2026-12-30", Model: "m-a", Requests: 1, TotalTokens: 7, LastUsedAt: now.Add(-24 * time.Hour)},
	}
	views := testRing(t, "k1", "k2").Views(rows, now)
	if len(views) != 3 {
		t.Fatalf("应列出 2 个配置 key + 1 个已移除 key，got %d: %+v", len(views), views)
	}
	k1 := views[0]
	if !k1.Active || k1.KeyID != KeyID("k1") || k1.Key != MaskKey("k1") {
		t.Fatalf("k1 身份不符: %+v", k1)
	}
	if k1.Today != (model.KeyUsageCounts{Requests: 3, Errors: 1, PromptTokens: 14, CompletionTokens: 6, TotalTokens: 20}) {
		t.Fatalf("today=%+v", k1.Today)
	}
	if k1.Week != (model.KeyUsageCounts{Requests: 6, Errors: 3, PromptTokens: 44, CompletionTokens: 16, TotalTokens: 60}) {
		t.Fatalf("week=%+v", k1.Week)
	}
	if k1.Total != (model.KeyUsageCounts{Requests: 11, Errors: 3, PromptTokens: 144, CompletionTokens: 66, TotalTokens: 210}) {
		t.Fatalf("total=%+v", k1.Total)
	}
	if !k1.LastUsedAt.Equal(now.Add(-time.Minute)) {
		t.Fatalf("lastUsed=%v", k1.LastUsedAt)
	}
	if len(k1.Models) != 2 || k1.Models[0].Model != "m-a" || k1.Models[0].TotalTokens != 55 || k1.Models[0].Requests != 5 || k1.Models[1].Model != "m-b" {
		t.Fatalf("models 应按近 7 天 tokens 降序且只含近 7 天: %+v", k1.Models)
	}
	k2 := views[1]
	if !k2.Active || k2.KeyID != KeyID("k2") || k2.Total.Requests != 0 || len(k2.Models) != 0 || k2.Models == nil {
		t.Fatalf("k2 应全零且 models 非 nil: %+v", k2)
	}
	if b, _ := json.Marshal(k2); strings.Contains(string(b), "lastUsedAt") {
		t.Fatalf("没用过的 Key 不应带 lastUsedAt: %s", b)
	}
	gone := views[2]
	if gone.Active || gone.KeyID != "deadbeefdeadbeef" || !strings.HasPrefix(gone.Key, "已移除 · deadbeef") || gone.Week.TotalTokens != 7 || gone.Total.Requests != 1 {
		t.Fatalf("已移除 key: %+v", gone)
	}
}

func TestMaskKeyAndKeyID(t *testing.T) {
	if got := MaskKey("  sk-abcdefghijklmnop  "); got != "sk-a…mnop" {
		t.Fatalf("MaskKey=%q", got)
	}
	if got := MaskKey("short"); got != "shor…" {
		t.Fatalf("MaskKey short=%q", got)
	}
	if KeyID("abc") == KeyID("abd") || len(KeyID("abc")) != 16 {
		t.Fatalf("KeyID 不符: %q %q", KeyID("abc"), KeyID("abd"))
	}
	if KeyID(" abc ") != KeyID("abc") {
		t.Fatalf("KeyID 应忽略首尾空白")
	}
}

func postChat(h http.Handler, key, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+key)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

// 清单外的模型名由调用方随意填写：失败时不能各占一行，上游认的才保留名字。
func TestKeyUsageUnlistedModelName(t *testing.T) {
	status := http.StatusNotFound
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		io.WriteString(w, `{"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}`)
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})
	body := `{"model":"made-up","messages":[{"role":"user","content":"hi"}]}`
	postChat(h, "k", body)
	status = http.StatusOK
	postChat(h, "k", body)
	rows := us.all()
	if len(rows) != 2 || rows[0].Model != "" || rows[0].Errors != 1 || rows[1].Model != "made-up" || rows[1].Errors != 0 {
		t.Fatalf("清单外模型记录不符: %+v", rows)
	}
}

// 上游断流时下游已经收到 200，用量里仍要算错误。
func TestKeyUsageTruncatedStreamIsError(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"半句\"}]}}]}\n\n")
	})
	h, us := testHandlerWithUsage(t, up.URL, []string{"k"})
	postChat(h, "k", `{"model":"gemini-helium-high","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	rows := us.all()
	if len(rows) != 1 || rows[0].Errors != 1 {
		t.Fatalf("断流应记错误: %+v", rows)
	}
}

func TestNamedKeys(t *testing.T) {
	for _, c := range []struct{ item, name, key string }{
		{"plain", "", "plain"},
		{" SPEED 正式站 = k-one ", "SPEED 正式站", "k-one"},
		{"YWJj==", "", "YWJj=="},
		{"n=YWJj==", "n", "YWJj=="},
		{"=k", "", "=k"},
	} {
		if name, key := splitNamedKey(c.item); name != c.name || key != c.key {
			t.Errorf("splitNamedKey(%q)=%q,%q", c.item, name, key)
		}
	}
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}`)
	})
	keys := []string{"speed=k-one", "k-two"}
	h, us := testHandlerWithUsage(t, up.URL, keys)
	body := `{"model":"gemini-helium-high","messages":[{"role":"user","content":"hi"}]}`
	for key, want := range map[string]int{"k-one": 200, "k-two": 200, "speed=k-one": 401, "speed": 401} {
		if got := postChat(h, key, body).Code; got != want {
			t.Errorf("key %q 状态 %d，应为 %d", key, got, want)
		}
	}
	// 加名称不改变 Key 的标识，历史用量接得上。
	views := testRing(t, keys...).Views(us.all(), time.Now())
	if len(views) != 2 || views[0].Name != "speed" || views[0].Total.Requests != 1 || views[1].Name != "" || views[1].Total.Requests != 1 {
		t.Fatalf("视图不符: %+v", views)
	}
}

func testRing(t *testing.T, items ...string) *KeyRing {
	t.Helper()
	r, err := NewKeyRing(context.Background(), items, nil)
	if err != nil {
		t.Fatal(err)
	}
	return r
}
