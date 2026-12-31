package web

import (
	"context"
	"errors"
	"net/http"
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
