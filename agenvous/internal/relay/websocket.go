package relay

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

func (a *api) websocket(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" || !websocket.IsWebSocketUpgrade(r) {
		writeError(w, errInvalid)
		return
	}
	offered, ok := websocketProtocols(r)
	if !ok || !offered["agenvous.v2"] {
		writeError(w, errInvalid)
		return
	}
	tok := ""
	browserForm := false
	switch len(r.Header.Values("Authorization")) {
	case 1:
		auth, ok := bearer(r)
		if !ok {
			writeError(w, errUnauthorized)
			return
		}
		if _, also := ticketProtocols(r); also {
			writeError(w, errInvalid)
			return
		}
		tok = auth
	case 0:
		browserForm = true
		tickets, has := ticketProtocols(r)
		if !has || len(tickets) != 1 {
			writeError(w, errUnauthorized)
			return
		}
		tok = tickets[0]
	default:
		writeError(w, errInvalid)
		return
	}
	if !strings.HasPrefix(tok, "ws_") {
		writeError(w, errUnauthorized)
		return
	}
	if browserForm && r.Header.Get("Origin") != a.relay.cfg.Origin {
		writeError(w, errInvalid)
		return
	}
	s, _, apiErr := a.relay.ClaimTicket(roomID, hashToken(tok))
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	upgrader := websocket.Upgrader{
		Subprotocols:     []string{"agenvous.v2"},
		HandshakeTimeout: 5 * time.Second,
		ReadBufferSize:   4096,
		WriteBufferSize:  4096,
		CheckOrigin:      func(*http.Request) bool { return true },
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		a.relay.ReleaseSocket(s)
		return
	}
	a.runSocket(conn, roomID, s)
}

func websocketProtocols(r *http.Request) (map[string]bool, bool) {
	values := r.Header.Values("Sec-WebSocket-Protocol")
	if len(values) == 0 {
		return nil, false
	}
	out := make(map[string]bool)
	for _, value := range values {
		for _, item := range strings.Split(value, ",") {
			item = strings.TrimSpace(item)
			if item != "" {
				out[item] = true
			}
		}
	}
	return out, len(out) != 0
}

func ticketProtocols(r *http.Request) ([]string, bool) {
	values := r.Header.Values("Sec-WebSocket-Protocol")
	var out []string
	for _, value := range values {
		for _, item := range strings.Split(value, ",") {
			item = strings.TrimSpace(item)
			if strings.HasPrefix(item, "agenvous.ticket.") {
				out = append(out, strings.TrimPrefix(item, "agenvous.ticket."))
			}
		}
	}
	return out, len(out) != 0
}

func (a *api) runSocket(conn *websocket.Conn, roomID string, s *session) {
	var writeMu sync.Mutex
	done := make(chan struct{})
	writerDone := make(chan struct{})
	var once sync.Once
	stop := func() { once.Do(func() { close(done) }) }
	defer func() {
		stop()
		_ = conn.Close()
		<-writerDone
		a.relay.ReleaseSocket(s)
	}()
	write := func(value any) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return conn.WriteJSON(value)
	}
	conn.SetReadLimit(maxBody)
	_ = conn.SetReadDeadline(time.Now().Add(a.relay.cfg.Lease))
	conn.SetPongHandler(func(string) error {
		_ = conn.SetReadDeadline(time.Now().Add(a.relay.cfg.Lease))
		a.relay.TouchSocket(roomID, s)
		return nil
	})
	go func() {
		defer close(writerDone)
		ping := time.NewTicker(30 * time.Second)
		defer ping.Stop()
		for {
			events, wake, apiErr := a.relay.SocketPoll(roomID, s)
			if apiErr != nil {
				_ = write(map[string]string{"type": "error", "error": apiErr.code})
				stop()
				_ = conn.Close()
				return
			}
			for _, event := range events {
				if err := write(event); err != nil {
					stop()
					_ = conn.Close()
					return
				}
			}
			select {
			case <-done:
				return
			case <-ping.C:
				writeMu.Lock()
				err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
				writeMu.Unlock()
				if err != nil {
					stop()
					_ = conn.Close()
					return
				}
			case <-wake:
			}
		}
	}()
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			stop()
			return
		}
		_ = conn.SetReadDeadline(time.Now().Add(a.relay.cfg.Lease))
		a.relay.TouchSocket(roomID, s)
		if kind != websocket.TextMessage {
			_ = write(map[string]string{"type": "error", "error": "INVALID"})
			continue
		}
		req, apiErr := a.parseSendBytes(data)
		if apiErr == nil {
			var ack ackResult
			ack, apiErr = a.relay.Send(roomID, s.hash, req)
			if apiErr == nil {
				if err := write(ack); err != nil {
					stop()
					return
				}
				continue
			}
		}
		frame := map[string]string{"type": "error", "error": apiErr.code}
		if nonce := validNonceIn(data); nonce != "" {
			frame["nonce"] = nonce
		}
		if err := write(frame); err != nil {
			stop()
			return
		}
		if apiErr == errUnauthorized || apiErr == errGone {
			stop()
			return
		}
	}
}

func validNonceIn(data []byte) string {
	var probe struct {
		Nonce json.RawMessage `json:"nonce"`
	}
	if json.Unmarshal(data, &probe) != nil {
		return ""
	}
	var nonce string
	if json.Unmarshal(probe.Nonce, &nonce) != nil || !validNonce(nonce) {
		return ""
	}
	return nonce
}

func (a *api) parseSendBytes(data []byte) (sendRequest, *apiError) {
	return a.parseSendReader(bytes.NewReader(data))
}

func (r *Relay) SocketPoll(roomID string, s *session) ([]Event, <-chan struct{}, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known || rm == nil {
		return nil, nil, errUnauthorized
	}
	if !s.ws || !s.receiving || s.state != sessionActive {
		return nil, nil, errUnauthorized
	}
	if r.now().Sub(s.lastSeen) > r.cfg.Lease {
		r.endSessionLocked(rm, s, sessionRevoked)
		return nil, nil, errUnauthorized
	}
	if len(s.p.queue) > 0 {
		events := append([]Event(nil), s.p.queue...)
		s.p.queue = nil
		s.lastSeen = r.now()
		return events, rm.notify, nil
	}
	return []Event{}, rm.notify, nil
}

func (r *Relay) TouchSocket(roomID string, s *session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known || rm == nil || s.state != sessionActive {
		return
	}
	now := r.now()
	if now.Sub(s.lastSeen) > r.cfg.Lease {
		r.endSessionLocked(rm, s, sessionRevoked)
		return
	}
	s.lastSeen = now
}
