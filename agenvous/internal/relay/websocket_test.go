package relay

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func (e *env) ticket(room, session string) string {
	e.t.Helper()
	status, _, out, data := e.do("POST", "/v2/rooms/"+room+"/ws-ticket", session, map[string]any{})
	if status != http.StatusOK {
		e.t.Fatalf("ticket: %d %s", status, data)
	}
	ticket, _ := out["ticket"].(string)
	if !strings.HasPrefix(ticket, "ws_") {
		e.t.Fatalf("bad ticket: %#v", out)
	}
	return ticket
}

func (e *env) dial(room, ticket, origin string) (*websocket.Conn, *http.Response, error) {
	dialer := websocket.Dialer{Subprotocols: []string{"agenvous.v2", "agenvous.ticket." + ticket}}
	header := http.Header{}
	header.Set("Origin", origin)
	return dialer.Dial("ws"+strings.TrimPrefix(e.server.URL, "http")+"/v2/rooms/"+room+"/ws", header)
}

func TestWebSocketTransport(t *testing.T) {
	e := newEnv(t)
	room := e.create("ws", 3)
	_, invB := e.invite(room.RoomID, room.OwnerKey, "agent-b")
	b := e.join(room.RoomID, invB, "")
	e.events(room.RoomID, b.Session, 0)
	e.events(room.RoomID, room.Session, 0)

	ticket := e.ticket(room.RoomID, b.Session)
	conn, res, err := e.dial(room.RoomID, ticket, e.cfg.Origin)
	if err != nil {
		t.Fatalf("dial: %v %#v", err, res)
	}
	defer conn.Close()
	if conn.Subprotocol() != "agenvous.v2" {
		t.Fatalf("subprotocol: %q", conn.Subprotocol())
	}
	if status, _, _ := e.send(room.RoomID, room.Session, []string{"agent-b"}, "socket hello", ""); status != http.StatusAccepted {
		t.Fatalf("send: %d", status)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var event Event
	if err := conn.ReadJSON(&event); err != nil {
		t.Fatal(err)
	}
	if event.Type != "message" || event.Text != "socket hello" {
		t.Fatalf("event: %#v", event)
	}
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusConflict {
		t.Fatalf("poll during socket: %d", status)
	}
	// Send over WSS and receive the ACK on the same socket.
	nonce := nonce()
	if err := conn.WriteJSON(map[string]any{"nonce": nonce, "to": []string{"owner"}, "text": "from ws"}); err != nil {
		t.Fatal(err)
	}
	var ack ackResult
	if err := conn.ReadJSON(&ack); err != nil {
		t.Fatal(err)
	}
	if ack.Type != "ack" || ack.Nonce != nonce || !strings.HasPrefix(ack.ID, "msg_") {
		t.Fatalf("ack: %#v", ack)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 1 || got[0].Text != "from ws" {
		t.Fatalf("owner event: %#v", got)
	}
	// HTTP send remains available while WSS receives.
	if status, _, _ := e.send(room.RoomID, b.Session, []string{"owner"}, "http while ws", ""); status != http.StatusAccepted {
		t.Fatalf("http send: %d", status)
	}
	if got := e.events(room.RoomID, room.Session, 0); len(got) != 1 || got[0].Text != "http while ws" {
		t.Fatalf("owner event 2: %#v", got)
	}
	// Malformed WSS input returns an error frame and keeps the socket usable.
	if err := conn.WriteMessage(websocket.TextMessage, []byte("{}")); err != nil {
		t.Fatal(err)
	}
	var frame map[string]string
	if err := conn.ReadJSON(&frame); err != nil {
		t.Fatal(err)
	}
	if frame["type"] != "error" || frame["error"] != "INVALID" {
		t.Fatalf("error frame: %#v", frame)
	}
	_ = conn.Close()
	time.Sleep(100 * time.Millisecond)
	if status := e.status("GET", "/v2/rooms/"+room.RoomID+"/events?wait=0", b.Session, nil); status != http.StatusOK {
		t.Fatalf("poll after socket: %d", status)
	}
	// Ticket is single use.
	if _, res, err := e.dial(room.RoomID, ticket, e.cfg.Origin); err == nil {
		t.Fatal("replayed ticket accepted")
	} else if res == nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replay status: %#v", res)
	}
}

func TestWebSocketNativeAndValidation(t *testing.T) {
	e := newEnv(t)
	room := e.create("ws2", 2)
	ticket := e.ticket(room.RoomID, room.Session)
	dialer := websocket.Dialer{Subprotocols: []string{"agenvous.v2"}}
	header := http.Header{}
	header.Set("Authorization", "Bearer "+ticket)
	conn, _, err := dialer.Dial("ws"+strings.TrimPrefix(e.server.URL, "http")+"/v2/rooms/"+room.RoomID+"/ws", header)
	if err != nil {
		t.Fatalf("native dial: %v", err)
	}
	_ = conn.Close()
	time.Sleep(100 * time.Millisecond)

	ticket = e.ticket(room.RoomID, room.Session)
	dialer = websocket.Dialer{Subprotocols: []string{"agenvous.v2", "agenvous.ticket." + ticket}}
	if _, res, err := dialer.Dial("ws"+strings.TrimPrefix(e.server.URL, "http")+"/v2/rooms/"+room.RoomID+"/ws", nil); err == nil {
		t.Fatal("ticket without Origin accepted")
	} else if res == nil || res.StatusCode != http.StatusBadRequest {
		t.Fatalf("ticket without Origin: %#v", res)
	}

	ticket = e.ticket(room.RoomID, room.Session)
	dialer = websocket.Dialer{Subprotocols: []string{"agenvous.v2", "agenvous.ticket." + ticket}}
	header = http.Header{}
	header.Set("Origin", "https://evil.example")
	if _, res, err := dialer.Dial("ws"+strings.TrimPrefix(e.server.URL, "http")+"/v2/rooms/"+room.RoomID+"/ws", header); err == nil {
		t.Fatal("bad origin accepted")
	} else if res == nil || res.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad origin: %#v", res)
	}

	ticket = e.ticket(room.RoomID, room.Session)
	dialer = websocket.Dialer{Subprotocols: []string{"agenvous.ticket." + ticket}}
	if _, res, err := dialer.Dial("ws"+strings.TrimPrefix(e.server.URL, "http")+"/v2/rooms/"+room.RoomID+"/ws", nil); err == nil {
		t.Fatal("missing v2 accepted")
	} else if res == nil || res.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing v2: %#v", res)
	}
}

func TestReleasedSocketCannotConsumeEvents(t *testing.T) {
	e := newEnv(t)
	room := e.create("ws-release", 2)
	e.relay.mu.Lock()
	s := e.relay.rooms[room.RoomID].sessions[hashToken(room.Session)]
	s.ws = true
	s.receiving = true
	e.relay.mu.Unlock()
	e.relay.ReleaseSocket(s)
	if _, _, err := e.relay.SocketPoll(room.RoomID, s); err != errUnauthorized {
		t.Fatalf("released socket poll: %v", err)
	}
}
