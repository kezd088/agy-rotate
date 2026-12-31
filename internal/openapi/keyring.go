package openapi

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/riba2534/agy-rotate/internal/model"
)

const (
	keyPrefix     = "agy-"
	keyRandSize   = 32
	keyNameMax    = 40
	groupNameMax  = 20
	groupLevelMax = 4
)

// KeyStore 保存看板里新建的调用方 Key，和每把 Key 的名称、分组。
type KeyStore interface {
	ListAPIKeys(ctx context.Context) ([]model.APIKey, error)
	CreateAPIKey(ctx context.Context, k model.APIKey, label model.KeyLabel) error
	SetAPIKeyEnabled(ctx context.Context, id string, enabled bool) error
	DeleteAPIKey(ctx context.Context, id string) error
	ListKeyLabels(ctx context.Context) ([]model.KeyLabel, error)
	PutKeyLabels(ctx context.Context, labels []model.KeyLabel) error
}

// ringKey 是一把能列出来的 Key。managed 为 false 的来自 AGY_ROTATE_API_KEYS，看板里停不了也删不了。
type ringKey struct {
	model.APIKey
	name    string // 配置里写的名称
	managed bool
}

// KeyRing 是全部调用方 Key：配置里的在前，看板里新建的在后。
// 名称和分组单独存（labels），两种 Key 都能改；删掉的 Key 也留着，用量那一行还认得出是谁。
type KeyRing struct {
	store KeyStore

	mu     sync.RWMutex
	keys   []ringKey
	labels map[string]model.KeyLabel
}

// NewKeyRing 读出已有的 Key。store 为空时只有配置里的，名称和分组也改不了。
func NewKeyRing(ctx context.Context, items []string, store KeyStore) (*KeyRing, error) {
	r := &KeyRing{store: store, labels: map[string]model.KeyLabel{}}
	for _, item := range items {
		name, key := splitNamedKey(item)
		if key == "" || r.find(KeyID(key)) != nil {
			continue
		}
		r.keys = append(r.keys, ringKey{APIKey: model.APIKey{ID: KeyID(key), Key: key, Enabled: true}, name: name})
	}
	if store == nil {
		return r, nil
	}
	managed, err := store.ListAPIKeys(ctx)
	if err != nil {
		return nil, err
	}
	for _, k := range managed {
		if r.find(k.ID) == nil {
			r.keys = append(r.keys, ringKey{APIKey: k, managed: true})
		}
	}
	labels, err := store.ListKeyLabels(ctx)
	if err != nil {
		return nil, err
	}
	for _, l := range labels {
		r.labels[l.KeyID] = l
	}
	return r, nil
}

func (r *KeyRing) find(id string) *ringKey {
	for i := range r.keys {
		if r.keys[i].ID == id {
			return &r.keys[i]
		}
	}
	return nil
}

func (r *KeyRing) nameOf(k ringKey) string {
	if l, ok := r.labels[k.ID]; ok {
		return l.Name
	}
	return k.name
}

// empty 表示一把 Key 都没有。停用的也算有：那时该回 401，不是「没配置」。
func (r *KeyRing) empty() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.keys) == 0
}

// match 返回命中的 Key 的标识。遍历全部、用常量时间比较，不提前返回。
func (r *KeyRing) match(token string) (string, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	hit := ""
	for _, k := range r.keys {
		if subtle.ConstantTimeCompare([]byte(token), []byte(k.Key)) == 1 && k.Enabled {
			hit = k.ID
		}
	}
	return hit, hit != ""
}

// Create 新建一把 Key，返回完整的 Key。
func (r *KeyRing) Create(ctx context.Context, name, group string) (model.APIKey, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b := make([]byte, keyRandSize)
	if _, err := rand.Read(b); err != nil {
		return model.APIKey{}, err
	}
	key := keyPrefix + base64.RawURLEncoding.EncodeToString(b)
	k := model.APIKey{ID: KeyID(key), Key: key, Enabled: true, CreatedAt: time.Now()}
	label, err := r.newLabel(k.ID, name, group)
	if err != nil {
		return model.APIKey{}, err
	}
	if err := r.store.CreateAPIKey(ctx, k, label); err != nil {
		return model.APIKey{}, err
	}
	r.keys = append(r.keys, ringKey{APIKey: k, managed: true})
	r.labels[k.ID] = label
	return k, nil
}

// SetLabel 改一把 Key 的名称、分组，配置里的也能改。没给的那项不动：两个页面各改一项时不会互相盖掉。
func (r *KeyRing) SetLabel(ctx context.Context, id string, name, group *string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	k := r.find(id)
	if k == nil {
		return model.ErrNotFound
	}
	now := model.KeyLabel{Name: r.nameOf(*k), Group: r.labels[id].Group}
	if name != nil {
		now.Name = *name
	}
	if group != nil {
		now.Group = *group
	}
	label, err := r.newLabel(id, now.Name, now.Group)
	if err != nil {
		return err
	}
	return r.putLabels(ctx, []model.KeyLabel{label})
}

// SetGroup 把几把 Key 一起放进一个分组，名称不动；group 为空是移出分组。有一把不存在就都不改。
func (r *KeyRing) SetGroup(ctx context.Context, ids []string, group string) error {
	group, err := cleanGroup(group)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	labels := make([]model.KeyLabel, 0, len(ids))
	for _, id := range ids {
		k := r.find(id)
		if k == nil {
			return model.ErrNotFound
		}
		labels = append(labels, model.KeyLabel{KeyID: id, Name: r.nameOf(*k), Group: group})
	}
	if len(labels) == 0 {
		return fmt.Errorf("%w: 没选 Key", model.ErrInvalid)
	}
	return r.putLabels(ctx, labels)
}

// RenameGroup 把一个分组改名或挪到别处，下级分组跟着走。
func (r *KeyRing) RenameGroup(ctx context.Context, from, to string) error {
	from, err := cleanGroup(from)
	if err != nil {
		return err
	}
	if to, err = cleanGroup(to); err != nil {
		return err
	}
	if from == "" || to == "" {
		return fmt.Errorf("%w: 分组没填", model.ErrInvalid)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	inside := strings.HasPrefix(to, from+"/")
	var moved []model.KeyLabel
	for _, l := range r.labels {
		rest, under := strings.CutPrefix(l.Group+"/", from+"/")
		// 两组并到一起后分不回去，要并就逐把 Key 改分组。改成自己下面已有的那一级也算
		if strings.HasPrefix(l.Group+"/", to+"/") && (!under || inside) {
			return fmt.Errorf("%w: 已经有「%s」这个分组", model.ErrInvalid, to)
		}
		if !under {
			continue
		}
		if l.Group, err = cleanGroup(to + "/" + rest); err != nil {
			return err
		}
		moved = append(moved, l)
	}
	if len(moved) == 0 {
		return model.ErrNotFound
	}
	return r.putLabels(ctx, moved)
}

func (r *KeyRing) putLabels(ctx context.Context, labels []model.KeyLabel) error {
	if err := r.store.PutKeyLabels(ctx, labels); err != nil {
		return err
	}
	for _, l := range labels {
		r.labels[l.KeyID] = l
	}
	return nil
}

func (r *KeyRing) newLabel(id, name, group string) (model.KeyLabel, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return model.KeyLabel{}, fmt.Errorf("%w: 名称没填", model.ErrInvalid)
	case utf8.RuneCountInString(name) > keyNameMax:
		return model.KeyLabel{}, fmt.Errorf("%w: 名称最多 %d 个字", model.ErrInvalid, keyNameMax)
	case strings.ContainsFunc(name, unicode.IsControl):
		return model.KeyLabel{}, fmt.Errorf("%w: 名称里有不能用的字符", model.ErrInvalid)
	}
	for _, k := range r.keys {
		if k.ID != id && r.nameOf(k) == name {
			return model.KeyLabel{}, fmt.Errorf("%w: 已经有叫「%s」的 Key", model.ErrInvalid, name)
		}
	}
	group, err := cleanGroup(group)
	if err != nil {
		return model.KeyLabel{}, err
	}
	return model.KeyLabel{KeyID: id, Name: name, Group: group}, nil
}

// cleanGroup 整理分组路径：用 / 分上下级，去掉每一级的首尾空白和空的级。
func cleanGroup(path string) (string, error) {
	var parts []string
	for part := range strings.SplitSeq(path, "/") {
		if part = strings.TrimSpace(part); part == "" {
			continue
		}
		if utf8.RuneCountInString(part) > groupNameMax {
			return "", fmt.Errorf("%w: 分组每一级最多 %d 个字", model.ErrInvalid, groupNameMax)
		}
		if strings.ContainsFunc(part, unicode.IsControl) {
			return "", fmt.Errorf("%w: 分组里有不能用的字符", model.ErrInvalid)
		}
		parts = append(parts, part)
	}
	if len(parts) > groupLevelMax {
		return "", fmt.Errorf("%w: 分组最多 %d 级", model.ErrInvalid, groupLevelMax)
	}
	return strings.Join(parts, "/"), nil
}

// SetEnabled 停用或启用看板里新建的 Key；配置里的不归这里管，返回 ErrNotFound。
func (r *KeyRing) SetEnabled(ctx context.Context, id string, enabled bool) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.store.SetAPIKeyEnabled(ctx, id, enabled); err != nil {
		return err
	}
	if k := r.find(id); k != nil {
		k.Enabled = enabled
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
	kept := make([]ringKey, 0, len(r.keys))
	for _, k := range r.keys {
		if k.ID != id {
			kept = append(kept, k)
		}
	}
	r.keys = kept
	return nil
}

// Secrets 返回每把 Key 的完整内容，键是标识，给看板复制用。
func (r *KeyRing) Secrets() map[string]string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make(map[string]string, len(r.keys))
	for _, k := range r.keys {
		out[k.ID] = k.Key
	}
	return out
}

// Views 列出每把 Key 和它的用量，Key 只给打码的；删掉但有过用量的排最后。
func (r *KeyRing) Views(rows []model.KeyUsage, now time.Time) []model.KeyUsageView {
	r.mu.RLock()
	defer r.mu.RUnlock()
	views := make([]model.KeyUsageView, 0, len(r.keys))
	for _, k := range r.keys {
		views = append(views, model.KeyUsageView{
			Name: r.nameOf(k), Group: r.labels[k.ID].Group, Key: MaskKey(k.Key), KeyID: k.ID,
			Active: k.Enabled, Managed: k.managed, CreatedAt: k.CreatedAt,
		})
	}
	views = withUsage(views, rows, now)
	for i := len(r.keys); i < len(views); i++ {
		l := r.labels[views[i].KeyID]
		views[i].Name, views[i].Group = l.Name, l.Group
	}
	return views
}
