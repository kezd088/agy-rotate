package web

import (
	"context"
	"net/http"

	"github.com/riba2534/agy-rotate/internal/model"
)

// KeyAdmin 管理调用方 Key。配置文件里的 Key 能改名称和分组，不能停用、删除。
type KeyAdmin interface {
	Secrets() map[string]string
	Create(ctx context.Context, name, group string) (model.APIKey, error)
	SetLabel(ctx context.Context, id, name, group string) error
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
	var body keyLabelBody
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	s.reply(w, r, nil, s.cfg.Keys.SetLabel(r.Context(), r.PathValue("id"), body.Name, body.Group))
}

func (s *server) setKeysGroup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs   []string `json:"ids"`
		Group string   `json:"group"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	s.reply(w, r, nil, s.cfg.Keys.SetGroup(r.Context(), body.IDs, body.Group))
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
	s.reply(w, r, nil, err)
}

func (s *server) deleteKey(w http.ResponseWriter, r *http.Request) {
	err := s.cfg.Keys.Delete(r.Context(), r.PathValue("id"))
	if err == nil {
		s.log.Info("web: 已删除调用方 Key", "id", r.PathValue("id"))
	}
	s.reply(w, r, nil, err)
}
