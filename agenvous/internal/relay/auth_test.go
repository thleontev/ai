package relay

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAuthScopesAndTerminalStates(t *testing.T) {
	e := newEnv(t)
	room := e.create("auth", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "")
	b := e.join(room.RoomID, invB, "")
	base := "/v2/rooms/" + room.RoomID
	otherRoom := "rm_0" + room.RoomID[4:]
	if room.RoomID[3] == '0' {
		otherRoom = "rm_1" + room.RoomID[4:]
	}
	cases := []struct {
		method, path, token string
		body                any
		want                int
	}{
		{"GET", base + "/events?wait=0", "", nil, http.StatusUnauthorized},
		{"POST", base + "/messages", room.OwnerKey, map[string]any{"nonce": nonce(), "to": "all", "text": "x"}, http.StatusUnauthorized},
		{"GET", base + "/invitations", b.Session, nil, http.StatusUnauthorized},
		{"DELETE", base + "/participants/agent-b", b.Session, nil, http.StatusUnauthorized},
		{"POST", "/v2/rooms", b.Session, map[string]any{"topic": "x"}, http.StatusUnauthorized},
		{"POST", "/v2/rooms/" + room.RoomID + "/join", room.OwnerKey, map[string]any{}, http.StatusUnauthorized},
		{"GET", "/v2/rooms/" + otherRoom + "/events?wait=0", b.Session, nil, http.StatusUnauthorized},
	}
	for _, c := range cases {
		if status := e.status(c.method, c.path, c.token, c.body); status != c.want {
			t.Fatalf("%s %s: got %d want %d", c.method, c.path, status, c.want)
		}
	}
	if status := e.status("DELETE", base+"/session", b.Session, nil); status != http.StatusNoContent {
		t.Fatalf("leave: %d", status)
	}
	if status := e.status("GET", base+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("after leave: %d", status)
	}
	if status := e.status("DELETE", base+"/session", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("second leave: %d", status)
	}
	if status := e.status("DELETE", base, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("close: %d", status)
	}
	if status := e.status("GET", base+"/events?wait=0", room.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("closed session: %d", status)
	}
	if status := e.status("POST", base+"/join", invB, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("closed join: %d", status)
	}
	if status := e.status("GET", base+"/events?wait=0", "ss_"+strings.Repeat("0", 32), nil); status != http.StatusUnauthorized {
		t.Fatalf("closed wrong token: %d", status)
	}
}

func TestCreatorKeyExpiryAndRevocation(t *testing.T) {
	e := newEnv(t)
	expID, expKey, err := e.store.Issue("creator", time.Now().Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	status, _, _, _ := e.do("POST", "/v2/rooms", expKey, map[string]any{"topic": "exp"})
	if status != http.StatusCreated {
		t.Fatalf("create with expiring key: %d", status)
	}
	time.Sleep(1100 * time.Millisecond)
	if status := e.status("GET", "/v2/creator/rooms", expKey, nil); status != http.StatusUnauthorized {
		t.Fatalf("expired list: %d", status)
	}
	if status := e.status("POST", "/v2/rooms", expKey, map[string]any{"topic": "nope"}); status != http.StatusUnauthorized {
		t.Fatalf("expired create: %d", status)
	}
	if err := e.store.Revoke(expID); err != nil {
		t.Fatal(err)
	}
	if status := e.status("POST", "/v2/rooms", expKey, map[string]any{"topic": "no"}); status != http.StatusUnauthorized {
		t.Fatalf("revoked create: %d", status)
	}
}

func TestOwnerControlAndRecovery(t *testing.T) {
	e := newEnv(t)
	room := e.create("owner", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "")
	b := e.join(room.RoomID, invB, "")
	inv, _ := e.invite(room.RoomID, room.OwnerKey, "later")
	if inv.InviteID == "" {
		t.Fatal("invite")
	}
	status, _, out, _ := e.do("GET", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, nil)
	if status != http.StatusOK {
		t.Fatalf("list invites: %d", status)
	}
	items, _ := out["invitations"].([]any)
	if len(items) == 0 {
		t.Fatal("missing invitation")
	}
	// Recover without joining rotates authority and revokes the old owner session.
	status, _, _, data := e.do("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", e.key, map[string]any{})
	if status != http.StatusOK {
		t.Fatalf("recover: %d %s", status, data)
	}
	var rec recoverResult
	if err := json.Unmarshal(data, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.OwnerKey == room.OwnerKey || rec.Session != "" {
		t.Fatalf("recover result: %#v", rec)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, nil); status != http.StatusUnauthorized {
		t.Fatalf("old owner key: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", room.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("old owner session: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/invitations", rec.OwnerKey, nil); status != http.StatusOK {
		t.Fatalf("new owner key: %d", status)
	}
	// Recover with join returns an active owner session and roster.
	status, _, _, data = e.do("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", e.key, map[string]any{"join": true})
	if status != http.StatusOK {
		t.Fatalf("recover join: %d %s", status, data)
	}
	if err := json.Unmarshal(data, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Session == "" || rec.Self != room.Owner {
		t.Fatalf("recover join: %#v", rec)
	}
	if status, _, _ := e.send(room.RoomID, rec.Session, []string{b.Self}, "hi", ""); status != http.StatusAccepted {
		t.Fatalf("owner send: %d", status)
	}
	if got := e.events(room.RoomID, b.Session, 0); len(got) == 0 || got[len(got)-1].Text != "hi" {
		t.Fatalf("b events: %#v", got)
	}
	// Owner may leave and the room remains alive.
	if status := e.status("DELETE", "/v2/rooms/"+room.RoomID+"/session", rec.Session, nil); status != http.StatusNoContent {
		t.Fatalf("owner leave: %d", status)
	}
	if status := e.status("GET", "/v2/creator/rooms", e.key, nil); status != http.StatusOK {
		t.Fatalf("list after owner leave: %d", status)
	}
	// Wrong creator cannot recover or close.
	_, otherKey, err := e.store.Issue("other", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	if status := e.status("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", otherKey, map[string]any{}); status != http.StatusForbidden {
		t.Fatalf("wrong recover: %d", status)
	}
	if status := e.status("DELETE", "/v2/creator/rooms/"+room.RoomID, otherKey, nil); status != http.StatusForbidden {
		t.Fatalf("wrong close: %d", status)
	}
	if status := e.status("DELETE", "/v2/creator/rooms/"+room.RoomID, e.key, nil); status != http.StatusNoContent {
		t.Fatalf("creator close: %d", status)
	}
	if status := e.status("POST", "/v2/creator/rooms/"+room.RoomID+"/recover", e.key, map[string]any{}); status != http.StatusGone {
		t.Fatalf("recover closed: %d", status)
	}
}

func TestRoomExpiryAndIdleLease(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.Lease = 200 * time.Millisecond })
	room := e.create("lease", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "")
	b := e.join(room.RoomID, invB, "")
	time.Sleep(300 * time.Millisecond)
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("idle lease: %d", status)
	}
	// Owner is also idle; the room itself remains manageable until its TTL.
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, nil); status != http.StatusOK {
		t.Fatalf("owner management after idle: %d", status)
	}
	if status := e.status("DELETE", "/v2/rooms/"+room.RoomID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("owner close: %d", status)
	}
}

func TestTargetIdleIsRejected(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.Lease = 200 * time.Millisecond })
	room := e.create("target-idle", 3)
	_, inv := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	b := e.join(room.RoomID, inv, "")
	e.events(room.RoomID, b.Session, 0)
	e.events(room.RoomID, room.Session, 0)
	e.relay.mu.Lock()
	e.relay.rooms[room.RoomID].sessions[hashToken(b.Session)].lastSeen = e.relay.now().Add(-time.Second)
	e.relay.mu.Unlock()
	status, _, _ := e.send(room.RoomID, room.Session, []string{b.Self}, "stale target", "")
	if status != http.StatusConflict {
		t.Fatalf("stale target: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("stale target session: %d", status)
	}
}

func TestConcurrentReceiver(t *testing.T) {
	e := newEnv(t)
	room := e.create("receiver", 3)
	type result struct {
		status int
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for i := 0; i < 2; i++ {
		go func() {
			<-start
			status, _, _, _ := e.do("GET", "/v2/rooms/"+room.RoomID+"/events?wait=2", room.Session, nil)
			results <- result{status}
		}()
	}
	close(start)
	a, b := <-results, <-results
	ok, conflict := 0, 0
	for _, r := range []result{a, b} {
		switch r.status {
		case http.StatusOK:
			ok++
		case http.StatusConflict:
			conflict++
		}
	}
	if ok != 1 || conflict != 1 {
		t.Fatalf("receiver results: %#v %#v", a, b)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", room.Session, nil); status != http.StatusOK {
		t.Fatalf("after concurrent: %d", status)
	}
}
