package relay

import (
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"time"
)

const (
	ProtocolVersion = 2

	DefaultRoomTTL = 2 * time.Hour
	MaxRoomTTL     = 24 * time.Hour
	DefaultPeople  = 3
	MaxPeople      = 5
	SessionLease   = 90 * time.Second
	MaxWait        = 25 * time.Second
	DedupTTL       = 60 * time.Second
	TicketTTL      = 60 * time.Second

	HardMaxRooms        = 100
	HardMaxRoomsPerUser = 10
	HardMaxSessions     = 100
	HardMaxSockets      = 50
	HardMaxQueueDepth   = 16
	HardMaxSources      = 1000
	HardMaxInvites      = 100
	HardMaxActiveInvite = 20
)

// Config holds bounded resource limits and the exact public origin.
type Config struct {
	Origin string

	MaxRooms          int
	MaxRoomsPerAuthor int
	MaxPeople         int
	DefaultPeople     int
	MaxRoomTTL        time.Duration
	DefaultRoomTTL    time.Duration
	MaxInvites        int
	MaxInvitesActive  int
	MaxMessageBytes   int
	QueueDepth        int
	MaxSessions       int
	MaxSockets        int
	MaxSources        int

	Lease     time.Duration
	WaitMax   time.Duration
	DedupTTL  time.Duration
	TicketTTL time.Duration
	DedupMax  int
	ReplyMax  int

	SourceRate  float64
	SourceBurst float64
	SendRate    float64
	SendBurst   float64
	RoomRate    float64
	RoomBurst   float64
}

func DefaultConfig(origin string) Config {
	return Config{
		Origin:   origin,
		MaxRooms: 100, MaxRoomsPerAuthor: 10, MaxPeople: MaxPeople, DefaultPeople: DefaultPeople,
		MaxRoomTTL: MaxRoomTTL, DefaultRoomTTL: DefaultRoomTTL,
		MaxInvites: 100, MaxInvitesActive: 20, MaxMessageBytes: 4096,
		QueueDepth: 16, MaxSessions: 100, MaxSockets: 50, MaxSources: 1000,
		Lease: SessionLease, WaitMax: MaxWait, DedupTTL: DedupTTL, TicketTTL: TicketTTL,
		DedupMax: 512, ReplyMax: 640,
		SourceRate: 20, SourceBurst: 40, SendRate: 2, SendBurst: 3, RoomRate: 20, RoomBurst: 40,
	}
}

func (c Config) Validate() error {
	u, err := url.Parse(c.Origin)
	if err != nil || u.Host == "" || u.User != nil || u.Opaque != "" || u.Fragment != "" || u.RawQuery != "" ||
		u.Path != "" || c.Origin != u.Scheme+"://"+u.Host {
		return errors.New("origin must be an exact http(s) origin")
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return errors.New("origin must use https")
	}
	if u.Scheme == "http" && !loopbackHost(u.Hostname()) {
		return errors.New("http origin is allowed only on loopback")
	}
	if c.MaxRooms < 1 || c.MaxRooms > HardMaxRooms ||
		c.MaxRoomsPerAuthor < 1 || c.MaxRoomsPerAuthor > HardMaxRoomsPerUser || c.MaxRoomsPerAuthor > c.MaxRooms ||
		c.MaxPeople < 1 || c.MaxPeople > MaxPeople || c.DefaultPeople < 1 || c.DefaultPeople > c.MaxPeople ||
		c.MaxRoomTTL < time.Second || c.MaxRoomTTL > MaxRoomTTL ||
		c.DefaultRoomTTL < time.Second || c.DefaultRoomTTL > c.MaxRoomTTL ||
		c.MaxInvites < 1 || c.MaxInvites > HardMaxInvites ||
		c.MaxInvitesActive < 1 || c.MaxInvitesActive > HardMaxActiveInvite || c.MaxInvitesActive > c.MaxInvites ||
		c.MaxMessageBytes < 32 || c.MaxMessageBytes > 4096 ||
		c.QueueDepth < 4 || c.QueueDepth > HardMaxQueueDepth ||
		c.MaxSessions < 1 || c.MaxSessions > HardMaxSessions ||
		c.MaxSockets < 1 || c.MaxSockets > HardMaxSockets || c.MaxSockets > c.MaxSessions ||
		c.MaxSources < 1 || c.MaxSources > HardMaxSources ||
		c.Lease < 100*time.Millisecond || c.WaitMax < time.Second || c.WaitMax > 25*time.Second ||
		c.DedupTTL < time.Second || c.TicketTTL < time.Second || c.DedupMax < 16 || c.ReplyMax < 16 ||
		c.SourceRate <= 0 || c.SourceBurst < 1 || c.SendRate <= 0 || c.SendBurst < 1 ||
		c.RoomRate <= 0 || c.RoomBurst < 1 {
		return errors.New("limit configuration is outside the supported range")
	}
	return nil
}

func loopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// LoadConfig reads the small deployment surface from the environment.
func LoadConfig() (Config, error) {
	origin := os.Getenv("AGENVOUS_ORIGIN")
	if origin == "" {
		return Config{}, errors.New("AGENVOUS_ORIGIN is required")
	}
	cfg := DefaultConfig(origin)
	for _, setting := range []struct {
		key string
		dst *int
		min int
		max int
	}{
		{"AGENVOUS_MAX_ROOMS", &cfg.MaxRooms, 1, HardMaxRooms},
		{"AGENVOUS_MAX_ROOMS_PER_CREATOR", &cfg.MaxRoomsPerAuthor, 1, HardMaxRoomsPerUser},
		{"AGENVOUS_MAX_PARTICIPANTS", &cfg.MaxPeople, 1, MaxPeople},
		{"AGENVOUS_MAX_ROOM_TTL_SECONDS", new(int), 1, int(MaxRoomTTL / time.Second)},
		{"AGENVOUS_MAX_MESSAGE_BYTES", &cfg.MaxMessageBytes, 32, 4096},
		{"AGENVOUS_QUEUE_DEPTH", &cfg.QueueDepth, 4, HardMaxQueueDepth},
		{"AGENVOUS_MAX_SESSIONS", &cfg.MaxSessions, 1, HardMaxSessions},
		{"AGENVOUS_MAX_SOCKETS", &cfg.MaxSockets, 1, HardMaxSockets},
		{"AGENVOUS_MAX_SOURCES", &cfg.MaxSources, 1, HardMaxSources},
	} {
		raw, ok := os.LookupEnv(setting.key)
		if !ok {
			continue
		}
		v, err := strconv.Atoi(raw)
		if err != nil || v < setting.min || v > setting.max {
			return Config{}, errors.New(setting.key + " is invalid")
		}
		if setting.key == "AGENVOUS_MAX_ROOM_TTL_SECONDS" {
			cfg.MaxRoomTTL = time.Duration(v) * time.Second
			if cfg.DefaultRoomTTL > cfg.MaxRoomTTL {
				cfg.DefaultRoomTTL = cfg.MaxRoomTTL
			}
			continue
		}
		*setting.dst = v
	}
	if cfg.MaxPeople > MaxPeople {
		return Config{}, errors.New("AGENVOUS_MAX_PARTICIPANTS exceeds the hard limit")
	}
	if cfg.DefaultPeople > cfg.MaxPeople {
		cfg.DefaultPeople = cfg.MaxPeople
	}
	if cfg.MaxSockets > cfg.MaxSessions {
		cfg.MaxSockets = cfg.MaxSessions
	}
	if cfg.MaxRoomsPerAuthor > cfg.MaxRooms {
		cfg.MaxRoomsPerAuthor = cfg.MaxRooms
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}
