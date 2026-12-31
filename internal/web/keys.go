package web

import (
	"context"
	"net/http"

	"github.com/riba2534/agy-rotate/internal/model"
)

// KeyAdmin 管理看板里新建的调用方 Key。配置文件里的 Key 不归它管。
type KeyAdmin interface {
	Create(ctx context.Context, name string) (key string, saved model.APIKey, err error)
	SetEnabled(ctx context.Context, id string, enabled bool) error
	Delete(ctx context.Context, id string) error
}

// createKey 返回的完整 Key 只有这一次；日志只记名称和标识。
func (s *server) createKey(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	key, saved, err := s.cfg.Keys.Create(r.Context(), body.Name)
	if err != nil {
		s.reply(w, r, nil, err)
		return
	}
	s.log.Info("web: 已新建调用方 Key", "name", saved.Name, "id", saved.ID)
	writeJSON(w, http.StatusOK, map[string]string{"key": key, "keyId": saved.ID, "name": saved.Name})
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
