package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Agenvous/agenvous/internal/identity"
	"github.com/Agenvous/agenvous/internal/web"
)

type api struct {
	relay *Relay
}

func (r *Relay) Handler() http.Handler { return &api{relay: r} }

func (a *api) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if recover() != nil {
			writeError(w, errUnavailable)
		}
	}()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if strings.HasPrefix(a.relay.cfg.Origin, "https://") {
		w.Header().Set("Strict-Transport-Security", "max-age=31536000")
	}
	origin, err := url.Parse(a.relay.cfg.Origin)
	if err != nil || !strings.EqualFold(r.Host, origin.Host) {
		writeError(w, errInvalid)
		return
	}
	if value := r.Header.Get("Origin"); value != "" && value != a.relay.cfg.Origin {
		writeError(w, errInvalid)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/v2/") {
		host, _, _ := net.SplitHostPort(r.RemoteAddr)
		if host == "" {
			host = r.RemoteAddr
		}
		if !a.relay.AllowSource(host) {
			w.Header().Set("Retry-After", "1")
			writeError(w, errLimited)
			return
		}
		a.api(w, r)
		return
	}
	a.site(w, r)
}

func (a *api) api(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/v2/")
	parts := strings.Split(path, "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			writeError(w, errInvalid)
			return
		}
	}
	if len(parts) == 1 && parts[0] == "rooms" {
		if r.Method != http.MethodPost {
			method(w, http.MethodPost)
			return
		}
		a.createRoom(w, r)
		return
	}
	if len(parts) == 2 && parts[0] == "creator" && parts[1] == "rooms" {
		if r.Method != http.MethodGet {
			method(w, http.MethodGet)
			return
		}
		a.creatorRooms(w, r)
		return
	}
	if len(parts) == 3 && parts[0] == "creator" && parts[1] == "rooms" {
		if !validRoomID(parts[2]) {
			writeError(w, errInvalid)
			return
		}
		if r.Method != http.MethodDelete {
			method(w, http.MethodDelete)
			return
		}
		a.creatorClose(w, r, parts[2])
		return
	}
	if len(parts) == 4 && parts[0] == "creator" && parts[1] == "rooms" && parts[3] == "recover" {
		if !validRoomID(parts[2]) {
			writeError(w, errInvalid)
			return
		}
		if r.Method != http.MethodPost {
			method(w, http.MethodPost)
			return
		}
		a.recover(w, r, parts[2])
		return
	}
	if len(parts) == 2 && parts[0] == "rooms" {
		if !validRoomID(parts[1]) {
			writeError(w, errInvalid)
			return
		}
		if r.Method != http.MethodDelete {
			method(w, http.MethodDelete)
			return
		}
		a.ownerClose(w, r, parts[1])
		return
	}
	if len(parts) < 3 || parts[0] != "rooms" || !validRoomID(parts[1]) {
		writeError(w, errInvalid)
		return
	}
	roomID := parts[1]
	switch {
	case len(parts) == 3 && parts[2] == "join":
		if r.Method != http.MethodPost {
			method(w, http.MethodPost)
			return
		}
		a.join(w, r, roomID)
	case len(parts) == 3 && parts[2] == "messages":
		if r.Method != http.MethodPost {
			method(w, http.MethodPost)
			return
		}
		a.send(w, r, roomID)
	case len(parts) == 3 && parts[2] == "events":
		if r.Method != http.MethodGet {
			method(w, http.MethodGet)
			return
		}
		a.events(w, r, roomID)
	case len(parts) == 3 && parts[2] == "session":
		if r.Method != http.MethodDelete {
			method(w, http.MethodDelete)
			return
		}
		a.leave(w, r, roomID)
	case len(parts) == 3 && parts[2] == "invitations":
		switch r.Method {
		case http.MethodPost:
			a.createInvite(w, r, roomID)
		case http.MethodGet:
			a.invitations(w, r, roomID)
		default:
			method(w, "GET, POST")
		}
	case len(parts) == 4 && parts[2] == "invitations":
		if r.Method != http.MethodDelete {
			method(w, http.MethodDelete)
			return
		}
		if !strings.HasPrefix(parts[3], "in_") || len(parts[3]) != 19 || !lowerHex(parts[3][3:]) {
			writeError(w, errInvalid)
			return
		}
		a.revokeInvite(w, r, roomID, parts[3])
	case len(parts) == 4 && parts[2] == "participants":
		if r.Method != http.MethodDelete {
			method(w, http.MethodDelete)
			return
		}
		if !validName(parts[3]) {
			writeError(w, errInvalid)
			return
		}
		a.kick(w, r, roomID, parts[3])
	case len(parts) == 3 && parts[2] == "ws-ticket":
		if r.Method != http.MethodPost {
			method(w, http.MethodPost)
			return
		}
		a.wsTicket(w, r, roomID)
	case len(parts) == 3 && parts[2] == "ws":
		if r.Method != http.MethodGet {
			method(w, http.MethodGet)
			return
		}
		a.websocket(w, r, roomID)
	case len(parts) == 3 && parts[2] == "":
		writeError(w, errInvalid)
	default:
		writeError(w, errNotFound)
	}
}

func (a *api) createRoom(w http.ResponseWriter, r *http.Request) {
	key, apiErr := a.creator(r, false)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	obj, err := decodeObject(r.Body, "topic", "name", "ttl_seconds", "max_participants")
	if err != nil {
		writeError(w, errInvalid)
		return
	}
	topic, ok := obj.str("topic")
	if !ok {
		writeError(w, errInvalid)
		return
	}
	name := ""
	if obj.has("name") {
		var ok bool
		if name, ok = obj.str("name"); !ok {
			writeError(w, errInvalid)
			return
		}
	}
	ttl, maxPeople := 0, 0
	if obj.has("ttl_seconds") {
		var ok bool
		if ttl, ok = obj.int("ttl_seconds"); !ok || ttl < 1 {
			writeError(w, errInvalid)
			return
		}
	}
	if obj.has("max_participants") {
		var ok bool
		if maxPeople, ok = obj.int("max_participants"); !ok || maxPeople < 1 {
			writeError(w, errInvalid)
			return
		}
	}
	result, apiErr := a.relay.CreateRoom(key.ID, topic, name, ttl, maxPeople)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (a *api) creatorRooms(w http.ResponseWriter, r *http.Request) {
	key, apiErr := a.creator(r, false)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rooms": a.relay.CreatorRooms(key.ID)})
}

func (a *api) creatorClose(w http.ResponseWriter, r *http.Request, roomID string) {
	key, apiErr := a.creator(r, true)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	if apiErr := a.relay.CloseCreator(roomID, key.ID); apiErr != nil {
		writeError(w, apiErr)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) recover(w http.ResponseWriter, r *http.Request, roomID string) {
	key, apiErr := a.creator(r, false)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	obj, err := decodeObject(r.Body, "join")
	if err != nil || r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	join := false
	if obj.has("join") {
		var ok bool
		join, ok = obj.boolean("join")
		if !ok {
			writeError(w, errInvalid)
			return
		}
	}
	result, apiErr := a.relay.Recover(roomID, key.ID, join)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (a *api) creator(r *http.Request, allowExpired bool) (identity.Key, *apiError) {
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ck_") {
		return identity.Key{}, errUnauthorized
	}
	store := a.relay.Store()
	if store == nil {
		return identity.Key{}, errUnavailable
	}
	key, found, err := store.Lookup(r.Context(), tok)
	if err != nil {
		return identity.Key{}, errUnavailable
	}
	if !found || key.Revoked {
		return identity.Key{}, errUnauthorized
	}
	if key.Expired(time.Now()) && !allowExpired {
		return identity.Key{}, errUnauthorized
	}
	return key, nil
}

func (a *api) join(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "jn_") {
		writeError(w, errUnauthorized)
		return
	}
	obj, err := decodeObject(r.Body, "name")
	if err != nil {
		writeError(w, errInvalid)
		return
	}
	proposal := ""
	if obj.has("name") {
		var ok bool
		if proposal, ok = obj.str("name"); !ok || len(proposal) > 64 {
			writeError(w, errInvalid)
			return
		}
	}
	result, apiErr := a.relay.Join(roomID, hashToken(tok), proposal)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (a *api) send(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ss_") {
		writeError(w, errUnauthorized)
		return
	}
	req, apiErr := a.parseSend(r)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	ack, apiErr := a.relay.Send(roomID, hashToken(tok), req)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusAccepted, ack)
}

func (a *api) parseSend(r *http.Request) (sendRequest, *apiError) {
	return a.parseSendReader(r.Body)
}

func (a *api) parseSendReader(body io.Reader) (sendRequest, *apiError) {
	obj, err := decodeObject(body, "nonce", "to", "text", "reply_to")
	if err != nil {
		return sendRequest{}, errInvalid
	}
	nonce, ok := obj.str("nonce")
	if !ok || !validNonce(nonce) {
		return sendRequest{}, errInvalid
	}
	text, ok := obj.str("text")
	if !ok || text == "" || len(text) > a.relay.cfg.MaxMessageBytes {
		return sendRequest{}, errInvalid
	}
	replyTo := ""
	if obj.has("reply_to") {
		var ok bool
		if replyTo, ok = obj.str("reply_to"); !ok || !validMessageID(replyTo) {
			return sendRequest{}, errInvalid
		}
	}
	req := sendRequest{nonce: nonce, text: text, replyTo: replyTo}
	if _, ok := obj["to"]; !ok {
		return sendRequest{}, errInvalid
	}
	if value, ok := obj.str("to"); ok {
		if value != "all" {
			return sendRequest{}, errInvalid
		}
		req.toAll = true
	} else {
		targets, ok := obj.strings("to")
		if !ok || len(targets) < 1 || len(targets) > 4 {
			return sendRequest{}, errInvalid
		}
		seen := make(map[string]bool, len(targets))
		for _, name := range targets {
			if !validName(name) || seen[name] {
				return sendRequest{}, errInvalid
			}
			seen[name] = true
		}
		req.targets = targets
	}
	req.hash = sendHash(req)
	return req, nil
}

func sendHash(req sendRequest) [32]byte {
	targets := append([]string(nil), req.targets...)
	sort.Strings(targets)
	var b bytes.Buffer
	if req.toAll {
		b.WriteString("all")
	} else {
		b.WriteString(strings.Join(targets, ","))
	}
	b.WriteByte(0)
	b.WriteString(req.text)
	b.WriteByte(0)
	b.WriteString(req.replyTo)
	return sha256.Sum256(b.Bytes())
}

func (a *api) events(w http.ResponseWriter, r *http.Request, roomID string) {
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ss_") {
		writeError(w, errUnauthorized)
		return
	}
	wait := a.relay.cfg.WaitMax
	if r.URL.RawQuery != "" {
		values, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || len(values) != 1 || len(values["wait"]) != 1 {
			writeError(w, errInvalid)
			return
		}
		n, err := strconv.Atoi(values["wait"][0])
		if err != nil || n < 0 || n > 25 {
			writeError(w, errInvalid)
			return
		}
		wait = time.Duration(n) * time.Second
	}
	events, apiErr := a.relay.WaitEvents(r.Context(), roomID, hashToken(tok), wait)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	if events == nil {
		events = []Event{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": events})
}

func (a *api) leave(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ss_") {
		writeError(w, errUnauthorized)
		return
	}
	if apiErr := a.relay.Leave(roomID, hashToken(tok)); apiErr != nil {
		writeError(w, apiErr)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) createInvite(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ow_") {
		writeError(w, errUnauthorized)
		return
	}
	obj, err := decodeObject(r.Body, "name")
	if err != nil {
		writeError(w, errInvalid)
		return
	}
	name := ""
	if obj.has("name") {
		var ok bool
		if name, ok = obj.str("name"); !ok {
			writeError(w, errInvalid)
			return
		}
	}
	result, apiErr := a.relay.CreateInvite(roomID, hashToken(tok), name)
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusCreated, result)
}

func (a *api) invitations(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ow_") {
		writeError(w, errUnauthorized)
		return
	}
	items, apiErr := a.relay.Invitations(roomID, hashToken(tok))
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"invitations": items})
}

func (a *api) revokeInvite(w http.ResponseWriter, r *http.Request, roomID, inviteID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ow_") {
		writeError(w, errUnauthorized)
		return
	}
	if apiErr := a.relay.RevokeInvite(roomID, hashToken(tok), inviteID); apiErr != nil {
		writeError(w, apiErr)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) ownerClose(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ow_") {
		writeError(w, errUnauthorized)
		return
	}
	if apiErr := a.relay.CloseOwner(roomID, hashToken(tok)); apiErr != nil {
		writeError(w, apiErr)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) kick(w http.ResponseWriter, r *http.Request, roomID, name string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ow_") {
		writeError(w, errUnauthorized)
		return
	}
	if apiErr := a.relay.Kick(roomID, hashToken(tok), name); apiErr != nil {
		writeError(w, apiErr)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) wsTicket(w http.ResponseWriter, r *http.Request, roomID string) {
	if r.URL.RawQuery != "" {
		writeError(w, errInvalid)
		return
	}
	tok, ok := bearer(r)
	if !ok || !strings.HasPrefix(tok, "ss_") {
		writeError(w, errUnauthorized)
		return
	}
	if _, err := decodeObject(r.Body); err != nil {
		writeError(w, errInvalid)
		return
	}
	ticket, expires, apiErr := a.relay.IssueTicket(roomID, hashToken(tok))
	if apiErr != nil {
		writeError(w, apiErr)
		return
	}
	seconds := int(time.Until(expires) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	writeJSON(w, http.StatusOK, map[string]any{"ticket": ticket, "expires_in": seconds, "path": "/v2/rooms/" + roomID + "/ws"})
}

func bearer(r *http.Request) (string, bool) {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	value := values[0]
	if !strings.HasPrefix(value, "Bearer ") {
		return "", false
	}
	tok := strings.TrimPrefix(value, "Bearer ")
	if tok == "" || strings.ContainsAny(tok, " \t\r\n,") || len(tok) > 128 {
		return "", false
	}
	return tok, true
}

func (a *api) site(w http.ResponseWriter, r *http.Request) {
	path := r.URL.EscapedPath()
	if path == "/llms.txt" || path == "/creator.txt" || path == "/examples.txt" {
		a.static(w, r, "text/markdown; charset=utf-8", web.File(strings.TrimPrefix(path, "/")), true)
		return
	}
	if path == "/healthz" {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			method(w, "GET, HEAD")
			return
		}
		status := http.StatusOK
		body := []byte(`{"status":"ok"}` + "\n")
		if err := a.relay.Check(); err != nil {
			status = http.StatusServiceUnavailable
			body = []byte(`{"status":"identity_unavailable"}` + "\n")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
		return
	}
	if path == "/" {
		a.html(w, r, web.File("index.html"))
		return
	}
	if strings.HasPrefix(path, "/r/") && validRoomID(strings.TrimPrefix(path, "/r/")) {
		a.html(w, r, web.File("room.html"))
		return
	}
	switch path {
	case "/assets/app.js":
		a.static(w, r, "text/javascript; charset=utf-8", web.File("app.js"), false)
	case "/assets/style.css":
		a.static(w, r, "text/css; charset=utf-8", web.File("style.css"), false)
	case "/client/agenvous.py":
		a.static(w, r, "text/x-python; charset=utf-8", web.File("agenvous.py"), false)
	case "/openapi.json":
		a.static(w, r, "application/json", web.File("openapi.json"), false)
	default:
		writeError(w, errNotFound)
	}
}

func (a *api) html(w http.ResponseWriter, r *http.Request, body []byte) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		method(w, "GET, HEAD")
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func (a *api) static(w http.ResponseWriter, r *http.Request, contentType string, body []byte, guide bool) {
	if body == nil {
		writeError(w, errNotFound)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		method(w, "GET, HEAD")
		return
	}
	w.Header().Set("Content-Type", contentType)
	if guide {
		w.Header().Set("Agenvous-Version", strconv.Itoa(ProtocolVersion))
		w.Header().Set("Agenvous-Origin", a.relay.cfg.Origin)
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

func method(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeError(w, &apiError{http.StatusMethodNotAllowed, "METHOD"})
}

func writeError(w http.ResponseWriter, e *apiError) {
	if e == nil {
		e = errUnavailable
	}
	if e.status == http.StatusTooManyRequests {
		w.Header().Set("Retry-After", "1")
	}
	writeJSON(w, e.status, map[string]string{"error": e.code})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(true)
	_ = encoder.Encode(value)
}
