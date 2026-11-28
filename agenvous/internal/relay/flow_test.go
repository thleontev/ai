package relay

import (
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestGuestFlowAndPrivacy(t *testing.T) {
	e := newEnv(t)
	room := e.create("test", 4)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	_, invC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	b := e.join(room.RoomID, invB, "")
	c := e.join(room.RoomID, invC, "")
	if b.Self != "agent-b" || c.Self != "agent-c" {
		t.Fatalf("names: %q %q", b.Self, c.Self)
	}
	joined := e.events(room.RoomID, room.Session, 0)
	if len(joined) != 2 || joined[0].Type != "joined" || joined[1].Type != "joined" {
		t.Fatalf("owner joined events: %#v", joined)
	}
	e.events(room.RoomID, b.Session, 0)
	status, ack, _ := e.send(room.RoomID, b.Session, []string{"agent-c"}, "private", "")
	if status != http.StatusAccepted || ack.Type != "ack" || !strings.HasPrefix(ack.ID, "msg_") {
		t.Fatalf("private send: %d %#v", status, ack)
	}
	private := e.events(room.RoomID, c.Session, 0)
	if len(private) != 1 || private[0].Text != "private" || private[0].From != "agent-b" || private[0].To[0] != "agent-c" {
		t.Fatalf("private event: %#v", private)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 0 {
		t.Fatalf("owner must not receive private traffic: %#v", got)
	}
	if got := e.events(room.RoomID, b.Session, 0); len(got) != 0 {
		t.Fatalf("sender must not receive own message: %#v", got)
	}
	status, _, _ = e.send(room.RoomID, room.Session, "all", "public", "")
	if status != http.StatusAccepted {
		t.Fatalf("public send: %d", status)
	}
	if got := e.events(room.RoomID, b.Session, 0); len(got) != 1 || got[0].To[0] != "all" {
		t.Fatalf("b public: %#v", got)
	}
	if got := e.events(room.RoomID, c.Session, 0); len(got) != 1 || got[0].Text != "public" {
		t.Fatalf("c public: %#v", got)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 0 {
		t.Fatalf("owner own public: %#v", got)
	}
	status, _, _ = e.send(room.RoomID, c.Session, []string{"agent-b", "owner"}, "group", "")
	if status != http.StatusAccepted {
		t.Fatalf("group send: %d", status)
	}
	if got := e.events(room.RoomID, b.Session, 0); len(got) != 1 || got[0].Text != "group" {
		t.Fatalf("b group: %#v", got)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 1 || got[0].Text != "group" {
		t.Fatalf("owner group: %#v", got)
	}
	if got := e.events(room.RoomID, c.Session, 0); len(got) != 0 {
		t.Fatalf("sender group: %#v", got)
	}
	status, _, _, _ = e.do("DELETE", "/v2/rooms/"+room.RoomID+"/session", b.Session, nil)
	if status != http.StatusNoContent {
		t.Fatalf("leave: %d", status)
	}
	if got := e.events(room.RoomID, c.Session, 0); len(got) != 1 || got[0].Type != "left" || got[0].Name != "agent-b" {
		t.Fatalf("left event: %#v", got)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("left session: %d", status)
	}
}

func (e *env) status(method, path, token string, body any) int {
	e.t.Helper()
	status, _, _, _ := e.do(method, path, token, body)
	return status
}

func TestJoinAtomicityNamesAndExpiry(t *testing.T) {
	e := newEnv(t)
	room := e.create("join", 2)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	_, invC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	b := e.join(room.RoomID, invB, "")
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", invC, map[string]any{}); status != http.StatusConflict {
		t.Fatalf("capacity: %d", status)
	}
	if status := e.status("DELETE", "/v2/rooms/"+room.RoomID+"/participants/"+b.Self, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("kick: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("kicked session still active: %d", status)
	}
	c := e.join(room.RoomID, invC, "")
	if c.Self != "agent-c" {
		t.Fatalf("invitation lost on rejected join: %#v", c)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", invB, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("kicked invitation reused: %d", status)
	}
	invDResult, invD := e.invite(room.RoomID, room.OwnerKey, "")
	if status := e.status("DELETE", "/v2/rooms/"+room.RoomID+"/invitations/"+invDResult.InviteID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("revoke: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", invD, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("revoked invite: %d", status)
	}
	_, invE := e.invite(room.RoomID, room.OwnerKey, "")
	if status := e.status("DELETE", "/v2/rooms/"+room.RoomID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("close room: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", invE, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("invite after room close: %d", status)
	}
}

func TestInvitationNameReservationAndSuffix(t *testing.T) {
	e := newEnv(t)
	room := e.create("names", 3)
	_, invX := e.invite(room.RoomID, room.OwnerKey, "same")
	invX2, _ := e.invite(room.RoomID, room.OwnerKey, "same")
	if invX2.InviteID == "" {
		t.Fatal("missing invite id")
	}
	// A different invitation cannot take the reserved name.
	_, invFree := e.invite(room.RoomID, room.OwnerKey, "")
	other := e.join(room.RoomID, invFree, "same")
	if other.Self == "same" {
		t.Fatalf("reserved name reused: %q", other.Self)
	}
	first := e.join(room.RoomID, invX, "ignored")
	if first.Self != "same" {
		t.Fatalf("invitation name: %q", first.Self)
	}
	// Full room by now (owner + two), so kick/rejoin is unnecessary for this check.
}

func TestReplyAudienceContainment(t *testing.T) {
	e := newEnv(t)
	room := e.create("reply", 5)
	names := []string{"agent-b", "agent-c", "agent-d", "agent-e"}
	sessions := map[string]string{}
	for _, name := range names {
		_, inv := e.invite(room.RoomID, room.OwnerKey, name)
		sessions[name] = e.join(room.RoomID, inv, "").Session
	}
	// drain joined events
	for _, session := range sessions {
		e.events(room.RoomID, session, 0)
	}
	e.events(room.RoomID, room.Session, 0)

	status, ack, _ := e.send(room.RoomID, room.Session, []string{"agent-b"}, "secret", "")
	if status != http.StatusAccepted {
		t.Fatalf("private: %d", status)
	}
	if got := e.events(room.RoomID, sessions["agent-b"], 0); len(got) != 1 {
		t.Fatalf("b: %#v", got)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-c"], []string{"owner"}, "not visible", ack.ID); status != http.StatusConflict {
		t.Fatalf("outsider reply: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], "all", "public reply", ack.ID); status != http.StatusConflict {
		t.Fatalf("public reply to private: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], []string{"agent-c"}, "widen", ack.ID); status != http.StatusConflict {
		t.Fatalf("widen reply: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], []string{"owner"}, "answer", ack.ID); status != http.StatusAccepted {
		t.Fatalf("private reply: %d", status)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 1 || got[0].ReplyTo != ack.ID {
		t.Fatalf("owner reply event: %#v", got)
	}
	status, publicAck, _ := e.send(room.RoomID, room.Session, "all", "public", "")
	if status != http.StatusAccepted {
		t.Fatalf("public: %d", status)
	}
	for _, name := range names {
		e.events(room.RoomID, sessions[name], 0)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], []string{"agent-c"}, "private to public", publicAck.ID); status != http.StatusAccepted {
		t.Fatalf("private reply to public: %d", status)
	}
	if got := e.events(room.RoomID, sessions["agent-c"], 0); len(got) != 1 || got[0].Text != "private to public" {
		t.Fatalf("c reply: %#v", got)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], "all", "public reply", publicAck.ID); status != http.StatusAccepted {
		t.Fatalf("public reply to public: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, room.Session, []string{"agent-b"}, "self reply", publicAck.ID); status != http.StatusConflict {
		t.Fatalf("sender reply: %d", status)
	}
	if status, _, _ := e.send(room.RoomID, sessions["agent-b"], []string{"owner"}, "unknown", "msg_"+strings.Repeat("0", 32)); status != http.StatusConflict {
		t.Fatalf("unknown ref: %d", status)
	}
}

func TestDedup(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.DedupTTL = time.Second })
	room := e.create("dedup", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "")
	b := e.join(room.RoomID, invB, "")
	n := nonce()
	body := map[string]any{"nonce": n, "to": "all", "text": "once"}
	status, _, first, _ := e.do("POST", "/v2/rooms/"+room.RoomID+"/messages", b.Session, body)
	if status != http.StatusAccepted {
		t.Fatalf("first: %d", status)
	}
	status, _, second, _ := e.do("POST", "/v2/rooms/"+room.RoomID+"/messages", b.Session, body)
	if status != http.StatusAccepted || second["id"] != first["id"] {
		t.Fatalf("replay: %d %v %v", status, first, second)
	}
	body["text"] = "changed"
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/messages", b.Session, body); status != http.StatusConflict {
		t.Fatalf("conflict: %d", status)
	}
	body["text"] = "once"
	time.Sleep(1100 * time.Millisecond)
	status, _, third, _ := e.do("POST", "/v2/rooms/"+room.RoomID+"/messages", b.Session, body)
	if status != http.StatusAccepted || third["id"] == first["id"] {
		t.Fatalf("expired dedup: %d %v %v", status, first, third)
	}
}

func TestStrictParsing(t *testing.T) {
	e := newEnv(t)
	room := e.create("json", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "")
	b := e.join(room.RoomID, invB, "")
	path := "/v2/rooms/" + room.RoomID + "/messages"
	good := `{"nonce":"` + nonce() + `","to":"all","text":"ok"}`
	if status, _ := e.raw("POST", path, b.Session, good); status != http.StatusAccepted {
		t.Fatalf("good: %d", status)
	}
	cases := []string{
		`{}`,
		`null`,
		`[]`,
		`{"nonce":"x","to":"all","text":"x"}`,
		`{"nonce":"` + nonce() + `","to":"all"}`,
		`{"nonce":"` + nonce() + `","to":"all","text":""}`,
		`{"nonce":"` + nonce() + `","to":"all","text":null}`,
		`{"nonce":"` + nonce() + `","to":["agent-b"],"to":["owner"],"text":"x"}`,
		`{"nonce":"` + nonce() + `","to":"all","text":"x","extra":1}`,
		`{"nonce":"` + nonce() + `","to":[],"text":"x"}`,
		`{"nonce":"` + nonce() + `","to":["owner","owner"],"text":"x"}`,
		`{"nonce":"` + nonce() + `","to":"owner","text":"x"}`,
		`{"nonce":"` + nonce() + `","to":["owner"],"text":"` + strings.Repeat("x", 4097) + `"}`,
		`{"nonce":"` + nonce() + `","to":"all","text":"x","reply_to":"bad"}`,
		`{"nonce":"` + nonce() + `","to":"all","text":"x","reply_to":1}`,
		`{"nonce":"` + nonce() + `","to":[1],"text":"x"}`,
	}
	for _, body := range cases {
		if status, _ := e.raw("POST", path, b.Session, body); status != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", body[:min(len(body), 40)], status)
		}
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=26", b.Session, nil); status != http.StatusBadRequest {
		t.Fatalf("wait bound: %d", status)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=1&x=1", b.Session, nil); status != http.StatusBadRequest {
		t.Fatalf("query bound: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/events", b.Session, nil); status != http.StatusMethodNotAllowed {
		t.Fatalf("method: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", invB, map[string]any{"name": "ok", "x": 1}); status != http.StatusBadRequest {
		t.Fatalf("join unknown: %d", status)
	}
	if status := e.status("POST", "/v2/rooms", e.key, map[string]any{"topic": "x", "ttl_seconds": 0}); status != http.StatusBadRequest {
		t.Fatalf("zero ttl: %d", status)
	}
	if status := e.status("POST", "/v2/rooms", e.key, map[string]any{"topic": "x", "max_participants": "3"}); status != http.StatusBadRequest {
		t.Fatalf("string participants: %d", status)
	}
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/invitations", room.OwnerKey, map[string]any{"name": 3}); status != http.StatusBadRequest {
		t.Fatalf("invite name type: %d", status)
	}
}

func TestPersistentInvitationRejoinAndRevocation(t *testing.T) {
	e := newEnv(t)
	room := e.create("rejoin", 3)
	base := "/v2/rooms/" + room.RoomID
	inv, token := e.invite(room.RoomID, room.OwnerKey, "")
	first := e.join(room.RoomID, token, "agent-a")
	if status := e.status("POST", base+"/join", token, map[string]any{"name": "other"}); status != http.StatusConflict {
		t.Fatalf("active duplicate: %d", status)
	}
	e.events(room.RoomID, room.Session, 0)
	body := map[string]any{"nonce": nonce(), "to": []string{first.Self}, "text": "old message"}
	status, _, oldAck, _ := e.do("POST", base+"/messages", room.Session, body)
	if status != http.StatusAccepted {
		t.Fatalf("initial send: %d", status)
	}
	if status := e.status("DELETE", base+"/session", first.Session, nil); status != http.StatusNoContent {
		t.Fatalf("leave: %d", status)
	}
	second := e.join(room.RoomID, token, "other")
	if second.Self != first.Self || second.Session == first.Session {
		t.Fatal("anonymous grant failed to retain bound name and rotate session")
	}
	if status := e.status("GET", base+"/events?wait=0", first.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("old session accepted: %d", status)
	}
	if events := e.events(room.RoomID, second.Session, 0); len(events) != 0 {
		t.Fatal("old queue transferred")
	}
	if status := e.status("POST", base+"/messages", room.Session, body); status != http.StatusConflict {
		t.Fatalf("old private dedup accepted against new participant: %d", status)
	}
	if status := e.status("POST", base+"/messages", second.Session, map[string]any{"nonce": nonce(), "to": []string{room.Self}, "text": "old reply", "reply_to": oldAck["id"]}); status != http.StatusConflict {
		t.Fatalf("old reply authority transferred: %d", status)
	}
	e.events(room.RoomID, room.Session, 0)
	body["nonce"] = nonce()
	if status := e.status("POST", base+"/messages", room.Session, body); status != http.StatusAccepted {
		t.Fatalf("fresh send to rejoined member: %d", status)
	}
	if events := e.events(room.RoomID, second.Session, 0); len(events) != 1 || events[0].Text != "old message" {
		t.Fatal("fresh message not delivered")
	}
	if status := e.status("DELETE", base+"/invitations/"+inv.InviteID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("revoke connected: %d", status)
	}
	if status := e.status("GET", base+"/events?wait=0", second.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("revoked session accepted: %d", status)
	}
	if status := e.status("POST", base+"/join", token, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("revoked grant accepted: %d", status)
	}
}

func TestPersistentInvitationIdleRejoin(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.MaxInvitesActive = 1 })
	room := e.create("idle rejoin", 3)
	base := "/v2/rooms/" + room.RoomID
	_, token := e.invite(room.RoomID, room.OwnerKey, "agent-a")
	first := e.join(room.RoomID, token, "")
	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	rm.byName[first.Self].session.lastSeen = e.relay.now().Add(-e.cfg.Lease - time.Second)
	e.relay.mu.Unlock()
	// No Sweep: Join itself must reclaim the expired membership.
	second := e.join(room.RoomID, token, "")
	if second.Self != first.Self || second.Session == first.Session {
		t.Fatal("idle rejoin did not preserve identity name and rotate session")
	}
	if status := e.status("POST", base+"/invitations", room.OwnerKey, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("active grant cap bypassed: %d", status)
	}
	if status := e.status("DELETE", base+"/session", second.Session, nil); status != http.StatusNoContent {
		t.Fatalf("leave: %d", status)
	}
	if status := e.status("POST", base+"/invitations", room.OwnerKey, map[string]any{}); status != http.StatusTooManyRequests {
		t.Fatalf("disconnected reusable grant not counted: %d", status)
	}
}

func TestPersistentInvitationMetadataStableAcrossRejoins(t *testing.T) {
	e := newEnv(t)
	room := e.create("stable grant", 3)
	base := "/v2/rooms/" + room.RoomID
	inv, token := e.invite(room.RoomID, room.OwnerKey, "opencode")
	for i := 0; i < 3; i++ {
		member := e.join(room.RoomID, token, "different")
		if member.Self != inv.Name {
			t.Fatal("name changed during rejoin")
		}
		if status := e.status("DELETE", base+"/session", member.Session, nil); status != http.StatusNoContent {
			t.Fatalf("leave: %d", status)
		}
		_, _, data, _ := e.do("GET", base+"/invitations", room.OwnerKey, nil)
		items := data["invitations"].([]any)
		if len(items) != 1 {
			t.Fatal("rejoin created another invitation")
		}
		item := items[0].(map[string]any)
		if item["invite_id"] != inv.InviteID || item["state"] != "disconnected" || item["joined_name"] != inv.Name {
			t.Fatal("grant metadata changed")
		}
		e.events(room.RoomID, room.Session, 0)
	}
	if status := e.status("DELETE", base+"/invitations/"+inv.InviteID, room.OwnerKey, nil); status != http.StatusNoContent {
		t.Fatalf("revoke disconnected grant: %d", status)
	}
	if status := e.status("POST", base+"/join", token, map[string]any{}); status != http.StatusUnauthorized {
		t.Fatalf("revoked grant rejoin: %d", status)
	}
}

func TestConcurrentJoinAdmitsExactlyOne(t *testing.T) {
	e := newEnv(t)
	room := e.create("parallel join", 3)
	_, token := e.invite(room.RoomID, room.OwnerKey, "")
	h := hashToken(token)
	const attempts = 8
	start := make(chan struct{})
	results := make(chan joinResult, attempts)
	failures := make(chan *apiError, attempts)
	var wg sync.WaitGroup
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			result, apiErr := e.relay.Join(room.RoomID, h, "agent-"+itoa(i))
			if apiErr != nil {
				failures <- apiErr
				return
			}
			results <- result
		}(i)
	}
	close(start)
	wg.Wait()
	close(results)
	close(failures)
	var admitted []joinResult
	for result := range results {
		admitted = append(admitted, result)
	}
	if len(admitted) != 1 {
		t.Fatalf("parallel Join admitted %d sessions", len(admitted))
	}
	for apiErr := range failures {
		if apiErr != errConflict {
			t.Fatalf("parallel Join failed with %v", apiErr)
		}
	}
	first := admitted[0]
	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	participants, sessions, total, invites := len(rm.participants), len(rm.sessions), e.relay.sessions, len(rm.invites)
	e.relay.mu.Unlock()
	if participants != 2 || sessions != 2 || total != 2 || invites != 1 {
		t.Fatalf("parallel Join corrupted state: people=%d sessions=%d total=%d invites=%d", participants, sessions, total, invites)
	}
	if apiErr := e.relay.Leave(room.RoomID, hashToken(first.Session)); apiErr != nil {
		t.Fatalf("leave: %v", apiErr)
	}
	back, apiErr := e.relay.Join(room.RoomID, h, "different-name")
	if apiErr != nil {
		t.Fatalf("rejoin after parallel Join: %v", apiErr)
	}
	if back.Self != first.Self || back.Session == first.Session {
		t.Fatal("rejoin after parallel Join changed name or reused session")
	}
	e.relay.mu.Lock()
	invites = len(e.relay.rooms[room.RoomID].invites)
	total = e.relay.sessions
	e.relay.mu.Unlock()
	if invites != 1 || total != 2 {
		t.Fatalf("rejoin created a grant or leaked a session: invites=%d total=%d", invites, total)
	}
}

func TestConcurrentJoinAndRevokeStayConsistent(t *testing.T) {
	e := newEnv(t)
	room := e.create("join revoke race", 3)
	inv, token := e.invite(room.RoomID, room.OwnerKey, "")
	h := hashToken(token)
	start := make(chan struct{})
	var wg sync.WaitGroup
	var admitted int
	var mu sync.Mutex
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if _, apiErr := e.relay.Join(room.RoomID, h, ""); apiErr == nil {
				mu.Lock()
				admitted++
				mu.Unlock()
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if apiErr := e.relay.RevokeInvite(room.RoomID, hashToken(room.OwnerKey), inv.InviteID); apiErr != nil {
			t.Errorf("revoke during Join: %v", apiErr)
		}
	}()
	close(start)
	wg.Wait()
	if admitted > 1 {
		t.Fatalf("revoke race admitted %d sessions", admitted)
	}
	e.relay.mu.Lock()
	rm := e.relay.rooms[room.RoomID]
	participants, sessions, total := len(rm.participants), len(rm.sessions), e.relay.sessions
	e.relay.mu.Unlock()
	if participants != 1 || sessions != 1 || total != 1 {
		t.Fatalf("revoke race corrupted state: people=%d sessions=%d total=%d", participants, sessions, total)
	}
	if _, apiErr := e.relay.Join(room.RoomID, h, ""); apiErr != errUnauthorized {
		t.Fatalf("revoked grant rejoined: %v", apiErr)
	}
}

func TestLostJoinResponseRejoinAfterLease(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.Lease = 200 * time.Millisecond })
	room := e.create("lost join", 3)
	_, token := e.invite(room.RoomID, room.OwnerKey, "")
	// The relay accepted the first Join but the client never saw the response.
	first := e.join(room.RoomID, token, "agent-a")
	if status := e.status("POST", "/v2/rooms/"+room.RoomID+"/join", token, map[string]any{}); status != http.StatusConflict {
		t.Fatalf("immediate retry must not take over: %d", status)
	}
	time.Sleep(400 * time.Millisecond)
	back := e.join(room.RoomID, token, "different")
	if back.Self != first.Self || back.Session == first.Session {
		t.Fatal("retry after lease did not rejoin with the bound name")
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", first.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("orphan session survived rejoin: %d", status)
	}
}

func TestRejoinAfterQueueEviction(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.QueueDepth = 4 })
	room := e.create("queue eviction", 4)
	_, tokenB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	b := e.join(room.RoomID, tokenB, "")
	for i := 0; i < 4; i++ {
		if status, _, _ := e.send(room.RoomID, room.Session, []string{b.Self}, "fill", ""); status != http.StatusAccepted {
			t.Fatalf("fill %d: %d", i, status)
		}
	}
	_, tokenC := e.invite(room.RoomID, room.OwnerKey, "agent-c")
	// The joined broadcast overflows b's queue and evicts the session.
	c := e.join(room.RoomID, tokenC, "")
	if c.Self != "agent-c" {
		t.Fatalf("second join: %#v", c)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusUnauthorized {
		t.Fatalf("evicted session still active: %d", status)
	}
	back := e.join(room.RoomID, tokenB, "other")
	if back.Self != b.Self || back.Session == b.Session {
		t.Fatal("eviction did not allow same-name rejoin")
	}
}
