package web

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/riba2534/agy-rotate/internal/model"
	"github.com/riba2534/agy-rotate/internal/upstream"
)

const (
	loginTTL     = 15 * time.Minute // 一次“添加账号”从生成链接到看完结果的有效期
	loginTimeout = 2 * time.Minute  // 回调里换令牌 + AddAccount 的总超时

	// codePageURI 是 agy 官方的授权码页面。Google 只认 OAuth client 登记过的回调地址，
	// 看板部署在自己的域名上时用它：页面显示授权码，由人贴回看板。
	codePageURI = "https://antigravity.google/oauth-callback"
)

// loginSession 是一次“添加账号”的授权会话，按 state 保存在内存里。
type loginSession struct {
	verifier string
	redirect string // 换令牌时必须和授权链接里的一致
	note     string
	proxyURL string // 这次登录全程用的代理（换令牌、入池检查都走它），成功后存进账号
	expires  time.Time
	used     bool // 正在处理或已经处理过，同一个 state 不能再用
	status   loginStatus
}

// loginStatus 是 GET /api/login/{state} 的返回。
type loginStatus struct {
	Done    bool               `json:"done"`
	Error   string             `json:"error,omitempty"`
	Account *model.AccountView `json:"account,omitempty"`
}

// pruneLoginsLocked 删除过期的授权会话，调用方需持有 loginMu。
func (s *server) pruneLoginsLocked() {
	now := s.now()
	for k, sess := range s.logins {
		if !now.Before(sess.expires) {
			delete(s.logins, k)
		}
	}
}

func (s *server) startLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Hint     string `json:"hint"`
		Note     string `json:"note"`
		ProxyURL string `json:"proxyUrl"`
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	proxyURL := strings.TrimSpace(body.ProxyURL)
	if _, err := upstream.Dialer(proxyURL); err != nil {
		writeError(w, http.StatusBadRequest, "代理地址格式不对："+err.Error())
		return
	}
	state, verifier := randomString(24), randomString(32)
	s.loginMu.Lock()
	s.pruneLoginsLocked()
	s.logins[state] = &loginSession{
		verifier: verifier,
		redirect: s.redirectURI,
		note:     strings.TrimSpace(body.Note),
		proxyURL: proxyURL,
		expires:  s.now().Add(loginTTL),
	}
	s.loginMu.Unlock()
	authURL := s.cfg.OAuth.AuthCodeURL(state, verifier, s.redirectURI, strings.TrimSpace(body.Hint))
	writeJSON(w, http.StatusOK, map[string]any{"url": authURL, "state": state, "manual": s.redirectURI == codePageURI})
}

// submitLoginCode 接收人从授权码页面贴回来的授权码。失败后会话还能用，可以改了重贴。
func (s *server) submitLoginCode(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Code string  `json:"code"`
		Note *string `json:"note"` // 不带时沿用生成链接时填的
	}
	if !decodeJSON(w, r, maxBody, &body) {
		return
	}
	state := r.PathValue("state")
	code, codeState := parsePastedCode(body.Code)
	if code == "" {
		writeError(w, http.StatusBadRequest, "没有读到授权码，请把授权页面上显示的授权码整段贴进来")
		return
	}
	if codeState != "" && codeState != state {
		writeError(w, http.StatusBadRequest, "这个授权码属于另一条授权链接，请用这次打开的链接重新授权")
		return
	}
	sess, claimed, ok := s.claimLogin(state, true)
	if !ok {
		writeError(w, http.StatusNotFound, "授权会话不存在、已过期或已经用过，请重新添加账号")
		return
	}
	if body.Note != nil {
		claimed.note = strings.TrimSpace(*body.Note)
	}
	view, status, err := s.completeLogin(r, claimed, url.Values{"code": {code}})
	if err != nil {
		s.releaseLogin(sess)
		s.log.Warn("web: 添加账号失败", "err", err)
		writeError(w, status, model.PublicMessage(err))
		return
	}
	s.log.Info("web: 已添加账号", "email", view.Email)
	st := loginStatus{Done: true, Account: &view}
	s.finishLogin(state, sess, st)
	writeJSON(w, http.StatusOK, st)
}

// parsePastedCode 接受授权码本身，或带 code 参数的整条回调网址；state 只有贴网址时才有。
func parsePastedCode(text string) (code, state string) {
	text = strings.TrimSpace(text)
	if u, err := url.Parse(text); err == nil && u.Scheme != "" && u.Host != "" {
		q := u.Query()
		return strings.TrimSpace(q.Get("code")), q.Get("state")
	}
	return text, ""
}

// claimLogin 在锁内把会话标记为已用，并发提交只有一个能继续；返回会话和它的快照。
// 贴码会话和自动回调会话各走各的入口：回调入口不需要登录，不能替贴码会话完成。
func (s *server) claimLogin(state string, manual bool) (*loginSession, loginSession, bool) {
	s.loginMu.Lock()
	defer s.loginMu.Unlock()
	s.pruneLoginsLocked()
	sess := s.logins[state]
	if sess == nil || sess.used || (sess.redirect == codePageURI) != manual {
		return nil, loginSession{}, false
	}
	sess.used = true
	return sess, *sess, true
}

func (s *server) releaseLogin(sess *loginSession) {
	s.loginMu.Lock()
	sess.used = false
	s.loginMu.Unlock()
}

func (s *server) finishLogin(state string, sess *loginSession, st loginStatus) {
	s.loginMu.Lock()
	sess.status = st
	sess.expires = s.now().Add(loginTTL) // 结果再保留一个周期，供看板轮询
	s.logins[state] = sess               // 换令牌期间会话可能刚好过期被清理
	s.loginMu.Unlock()
}

func (s *server) loginStatus(w http.ResponseWriter, r *http.Request) {
	s.loginMu.Lock()
	s.pruneLoginsLocked()
	sess := s.logins[r.PathValue("state")]
	var st loginStatus
	if sess != nil {
		st = sess.status
	}
	s.loginMu.Unlock()
	if sess == nil {
		writeError(w, http.StatusNotFound, "授权会话不存在或已过期")
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *server) oauthCallback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	state := q.Get("state")

	sess, claimed, ok := s.claimLogin(state, false)
	if !ok {
		s.resultPage(w, http.StatusBadRequest, "授权链接无效、已过期或已经用过，请回到看板重新添加账号。", nil)
		return
	}

	view, status, err := s.completeLogin(r, claimed, q)
	st := loginStatus{Done: true}
	if err != nil {
		st.Error = model.PublicMessage(err)
		s.log.Warn("web: 添加账号失败", "err", err)
	} else {
		st.Account = &view
		s.log.Info("web: 已添加账号", "email", view.Email)
	}
	s.finishLogin(state, sess, st)
	s.resultPage(w, status, st.Error, st.Account)
}

// completeLogin 处理回调参数：用授权码换令牌并加入账号池。返回结果页的状态码。
func (s *server) completeLogin(r *http.Request, sess loginSession, q url.Values) (model.AccountView, int, error) {
	if e := q.Get("error"); e != "" {
		if e == "access_denied" {
			return model.AccountView{}, http.StatusBadRequest, errors.New("已取消授权")
		}
		return model.AccountView{}, http.StatusBadRequest, fmt.Errorf("Google 授权失败：%s", e)
	}
	code := q.Get("code")
	if code == "" {
		return model.AccountView{}, http.StatusBadRequest, errors.New("回调里没有授权码")
	}
	// 授权码只能用一次：浏览器关掉回调页也要把流程走完。
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), loginTimeout)
	defer cancel()
	// 换令牌和入池的第一次检查都走这次登录选的代理，成功后代理随账号保存
	ctx = model.WithExitProxy(ctx, sess.proxyURL)
	tok, err := s.cfg.OAuth.Exchange(ctx, code, sess.verifier, sess.redirect)
	if err != nil {
		return model.AccountView{}, http.StatusBadGateway, fmt.Errorf("换取令牌失败：%w", err)
	}
	view, err := s.cfg.Ctl.AddAccount(ctx, tok, sess.note, sess.proxyURL)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, model.ErrInvalid) {
			status = http.StatusBadRequest
		}
		return model.AccountView{}, status, fmt.Errorf("加入账号池失败：%w", err)
	}
	return view, http.StatusOK, nil
}

// resultPage 渲染回调结果页：errMsg 非空表示失败，否则展示新加入的账号。
func (s *server) resultPage(w http.ResponseWriter, status int, errMsg string, acc *model.AccountView) {
	data := struct {
		Error  string
		Email  string
		Status string
		Detail string
	}{Error: errMsg}
	if acc != nil {
		data.Email, data.Status, data.Detail = acc.Email, acc.Status.Label(), acc.StatusDetail
	}
	s.renderPage(w, status, "result.html", data)
}

// randomString 返回 n 个随机字节的 base64url 编码（无填充）。
func randomString(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
