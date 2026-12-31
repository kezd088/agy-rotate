package openapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// upstreamWriter 接收 internal/proxy 写回的 Cloud Code 响应，并在 finish() 时转换成
// OpenAI 格式写给下游。流式响应按块转换并立即 Flush；非流式和错误响应先缓冲。
type upstreamWriter struct {
	real   http.ResponseWriter
	model  string
	stream bool
	id     string
	at     int64

	header      http.Header
	status      int
	wroteHeader bool
	started     bool
	emitErr     error

	buf     bytes.Buffer
	role    bool
	done    bool
	usage   *openAIUsage
	finishR string
	why     string // 上游报错时记进调用记录的原因
	cutOff  bool   // 流式响应没等到上游的 finishReason 就结束了
}

func newUpstreamWriter(w http.ResponseWriter, model string, stream bool) *upstreamWriter {
	return &upstreamWriter{
		real:   w,
		model:  model,
		stream: stream,
		id:     randomID(),
		at:     time.Now().Unix(),
		header: make(http.Header),
	}
}

func (w *upstreamWriter) Header() http.Header { return w.header }

func (w *upstreamWriter) WriteHeader(code int) {
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true
	w.status = code
	if w.stream && code >= 200 && code < 300 {
		w.startSSE()
	}
}

func (w *upstreamWriter) startSSE() {
	if w.started {
		return
	}
	w.started = true
	h := w.real.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.real.WriteHeader(http.StatusOK)
	_ = http.NewResponseController(w.real).Flush()
}

func (w *upstreamWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	if w.stream && w.status >= 200 && w.status < 300 {
		if w.emitErr != nil {
			return 0, w.emitErr
		}
		w.buf.Write(p)
		if err := w.consumeSSE(); err != nil {
			w.emitErr = err
			return 0, err
		}
		return len(p), nil
	}
	return w.buf.Write(p)
}

// Flush 只在已经写出 SSE 头之后才刷新；缓冲错误响应时不能提前把 200 头发给下游。
func (w *upstreamWriter) Flush() {
	if w.started {
		_ = http.NewResponseController(w.real).Flush()
	}
}

func (w *upstreamWriter) consumeSSE() error {
	for {
		line, ok := w.nextLine()
		if !ok {
			return nil
		}
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var payload geminiPayload
		if err := parseGeminiJSON([]byte(data), &payload); err != nil {
			continue // 上游夹杂非 JSON 行，忽略而不是中断整条流
		}
		if err := w.emitGemini(payload); err != nil {
			return err
		}
	}
}

func (w *upstreamWriter) nextLine() (string, bool) {
	b := w.buf.Bytes()
	i := bytes.IndexByte(b, '\n')
	if i < 0 {
		return "", false
	}
	line := string(b[:i])
	w.buf.Next(i + 1)
	return line, true
}

func (w *upstreamWriter) emitGemini(p geminiPayload) error {
	text, finish, usage := p.fields()
	if usage != nil {
		u := usage.openAI()
		w.usage = u
	}
	if text != "" {
		if !w.role {
			if err := w.emitChunk(map[string]any{"role": "assistant"}, nil, nil); err != nil {
				return err
			}
			w.role = true
		}
		if err := w.emitChunk(map[string]any{"content": text}, nil, nil); err != nil {
			return err
		}
	}
	if finish != "" && !w.done {
		w.done = true
		w.finishR = finish
		return w.emitChunk(map[string]any{}, finish, w.usage)
	}
	return nil
}

func (w *upstreamWriter) emitChunk(delta map[string]any, finish any, usage *openAIUsage) error {
	w.startSSE()
	chunk := map[string]any{
		"id":      w.id,
		"object":  "chat.completion.chunk",
		"created": w.at,
		"model":   w.model,
		"choices": []any{map[string]any{
			"index":         0,
			"delta":         delta,
			"finish_reason": finish,
		}},
	}
	if usage != nil {
		chunk["usage"] = usage
	}
	b, err := json.Marshal(chunk)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w.real, "data: %s\n\n", b); err != nil {
		return err
	}
	return http.NewResponseController(w.real).Flush()
}

func (w *upstreamWriter) finish() {
	status := w.status
	if !w.wroteHeader {
		status = http.StatusBadGateway
	}
	if w.stream && status >= 200 && status < 300 {
		if w.emitErr != nil {
			return
		}
		// 最后一段可能没有换行符，补处理一次。
		if rest := strings.TrimSpace(w.buf.String()); rest != "" {
			w.buf.Reset()
			if strings.HasPrefix(rest, "data:") {
				data := strings.TrimSpace(strings.TrimPrefix(rest, "data:"))
				if data != "" && data != "[DONE]" {
					var p geminiPayload
					if parseGeminiJSON([]byte(data), &p) == nil {
						_ = w.emitGemini(p)
					}
				}
			}
		}
		w.startSSE()
		if !w.role {
			if err := w.emitChunk(map[string]any{"role": "assistant"}, nil, nil); err != nil {
				return
			}
			w.role = true
		}
		if !w.done {
			w.done = true
			w.cutOff = true
			if err := w.emitChunk(map[string]any{}, "stop", w.usage); err != nil {
				return
			}
		}
		_, _ = fmt.Fprint(w.real, "data: [DONE]\n\n")
		_ = http.NewResponseController(w.real).Flush()
		return
	}
	if status >= 200 && status < 300 {
		w.finishJSON(status)
		return
	}
	writeOpenAIError(w.real, status, "upstream_error", errorMessage(status, w.buf.Bytes()))
	w.why = loggedError(status, w.buf.Bytes())
}

func (w *upstreamWriter) finishJSON(status int) {
	var p geminiPayload
	if err := parseGeminiJSON(w.buf.Bytes(), &p); err != nil {
		writeOpenAIError(w.real, http.StatusBadGateway, "upstream_error", "上游返回无法解析")
		return
	}
	text, finish, usage := p.fields()
	if finish == "" {
		finish = "stop"
	}
	u := openAIUsage{}.orZero(usage)
	w.usage = &u
	resp := map[string]any{
		"id":      w.id,
		"object":  "chat.completion",
		"created": w.at,
		"model":   w.model,
		"choices": []any{map[string]any{
			"index":         0,
			"message":       map[string]any{"role": "assistant", "content": text},
			"finish_reason": finish,
		}},
		"usage": u,
	}
	writeJSON(w.real, status, resp)
}

type openAIUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

func (openAIUsage) orZero(u *geminiUsage) openAIUsage {
	if u == nil {
		return openAIUsage{}
	}
	return *u.openAI()
}

type geminiUsage struct {
	PromptTokenCount     int `json:"promptTokenCount"`
	CandidatesTokenCount int `json:"candidatesTokenCount"`
	TotalTokenCount      int `json:"totalTokenCount"`
}

func (u *geminiUsage) openAI() *openAIUsage {
	if u == nil {
		return nil
	}
	total := u.TotalTokenCount
	if total == 0 {
		total = u.PromptTokenCount + u.CandidatesTokenCount
	}
	return &openAIUsage{PromptTokens: u.PromptTokenCount, CompletionTokens: u.CandidatesTokenCount, TotalTokens: total}
}

type geminiPayload struct {
	Candidates    []geminiCandidate `json:"candidates"`
	UsageMetadata *geminiUsage      `json:"usageMetadata"`
}

type geminiCandidate struct {
	Content struct {
		Parts []struct {
			Text string `json:"text"`
		} `json:"parts"`
	} `json:"content"`
	FinishReason string `json:"finishReason"`
}

func parseGeminiJSON(data []byte, out *geminiPayload) error {
	var wrap struct {
		Response json.RawMessage `json:"response"`
	}
	if err := json.Unmarshal(data, &wrap); err != nil {
		return err
	}
	raw := data
	if len(wrap.Response) > 0 && string(wrap.Response) != "null" {
		raw = wrap.Response
	}
	return json.Unmarshal(raw, out)
}

func (p *geminiPayload) fields() (text, finish string, usage *geminiUsage) {
	var b strings.Builder
	for _, c := range p.Candidates {
		for _, part := range c.Content.Parts {
			b.WriteString(part.Text)
		}
		if finish == "" && c.FinishReason != "" {
			finish = mapFinishReason(c.FinishReason)
		}
	}
	return b.String(), finish, p.UsageMetadata
}

func mapFinishReason(r string) string {
	switch strings.ToUpper(strings.TrimSpace(r)) {
	case "", "STOP":
		return "stop"
	case "MAX_TOKENS":
		return "length"
	case "SAFETY", "RECITATION":
		return "content_filter"
	default:
		return "stop"
	}
}

var (
	tokenRe = regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._~+/=-]+|ya29\.[A-Za-z0-9._-]+|1//[A-Za-z0-9._-]+`)
	emailRe = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
)

// errorMessage 从上游错误体里取一句可给调用方看的说明，并去掉令牌和邮箱。
func errorMessage(status int, body []byte) string {
	msg := statedError(body)
	if msg == "" {
		msg = strings.TrimSpace(string(body))
	}
	return cleanError(status, msg)
}

// loggedError 和 errorMessage 一样，但上游没给说明时只记状态：响应体里可能带着提问或回答，不能存下来。
func loggedError(status int, body []byte) string {
	return cleanError(status, statedError(body))
}

// statedError 取上游错误体里写明的说明；没有时为空。
func statedError(body []byte) string {
	msg := ""
	var obj map[string]json.RawMessage
	if json.Unmarshal(body, &obj) == nil {
		if errRaw, ok := obj["error"]; ok {
			msg = messageFromErrorJSON(errRaw)
		}
		if msg == "" {
			if respRaw, ok := obj["response"]; ok {
				var inner map[string]json.RawMessage
				if json.Unmarshal(respRaw, &inner) == nil {
					if errRaw, ok := inner["error"]; ok {
						msg = messageFromErrorJSON(errRaw)
					}
				}
			}
		}
	}
	if msg == "" {
		var arr []map[string]json.RawMessage
		if json.Unmarshal(body, &arr) == nil && len(arr) > 0 {
			if errRaw, ok := arr[0]["error"]; ok {
				msg = messageFromErrorJSON(errRaw)
			}
		}
	}
	return msg
}

func cleanError(status int, msg string) string {
	msg = strings.Join(strings.Fields(msg), " ")
	if msg == "" {
		msg = fmt.Sprintf("上游返回 HTTP %d", status)
	}
	msg = tokenRe.ReplaceAllString(msg, "[redacted]")
	msg = emailRe.ReplaceAllString(msg, "[redacted]")
	if len([]rune(msg)) > 500 {
		msg = string([]rune(msg)[:500]) + "…"
	}
	return msg
}

func messageFromErrorJSON(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Message string `json:"message"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		return obj.Message
	}
	return ""
}
