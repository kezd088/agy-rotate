package web

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// KeyAdmin 管理调用方 Key。配置文件里的 Key 能改名称和分组，不能停用、删除。
type KeyAdmin interface {
	Secrets() map[string]string
	Create(ctx context.Context, name, group string) (model.APIKey, error)
	SetLabel(ctx context.Context, id string, name, group *string) error
	SetGroup(ctx context.Context, ids []string, group string) error
	RenameGroup(ctx context.Context, from, to string) error
	SetEnabled(ctx context.Context, id string, enabled bool) error
	Delete(ctx context.Context, id string) error
}

type keyLabelBody struct {
	Name  string `json:"name"`
	Group string `json:"group"`
}

// keySecrets 返回完整的 Key，给看板复制用。单独一个接口：/api/state 每几秒取一次，里面只有打码的。
func (s *server) keySecrets(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, s.cfg.Keys.Secrets())
}

func (s *server) createKey(w http.ResponseWriter, r *http.Request) {
	var body keyLabelBody
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	k, err := s.cfg.Keys.Create(r.Context(), body.Name, body.Group)
	if err != nil {
		s.reply(w, r, nil, err)
		return
	}
	s.log.Info("web: 已新建调用方 Key", "id", k.ID)
	s.record(r, "新建 "+s.keyNames(r)(k.ID)+inGroup(body.Group))
	writeJSON(w, http.StatusOK, map[string]string{"key": k.Key, "keyId": k.ID})
}

func (s *server) setKeyLabel(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name  *string `json:"name"`
		Group *string `json:"group"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	id := r.PathValue("id")
	was := s.keyNames(r)(id)
	err := s.cfg.Keys.SetLabel(r.Context(), id, body.Name, body.Group)
	if err == nil {
		if now := s.keyNames(r)(id); now != was {
			s.record(r, was+" 改名为 "+now)
		}
		if body.Group != nil {
			s.record(r, moved(s.keyNames(r)(id), *body.Group))
		}
	}
	s.replyKey(w, r, err)
}

func (s *server) setKeysGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs   []string `json:"ids"`
		Group string   `json:"group"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	err := s.cfg.Keys.SetGroup(r.Context(), body.IDs, body.Group)
	if err == nil && len(body.IDs) > 0 {
		nameOf := s.keyNames(r)
		names := make([]string, len(body.IDs))
		for i, id := range body.IDs {
			names[i] = nameOf(id)
		}
		s.record(r, moved(strings.Join(names, "、"), body.Group))
	}
	s.replyKey(w, r, err)
}

func (s *server) renameKeyGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	err := s.cfg.Keys.RenameGroup(r.Context(), body.From, body.To)
	if err == nil && body.From != body.To {
		s.record(r, "分组「"+body.From+"」改名为「"+body.To+"」")
	}
	s.reply(w, r, nil, err)
}

func (s *server) setKeyEnabled(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	if body.Enabled == nil {
		writeError(w, http.StatusBadRequest, "缺少 enabled 字段")
		return
	}
	err := s.cfg.Keys.SetEnabled(r.Context(), r.PathValue("id"), *body.Enabled)
	if err == nil {
		s.log.Info("web: 调用方 Key 已改启停", "id", r.PathValue("id"), "enabled", *body.Enabled)
		s.record(r, onOff(*body.Enabled)+" "+s.keyNames(r)(r.PathValue("id")))
	}
	s.replyKey(w, r, err)
}

func (s *server) deleteKey(w http.ResponseWriter, r *http.Request) {
	name := s.keyNames(r)(r.PathValue("id"))
	err := s.cfg.Keys.Delete(r.Context(), r.PathValue("id"))
	if err == nil {
		s.log.Info("web: 已删除调用方 Key", "id", r.PathValue("id"))
		s.record(r, "删除 "+name)
	}
	s.replyKey(w, r, err)
}

// replyKey 和 reply 一样，找不到时说的是 Key。
func (s *server) replyKey(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, model.ErrNotFound) {
		writeError(w, http.StatusNotFound, "没有这把 Key，或它写在服务器配置里，网页上不能停用、删除")
		return
	}
	s.reply(w, r, nil, err)
}

// CallLog 查调用记录。
type CallLog interface {
	ListCalls(ctx context.Context, f model.CallFilter) (model.CallPage, error)
	CallHours(ctx context.Context, since, until time.Time) ([]model.CallHour, error)
}

const (
	defaultCalls = 500
	maxCalls     = 5000
	callDays     = 14 // 调用记录留多久，见 main 里的清理
)

// listCalls 返回近几天（含今天）的调用，新的在前。key、model 可以写几个；result=failed 只看失败的，ok 只看成功的。
func (s *server) listCalls(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	number := func(name string, or, most int) int {
		n, err := strconv.Atoi(q.Get(name))
		if err != nil || n < 1 {
			return or
		}
		return min(n, most)
	}
	y, m, d := s.now().Date()
	f := model.CallFilter{
		KeyIDs: q["key"],
		Models: q["model"],
		Query:  strings.TrimSpace(q.Get("q")),
		Since:  time.Date(y, m, d-number("days", callDays, callDays)+1, 0, 0, 0, 0, time.Local),
		Limit:  number("limit", defaultCalls, maxCalls),
	}
	if result := q.Get("result"); result == "failed" || result == "ok" {
		failed := result == "failed"
		f.Failed = &failed
	}
	page, err := s.cfg.Calls.ListCalls(r.Context(), f)
	s.reply(w, r, page, err)
}

// callHours 返回最近 24 个整点小时的调用，最后一个是现在这一小时。
func (s *server) callHours(w http.ResponseWriter, r *http.Request) {
	now := s.now()
	hours, err := s.cfg.Calls.CallHours(r.Context(), now.Add(-23*time.Hour), now)
	s.reply(w, r, hours, err)
}
