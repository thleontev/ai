package relay

import (
	"context"
	"sync"
	"time"

	"github.com/Agenvous/agenvous/internal/identity"
)

type sessionState int

const (
	sessionActive sessionState = iota
	sessionLeft
	sessionRevoked
)

type inviteState int

const (
	inviteActive inviteState = iota
	inviteRevoked
)

type participant struct {
	id      string
	name    string
	owner   bool
	invite  *invite
	joined  time.Time
	queue   []Event
	session *session
	send    bucket
}

type session struct {
	hash      [32]byte
	p         *participant
	state     sessionState
	lastSeen  time.Time
	receiving bool
	ws        bool
}

type invite struct {
	id         string
	hash       [32]byte
	name       string
	joinedName string
	state      inviteState
}

type dedupKey struct {
	sender string
	nonce  string
}

type dedupEntry struct {
	request [32]byte
	msgID   string
	public  bool
	targets []string // participant IDs, not reusable display names
	replyTo string
	expires time.Time
}

type replyMeta struct {
	sender   string
	public   bool
	visible  map[string]bool
	repliers map[string]bool
	expires  time.Time
}

type ticket struct {
	hash    [32]byte
	session [32]byte
	expires time.Time
	used    bool
}

type room struct {
	id        string
	topic     string
	creator   string
	ownerName string
	ownerHash [32]byte
	created   time.Time
	expires   time.Time
	maxPeople int

	participants map[string]*participant
	order        []string
	byName       map[string]*participant
	used         map[string]bool
	reserved     map[string]string
	sessions     map[[32]byte]*session
	invites      map[string]*invite
	inviteHash   map[[32]byte]*invite
	issued       int
	dedup        map[dedupKey]*dedupEntry
	replies      map[string]*replyMeta
	replyOrder   []string
	tickets      map[[32]byte]*ticket
	notify       chan struct{}
	send         bucket
	closed       bool
}

type bucket struct {
	tokens float64
	last   time.Time
}

type tombstone struct {
	until   time.Time
	creator string
}

func (b *bucket) allow(now time.Time, rate, burst float64) bool {
	if b.last.IsZero() {
		b.tokens = burst
	}
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens += elapsed * rate
		if b.tokens > burst {
			b.tokens = burst
		}
	}
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// Relay owns all ephemeral state. A single lock keeps admission, delivery and
// cleanup atomic; long waits never hold it.
type Relay struct {
	cfg   Config
	store *identity.Store
	now   func() time.Time

	mu           sync.Mutex
	rooms        map[string]*room
	tomb         map[string]tombstone
	sources      map[string]*bucket
	sourceBypass bucket
	sessions     int
	sockets      int
}

func New(cfg Config, store *identity.Store) (*Relay, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &Relay{
		cfg: cfg, store: store, now: time.Now,
		rooms: make(map[string]*room), tomb: make(map[string]tombstone), sources: make(map[string]*bucket),
	}, nil
}

func (r *Relay) Config() Config { return r.cfg }

func (r *Relay) signalLocked(rm *room) {
	close(rm.notify)
	rm.notify = make(chan struct{})
}

func (r *Relay) AllowSource(source string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sourceBucket(source).allow(r.now(), r.cfg.SourceRate, r.cfg.SourceBurst)
}

func (r *Relay) sourceBucket(source string) *bucket {
	if b := r.sources[source]; b != nil {
		return b
	}
	if len(r.sources) >= r.cfg.MaxSources {
		return &r.sourceBypass
	}
	b := &bucket{}
	r.sources[source] = b
	return b
}

func (r *Relay) lookupRoomLocked(id string) (*room, bool) {
	now := r.now()
	if rm := r.rooms[id]; rm != nil {
		if !now.Before(rm.expires) {
			r.closeLocked(rm)
			return nil, true
		}
		return rm, true
	}
	t, ok := r.tomb[id]
	return nil, ok && now.Before(t.until)
}

func (r *Relay) tombCreatorLocked(id string) (string, bool) {
	t, ok := r.tomb[id]
	if !ok || !r.now().Before(t.until) {
		return "", false
	}
	return t.creator, true
}

func (r *Relay) closeLocked(rm *room) {
	if rm.closed {
		return
	}
	rm.closed = true
	for h, s := range rm.sessions {
		if s.state == sessionActive {
			s.state = sessionRevoked
			s.receiving = false
			r.sessions--
		}
		delete(rm.sessions, h)
	}
	rm.participants = make(map[string]*participant)
	rm.byName = make(map[string]*participant)
	rm.order = nil
	rm.dedup = nil
	rm.replies = nil
	rm.replyOrder = nil
	rm.tickets = nil
	rm.invites = nil
	rm.inviteHash = nil
	delete(r.rooms, rm.id)
	r.signalLocked(rm)
	until := r.now().Add(10 * time.Minute)
	r.tomb[rm.id] = tombstone{until: until, creator: rm.creator}
	if len(r.tomb) > 4*r.cfg.MaxRooms {
		for id, tomb := range r.tomb {
			if !r.now().Before(tomb.until) {
				delete(r.tomb, id)
			}
		}
		if len(r.tomb) > 4*r.cfg.MaxRooms {
			for id := range r.tomb {
				delete(r.tomb, id)
				break
			}
		}
	}
}

func (r *Relay) addParticipantLocked(rm *room, id, name string, owner bool) *participant {
	p := &participant{id: id, name: name, owner: owner, joined: r.now()}
	rm.participants[p.id] = p
	rm.order = append(rm.order, p.id)
	rm.byName[name] = p
	rm.used[name] = true
	if !owner {
		delete(rm.reserved, name)
	}
	r.sessions++
	return p
}

func (r *Relay) newSessionLocked(rm *room, p *participant, tok string) {
	h := hashToken(tok)
	s := &session{hash: h, p: p, lastSeen: r.now()}
	rm.sessions[h] = s
	p.session = s
}

func (r *Relay) endSessionLocked(rm *room, s *session, state sessionState) {
	if s == nil || s.state != sessionActive {
		return
	}
	s.state = state
	s.receiving = false
	r.sessions--
	delete(rm.sessions, s.hash)
	p := s.p
	if rm.participants[p.id] == p {
		delete(rm.participants, p.id)
		if rm.byName[p.name] == p {
			delete(rm.byName, p.name)
		}
		for i, id := range rm.order {
			if id == p.id {
				rm.order = append(rm.order[:i], rm.order[i+1:]...)
				break
			}
		}
		p.queue = nil
		r.broadcastLocked(rm, Event{Type: "left", Name: p.name}, nil)
	}
	r.signalLocked(rm)
}

func (r *Relay) broadcastLocked(rm *room, ev Event, except *participant) {
	for _, id := range append([]string(nil), rm.order...) {
		p := rm.participants[id]
		if p == nil || p == except {
			continue
		}
		if len(p.queue) >= r.cfg.QueueDepth {
			r.endSessionLocked(rm, p.session, sessionRevoked)
			continue
		}
		p.queue = append(p.queue, ev)
	}
	r.signalLocked(rm)
}

func (r *Relay) sessionLocked(rm *room, h [32]byte) (*session, *apiError) {
	s := rm.sessions[h]
	if s == nil {
		return nil, errUnauthorized
	}
	if s.state != sessionActive {
		return nil, errUnauthorized
	}
	if r.now().Sub(s.lastSeen) > r.cfg.Lease {
		r.endSessionLocked(rm, s, sessionRevoked)
		return nil, errUnauthorized
	}
	return s, nil
}

func (r *Relay) ownerLocked(rm *room, h [32]byte) bool {
	return equalHash(rm.ownerHash, h)
}

func (r *Relay) rosterLocked(rm *room) []string {
	names := make([]string, 0, len(rm.order))
	for _, id := range rm.order {
		if p := rm.participants[id]; p != nil {
			names = append(names, p.name)
		}
	}
	return names
}

func (r *Relay) activeInvitesLocked(rm *room) int {
	n := 0
	for _, inv := range rm.invites {
		if inv.state == inviteActive {
			n++
		}
	}
	return n
}

func (r *Relay) Sweep() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	for _, rm := range r.rooms {
		if !now.Before(rm.expires) {
			r.closeLocked(rm)
			continue
		}
		for _, s := range rm.sessions {
			if s.state == sessionActive && now.Sub(s.lastSeen) > r.cfg.Lease {
				r.endSessionLocked(rm, s, sessionRevoked)
			}
		}
		for key, d := range rm.dedup {
			if !now.Before(d.expires) {
				delete(rm.dedup, key)
			}
		}
		for h, t := range rm.tickets {
			if !now.Before(t.expires) || t.used {
				delete(rm.tickets, h)
			}
		}
	}
	for id, tomb := range r.tomb {
		if !now.Before(tomb.until) {
			delete(r.tomb, id)
		}
	}
	for source, b := range r.sources {
		if now.Sub(b.last) > 2*time.Minute {
			delete(r.sources, source)
		}
	}
}

func (r *Relay) Check() error {
	if r.store == nil {
		return nil
	}
	return r.store.Check(context.Background())
}

func (r *Relay) Store() *identity.Store { return r.store }
