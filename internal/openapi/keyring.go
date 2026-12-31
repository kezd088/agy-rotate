package openapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	keyPrefix   = "agy-"
	keyNameMax  = 40
	keyRandSize = 32
)

// KeyStore 保存看板里新建的调用方 Key；只存哈希，不存明文。
type KeyStore interface {
	ListAPIKeys(ctx context.Context) ([]model.APIKey, error)
	CreateAPIKey(ctx context.Context, k model.APIKey) error
	SetAPIKeyEnabled(ctx context.Context, id string, enabled bool) error
	DeleteAPIKey(ctx context.Context, id string) error
}

// KeyRing 是当前能调用 /v1/* 的全部 Key：AGY_ROTATE_API_KEYS 里配置的（看板里改不了），
// 加上看板里新建的（能停用、删除，马上生效）。
type KeyRing struct {
	items []string // 配置原文，看板按它的顺序列
	fixed []string // 配置里的明文 Key
	store KeyStore

	mu      sync.RWMutex
	managed []model.APIKey // 按创建先后
}

// NewKeyRing 读出已有的 Key。store 为空时只有配置里的。
func NewKeyRing(ctx context.Context, items []string, store KeyStore) (*KeyRing, error) {
	r := &KeyRing{items: items, store: store}
	for _, item := range items {
		if _, key := splitNamedKey(item); key != "" {
			r.fixed = append(r.fixed, key)
		}
	}
	if store == nil {
		return r, nil
	}
	managed, err := store.ListAPIKeys(ctx)
	if err != nil {
		return nil, err
	}
	r.managed = managed
	return r, nil
}

func hashKey(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

// empty 表示一把 Key 都没有。停用的也算有：那时该回 401，不是「没配置」。
func (r *KeyRing) empty() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.fixed) == 0 && len(r.managed) == 0
}

// match 返回命中的 Key 的标识。遍历全部、用常量时间比较，不提前返回。
func (r *KeyRing) match(token string) (string, bool) {
	hit := ""
	for _, key := range r.fixed {
		if subtle.ConstantTimeCompare([]byte(token), []byte(key)) == 1 {
			hit = KeyID(key)
		}
	}
	hash := []byte(hashKey(token))
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, k := range r.managed {
		if subtle.ConstantTimeCompare(hash, []byte(k.Hash)) == 1 && k.Enabled {
			hit = k.ID
		}
	}
	return hit, hit != ""
}

// Create 新建一把 Key。明文只在这里返回一次，之后找不回来。
func (r *KeyRing) Create(ctx context.Context, name string) (string, model.APIKey, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return "", model.APIKey{}, fmt.Errorf("%w: 名称没填", model.ErrInvalid)
	case utf8.RuneCountInString(name) > keyNameMax:
		return "", model.APIKey{}, fmt.Errorf("%w: 名称最多 %d 个字", model.ErrInvalid, keyNameMax)
	case strings.ContainsFunc(name, unicode.IsControl):
		return "", model.APIKey{}, fmt.Errorf("%w: 名称里有不能用的字符", model.ErrInvalid)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.nameTaken(name) {
		return "", model.APIKey{}, fmt.Errorf("%w: 已经有叫「%s」的 Key", model.ErrInvalid, name)
	}
	b := make([]byte, keyRandSize)
	if _, err := rand.Read(b); err != nil {
		return "", model.APIKey{}, err
	}
	key := keyPrefix + base64.RawURLEncoding.EncodeToString(b)
	k := model.APIKey{ID: KeyID(key), Name: name, Hash: hashKey(key), Masked: MaskKey(key), Enabled: true, CreatedAt: time.Now()}
	if err := r.store.CreateAPIKey(ctx, k); err != nil {
		return "", model.APIKey{}, err
	}
	r.managed = append(r.managed, k)
	return key, k, nil
}

func (r *KeyRing) nameTaken(name string) bool {
	for _, item := range r.items {
		if have, _ := splitNamedKey(item); have == name {
			return true
		}
	}
	for _, k := range r.managed {
		if k.Name == name {
			return true
		}
	}
	return false
}

// SetEnabled 停用或启用看板里新建的 Key；配置里的不归这里管，返回 ErrNotFound。
func (r *KeyRing) SetEnabled(ctx context.Context, id string, enabled bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.store.SetAPIKeyEnabled(ctx, id, enabled); err != nil {
		return err
	}
	for i := range r.managed {
		if r.managed[i].ID == id {
			r.managed[i].Enabled = enabled
		}
	}
	return nil
}

// Delete 删除看板里新建的 Key，用量记录留着；配置里的不归这里管，返回 ErrNotFound。
func (r *KeyRing) Delete(ctx context.Context, id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.store.DeleteAPIKey(ctx, id); err != nil {
		return err
	}
	kept := make([]model.APIKey, 0, len(r.managed))
	for _, k := range r.managed {
		if k.ID != id {
			kept = append(kept, k)
		}
	}
	r.managed = kept
	return nil
}

// Views 列出每把 Key 和它的用量：配置里的在前，看板里新建的在后，删掉但有过用量的排最后。
func (r *KeyRing) Views(rows []model.KeyUsage, now time.Time) []model.KeyUsageView {
	views := configuredViews(r.items)
	r.mu.RLock()
	for _, k := range r.managed {
		views = append(views, model.KeyUsageView{
			Name: k.Name, Key: k.Masked, KeyID: k.ID, Active: k.Enabled, Managed: true, CreatedAt: k.CreatedAt,
		})
	}
	r.mu.RUnlock()
	return withUsage(views, rows, now)
}
