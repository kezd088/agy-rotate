package web

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/riba2534/agy-rotate/internal/model"
)

// record 把看板上做成了的一次操作记进事件日志。看板只有一个密码，记不了是谁。
// 操作已经生效，记不上只写日志，不报错。
func (s *server) record(r *http.Request, detail string) {
	if s.cfg.AddEvent == nil {
		return
	}
	e := model.Event{Time: s.now(), Kind: model.EventOperate, Detail: detail}
	if _, err := s.cfg.AddEvent(context.WithoutCancel(r.Context()), e); err != nil {
		s.log.Warn("web: 操作没记上", "err", err)
	}
}

// keyNames 返回按 ID 说出一把 Key 的函数：有名称写名称，没有写打码的 Key，不会带出完整的：
// 太短的 Key 打码后仍露出大半，写 ID。
func (s *server) keyNames(r *http.Request) func(id string) string {
	names := map[string]string{}
	if s.cfg.AddEvent != nil && s.cfg.KeyUsage != nil {
		views, err := s.cfg.KeyUsage(r.Context())
		if err != nil {
			s.log.Warn("web: 取 Key 名称失败", "err", err)
		}
		for _, v := range views {
			if names[v.KeyID] = v.Name; v.Name == "" && !strings.HasSuffix(v.Key, "…") {
				names[v.KeyID] = v.Key
			}
		}
	}
	return func(id string) string {
		if name := names[id]; name != "" {
			return "Key「" + name + "」"
		}
		return "Key " + id
	}
}

func onOff(enabled bool) string {
	if enabled {
		return "启用"
	}
	return "停用"
}

func inGroup(group string) string {
	if group == "" {
		return ""
	}
	return "，分组「" + group + "」"
}

func moved(names, group string) string {
	if group == "" {
		return names + " 移出分组"
	}
	return names + " 移到分组「" + group + "」"
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (w *statusRecorder) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

func (w *statusRecorder) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// recordMachines 记下对接入机器的启停和删除。
func (s *server) recordMachines(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path, ok := strings.CutPrefix(r.URL.Path, "/api/admin/machines/")
		if !ok || r.Method != http.MethodPost && r.Method != http.MethodDelete {
			next.ServeHTTP(w, r)
			return
		}
		id, action, _ := strings.Cut(path, "/")
		what := "删除"
		if r.Method == http.MethodPost {
			if action != "enabled" {
				next.ServeHTTP(w, r)
				return
			}
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
			if err != nil {
				writeError(w, http.StatusBadRequest, "请求体读不出来")
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(raw))
			var body struct {
				Enabled bool `json:"enabled"`
			}
			// 不合法的请求体由 next 拒绝，那时不会记
			_ = json.Unmarshal(raw, &body)
			what = onOff(body.Enabled)
		}
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		if rec.status < 300 {
			s.record(r, what+"接入机器 "+id)
		}
	})
}
