package web

import (
	"context"
	"errors"
	"net/http"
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
	s.replyKey(w, r, s.cfg.Keys.SetLabel(r.Context(), r.PathValue("id"), body.Name, body.Group))
}

func (s *server) setKeysGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs   []string `json:"ids"`
		Group string   `json:"group"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	s.replyKey(w, r, s.cfg.Keys.SetGroup(r.Context(), body.IDs, body.Group))
}

func (s *server) renameKeyGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	s.reply(w, r, nil, s.cfg.Keys.RenameGroup(r.Context(), body.From, body.To))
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
	}
	s.replyKey(w, r, err)
}

func (s *server) deleteKey(w http.ResponseWriter, r *http.Request) {
	err := s.cfg.Keys.Delete(r.Context(), r.PathValue("id"))
	if err == nil {
		s.log.Info("web: 已删除调用方 Key", "id", r.PathValue("id"))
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

// maxCalls 是一次最多返回的调用记录。
const maxCalls = 500

// listCalls 返回近 7 天（含今天，和用量表的「近 7 天」同一段）的调用，新的在前。
// key 只看一把 Key 的，failed=1 只看失败的。
func (s *server) listCalls(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	y, m, d := s.now().Date()
	calls, err := s.cfg.Calls(r.Context(), model.CallFilter{
		KeyID:  q.Get("key"),
		Failed: q.Get("failed") == "1",
		Since:  time.Date(y, m, d-6, 0, 0, 0, 0, time.Local),
		Limit:  maxCalls,
	})
	s.reply(w, r, calls, err)
}
