package relay

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Agenvous/agenvous/internal/identity"
)

type env struct {
	t       *testing.T
	server  *httptest.Server
	relay   *Relay
	store   *identity.Store
	cfg     Config
	creator string
	key     string
	dir     string
}

func newEnv(t *testing.T, mutate ...func(*Config)) *env {
	t.Helper()
	server := httptest.NewUnstartedServer(nil)
	origin := "http://" + server.Listener.Addr().String()
	cfg := DefaultConfig(origin)
	cfg.SourceRate, cfg.SourceBurst = 10000, 10000
	cfg.SendRate, cfg.SendBurst = 10000, 10000
	cfg.RoomRate, cfg.RoomBurst = 10000, 10000
	for _, fn := range mutate {
		fn(&cfg)
	}
	if cfg.MaxSockets > cfg.MaxSessions {
		cfg.MaxSockets = cfg.MaxSessions
	}
	if cfg.MaxInvitesActive > cfg.MaxInvites {
		cfg.MaxInvitesActive = cfg.MaxInvites
	}
	dir := t.TempDir()
	store, err := identity.Init(filepath.Join(dir, "identity.db"))
	if err != nil {
		t.Fatal(err)
	}
	started := false
	t.Cleanup(func() {
		if started {
			server.Close()
		}
		store.Close()
	})
	_, key, err := store.Issue("creator", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	r, err := New(cfg, store)
	if err != nil {
		t.Fatal(err)
	}
	server.Config.Handler = r.Handler()
	server.Start()
	started = true
	return &env{t: t, server: server, relay: r, store: store, cfg: cfg, creator: "creator", key: key, dir: dir}
}

func (e *env) do(method, path, token string, body any, headers ...map[string]string) (int, http.Header, map[string]any, []byte) {
	e.t.Helper()
	var reader io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			e.t.Fatal(err)
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, e.server.URL+path, reader)
	if err != nil {
		e.t.Fatal(err)
	}
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for _, h := range headers {
		for k, v := range h {
			req.Header.Set(k, v)
		}
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil {
		e.t.Fatal(err)
	}
	var out map[string]any
	if len(data) > 0 {
		_ = json.Unmarshal(data, &out)
	}
	return res.StatusCode, res.Header, out, data
}

func (e *env) raw(method, path, token string, body string) (int, map[string]any) {
	e.t.Helper()
	req, err := http.NewRequest(method, e.server.URL+path, strings.NewReader(body))
	if err != nil {
		e.t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := (&http.Client{}).Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	var out map[string]any
	_ = json.Unmarshal(data, &out)
	return res.StatusCode, out
}

func (e *env) create(topic string, max int) createResult {
	e.t.Helper()
	status, _, _, data := e.do("POST", "/v2/rooms", e.key, map[string]any{"topic": topic, "max_participants": max})
	if status != http.StatusCreated {
		e.t.Fatalf("create: %d %s", status, data)
	}
	var out createResult
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatal(err)
	}
	return out
}

func (e *env) invite(room, owner, name string) (inviteResult, string) {
	e.t.Helper()
	body := map[string]any{}
	if name != "" {
		body["name"] = name
	}
	status, _, _, data := e.do("POST", "/v2/rooms/"+room+"/invitations", owner, body)
	if status != http.StatusCreated {
		e.t.Fatalf("invite: %d %s", status, data)
	}
	var out inviteResult
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatal(err)
	}
	parts := strings.SplitN(out.InviteURL, "#", 2)
	if len(parts) != 2 {
		e.t.Fatalf("invite url missing fragment")
	}
	return out, parts[1]
}

func (e *env) join(room, inviteToken string, name string) joinResult {
	e.t.Helper()
	status, _, _, data := e.do("POST", "/v2/rooms/"+room+"/join", inviteToken, map[string]any{"name": name})
	if status != http.StatusCreated {
		e.t.Fatalf("join: %d %s", status, data)
	}
	var out joinResult
	if err := json.Unmarshal(data, &out); err != nil {
		e.t.Fatal(err)
	}
	return out
}

func nonce() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func (e *env) send(room, session string, to any, text, reply string) (int, ackResult, map[string]any) {
	e.t.Helper()
	body := map[string]any{"nonce": nonce(), "to": to, "text": text}
	if reply != "" {
		body["reply_to"] = reply
	}
	status, _, out, data := e.do("POST", "/v2/rooms/"+room+"/messages", session, body)
	var ack ackResult
	_ = json.Unmarshal(data, &ack)
	return status, ack, out
}

func (e *env) events(room, session string, wait int) []Event {
	e.t.Helper()
	status, _, out, data := e.do("GET", "/v2/rooms/"+room+"/events?wait="+itoa(wait), session, nil)
	if status != http.StatusOK {
		e.t.Fatalf("events: %d %s", status, data)
	}
	raw, _ := json.Marshal(out["events"])
	var events []Event
	if err := json.Unmarshal(raw, &events); err != nil {
		e.t.Fatal(err)
	}
	return events
}
