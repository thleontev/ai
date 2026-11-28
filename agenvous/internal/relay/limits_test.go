package relay

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func TestQueueAndGroupDeliveryAreAllOrNothing(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.QueueDepth = 4 })
	room := e.create("queue", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	_, invC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	b := e.join(room.RoomID, invB, "")
	c := e.join(room.RoomID, invC, "")
	e.events(room.RoomID, b.Session, 0)
	e.events(room.RoomID, c.Session, 0)
	for i := 0; i < 4; i++ {
		if status, _, _ := e.send(room.RoomID, room.Session, []string{"agent-b"}, "fill", ""); status != http.StatusAccepted {
			t.Fatalf("fill %d: %d", i, status)
		}
	}
	if status, _, _ := e.send(room.RoomID, room.Session, []string{"agent-b"}, "overflow", ""); status != http.StatusConflict {
		t.Fatalf("queue full: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, room.Session, []string{"agent-b", "agent-c"}, "group", ""); status != http.StatusConflict {
		t.Fatalf("group with full target: %d", status)
	}
	if got := e.events(room.RoomID, c.Session, 0); len(got) != 0 {
		t.Fatalf("partial group delivery: %#v", got)
	}
}

func TestInvitationAndSessionCaps(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.MaxInvites = 2 })
	room := e.create("invites", 3)
	_, _ = e.invite(room.RoomID, room.OwnerKey, "")
	_, _ = e.invite(room.RoomID, room.OwnerKey, "")
	if status, _, _, _ := e.do("POST", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("invite cap: %d", status)
	}
	e2 := newEnv(t, func(c *Config) { c.MaxInvites = 5; c.MaxInvitesActive = 1 })
	room2 := e2.create("active", 3)
	first, _ := e2.invite(room2.RoomID, room2.OwnerKey, "")
	if status, _, _, _ := e2.do("POST", "/v2/rooms/"+room2.RoomID+"/invitations", room2.OwnerKey, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("active cap: %d", status)
	}
	if status := e2.status("DELETE", "/v2/rooms/"+room2.RoomID+"/invitations/"+first.InviteID, room2.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("revoke: %d", status)
	}
	e2.invite(room2.RoomID, room2.OwnerKey, "")

	e3 := newEnv(t, func(c *Config) { c.MaxSessions = 2 })
	room3 := e3.create("sessions", 3)
	_, invB := e3.invite(room3.RoomID, room3.OwnerKey, "")
	b := e3.join(room3.RoomID, invB, "")
	_, invC := e3.invite(room3.RoomID, room3.OwnerKey, "")
	if status := e3.status("POST", "/v2/rooms/"+room3.RoomID+"/join", invC, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("session cap: %d", status)
	}
	if status := e3.status("DELETE", "/v2/rooms/"+room3.RoomID+"/participants/"+b.Self, room3.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("kick: %d", status)
	}
	e3.join(room3.RoomID, invC, "")

	e4 := newEnv(t, func(c *Config) { c.MaxInvites = 2 })
	room4 := e4.create("issued cap", 3)
	for i := 0; i < 2; i++ {
		inv, _ := e4.invite(room4.RoomID, room4.OwnerKey, "")
		if status := e4.status("DELETE", "/v2/rooms/"+room4.RoomID+"/invitations/"+inv.InviteID, room4.OwnerKey, nil); status != http.StatusNoContent {
			t.Fatalf("revoke %d: %d", i, status)
		}
	}
	if status, _, _, _ := e4.do("POST", "/v2/rooms/"+room4.RoomID+"/invitations", room4.OwnerKey, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("revoked grants stopped counting toward the issued cap: %d", status)
	}
}

func TestRateLimitsAndRetryAfter(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.SourceRate, c.SourceBurst = 1, 1 })
	status, header, _, _ := e.do("POST", "/v2/rooms", e.key, map[string]any{"topic": "rate"})
	if status != http.StatusCreated {
		t.Fatalf("first: %d", status)
	}
	status, header, _, _ = e.do("GET", "/v2/creator/rooms", e.key, nil)
	if status != http.StatusTooManyRequests || header.Get("Retry-After") == "" {
		t.Fatalf("source limit: %d %q", status, header.Get("Retry-After"))
	}

	e2 := newEnv(t, func(c *Config) { c.SendRate, c.SendBurst = 1, 1 })
	room := e2.create("send-rate", 3)
	if status, _, _ := e2.send(room.RoomID, room.Session, "all", "one", ""); status != http.StatusAccepted {
		t.Fatalf("first send: %d", status)
	}
	if status, _, _ := e2.send(room.RoomID, room.Session, "all", "two", ""); status != http.StatusTooManyRequests {
		t.Fatalf("send limit: %d", status)
	}
	time.Sleep(1100 * time.Millisecond)
	if status, _, _ := e2.send(room.RoomID, room.Session, "all", "three", ""); status != http.StatusAccepted {
		t.Fatalf("refill: %d", status)
	}
}

func TestDedupReplyAndTicketBounds(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.DedupMax = 16 })
	room := e.create("dedup-max", 2)
	for i := 0; i < 16; i++ {
		status, _, _ := e.send(room.RoomID, room.Session, "all", "m", "")
		if status != http.StatusAccepted {
			t.Fatalf("dedup %d: %d", i, status)
		}
	}
	if status, _, _ := e.send(room.RoomID, room.Session, "all", "m", ""); status != http.StatusTooManyRequests {
		t.Fatalf("dedup cap: %d", status)
	}

	e2 := newEnv(t, func(c *Config) { c.ReplyMax = 16 })
	room2 := e2.create("reply-max", 3)
	_, invB := e2.invite(room2.RoomID, room2.OwnerKey, "")
	b := e2.join(room2.RoomID, invB, "")
	e2.events(room2.RoomID, b.Session, 0)
	var ids []string
	for i := 0; i < 17; i++ {
		status, ack, _ := e2.send(room2.RoomID, room2.Session, []string{b.Self}, "m", "")
		if status != http.StatusAccepted {
			t.Fatalf("reply fill %d: %d", i, status)
		}
		ids = append(ids, ack.ID)
		e2.events(room2.RoomID, b.Session, 0)
	}
	if status, _, _ := e2.send(room2.RoomID, b.Session, []string{"owner"}, "old", ids[0]); status != http.StatusConflict {
		t.Fatalf("evicted reply: %d", status)
	}
	if status, _, _ := e2.send(room2.RoomID, b.Session, []string{"owner"}, "new", ids[len(ids)-1]); status != http.StatusAccepted {
		t.Fatalf("live reply: %d", status)
	}

	e3 := newEnv(t)
	room3 := e3.create("tickets", 2)
	for i := 0; i < 16; i++ {
		status, _, _, _ := e3.do("POST", "/v2/rooms/"+room3.RoomID+"/ws-ticket", room3.Session, map[string]any{})
		if status != http.StatusOK {
			t.Fatalf("ticket %d: %d", i, status)
		}
	}
	if status := e3.status("POST", "/v2/rooms/"+room3.RoomID+"/ws-ticket", room3.Session, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("ticket cap: %d", status)
	}
}

func TestRoomExpiry(t *testing.T) {
	e := newEnv(t)
	status, _, _, data := e.do("POST", "/v2/rooms", e.key, map[string]any{"topic": "ttl", "ttl_seconds": 1})
	if status != http.StatusCreated {
		t.Fatalf("create: %d %s", status, data)
	}
	var room createResult
	if err := json.Unmarshal(data, &room); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1100 * time.Millisecond)
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", room.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("expired session: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, nil); status != http.StatusUnauthorized {
		t.Fatalf("expired management: %d", status)
	}
	status, _, _, data = e.do("GET", "/v2/creator/rooms", e.key, nil)
	if status != http.StatusOK {
		t.Fatalf("list: %d", status)
	}
	var listed struct {
		Rooms []map[string]any `json:"rooms"`
	}
	_ = json.Unmarshal(data, &listed)
	if len(listed.Rooms) != 0 {
		t.Fatalf("expired room listed: %#v", listed.Rooms)
	}
}

func TestInvitationMetadataAndRoomLifetime(t *testing.T) {
	e := newEnv(t)
	now := time.Now().UTC().Truncate(time.Second)
	e.relay.mu.Lock()
	e.relay.now = func() time.Time { return now }
	e.relay.mu.Unlock()
	room := e.create("invitations", 5)
	base := "/v2/rooms/" + room.RoomID
	path := base + "/invitations"
	first, firstToken := e.invite(room.RoomID, room.OwnerKey, "Agent A")
	second, secondToken := e.invite(room.RoomID, room.OwnerKey, "agent-a")
	anonymous, anonymousToken := e.invite(room.RoomID, room.OwnerKey, "")
	late, lateToken := e.invite(room.RoomID, room.OwnerKey, "late")
	if first.Name != "agent-a" || second.Name != "agent-a-2" || anonymous.Name != "" {
		t.Fatal("wrong assigned names")
	}
	if first.ExpiresAt != room.ExpiresAt || second.ExpiresAt != room.ExpiresAt || late.ExpiresAt != room.ExpiresAt {
		t.Fatal("invitation expiry differs from room")
	}
	if status := e.status("POST", path, room.OwnerKey, map[string]any{"ttl_seconds": 300}); status != http.StatusBadRequest {
		t.Fatalf("obsolete independent invitation TTL accepted: %d", status)
	}
	check := func(id, state, name, joined string) {
		t.Helper()
		status, _, out, _ := e.do("GET", path, room.OwnerKey, nil)
		if status != http.StatusOK {
			t.Fatalf("list status: %d", status)
		}
		items, ok := out["invitations"].([]any)
		if !ok || len(items) > e.cfg.MaxInvites {
			t.Fatal("invalid bounded list")
		}
		for _, raw := range items {
			item := raw.(map[string]any)
			if _, leaked := item["invite_url"]; leaked {
				t.Fatal("list leaked a link")
			}
			for key := range item {
				switch key {
				case "invite_id", "expires_at", "name", "joined_name", "state":
				default:
					t.Fatal("unexpected metadata field")
				}
			}
			if item["invite_id"] == id {
				actualName, _ := item["name"].(string)
				actualJoined, _ := item["joined_name"].(string)
				if item["state"] != state || actualName != name || actualJoined != joined {
					t.Fatalf("unexpected invitation state: %v", item)
				}
				return
			}
		}
		t.Fatal("missing invitation metadata")
	}
	check(first.InviteID, "waiting", "agent-a", "")
	b := e.join(room.RoomID, firstToken, "ignored")
	c := e.join(room.RoomID, anonymousToken, "guest")
	check(first.InviteID, "connected", "agent-a", b.Self)
	check(anonymous.InviteID, "connected", "", c.Self)
	if status := e.status("GET", path, b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("guest metadata access: %d", status)
	}
	if status := e.status("DELETE", base+"/session", b.Session, nil); status != http.StatusNoContent {
		t.Fatalf("leave: %d", status)
	}
	check(first.InviteID, "disconnected", "agent-a", b.Self)
	if status := e.status("DELETE", path+"/"+second.InviteID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("revoke: %d", status)
	}
	check(second.InviteID, "revoked", "agent-a-2", "")
	e.relay.mu.Lock()
	now = now.Add(16 * time.Minute)
	e.relay.mu.Unlock()
	e.relay.Sweep()
	check(late.InviteID, "waiting", "late", "")
	lateGuest := e.join(room.RoomID, lateToken, "")
	check(late.InviteID, "connected", "late", lateGuest.Self)
	if status := e.status("POST", base+"/join", secondToken, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("revoked token reused: %d", status)
	}
	if status := e.status("POST", base+"/join", lateToken, map[string]any{}); status != http.StatusConflict {
		t.Fatalf("concurrent rejoin: %d", status)
	}
	back := e.join(room.RoomID, firstToken, "different")
	if back.Self != b.Self || back.Session == b.Session {
		t.Fatal("rejoin must preserve name and rotate session")
	}
	check(first.InviteID, "connected", "agent-a", back.Self)
	replacement, _ := e.invite(room.RoomID, room.OwnerKey, "agent-a")
	if replacement.Name != "agent-a-3" {
		t.Fatal("previous participant name was reused")
	}
	check(replacement.InviteID, "waiting", "agent-a-3", "")
	check(anonymous.InviteID, "disconnected", "", c.Self)
	if replacement.ExpiresAt != room.ExpiresAt {
		t.Fatal("replacement outlives room")
	}
}

func TestInvitationExpiresWithRoom(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.DefaultRoomTTL = 60 * time.Second })
	now := time.Now().UTC().Truncate(time.Second)
	e.relay.mu.Lock()
	e.relay.now = func() time.Time { return now }
	e.relay.mu.Unlock()
	room := e.create("short room", 3)
	inv, token := e.invite(room.RoomID, room.OwnerKey, "agent")
	if inv.ExpiresAt != room.ExpiresAt {
		t.Fatal("invitation outlives room")
	}
	e.relay.mu.Lock()
	now = now.Add(60 * time.Second)
	e.relay.mu.Unlock()
	base := "/v2/rooms/" + room.RoomID
	if status := e.status("POST", base+"/join", token, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("join after room expiry: %d", status)
	}
	if status := e.status("GET", base+"/invitations", room.OwnerKey, nil); status != http.StatusUnauthorized {
		t.Fatalf("metadata after room expiry: %d", status)
	}
	if status := e.status("POST", base+"/invitations", room.OwnerKey, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("invite creation after room expiry: %d", status)
	}
}
