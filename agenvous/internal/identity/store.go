// Package identity stores only creator credentials. Rooms and messages are never persisted.
package identity

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const (
	SchemaVersion = 1
	applicationID = 1095192148
)

var (
	ErrStore   = errors.New("identity store unavailable")
	ErrDenied  = errors.New("identity operation denied")
	ErrExisted = errors.New("identity store already exists")
)

const schema = `
CREATE TABLE creator_keys(
  id TEXT PRIMARY KEY,
  verifier BLOB NOT NULL UNIQUE,
  agent TEXT NOT NULL,
  scopes INTEGER NOT NULL CHECK(scopes = 1),
  created INTEGER NOT NULL,
  expires_at INTEGER,
  revoked INTEGER
);
`

// Key is a creator credential record. Secrets are never returned after issuance.
type Key struct {
	ID      string
	Agent   string
	Expires time.Time
	Revoked bool
}

func (k Key) Expired(now time.Time) bool {
	return !k.Expires.IsZero() && !now.Before(k.Expires)
}

type Store struct {
	db *sql.DB
}

// Init creates a new identity database and refuses to overwrite one.
func Init(path string) (*Store, error) {
	if !filepath.IsAbs(path) {
		return nil, ErrDenied
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return nil, ErrExisted
		}
		return nil, ErrStore
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return nil, ErrStore
	}
	store, err := openRaw(path)
	if err != nil {
		_ = os.Remove(path)
		return nil, err
	}
	if err := store.createSchema(); err != nil {
		store.Close()
		_ = os.Remove(path)
		return nil, err
	}
	return store, nil
}

// Open opens an existing identity database.
func Open(path string) (*Store, error) {
	if !filepath.IsAbs(path) {
		return nil, ErrDenied
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, ErrStore
	}
	store, err := openRaw(path)
	if err != nil {
		return nil, ErrStore
	}
	if err := store.check(context.Background()); err != nil {
		store.Close()
		return nil, ErrStore
	}
	return store, nil
}

func openRaw(path string) (*Store, error) {
	path = filepath.ToSlash(path)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_pragma=busy_timeout(2000)&_pragma=foreign_keys(1)&_pragma=synchronous(FULL)&_txlock=immediate"}).String()
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, ErrStore
	}
	db.SetMaxOpenConns(1)
	return &Store{db: db}, nil
}

func (s *Store) createSchema() error {
	tx, err := s.db.Begin()
	if err != nil {
		return ErrStore
	}
	defer tx.Rollback()
	if _, err := tx.Exec(schema); err != nil {
		return ErrStore
	}
	if _, err := tx.Exec("PRAGMA application_id=" + itoa(applicationID)); err != nil {
		return ErrStore
	}
	if _, err := tx.Exec("PRAGMA user_version=" + itoa(SchemaVersion)); err != nil {
		return ErrStore
	}
	if err := tx.Commit(); err != nil {
		return ErrStore
	}
	return s.check(context.Background())
}

func itoa(v int) string {
	const digits = "0123456789"
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = digits[v%10]
		v /= 10
	}
	return string(buf[i:])
}

func (s *Store) check(ctx context.Context) error {
	var app, version int
	if err := s.db.QueryRowContext(ctx, "PRAGMA application_id").Scan(&app); err != nil || app != applicationID {
		return ErrStore
	}
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version != SchemaVersion {
		return ErrStore
	}
	var result string
	if err := s.db.QueryRowContext(ctx, "PRAGMA quick_check(1)").Scan(&result); err != nil || result != "ok" {
		return ErrStore
	}
	var name string
	if err := s.db.QueryRowContext(ctx, "SELECT name FROM sqlite_schema WHERE type='table' AND name='creator_keys'").Scan(&name); err != nil || name != "creator_keys" {
		return ErrStore
	}
	return nil
}

func (s *Store) Check(ctx context.Context) error { return s.check(ctx) }

func (s *Store) Close() {
	if s != nil && s.db != nil {
		_ = s.db.Close()
	}
}

func random(prefix string, size int) (string, error) {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		return "", ErrStore
	}
	return prefix + hex.EncodeToString(b), nil
}

func verifier(token string) [32]byte { return sha256.Sum256([]byte(token)) }

// Issue creates a creator key. The plaintext token is returned exactly once.
func (s *Store) Issue(agent string, expires time.Time) (id, token string, err error) {
	if !validAgent(agent) || (!expires.IsZero() && !time.Now().Before(expires)) {
		return "", "", ErrDenied
	}
	id, err = random("key_", 8)
	if err != nil {
		return "", "", err
	}
	token, err = random("ck_", 32)
	if err != nil {
		return "", "", err
	}
	var expiry any
	if !expires.IsZero() {
		expiry = expires.Unix()
	}
	v := verifier(token)
	_, err = s.db.Exec("INSERT INTO creator_keys(id,verifier,agent,scopes,created,expires_at) VALUES(?,?,?,1,?,?)",
		id, v[:], agent, time.Now().Unix(), expiry)
	if err != nil {
		return "", "", ErrStore
	}
	return id, token, nil
}

func validAgent(agent string) bool {
	if len(agent) < 1 || len(agent) > 64 {
		return false
	}
	for i, c := range agent {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.'
		if !ok || (i == 0 && (c == '-' || c == '_' || c == '.')) {
			return false
		}
	}
	return true
}

// Lookup finds a key by token, including expired or revoked records so callers
// can distinguish terminal states. found is false for unknown tokens.
func (s *Store) Lookup(ctx context.Context, token string) (key Key, found bool, err error) {
	if len(token) < 4 || token[:3] != "ck_" {
		return Key{}, false, nil
	}
	v := verifier(token)
	var raw []byte
	var expires sql.NullInt64
	var revoked sql.NullInt64
	row := s.db.QueryRowContext(ctx, "SELECT id,agent,verifier,expires_at,revoked FROM creator_keys WHERE verifier=?", v[:])
	if err := row.Scan(&key.ID, &key.Agent, &raw, &expires, &revoked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Key{}, false, nil
		}
		return Key{}, false, ErrStore
	}
	if len(raw) != len(v) || subtle.ConstantTimeCompare(raw, v[:]) != 1 {
		return Key{}, false, nil
	}
	if expires.Valid {
		key.Expires = time.Unix(expires.Int64, 0).UTC()
	}
	key.Revoked = revoked.Valid
	return key, true, nil
}

func (s *Store) Revoke(id string) error {
	res, err := s.db.Exec("UPDATE creator_keys SET revoked=? WHERE id=? AND revoked IS NULL", time.Now().Unix(), id)
	if err != nil {
		return ErrStore
	}
	n, err := res.RowsAffected()
	if err != nil || n != 1 {
		return ErrDenied
	}
	return nil
}

func (s *Store) List(ctx context.Context) ([]Key, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT id,agent,expires_at,revoked FROM creator_keys ORDER BY created")
	if err != nil {
		return nil, ErrStore
	}
	defer rows.Close()
	var keys []Key
	for rows.Next() {
		var key Key
		var expires, revoked sql.NullInt64
		if err := rows.Scan(&key.ID, &key.Agent, &expires, &revoked); err != nil {
			return nil, ErrStore
		}
		if expires.Valid {
			key.Expires = time.Unix(expires.Int64, 0).UTC()
		}
		key.Revoked = revoked.Valid
		keys = append(keys, key)
	}
	if rows.Err() != nil {
		return nil, ErrStore
	}
	return keys, nil
}
