// Package openapi 提供给 100xMCP 等调用方使用的 OpenAI 兼容模型接口。
// 它只负责请求/响应格式转换，账号选择、并发槽、换号重试和冷却都复用 internal/proxy。
package openapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/googleapi"
	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/proxy"
)

const maxChatBody = 4 << 20 // 4MB

// DefaultModels 是本机 agy models 实测可用的默认模型列表，可用 AGY_ROTATE_MODELS 覆盖。
var DefaultModels = []string{
	"gemini-helium-high",
	"gemini-helium-xhigh",
	"gemini-helium-medium",
	"gemini-helium-low",
	"gemini-4-hydrogen-high",
	"gemini-4-hydrogen-xhigh",
	"gemini-4-hydrogen-medium",
	"gemini-4-hydrogen-low",
}

// KeyUsageStore 记录按调用方 Key 的用量；为空时不记录。
type KeyUsageStore interface {
	AddKeyUsage(ctx context.Context, u model.KeyUsage) error
	// AddCall 记下这一次调用，不含提问和回答。
	AddCall(ctx context.Context, c model.Call) error
}

// Config 是 OpenAI 兼容接口的配置。
type Config struct {
	Forwarder *proxy.Forwarder
	Keys      []string      // AGY_ROTATE_API_KEYS，每项是 key 或 名称=key；为空时 /v1/* 返回 503
	Ring      *KeyRing      // 全部能用的 Key；为空时只认 Keys
	Models    []string      // AGY_ROTATE_MODELS；为空时用 DefaultModels
	Usage     KeyUsageStore // 按 Key 用量统计；为空时不记
	Log       *slog.Logger
}

type handler struct {
	cfg    Config
	log    *slog.Logger
	models []string
}

// New 返回 /v1/* 的 http.Handler。
func New(cfg Config) http.Handler {
	log := cfg.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	models := append([]string(nil), cfg.Models...)
	if len(models) == 0 {
		models = append([]string(nil), DefaultModels...)
	}
	if cfg.Ring == nil {
		cfg.Ring, _ = NewKeyRing(context.Background(), cfg.Keys, nil) // 没有库可读，不会出错
	}
	return &handler{cfg: cfg, log: log, models: models}
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.cfg.Ring.empty() {
		writeOpenAIError(w, http.StatusServiceUnavailable, "service_unavailable", "服务未配置 API Key")
		return
	}
	keyID, ok := h.matchKey(r)
	if !ok {
		writeOpenAIError(w, http.StatusUnauthorized, "authentication_error", "缺少或无效的 API Key")
		return
	}
	switch r.URL.Path {
	case "/v1/models":
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeOpenAIError(w, http.StatusMethodNotAllowed, "invalid_request_error", "只支持 GET")
			return
		}
		h.listModels(w, r)
	case "/v1/chat/completions":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeOpenAIError(w, http.StatusMethodNotAllowed, "invalid_request_error", "只支持 POST")
			return
		}
		h.chatCompletions(w, r, keyID)
	default:
		writeOpenAIError(w, http.StatusNotFound, "invalid_request_error", "接口不存在")
	}
}

// matchKey 取出 Bearer key，返回命中的 Key 的标识。
func (h *handler) matchKey(r *http.Request) (string, bool) {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	scheme, token, ok := strings.Cut(auth, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return "", false
	}
	return h.cfg.Ring.match(token)
}

func (h *handler) listModels(w http.ResponseWriter, _ *http.Request) {
	data := make([]map[string]any, 0, len(h.models))
	for _, id := range h.models {
		data = append(data, map[string]any{"id": id, "object": "model", "created": 0, "owned_by": "agy-pool"})
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}

// chatRequest 是校验并转换后的 Chat Completions 请求。
type chatRequest struct {
	Model       string
	ModelFamily string
	Stream      bool
	Cloud       []byte // 发给 Cloud Code 的请求体
}

type chatMessage struct {
	Role string
	Text string
}

// statusWriter 记录写出的状态码、什么时候开始有内容、回给调用方的错误，供用量统计和调用记录用。
type statusWriter struct {
	http.ResponseWriter
	status int
	first  time.Time
	why    string
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	if w.first.IsZero() {
		w.first = time.Now()
	}
	return w.ResponseWriter.Write(p)
}

// Unwrap 让 http.NewResponseController 仍能取到底层 Writer 做 Flush。
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) statusCode() int {
	if w.status == 0 {
		return http.StatusOK
	}
	return w.status
}

func (h *handler) chatCompletions(w http.ResponseWriter, r *http.Request, keyID string) {
	sw := &statusWriter{ResponseWriter: w}
	var (
		reqModel string
		stream   bool
		usage    openAIUsage
		cutOff   bool
		trace    proxy.Trace
	)
	start := time.Now()
	if h.cfg.Usage != nil {
		defer func() {
			failed := cutOff || sw.statusCode() >= 400
			c := model.Call{
				Time: start, KeyID: keyID, Model: clip(reqModel, 80), Email: trace.Email, Tries: trace.Tries, Stream: stream,
				Status: sw.statusCode(), Failed: failed, DurationMS: time.Since(start).Milliseconds(),
				PromptTokens: usage.PromptTokens, CompletionTokens: usage.CompletionTokens, TotalTokens: usage.TotalTokens,
			}
			if !failed && !sw.first.IsZero() {
				c.FirstMS = sw.first.Sub(start).Milliseconds()
			}
			if failed {
				switch {
				case r.Context().Err() != nil:
					c.Error = "调用方中途断开"
				case cutOff:
					c.Error = "上游没说完就断了"
				default:
					c.Error = clip(sw.why, 500)
				}
			}
			h.recordUsage(keyID, reqModel, failed, usage, c)
		}()
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxChatBody+1))
	if err != nil {
		writeOpenAIError(sw, http.StatusBadRequest, "invalid_request_error", "读取请求体失败")
		return
	}
	if len(body) > maxChatBody {
		writeOpenAIError(sw, http.StatusRequestEntityTooLarge, "invalid_request_error", "请求体超过 4MB")
		return
	}
	req, err := parseChatRequest(body)
	if err != nil {
		writeOpenAIError(sw, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}
	reqModel, stream = req.Model, req.Stream
	if h.cfg.Forwarder == nil {
		writeOpenAIError(sw, http.StatusServiceUnavailable, "service_unavailable", "转发器未配置")
		return
	}
	path := "/v1internal:generateContent"
	if req.Stream {
		path = "/v1internal:streamGenerateContent?alt=sse"
	}
	upReq, err := http.NewRequestWithContext(proxy.WithTrace(r.Context(), &trace), http.MethodPost, path, bytes.NewReader(req.Cloud))
	if err != nil {
		writeOpenAIError(sw, http.StatusInternalServerError, "internal_error", "构造上游请求失败")
		return
	}
	upReq.RequestURI = path
	upReq.Header.Set("Content-Type", "application/json")
	// Cloud Code 按 User-Agent 判断客户端许可证；缺省 Go-http-client 会被上游 403 #3501 拒掉。
	upReq.Header.Set("User-Agent", googleapi.CLIUserAgent())

	uw := newUpstreamWriter(sw, req.Model, req.Stream)
	h.cfg.Forwarder.Forward(uw, upReq, path)
	uw.finish()
	cutOff = uw.cutOff
	if uw.usage != nil {
		usage = *uw.usage
	}
}

// clip 截到最多 n 个字。
func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// recordUsage 把一次 /v1/chat/completions 请求记到按 Key 的用量表和调用记录；写库失败只记日志。
func (h *handler) recordUsage(keyID, reqModel string, failed bool, usage openAIUsage, call model.Call) {
	// 模型名由调用方填写；清单外又失败的归为未知，免得随手写的名字各占一行。
	if failed && !slices.Contains(h.models, reqModel) {
		reqModel = ""
	}
	now := time.Now()
	u := model.KeyUsage{
		KeyID:            keyID,
		Day:              now.Format("2006-01-02"),
		Model:            reqModel,
		Requests:         1,
		PromptTokens:     usage.PromptTokens,
		CompletionTokens: usage.CompletionTokens,
		TotalTokens:      usage.TotalTokens,
		LastUsedAt:       now,
	}
	if failed {
		u.Errors = 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := h.cfg.Usage.AddKeyUsage(ctx, u); err != nil {
		h.log.Warn("记录 Key 用量失败", "err", err)
	}
	if err := h.cfg.Usage.AddCall(ctx, call); err != nil {
		h.log.Warn("写入调用记录失败", "err", err)
	}
}

func parseChatRequest(body []byte) (chatRequest, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil || raw == nil {
		return chatRequest{}, errors.New("请求体必须是 JSON 对象")
	}
	allowed := map[string]bool{
		"model": true, "messages": true, "stream": true, "temperature": true, "top_p": true,
		"max_tokens": true, "max_completion_tokens": true, "stop": true, "user": true,
	}
	// n=1 等价于不指定，忽略；n>1 不支持。
	if v, ok := raw["n"]; ok {
		var n int
		if json.Unmarshal(v, &n) == nil && n == 1 {
			delete(raw, "n")
		}
	}
	var bad []string
	for k := range raw {
		if !allowed[k] {
			bad = append(bad, k)
		}
	}
	if len(bad) > 0 {
		sort.Strings(bad)
		return chatRequest{}, fmt.Errorf("不支持的字段: %s", strings.Join(bad, ", "))
	}
	var req chatRequest
	if v, ok := raw["model"]; !ok || json.Unmarshal(v, &req.Model) != nil || strings.TrimSpace(req.Model) == "" {
		return chatRequest{}, errors.New("model 必须是非空字符串")
	}
	req.Model = strings.TrimSpace(req.Model)
	req.ModelFamily = req.Model
	if v, ok := raw["stream"]; ok {
		if err := json.Unmarshal(v, &req.Stream); err != nil {
			return chatRequest{}, errors.New("stream 必须是布尔值")
		}
	}
	if v, ok := raw["messages"]; !ok {
		return chatRequest{}, errors.New("messages 必填")
	} else {
		msgs, err := parseMessages(v)
		if err != nil {
			return chatRequest{}, err
		}
		cloud, err := buildCloudRequest(req.Model, msgs, raw)
		if err != nil {
			return chatRequest{}, err
		}
		req.Cloud = cloud
	}
	return req, nil
}

func parseMessages(raw json.RawMessage) ([]chatMessage, error) {
	var list []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, errors.New("messages 必须是数组")
	}
	if len(list) == 0 {
		return nil, errors.New("messages 不能为空")
	}
	out := make([]chatMessage, 0, len(list))
	for i, m := range list {
		var role string
		if v, ok := m["role"]; !ok || json.Unmarshal(v, &role) != nil {
			return nil, fmt.Errorf("messages[%d].role 必填", i)
		}
		switch role {
		case "system", "user", "assistant":
		default:
			return nil, fmt.Errorf("messages[%d].role 不支持: %s", i, role)
		}
		content, ok := m["content"]
		if !ok {
			return nil, fmt.Errorf("messages[%d].content 必填", i)
		}
		for k := range m {
			if k != "role" && k != "content" && k != "name" {
				return nil, fmt.Errorf("messages[%d] 不支持的字段: %s", i, k)
			}
		}
		text, err := parseContent(i, content)
		if err != nil {
			return nil, err
		}
		out = append(out, chatMessage{Role: role, Text: text})
	}
	return out, nil
}

func parseContent(index int, raw json.RawMessage) (string, error) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s, nil
	}
	var parts []map[string]json.RawMessage
	if err := json.Unmarshal(raw, &parts); err != nil {
		return "", fmt.Errorf("messages[%d].content 必须是字符串或文本块数组", index)
	}
	var b strings.Builder
	for j, p := range parts {
		var typ string
		if v, ok := p["type"]; ok {
			_ = json.Unmarshal(v, &typ)
		}
		if typ != "text" {
			if typ == "" {
				typ = "未知"
			}
			return "", fmt.Errorf("messages[%d].content[%d] 不支持的 content 类型: %s", index, j, typ)
		}
		var text string
		if v, ok := p["text"]; !ok || json.Unmarshal(v, &text) != nil {
			return "", fmt.Errorf("messages[%d].content[%d].text 必须是字符串", index, j)
		}
		b.WriteString(text)
	}
	return b.String(), nil
}

func buildCloudRequest(model string, msgs []chatMessage, raw map[string]json.RawMessage) ([]byte, error) {
	var system []string
	contents := make([]map[string]any, 0, len(msgs))
	for _, m := range msgs {
		if m.Role == "system" {
			if m.Text != "" {
				system = append(system, m.Text)
			}
			continue
		}
		role := "user"
		if m.Role == "assistant" {
			role = "model"
		}
		contents = append(contents, map[string]any{
			"role":  role,
			"parts": []map[string]string{{"text": m.Text}},
		})
	}
	if len(contents) == 0 {
		return nil, errors.New("messages 至少需要一条 user 或 assistant 消息")
	}
	inner := map[string]any{"contents": contents}
	if len(system) > 0 {
		inner["systemInstruction"] = map[string]any{"parts": []map[string]string{{"text": strings.Join(system, "\n")}}}
	}
	gen := map[string]any{}
	if v, ok := raw["temperature"]; ok {
		var f float64
		if err := json.Unmarshal(v, &f); err != nil {
			return nil, errors.New("temperature 必须是数字")
		}
		gen["temperature"] = f
	}
	if v, ok := raw["top_p"]; ok {
		var f float64
		if err := json.Unmarshal(v, &f); err != nil {
			return nil, errors.New("top_p 必须是数字")
		}
		gen["topP"] = f
	}
	maxTokens := raw["max_completion_tokens"]
	if v, ok := raw["max_tokens"]; ok && string(v) != "null" {
		maxTokens = v
	}
	if maxTokens != nil && string(maxTokens) != "null" {
		var n int
		if err := json.Unmarshal(maxTokens, &n); err != nil || n < 1 {
			return nil, errors.New("max_tokens 必须是正整数")
		}
		gen["maxOutputTokens"] = n
	}
	if v, ok := raw["stop"]; ok && string(v) != "null" {
		var s string
		var list []string
		switch {
		case json.Unmarshal(v, &s) == nil:
			if s != "" {
				gen["stopSequences"] = []string{s}
			}
		case json.Unmarshal(v, &list) == nil:
			if len(list) > 0 {
				gen["stopSequences"] = list
			}
		default:
			return nil, errors.New("stop 必须是字符串或字符串数组")
		}
	}
	if len(gen) > 0 {
		inner["generationConfig"] = gen
	}
	payload := map[string]any{"model": model, "project": "", "request": inner}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	return b, nil
}

func randomID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("chatcmpl-%d", time.Now().UnixNano())
	}
	return "chatcmpl-" + hex.EncodeToString(b[:])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeOpenAIError(w http.ResponseWriter, status int, typ, msg string) {
	if sw, ok := w.(*statusWriter); ok {
		sw.why = msg
	}
	writeJSON(w, status, map[string]any{
		"error": map[string]any{"message": msg, "type": typ, "code": status},
	})
}
