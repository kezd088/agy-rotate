package openapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/proxy"
)

type fakeRotator struct {
	mu     sync.Mutex
	groups []model.Group
	models []string
	err    error
}

func (f *fakeRotator) Pick(_ context.Context, g model.Group, exclude []string) (model.Lease, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.groups = append(f.groups, g)
	if f.err != nil {
		return model.Lease{}, f.err
	}
	if len(exclude) > 0 {
		return model.Lease{}, model.ErrNoAccount
	}
	return model.Lease{Email: "secret@example.com", AccessToken: "ya29.secret-token", Project: "proj-1"}, nil
}

func (f *fakeRotator) Token(_ context.Context, email string, force bool) (string, error) {
	return "ya29.secret-token", nil
}

func (f *fakeRotator) Report(_ context.Context, a model.Attempt) bool {
	return false // 测试不重试，只看第一次上游响应
}

type upstreamRecorder struct {
	mu       sync.Mutex
	requests []recordedRequest
	handler  func(w http.ResponseWriter, r *http.Request)
}

type recordedRequest struct {
	Method    string
	Path      string
	Query     string
	Body      map[string]any
	Raw       string
	UserAgent string
}

func newUpstream(t *testing.T, h func(w http.ResponseWriter, r *http.Request)) (*httptest.Server, *upstreamRecorder) {
	t.Helper()
	rec := &upstreamRecorder{handler: h}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		rec.mu.Lock()
		rec.requests = append(rec.requests, recordedRequest{Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery, Body: body, Raw: string(raw), UserAgent: r.Header.Get("User-Agent")})
		rec.mu.Unlock()
		rec.handler(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, rec
}

func testHandler(t *testing.T, upstreamURL string, keys, models []string) (http.Handler, *fakeRotator) {
	t.Helper()
	rot := &fakeRotator{}
	fwd := proxy.NewForwarder(proxy.Config{
		Rotator:     rot,
		Log:         slog.New(slog.DiscardHandler),
		UpstreamURL: func(string) string { return upstreamURL },
	})
	return New(Config{Forwarder: fwd, Keys: keys, Models: models, Log: slog.New(slog.DiscardHandler)}), rot
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("响应不是 JSON: %v; body=%s", err, rec.Body.String())
	}
	return out
}

func TestAuthAndModels(t *testing.T) {
	h, _ := testHandler(t, "http://127.0.0.1:1", nil, nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/models", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("未配置 key: got %d", rec.Code)
	}

	h, _ = testHandler(t, "http://127.0.0.1:1", []string{"k1", "k2"}, nil)
	for _, tc := range []struct {
		name, auth string
		want       int
	}{
		{"无 Bearer", "", http.StatusUnauthorized},
		{"错 key", "Bearer nope", http.StatusUnauthorized},
		{"对 key", "Bearer k2", http.StatusOK},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
		if tc.auth != "" {
			req.Header.Set("Authorization", tc.auth)
		}
		h.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("%s: got %d want %d", tc.name, rec.Code, tc.want)
		}
		if tc.want == http.StatusOK {
			body := decodeBody(t, rec)
			data, _ := body["data"].([]any)
			if len(data) != 8 {
				t.Fatalf("默认模型数 = %d, want 8", len(data))
			}
		}
	}

	h, _ = testHandler(t, "http://127.0.0.1:1", []string{"k1"}, []string{"custom-model"})
	rec = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
	req.Header.Set("Authorization", "Bearer k1")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "custom-model") {
		t.Fatalf("模型覆盖失败: %d %s", rec.Code, rec.Body.String())
	}
}

func TestChatNonStream(t *testing.T) {
	up, rec := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"response":{"candidates":[{"content":{"parts":[{"text":"你好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":2,"totalTokenCount":5}}}`)
	})
	h, rot := testHandler(t, up.URL, []string{"k"}, nil)
	body := `{"model":"gemini-helium-high","messages":[{"role":"system","content":"你是助手"},{"role":"user","content":[{"type":"text","text":"嗨"}]}],"temperature":0.2,"max_tokens":64,"stop":"###"}`
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if len(rec.requests) != 1 {
		t.Fatalf("上游请求数=%d", len(rec.requests))
	}
	got := rec.requests[0]
	if got.Path != "/v1internal:generateContent" || got.Body["model"] != "gemini-helium-high" || got.Body["project"] != "proj-1" {
		t.Fatalf("上游请求不符: %+v", got)
	}
	if !strings.HasPrefix(got.UserAgent, "antigravity/cli/") {
		t.Fatalf("User-Agent 必须是 agy 身份（上游按它判许可证）: %q", got.UserAgent)
	}
	inner, _ := got.Body["request"].(map[string]any)
	if inner["systemInstruction"] == nil || inner["generationConfig"] == nil {
		t.Fatalf("缺少 systemInstruction/generationConfig: %s", got.Raw)
	}
	if len(rot.groups) != 1 || rot.groups[0] != model.GroupGemini {
		t.Fatalf("分组=%v", rot.groups)
	}
	out := decodeBody(t, w)
	if out["object"] != "chat.completion" || out["model"] != "gemini-helium-high" {
		t.Fatalf("响应不符: %v", out)
	}
	choices, _ := out["choices"].([]any)
	ch := choices[0].(map[string]any)
	msg := ch["message"].(map[string]any)
	if msg["content"] != "你好" || ch["finish_reason"] != "stop" {
		t.Fatalf("choices 不符: %v", choices)
	}
	usage := out["usage"].(map[string]any)
	if usage["total_tokens"].(float64) != 5 {
		t.Fatalf("usage 不符: %v", usage)
	}
}

func TestChatStream(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1internal:streamGenerateContent" || r.URL.RawQuery != "alt=sse" {
			t.Errorf("路径不对: %s?%s", r.URL.Path, r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl := w.(http.Flusher)
		io.WriteString(w, "data: {\"response\":{\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"你\"}]}}]}}\n\n")
		fl.Flush()
		io.WriteString(w, "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"好\"}]},\"finishReason\":\"MAX_TOKENS\"}],\"usageMetadata\":{\"promptTokenCount\":1,\"candidatesTokenCount\":2,\"totalTokenCount\":3}}\n\n")
		fl.Flush()
	})
	h, _ := testHandler(t, up.URL, []string{"k"}, nil)
	body := `{"model":"claude-sonnet-4","messages":[{"role":"user","content":"hi"}],"stream":true}`
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("content-type=%q", ct)
	}
	raw := w.Body.String()
	if !strings.Contains(raw, "data: [DONE]") {
		t.Fatalf("缺少 [DONE]: %s", raw)
	}
	var contents []string
	var roleSeen, finishSeen bool
	var usageSeen bool
	for _, line := range strings.Split(raw, "\n") {
		if !strings.HasPrefix(line, "data: ") || line == "data: [DONE]" {
			continue
		}
		var chunk map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
			t.Fatalf("坏 chunk %q: %v", line, err)
		}
		if chunk["object"] != "chat.completion.chunk" || chunk["model"] != "claude-sonnet-4" {
			t.Fatalf("chunk 不符: %v", chunk)
		}
		ch := chunk["choices"].([]any)[0].(map[string]any)
		delta := ch["delta"].(map[string]any)
		if delta["role"] == "assistant" {
			roleSeen = true
		}
		if s, ok := delta["content"].(string); ok {
			contents = append(contents, s)
		}
		if ch["finish_reason"] == "length" {
			finishSeen = true
		}
		if _, ok := chunk["usage"]; ok {
			usageSeen = true
		}
	}
	if !roleSeen || !finishSeen || !usageSeen || strings.Join(contents, "") != "你好" {
		t.Fatalf("流式内容不符 role=%v finish=%v usage=%v text=%q body=%s", roleSeen, finishSeen, usageSeen, strings.Join(contents, ""), raw)
	}
}

func TestUnsupportedFields(t *testing.T) {
	up, rec := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		t.Error("不支持字段时不应请求上游")
	})
	h, _ := testHandler(t, up.URL, []string{"k"}, nil)
	cases := []struct {
		body string
		want string
	}{
		{`{"model":"m","messages":[{"role":"user","content":"hi"}],"tools":[]}`, "tools"},
		{`{"model":"m","messages":[{"role":"user","content":"hi"}],"n":2}`, "n"},
		{`{"model":"m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{}}]}]}`, "image_url"},
		{`{"model":"m","messages":[]}`, "messages"},
		{`{"model":"m","messages":[{"role":"tool","content":"x"}]}`, "role"},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer k")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("body=%s status=%d", tc.body, w.Code)
		}
		var out struct {
			Error struct{ Message string } `json:"error"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		if !strings.Contains(out.Error.Message, tc.want) {
			t.Fatalf("body=%s message=%q want contains %q", tc.body, out.Error.Message, tc.want)
		}
	}
	if len(rec.requests) != 0 {
		t.Fatalf("上游请求数=%d", len(rec.requests))
	}
}

func TestUpstreamErrorRedactsAndNoAccount(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, `{"error":{"message":"quota exhausted for secret@example.com Authorization: Bearer ya29.secret-token","status":"RESOURCE_EXHAUSTED"}}`)
	})
	h, _ := testHandler(t, up.URL, []string{"k"}, nil)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	raw := w.Body.String()
	if strings.Contains(raw, "secret@example.com") || strings.Contains(raw, "ya29.secret-token") || strings.Contains(raw, "Bearer") {
		t.Fatalf("错误体泄露敏感信息: %s", raw)
	}
	if !strings.Contains(raw, "upstream_error") {
		t.Fatalf("不是 OpenAI 错误体: %s", raw)
	}

	rot := &fakeRotator{err: model.ErrNoAccount}
	fwd := proxy.NewForwarder(proxy.Config{Rotator: rot, Log: slog.New(slog.DiscardHandler), UpstreamURL: func(string) string { return up.URL }})
	h = New(Config{Forwarder: fwd, Keys: []string{"k"}, Log: slog.New(slog.DiscardHandler)})
	req = httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
	req.Header.Set("Authorization", "Bearer k")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "没有可用账号") {
		t.Fatalf("无账号: %d %s", w.Code, w.Body.String())
	}
}

func TestGroupMapping(t *testing.T) {
	up, _ := newUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, `{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}`)
	})
	h, rot := testHandler(t, up.URL, []string{"k"}, nil)
	for _, tc := range []struct {
		model string
		want  model.Group
	}{
		{"gemini-helium-high", model.GroupGemini},
		{"claude-sonnet-4", model.Group3P},
		{"gpt-5", model.Group3P},
	} {
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"`+tc.model+`","messages":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Authorization", "Bearer k")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", tc.model, w.Code, w.Body.String())
		}
		rot.mu.Lock()
		got := rot.groups[len(rot.groups)-1]
		rot.mu.Unlock()
		if got != tc.want {
			t.Fatalf("%s: group=%s want %s", tc.model, got, tc.want)
		}
	}
}

func TestBadJSONAndMethods(t *testing.T) {
	h, _ := testHandler(t, "http://127.0.0.1:1", []string{"k"}, nil)
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader([]byte("not json")))
	req.Header.Set("Authorization", "Bearer k")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("坏 JSON: %d", w.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "/v1/chat/completions", nil)
	req.Header.Set("Authorization", "Bearer k")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("方法不对: %d", w.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "/v1/unknown", nil)
	req.Header.Set("Authorization", "Bearer k")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusNotFound {
		t.Fatalf("未知路径: %d", w.Code)
	}
	var e struct {
		Error struct{ Type string } `json:"error"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &e)
	if e.Error.Type != "invalid_request_error" {
		t.Fatalf("错误格式: %s", w.Body.String())
	}
}

var _ = errors.Is
