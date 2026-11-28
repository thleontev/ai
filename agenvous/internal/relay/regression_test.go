package relay

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"
)

func TestRecoverSaturatedCapPreservesOwner(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.MaxSessions = 2 })
	a := e.create("a", 2)
	b := e.create("b", 3)
	if status := e.status("DELETE", "/v2/rooms/"+a.RoomID+"/session", a.Session, nil); status != http.StatusNoContent {
		t.Fatalf("leave owner: %d", status)
	}
	_, inv := e.invite(b.RoomID, b.OwnerKey, "")
	e.join(b.RoomID, inv, "")
	status, _, _, data := e.do("POST", "/v2/creator/rooms/"+a.RoomID+"/recover", e.key, map[string]any{"join": true})
	if status != http.StatusTooManyRequests {
		t.Fatalf("recover: %d %s", status, data)
	}
	if status := e.status("POST", "/v2/rooms/"+a.RoomID+"/invitations", a.OwnerKey, map[string]any{}); status != http.StatusCreated {
		t.Fatalf("old owner key after rejected recover: %d", status)
	}
}

func TestCreatorKeyIdentityBinding(t *testing.T) {
	e := newEnv(t)
	_, otherKey, err := e.store.Issue("creator", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	room := e.create("bound", 2)
	status, _, _, _ := e.do("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", otherKey, map[string]any{})
	if status != http.StatusForbidden {
		t.Fatalf("same-label recover: %d", status)
	}
	if status := e.status("DELETE", "/v2/creator/rooms/"+room.RoomID, otherKey, nil); status != http.StatusForbidden {
		t.Fatalf("same-label close: %d", status)
	}
	status, _, out, _ := e.do("GET", "/v2/creator/rooms", otherKey, nil)
	if status != http.StatusOK {
		t.Fatalf("list: %d", status)
	}
	if rooms, _ := out["rooms"].([]any); len(rooms) != 0 {
		t.Fatalf("same-label room visible: %#v", rooms)
	}
}

func TestJoinEntropyFailureIsAtomic(t *testing.T) {
	e := newEnv(t)
	room := e.create("entropy", 2)
	_, inv := e.invite(room.RoomID, room.OwnerKey, "atomic")
	original := newToken
	defer func() { newToken = original }()
	newToken = func(prefix string, size int) (string, error) {
		if prefix == "ss_" {
			return "", errors.New("synthetic entropy failure")
		}
		return token(prefix, size)
	}
	status, _, _, _ := e.do("POST", "/v2/rooms/"+room.RoomID+"/join", inv, map[string]any{})
	newToken = original
	if status != http.StatusServiceUnavailable {
		t.Fatalf("entropy failure: %d", status)
	}
	joined := e.join(room.RoomID, inv, "")
	if joined.Self != "atomic" {
		t.Fatalf("invitation lost or name changed: %#v", joined)
	}
}

func TestRecoveredSessionsStayBounded(t *testing.T) {
	e := newEnv(t)
	room := e.create("sessions", 2)
	ownerKey := room.OwnerKey
	for i := 0; i < 6; i++ {
		status, _, out, data := e.do("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", e.key, map[string]any{"join": true})
		if status != http.StatusOK {
			t.Fatalf("recover %d: %d %s", i, status, data)
		}
		ownerKey, _ = out["owner_key"].(string)
		if ownerKey == "" {
			t.Fatal("missing owner key")
		}
	}
	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	count := 0
	if rm != nil {
		count = len(rm.sessions)
	}
	e.relay.mu.Unlock()
	if count > 1 {
		t.Fatalf("terminal sessions retained: %d", count)
	}
}

func TestSourceBucketsAreBounded(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.MaxSources = 2 })
	for i := 0; i < 10; i++ {
		if !e.relay.AllowSource(fmt.Sprintf("10.0.0.%d", i)) {
			t.Fatalf("source %d rejected", i)
		}
	}
	e.relay.mu.Lock()
	count := len(e.relay.sources)
	e.relay.mu.Unlock()
	if count > 2 {
		t.Fatalf("source map grew to %d", count)
	}
}

func TestRecoverEntropyFailurePreservesOwner(t *testing.T) {
	e := newEnv(t)
	room := e.create("recover-entropy", 2)
	original := newToken
	defer func() { newToken = original }()
	newToken = func(prefix string, size int) (string, error) {
		if prefix == "ss_" {
			return "", errors.New("synthetic entropy failure")
		}
		return token(prefix, size)
	}
	status, _, _, _ := e.do("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", e.key, map[string]any{"join": true})
	if status != http.StatusServiceUnavailable {
		t.Fatalf("recover entropy: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, map[string]any{}); status != http.StatusCreated {
		t.Fatalf("owner key after failed recover: %d", status)
	}
}

func TestWaitEventsStopsAtAbsoluteExpiry(t *testing.T) {
	e := newEnv(t)
	status, _, _, data := e.do("POST", "/v2/rooms", e.key, map[string]any{"topic": "wait-expiry", "ttl_seconds": 1})
	if status != http.StatusCreated {
		t.Fatalf("create: %d", status)
	}
	var room createResult
	if err := json.Unmarshal(data, &room); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	status, _, _, _ = e.do("GET", "/v2/rooms/"+room.RoomID+"/events?wait=3", room.Session, nil)
	elapsed := time.Since(start)
	if status != http.StatusGone || elapsed > 2*time.Second {
		t.Fatalf("wait expiry: status=%d elapsed=%v", status, elapsed)
	}
}

func TestSocketTouchCannotRenewOverdueSession(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.Lease = 200 * time.Millisecond })
	room := e.create("touch", 2)
	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	s := rm.sessions[hashToken(room.Session)]
	s.lastSeen = e.relay.now().Add(-time.Second)
	e.relay.mu.Unlock()
	e.relay.TouchSocket(room.RoomID, s)
	e.relay.mu.Lock()
	state := s.state
	_, retained := rm.sessions[hashToken(room.Session)]
	e.relay.mu.Unlock()
	if state == sessionActive || retained {
		t.Fatalf("overdue socket renewed: state=%v retained=%v", state, retained)
	}
}

func TestExpiredPeerCannotCommitFromRevokedSender(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.QueueDepth = 4 })
	room := e.create("expiry-commit", 4)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	_, invC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	b := e.join(room.RoomID, invB, "")
	c := e.join(room.RoomID, invC, "")
	e.events(room.RoomID, room.Session, 0)
	e.events(room.RoomID, b.Session, 0)
	e.events(room.RoomID, c.Session, 0)

	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	owner := rm.sessions[hashToken(room.Session)]
	for len(owner.p.queue) < e.cfg.QueueDepth {
		owner.p.queue = append(owner.p.queue, Event{Type: "joined", Name: "filler"})
	}
	rm.sessions[hashToken(b.Session)].lastSeen = e.relay.now().Add(-time.Hour)
	e.relay.mu.Unlock()

	if status, _, _ := e.send(room.RoomID, room.Session, "all", "must not commit", ""); status != http.StatusUnauthorized {
		t.Fatalf("revoked sender: %d", status)
	}
	for _, event := range e.events(room.RoomID, c.Session, 0) {
		if event.Type == "message" {
			t.Fatalf("message delivered after sender revocation: %#v", event)
		}
	}
}

func TestExpiredGroupTargetKeepsDeliveryAllOrNothing(t *testing.T) {
	e := newEnv(t)
	room := e.create("expiry-group", 4)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	_, invC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	b := e.join(room.RoomID, invB, "")
	c := e.join(room.RoomID, invC, "")
	e.events(room.RoomID, room.Session, 0)
	e.events(room.RoomID, b.Session, 0)
	e.events(room.RoomID, c.Session, 0)
	e.relay.mu.Lock()
	e.relay.rooms[room.RoomID].sessions[hashToken(b.Session)].lastSeen = e.relay.now().Add(-time.Hour)
	e.relay.mu.Unlock()
	if status, _, _ := e.send(room.RoomID, room.Session, []string{b.Self, c.Self}, "group", ""); status != http.StatusConflict {
		t.Fatalf("expired group target: %d", status)
	}
	for _, event := range e.events(room.RoomID, c.Session, 0) {
		if event.Type == "message" {
			t.Fatalf("partial group delivery: %#v", event)
		}
	}
}

func TestConfigHardCaps(t *testing.T) {
	cases := []func(*Config){
		func(c *Config) { c.MaxRooms = HardMaxRooms + 1 },
		func(c *Config) { c.MaxRoomsPerAuthor = HardMaxRoomsPerUser + 1 },
		func(c *Config) { c.MaxRoomTTL = MaxRoomTTL + time.Second },
		func(c *Config) { c.MaxSessions = HardMaxSessions + 1 },
		func(c *Config) { c.MaxSockets = HardMaxSockets + 1 },
		func(c *Config) { c.MaxSources = HardMaxSources + 1 },
		func(c *Config) { c.QueueDepth = HardMaxQueueDepth + 1 },
	}
	for i, mutate := range cases {
		cfg := DefaultConfig("https://agents.example")
		mutate(&cfg)
		if err := cfg.Validate(); err == nil {
			t.Fatalf("case %d accepted raised cap", i)
		}
	}
	t.Setenv("AGENVOUS_ORIGIN", "https://agents.example")
	t.Setenv("AGENVOUS_MAX_ROOM_TTL_SECONDS", "86401")
	if _, err := LoadConfig(); err == nil {
		t.Fatal("accepted TTL above 24h")
	}
	t.Setenv("AGENVOUS_MAX_ROOM_TTL_SECONDS", "86400")
	t.Setenv("AGENVOUS_MAX_ROOMS", "101")
	if _, err := LoadConfig(); err == nil {
		t.Fatal("accepted room cap above hard limit")
	}
}
