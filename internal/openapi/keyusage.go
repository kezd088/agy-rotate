package openapi

import (
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// KeyID 返回调用方 Key 的不可逆标识：SHA-256 十六进制前 16 位。
// 用量表只存这个标识，不存明文 Key。
func KeyID(key string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(key)))
	return hex.EncodeToString(sum[:])[:16]
}

// splitNamedKey 拆开 AGY_ROTATE_API_KEYS 的一项：名称=key，或没有名称的 key。
// Key 末尾的 = 是 base64 补位，不当分隔符。
func splitNamedKey(item string) (name, key string) {
	item = strings.TrimSpace(item)
	name, key, ok := strings.Cut(item, "=")
	name, key = strings.TrimSpace(name), strings.TrimSpace(key)
	if !ok || name == "" || strings.Trim(key, "=") == "" {
		return "", item
	}
	return name, key
}

// MaskKey 把 Key 打码后再给看板展示，只露前 4 位和后 4 位。
func MaskKey(key string) string {
	key = strings.TrimSpace(key)
	if len(key) <= 8 {
		if len(key) <= 4 {
			return key + "…"
		}
		return key[:4] + "…"
	}
	return key[:4] + "…" + key[len(key)-4:]
}

// KeyUsageViews 把用量累计行聚合成看板视图：先按配置顺序列出当前生效的 Key，
// 再补上用量表里出现过、但已从配置移除的 Key。
func KeyUsageViews(keys []string, rows []model.KeyUsage, now time.Time) []model.KeyUsageView {
	today := now.Format("2006-01-02")
	weekStart := now.AddDate(0, 0, -6).Format("2006-01-02")

	views := make([]model.KeyUsageView, 0, len(keys))
	index := map[string]int{}
	for _, item := range keys {
		name, key := splitNamedKey(item)
		if key == "" {
			continue
		}
		id := KeyID(key)
		if _, ok := index[id]; ok {
			continue
		}
		index[id] = len(views)
		views = append(views, model.KeyUsageView{Name: name, Key: MaskKey(key), KeyID: id, Active: true})
	}

	add := func(c *model.KeyUsageCounts, r model.KeyUsage) {
		c.Requests += r.Requests
		c.Errors += r.Errors
		c.PromptTokens += r.PromptTokens
		c.CompletionTokens += r.CompletionTokens
		c.TotalTokens += r.TotalTokens
	}

	modelIdx := make([]map[string]*model.KeyUsageCounts, len(views))
	for _, r := range rows {
		i, ok := index[r.KeyID]
		if !ok {
			id := r.KeyID
			label := "已移除 · " + id
			if len(id) > 8 {
				label = "已移除 · " + id[:8]
			}
			index[id] = len(views)
			views = append(views, model.KeyUsageView{Key: label, KeyID: id, Active: false})
			modelIdx = append(modelIdx, nil)
			i = index[id]
		}
		v := &views[i]
		add(&v.Total, r)
		if r.LastUsedAt.After(v.LastUsedAt) {
			v.LastUsedAt = r.LastUsedAt
		}
		if r.Day == today {
			add(&v.Today, r)
		}
		if r.Day >= weekStart && r.Day <= today {
			add(&v.Week, r)
			if modelIdx[i] == nil {
				modelIdx[i] = map[string]*model.KeyUsageCounts{}
			}
			m := modelIdx[i][r.Model]
			if m == nil {
				m = &model.KeyUsageCounts{}
				modelIdx[i][r.Model] = m
			}
			add(m, r)
		}
	}

	for i := range views {
		models := make([]model.KeyModelUsage, 0, len(modelIdx[i]))
		for name, c := range modelIdx[i] {
			models = append(models, model.KeyModelUsage{Model: name, KeyUsageCounts: *c})
		}
		sort.Slice(models, func(a, b int) bool {
			if models[a].TotalTokens != models[b].TotalTokens {
				return models[a].TotalTokens > models[b].TotalTokens
			}
			if models[a].Requests != models[b].Requests {
				return models[a].Requests > models[b].Requests
			}
			return models[a].Model < models[b].Model
		})
		views[i].Models = models
	}
	return views
}
