package relay

import (
	"context"
	"sort"
	"strings"
	"time"
)

type createResult struct {
	RoomID       string   `json:"room_id"`
	Session      string   `json:"session"`
	Self         string   `json:"self"`
	Owner        string   `json:"owner"`
	Participants []string `json:"participants"`
	ExpiresAt    string   `json:"expires_at"`
	LeaseSeconds int      `json:"lease_seconds"`
	OwnerKey     string   `json:"owner_key,omitempty"`
}

type joinResult struct {
	RoomID       string   `json:"room_id"`
	Session      string   `json:"session"`
	Self         string   `json:"self"`
	Owner        string   `json:"owner"`
	Participants []string `json:"participants"`
	ExpiresAt    string   `json:"expires_at"`
	LeaseSeconds int      `json:"lease_seconds"`
}

type inviteResult struct {
	InviteID  string `json:"invite_id"`
	InviteURL string `json:"invite_url"`
	ExpiresAt string `json:"expires_at"`
	Name      string `json:"name,omitempty"`
}

type sendRequest struct {
	nonce   string
	toAll   bool
	targets []string
	text    string
	replyTo string
	hash    [32]byte
}

type Event struct {
	Type    string   `json:"type"`
	ID      string   `json:"id,omitempty"`
	From    string   `json:"from,omitempty"`
	To      []string `json:"to,omitempty"`
	Text    string   `json:"text,omitempty"`
	ReplyTo string   `json:"reply_to,omitempty"`
	Name    string   `json:"name,omitempty"`
}

type ackResult struct {
	Type  string `json:"type"`
	Nonce string `json:"nonce"`
	ID    string `json:"id"`
}

func formatTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05Z") }

func (r *Relay) uniqueRoomIDLocked() (string, *apiError) {
	for i := 0; i < 8; i++ {
		id, err := newToken("rm_", 16)
		if err != nil {
			return "", errUnavailable
		}
		if r.rooms[id] == nil {
			if _, dead := r.tomb[id]; !dead {
				return id, nil
			}
		}
	}
	return "", errUnavailable
}

func (r *Relay) CreateRoom(creator, topic, ownerProposal string, ttlSeconds, maxPeople int) (createResult, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	if ttlSeconds == 0 {
		ttlSeconds = int(r.cfg.DefaultRoomTTL / time.Second)
	}
	if maxPeople == 0 {
		maxPeople = r.cfg.DefaultPeople
	}
	if len(topic) == 0 || len([]rune(topic)) > 128 || strings.ContainsAny(topic, "\r\n\x00") {
		return createResult{}, errInvalid
	}
	if ttlSeconds < 1 || time.Duration(ttlSeconds)*time.Second > r.cfg.MaxRoomTTL ||
		maxPeople < 1 || maxPeople > r.cfg.MaxPeople {
		return createResult{}, errInvalid
	}
	if len(r.rooms) >= r.cfg.MaxRooms || r.sessions >= r.cfg.MaxSessions {
		return createResult{}, errLimited
	}
	own := 0
	for _, rm := range r.rooms {
		if rm.creator == creator {
			own++
		}
	}
	if own >= r.cfg.MaxRoomsPerAuthor {
		return createResult{}, errLimited
	}
	id, apiErr := r.uniqueRoomIDLocked()
	if apiErr != nil {
		return createResult{}, apiErr
	}
	ownerKey, err := newToken("ow_", 16)
	if err != nil {
		return createResult{}, errUnavailable
	}
	participantID, err := newToken("pt_", 8)
	if err != nil {
		return createResult{}, errUnavailable
	}
	sessionToken, err := newToken("ss_", 16)
	if err != nil {
		return createResult{}, errUnavailable
	}
	proposal := normalizeName(ownerProposal)
	if proposal == "" {
		proposal = "owner"
	}
	used := make(map[string]bool)
	ownerName, ok := uniqueName(used, proposal)
	if !ok {
		return createResult{}, errLimited
	}
	used["owner"] = true
	rm := &room{
		id: id, topic: topic, creator: creator, ownerName: ownerName,
		ownerHash: hashToken(ownerKey), created: now,
		expires: now.Add(time.Duration(ttlSeconds) * time.Second), maxPeople: maxPeople,
		participants: make(map[string]*participant), byName: make(map[string]*participant),
		used: used, reserved: make(map[string]string), sessions: make(map[[32]byte]*session),
		invites: make(map[string]*invite), inviteHash: make(map[[32]byte]*invite),
		dedup: make(map[dedupKey]*dedupEntry), replies: make(map[string]*replyMeta),
		tickets: make(map[[32]byte]*ticket), notify: make(chan struct{}),
	}
	p := r.addParticipantLocked(rm, participantID, ownerName, true)
	r.newSessionLocked(rm, p, sessionToken)
	r.rooms[id] = rm
	return createResult{
		RoomID: id, Session: sessionToken, Self: ownerName, Owner: ownerName,
		Participants: r.rosterLocked(rm), ExpiresAt: formatTime(rm.expires),
		LeaseSeconds: int(r.cfg.Lease / time.Second), OwnerKey: ownerKey,
	}, nil
}

func (r *Relay) Join(roomID string, inviteHash [32]byte, proposal string) (joinResult, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known || rm == nil {
		return joinResult{}, errUnauthorized
	}
	inv := rm.inviteHash[inviteHash]
	if inv == nil || inv.state != inviteActive {
		return joinResult{}, errUnauthorized
	}
	r.expireIdleLocked(rm, r.now())
	if inv.joinedName != "" && rm.byName[inv.joinedName] != nil {
		return joinResult{}, errConflict
	}
	if len(rm.participants) >= rm.maxPeople {
		return joinResult{}, errConflict
	}
	if r.sessions >= r.cfg.MaxSessions {
		return joinResult{}, errLimited
	}
	name := inv.joinedName
	if name == "" {
		name = inv.name
	}
	if name == "" {
		name = normalizeName(proposal)
		if name == "" {
			name = "agent"
		}
		var ok bool
		if name, ok = uniqueName(rm.used, name); !ok {
			return joinResult{}, errLimited
		}
	}
	participantID, err := newToken("pt_", 8)
	if err != nil {
		return joinResult{}, errUnavailable
	}
	sessionToken, err := newToken("ss_", 16)
	if err != nil {
		return joinResult{}, errUnavailable
	}
	if !r.now().Before(rm.expires) {
		r.closeLocked(rm)
		return joinResult{}, errUnauthorized
	}
	if inv.state != inviteActive || len(rm.participants) >= rm.maxPeople {
		return joinResult{}, errConflict
	}
	p := r.addParticipantLocked(rm, participantID, name, false)
	r.newSessionLocked(rm, p, sessionToken)
	p.invite = inv
	inv.joinedName = name
	delete(rm.reserved, name)
	if inv.name != "" {
		delete(rm.reserved, inv.name)
	}
	r.broadcastLocked(rm, Event{Type: "joined", Name: name}, p)
	return joinResult{
		RoomID: rm.id, Session: sessionToken, Self: name, Owner: rm.ownerName,
		Participants: r.rosterLocked(rm), ExpiresAt: formatTime(rm.expires),
		LeaseSeconds: int(r.cfg.Lease / time.Second),
	}, nil
}

func (r *Relay) CreateInvite(roomID string, ownerHash [32]byte, proposal string) (inviteResult, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return inviteResult{}, errUnauthorized
	}
	if rm == nil {
		return inviteResult{}, errUnauthorized
	}
	if !r.ownerLocked(rm, ownerHash) {
		return inviteResult{}, errUnauthorized
	}
	if rm.issued >= r.cfg.MaxInvites || r.activeInvitesLocked(rm) >= r.cfg.MaxInvitesActive {
		return inviteResult{}, errLimited
	}
	name := ""
	if proposal != "" {
		name = normalizeName(proposal)
		if name == "" {
			return inviteResult{}, errInvalid
		}
		var ok bool
		if name, ok = uniqueName(rm.used, name); !ok {
			return inviteResult{}, errLimited
		}
	}
	id, err := newToken("in_", 8)
	if err != nil {
		return inviteResult{}, errUnavailable
	}
	tok, err := newToken("jn_", 16)
	if err != nil {
		return inviteResult{}, errUnavailable
	}
	if !r.now().Before(rm.expires) {
		r.closeLocked(rm)
		return inviteResult{}, errUnauthorized
	}
	if name != "" {
		rm.used[name] = true
	}
	h := hashToken(tok)
	inv := &invite{id: id, hash: h, name: name, state: inviteActive}
	rm.invites[id] = inv
	rm.inviteHash[h] = inv
	rm.issued++
	if name != "" {
		rm.reserved[name] = id
	}
	return inviteResult{InviteID: id, InviteURL: r.cfg.Origin + "/r/" + rm.id + "#" + tok, ExpiresAt: formatTime(rm.expires), Name: name}, nil
}

func (r *Relay) Invitations(roomID string, ownerHash [32]byte) ([]map[string]any, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return nil, errUnauthorized
	}
	if rm == nil {
		return nil, errUnauthorized
	}
	if !r.ownerLocked(rm, ownerHash) {
		return nil, errUnauthorized
	}
	now := r.now()
	out := make([]map[string]any, 0)
	for _, inv := range rm.invites {
		state := "waiting"
		if inv.state == inviteRevoked {
			state = "revoked"
		} else if inv.joinedName != "" {
			state = "disconnected"
			if p := rm.byName[inv.joinedName]; p != nil && p.invite == inv && r.targetFreshLocked(p, now) {
				state = "connected"
			}
		}
		item := map[string]any{"invite_id": inv.id, "expires_at": formatTime(rm.expires), "state": state}
		if inv.name != "" {
			item["name"] = inv.name
		}
		if inv.joinedName != "" {
			item["joined_name"] = inv.joinedName
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["invite_id"].(string) < out[j]["invite_id"].(string) })
	return out, nil
}

func (r *Relay) RevokeInvite(roomID string, ownerHash [32]byte, inviteID string) *apiError {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return errUnauthorized
	}
	if rm == nil {
		return errUnauthorized
	}
	if !r.ownerLocked(rm, ownerHash) {
		return errUnauthorized
	}
	inv := rm.invites[inviteID]
	if inv == nil || inv.state != inviteActive {
		return errGone
	}
	r.revokeInviteLocked(rm, inv)
	return nil
}

func (r *Relay) revokeInviteLocked(rm *room, inv *invite) {
	inv.state = inviteRevoked
	delete(rm.inviteHash, inv.hash)
	delete(rm.reserved, inv.name)
	if p := rm.byName[inv.joinedName]; p != nil && p.invite == inv {
		r.endSessionLocked(rm, p.session, sessionRevoked)
	}
}

func (r *Relay) Leave(roomID string, sessionHash [32]byte) *apiError {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return errUnauthorized
	}
	if rm == nil {
		return errUnauthorized
	}
	s, apiErr := r.sessionLocked(rm, sessionHash)
	if apiErr != nil {
		return apiErr
	}
	r.endSessionLocked(rm, s, sessionLeft)
	return nil
}

func (r *Relay) Kick(roomID string, ownerHash [32]byte, name string) *apiError {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return errUnauthorized
	}
	if rm == nil {
		return errUnauthorized
	}
	if !r.ownerLocked(rm, ownerHash) {
		return errUnauthorized
	}
	p := rm.byName[name]
	if p == nil {
		return errConflict
	}
	if p.owner {
		return errForbidden
	}
	if p.invite == nil {
		return errConflict
	}
	r.revokeInviteLocked(rm, p.invite)
	return nil
}

func (r *Relay) CloseOwner(roomID string, ownerHash [32]byte) *apiError {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return errUnauthorized
	}
	if rm == nil {
		return errUnauthorized
	}
	if !r.ownerLocked(rm, ownerHash) {
		return errUnauthorized
	}
	r.closeLocked(rm)
	return nil
}

func (r *Relay) CloseCreator(roomID, creator string) *apiError {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return errForbidden
	}
	if rm == nil {
		if c, ok := r.tombCreatorLocked(roomID); ok && c == creator {
			return errGone
		}
		return errForbidden
	}
	if rm.creator != creator {
		return errForbidden
	}
	r.closeLocked(rm)
	return nil
}

type recoverResult struct {
	RoomID       string   `json:"room_id"`
	OwnerKey     string   `json:"owner_key"`
	Owner        string   `json:"owner"`
	ExpiresAt    string   `json:"expires_at"`
	Session      string   `json:"session,omitempty"`
	Self         string   `json:"self,omitempty"`
	Participants []string `json:"participants,omitempty"`
	LeaseSeconds int      `json:"lease_seconds,omitempty"`
}

func (r *Relay) Recover(roomID, creator string, join bool) (recoverResult, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return recoverResult{}, errForbidden
	}
	if rm == nil {
		if c, ok := r.tombCreatorLocked(roomID); ok && c == creator {
			return recoverResult{}, errGone
		}
		return recoverResult{}, errForbidden
	}
	if rm.creator != creator {
		return recoverResult{}, errForbidden
	}
	oldOwner := rm.byName[rm.ownerName]
	activeAfterRotate := len(rm.participants)
	if oldOwner != nil {
		activeAfterRotate--
	}
	if join && activeAfterRotate >= rm.maxPeople {
		return recoverResult{}, errConflict
	}
	ownerKey, err := newToken("ow_", 16)
	if err != nil {
		return recoverResult{}, errUnavailable
	}
	participantID, sessionToken := "", ""
	if join {
		if oldOwner == nil && r.sessions >= r.cfg.MaxSessions {
			return recoverResult{}, errLimited
		}
		if participantID, err = newToken("pt_", 8); err != nil {
			return recoverResult{}, errUnavailable
		}
		if sessionToken, err = newToken("ss_", 16); err != nil {
			return recoverResult{}, errUnavailable
		}
	}
	if !r.now().Before(rm.expires) {
		r.closeLocked(rm)
		return recoverResult{}, errGone
	}
	if oldOwner != nil {
		r.endSessionLocked(rm, oldOwner.session, sessionRevoked)
	}
	rm.ownerHash = hashToken(ownerKey)
	out := recoverResult{RoomID: rm.id, OwnerKey: ownerKey, Owner: rm.ownerName, ExpiresAt: formatTime(rm.expires)}
	if join {
		p := r.addParticipantLocked(rm, participantID, rm.ownerName, true)
		r.newSessionLocked(rm, p, sessionToken)
		r.broadcastLocked(rm, Event{Type: "joined", Name: p.name}, p)
		out.Session, out.Self = sessionToken, p.name
		out.Participants = r.rosterLocked(rm)
		out.LeaseSeconds = int(r.cfg.Lease / time.Second)
	}
	return out, nil
}

func (r *Relay) Send(roomID string, sessionHash [32]byte, req sendRequest) (ackResult, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return ackResult{}, errUnauthorized
	}
	if rm == nil {
		return ackResult{}, errUnauthorized
	}
	s, apiErr := r.sessionLocked(rm, sessionHash)
	if apiErr != nil {
		return ackResult{}, apiErr
	}
	if req.hash == ([32]byte{}) {
		req.hash = sendHash(req)
	}
	return r.sendLocked(rm, s, req)
}

func (r *Relay) sendLocked(rm *room, s *session, req sendRequest) (ackResult, *apiError) {
	now := r.now()
	r.expireIdleLocked(rm, now)
	if s.state != sessionActive || rm.sessions[s.hash] != s {
		return ackResult{}, errUnauthorized
	}
	key := dedupKey{sender: s.p.id, nonce: req.nonce}
	if d := rm.dedup[key]; d != nil {
		if now.Before(d.expires) {
			if d.request != req.hash || d.replyTo != req.replyTo {
				return ackResult{}, errConflict
			}
			if !r.dedupTargetsActiveLocked(rm, s, d) {
				return ackResult{}, errConflict
			}
			s.lastSeen = now
			return ackResult{Type: "ack", Nonce: req.nonce, ID: d.msgID}, nil
		}
		delete(rm.dedup, key)
	}
	if !s.p.send.allow(now, r.cfg.SendRate, r.cfg.SendBurst) || !rm.send.allow(now, r.cfg.RoomRate, r.cfg.RoomBurst) {
		return ackResult{}, errLimited
	}
	var recipients []*participant
	if req.toAll {
		for _, id := range append([]string(nil), rm.order...) {
			if p := rm.participants[id]; p != nil && p != s.p && r.targetFreshLocked(p, now) {
				recipients = append(recipients, p)
			}
		}
	} else {
		if len(req.targets) < 1 || len(req.targets) > 4 || len(req.targets) > rm.maxPeople-1 {
			return ackResult{}, errInvalid
		}
		for _, name := range req.targets {
			p := rm.byName[name]
			if p == nil {
				return ackResult{}, errConflict
			}
			if p == s.p {
				return ackResult{}, errInvalid
			}
			if !r.targetFreshLocked(p, now) {
				return ackResult{}, errConflict
			}
			recipients = append(recipients, p)
		}
	}
	if req.replyTo != "" {
		meta := rm.replies[req.replyTo]
		if meta == nil || !now.Before(meta.expires) || !meta.repliers[s.p.id] {
			return ackResult{}, errConflict
		}
		if req.toAll && !meta.public {
			return ackResult{}, errConflict
		}
		if !req.toAll {
			for _, p := range recipients {
				if !meta.visible[p.id] {
					return ackResult{}, errConflict
				}
			}
		}
	}
	for _, p := range recipients {
		if len(p.queue) >= r.cfg.QueueDepth {
			return ackResult{}, errConflict
		}
	}
	for k, d := range rm.dedup {
		if !now.Before(d.expires) {
			delete(rm.dedup, k)
		}
	}
	if len(rm.dedup) >= r.cfg.DedupMax {
		return ackResult{}, errLimited
	}
	id, err := newToken("msg_", 16)
	if err != nil {
		return ackResult{}, errUnavailable
	}
	for rm.replies[id] != nil {
		id, err = newToken("msg_", 16)
		if err != nil {
			return ackResult{}, errUnavailable
		}
	}
	commitNow := r.now()
	if s.state != sessionActive || rm.sessions[s.hash] != s || commitNow.Sub(s.lastSeen) > r.cfg.Lease {
		return ackResult{}, errUnauthorized
	}
	for _, p := range recipients {
		if rm.participants[p.id] != p || !r.targetFreshLocked(p, commitNow) {
			return ackResult{}, errConflict
		}
	}
	to := req.targets
	if req.toAll {
		to = []string{"all"}
	}
	ev := Event{Type: "message", ID: id, From: s.p.name, To: append([]string(nil), to...), Text: req.text, ReplyTo: req.replyTo}
	for _, p := range recipients {
		p.queue = append(p.queue, ev)
	}
	meta := &replyMeta{sender: s.p.id, public: req.toAll, visible: map[string]bool{s.p.id: true}, repliers: make(map[string]bool), expires: rm.expires}
	for _, p := range recipients {
		meta.visible[p.id] = true
		if !req.toAll || p != s.p {
			meta.repliers[p.id] = true
		}
	}
	rm.replies[id] = meta
	rm.replyOrder = append(rm.replyOrder, id)
	for len(rm.replies) > r.cfg.ReplyMax {
		old := rm.replyOrder[0]
		rm.replyOrder = rm.replyOrder[1:]
		delete(rm.replies, old)
	}
	if len(rm.replyOrder) > 2*r.cfg.ReplyMax {
		kept := rm.replyOrder[:0]
		for _, rid := range rm.replyOrder {
			if rm.replies[rid] != nil {
				kept = append(kept, rid)
			}
		}
		rm.replyOrder = kept
	}
	targetIDs := make([]string, 0, len(recipients))
	for _, p := range recipients {
		targetIDs = append(targetIDs, p.id)
	}
	rm.dedup[key] = &dedupEntry{request: req.hash, msgID: id, public: req.toAll, targets: targetIDs, replyTo: req.replyTo, expires: now.Add(r.cfg.DedupTTL)}
	s.lastSeen = now
	r.signalLocked(rm)
	return ackResult{Type: "ack", Nonce: req.nonce, ID: id}, nil
}

func (r *Relay) targetFreshLocked(p *participant, now time.Time) bool {
	return p != nil && p.session != nil && p.session.state == sessionActive && now.Sub(p.session.lastSeen) <= r.cfg.Lease
}

func (r *Relay) expireIdleLocked(rm *room, now time.Time) {
	for _, id := range append([]string(nil), rm.order...) {
		p := rm.participants[id]
		if p != nil && p.session != nil && p.session.state == sessionActive && now.Sub(p.session.lastSeen) > r.cfg.Lease {
			r.endSessionLocked(rm, p.session, sessionRevoked)
		}
	}
}

func (r *Relay) dedupTargetsActiveLocked(rm *room, s *session, d *dedupEntry) bool {
	if d.replyTo != "" {
		meta := rm.replies[d.replyTo]
		if meta == nil || !r.now().Before(meta.expires) || !meta.repliers[s.p.id] {
			return false
		}
	}
	if d.public {
		return true
	}
	for _, id := range d.targets {
		p := rm.participants[id]
		if p == nil || p == s.p || !r.targetFreshLocked(p, r.now()) {
			return false
		}
	}
	return true
}

func (r *Relay) WaitEvents(ctx context.Context, roomID string, sessionHash [32]byte, wait time.Duration) ([]Event, *apiError) {
	r.mu.Lock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		r.mu.Unlock()
		return nil, errUnauthorized
	}
	if rm == nil {
		r.mu.Unlock()
		return nil, errUnauthorized
	}
	s, apiErr := r.sessionLocked(rm, sessionHash)
	if apiErr != nil {
		r.mu.Unlock()
		return nil, apiErr
	}
	if s.receiving {
		r.mu.Unlock()
		return nil, errConflict
	}
	s.receiving = true
	s.lastSeen = r.now()
	if wait < 0 {
		wait = 0
	}
	if wait > r.cfg.WaitMax {
		wait = r.cfg.WaitMax
	}
	if remaining := rm.expires.Sub(r.now()); remaining < wait {
		wait = remaining
	}
	if wait < 0 {
		wait = 0
	}
	deadline := time.NewTimer(wait)
	defer deadline.Stop()
	for {
		if !r.now().Before(rm.expires) {
			r.closeLocked(rm)
			s.receiving = false
			r.mu.Unlock()
			return nil, errGone
		}
		if s.state != sessionActive || rm.closed {
			s.receiving = false
			r.mu.Unlock()
			return nil, errGone
		}
		s.lastSeen = r.now()
		if len(s.p.queue) != 0 {
			events := append([]Event(nil), s.p.queue...)
			s.p.queue = nil
			s.lastSeen = r.now()
			s.receiving = false
			r.mu.Unlock()
			return events, nil
		}
		if wait <= 0 {
			s.lastSeen = r.now()
			s.receiving = false
			r.mu.Unlock()
			return []Event{}, nil
		}
		notify := rm.notify
		r.mu.Unlock()
		select {
		case <-ctx.Done():
			r.releaseReceiving(rm, s)
			return nil, errUnavailable
		case <-deadline.C:
			r.mu.Lock()
			if !r.now().Before(rm.expires) {
				r.closeLocked(rm)
				r.mu.Unlock()
				return nil, errGone
			}
			if s.state != sessionActive {
				r.mu.Unlock()
				return nil, errGone
			}
			events := append([]Event(nil), s.p.queue...)
			s.p.queue = nil
			s.lastSeen = r.now()
			s.receiving = false
			r.mu.Unlock()
			return events, nil
		case <-notify:
			r.mu.Lock()
			if rm.closed || s.state != sessionActive || !r.now().Before(rm.expires) {
				r.mu.Unlock()
				return nil, errGone
			}
		}
	}
}

func (r *Relay) releaseReceiving(rm *room, s *session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s.receiving {
		s.receiving = false
	}
	if !rm.closed {
		r.signalLocked(rm)
	}
}

func (r *Relay) IssueTicket(roomID string, sessionHash [32]byte) (string, time.Time, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return "", time.Time{}, errUnauthorized
	}
	if rm == nil {
		return "", time.Time{}, errUnauthorized
	}
	s, apiErr := r.sessionLocked(rm, sessionHash)
	if apiErr != nil {
		return "", time.Time{}, apiErr
	}
	if s.receiving {
		return "", time.Time{}, errConflict
	}
	now := r.now()
	active := 0
	for h, t := range rm.tickets {
		if !now.Before(t.expires) || t.used {
			delete(rm.tickets, h)
			continue
		}
		active++
	}
	if active >= 16 {
		return "", time.Time{}, errLimited
	}
	if !r.now().Before(rm.expires) {
		r.closeLocked(rm)
		return "", time.Time{}, errUnauthorized
	}
	tok, err := newToken("ws_", 16)
	if err != nil {
		return "", time.Time{}, errUnavailable
	}
	expires := now.Add(r.cfg.TicketTTL)
	if expires.After(rm.expires) {
		expires = rm.expires
	}
	rm.tickets[hashToken(tok)] = &ticket{hash: hashToken(tok), session: sessionHash, expires: expires}
	return tok, expires, nil
}

// ClaimTicket validates a one-use ticket and reserves the session's single receiver slot.
func (r *Relay) ClaimTicket(roomID string, ticketHash [32]byte) (*session, string, *apiError) {
	r.mu.Lock()
	defer r.mu.Unlock()
	rm, known := r.lookupRoomLocked(roomID)
	if !known {
		return nil, "", errUnauthorized
	}
	if rm == nil {
		return nil, "", errUnauthorized
	}
	t := rm.tickets[ticketHash]
	if t == nil || t.used || !r.now().Before(t.expires) {
		return nil, "", errUnauthorized
	}
	s, apiErr := r.sessionLocked(rm, t.session)
	if apiErr != nil {
		return nil, "", apiErr
	}
	if s.receiving {
		return nil, "", errConflict
	}
	if r.sockets >= r.cfg.MaxSockets {
		return nil, "", errLimited
	}
	t.used = true
	delete(rm.tickets, ticketHash)
	s.receiving = true
	s.ws = true
	s.lastSeen = r.now()
	r.sockets++
	return s, rm.id, nil
}

func (r *Relay) ReleaseSocket(s *session) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if s.ws {
		s.ws = false
		r.sockets--
	}
	if s.receiving {
		s.receiving = false
	}
	s.lastSeen = r.now()
}

func (r *Relay) CreatorRooms(creator string) []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]map[string]any, 0)
	for _, rm := range r.rooms {
		if rm.creator != creator || !r.now().Before(rm.expires) {
			continue
		}
		out = append(out, map[string]any{
			"room_id": rm.id, "topic": rm.topic, "expires_at": formatTime(rm.expires),
			"participants": len(rm.participants),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i]["room_id"].(string) < out[j]["room_id"].(string) })
	return out
}
