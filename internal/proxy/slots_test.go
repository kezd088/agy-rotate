package proxy

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
)

// slotRotator 给 fakeRotator 加上占槽，记录每次 Acquire 时各账号仍占用的槽。
type slotRotator struct {
	*fakeRotator
	inflight map[string]int
	held     []int // 每次 Acquire 之前全部账号占用的槽数
	double   bool  // 有 release 被重复调用
}

func (s *slotRotator) Acquire(ctx context.Context, g model.Group, exclude []string) (model.Lease, func(), error) {
	l, err := s.Pick(ctx, g, exclude)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.held = append(s.held, s.totalLocked())
	if err != nil {
		return l, nil, err
	}
	s.inflight[l.Email]++
	released := false
	return l, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.double = s.double || released
		released = true
		s.inflight[l.Email]--
	}, nil
}

func (s *slotRotator) totalLocked() int {
	n := 0
	for _, v := range s.inflight {
		n += v
	}
	return n
}

func (s *slotRotator) count(email string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inflight[email]
}

func newSlotHarness(t *testing.T, accounts []string, upstream http.HandlerFunc, mod func(*Config)) (*harness, *slotRotator) {
	t.Helper()
	rot := &slotRotator{fakeRotator: &fakeRotator{accounts: accounts}, inflight: map[string]int{}}
	h := newHarness(t, rot.fakeRotator, upstream, func(c *Config) {
		c.Rotator = rot
		if mod != nil {
			mod(c)
		}
	})
	return h, rot
}

// checkReleased 等处理函数退出，确认占槽和释放平衡、每次选号前上一个账号的槽已释放。
func (s *slotRotator) checkReleased(t *testing.T, acquires int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.mu.Lock()
		total, held, double := s.totalLocked(), append([]int(nil), s.held...), s.double
		s.mu.Unlock()
		if total == 0 || time.Now().After(deadline) {
			if total != 0 || double {
				t.Fatalf("请求结束后还占 %d 个槽，重复释放=%v", total, double)
			}
			if len(held) != acquires {
				t.Fatalf("Acquire %d 次，期望 %d 次", len(held), acquires)
			}
			for i, n := range held {
				if n != 0 {
					t.Fatalf("第 %d 次选号时还占着 %d 个槽", i+1, n)
				}
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestSlotReleasedBeforeSwitchingAccount(t *testing.T) {
	var rot *slotRotator
	h, rot := newSlotHarness(t, []string{"a@x", "b@x"}, func(w http.ResponseWriter, r *http.Request) {
		if accountOf(r.Header) == "a@x" {
			w.Header().Set("Retry-After", "30")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if a, b := rot.count("a@x"), rot.count("b@x"); a != 0 || b != 1 {
			t.Errorf("换号后 a 占 %d、b 占 %d，期望 0 和 1", a, b)
		}
		io.WriteString(w, "from b")
	}, nil)
	if code, body := h.post(t, streamPath, claudeBody); code != 200 || body != "from b" {
		t.Fatalf("得到 %d %s", code, body)
	}
	rot.checkReleased(t, 2)
}

func TestSlotHeldUntilStreamEnds(t *testing.T) {
	gate := make(chan struct{})
	h, rot := newSlotHarness(t, []string{"a@x"}, func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "data: 1\n\n")
		w.(http.Flusher).Flush()
		<-gate
	}, nil)
	resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
	if err != nil {
		close(gate)
		t.Fatal(err)
	}
	defer resp.Body.Close()
	n := rot.count("a@x") // 已收到响应头，流还没结束
	close(gate)
	if n != 1 {
		t.Fatalf("流式响应期间占 %d 个槽，期望 1", n)
	}
	io.Copy(io.Discard, resp.Body)
	rot.checkReleased(t, 1)
}

func TestSlotReleasedOnFailures(t *testing.T) {
	t.Run("网络错误换号", func(t *testing.T) {
		h, rot := newSlotHarness(t, []string{"a@x", "b@x"}, func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, "ok")
		}, func(c *Config) {
			c.Transport = failToken{tokens: []string{"tok-a@x"}, next: http.DefaultTransport}
		})
		if code, _ := h.post(t, streamPath, claudeBody); code != 200 {
			t.Fatalf("得到 %d", code)
		}
		rot.checkReleased(t, 2)
	})
	t.Run("全部账号失败", func(t *testing.T) {
		h, rot := newSlotHarness(t, []string{"a@x"}, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "30")
			w.WriteHeader(http.StatusTooManyRequests)
		}, nil)
		if code, _ := h.post(t, streamPath, claudeBody); code != 429 {
			t.Fatalf("得到 %d", code)
		}
		rot.checkReleased(t, 2)
	})
	t.Run("流中断", func(t *testing.T) {
		h, rot := newSlotHarness(t, []string{"a@x"}, func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, "part")
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}, nil)
		resp, err := h.client.Post(h.srv.URL+streamPath, "application/json", strings.NewReader(claudeBody))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.ReadAll(resp.Body); err == nil {
			t.Error("上游中断时下游应读到错误")
		}
		resp.Body.Close()
		rot.checkReleased(t, 1)
	})
}
