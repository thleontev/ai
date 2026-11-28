package identity

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLifecycle(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "identity.db")
	store, err := Init(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	id, token, err := store.Issue("creator", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	key, found, err := store.Lookup(ctx, token)
	if err != nil || !found || key.ID != id || key.Agent != "creator" || key.Expired(time.Now()) || key.Revoked {
		t.Fatalf("lookup: %#v %v %v", key, found, err)
	}
	wrong := "ck_" + string(make([]byte, 64))
	if _, found, _ := store.Lookup(ctx, wrong); found {
		t.Fatal("wrong token accepted")
	}
	if err := store.Revoke(id); err != nil {
		t.Fatal(err)
	}
	key, found, _ = store.Lookup(ctx, token)
	if !found || !key.Revoked {
		t.Fatalf("revoked: %#v %v", key, found)
	}
	if err := store.Revoke(id); err == nil {
		t.Fatal("double revoke accepted")
	}
	expID, expToken, err := store.Issue("creator", time.Now().Add(50*time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(60 * time.Millisecond)
	key, found, _ = store.Lookup(ctx, expToken)
	if !found || !key.Expired(time.Now()) || key.ID != expID {
		t.Fatalf("expired: %#v %v", key, found)
	}
	keys, err := store.List(ctx)
	if err != nil || len(keys) != 2 {
		t.Fatalf("list: %#v %v", keys, err)
	}
	store.Close()
	store, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, found, _ := store.Lookup(ctx, token); !found {
		t.Fatal("token lost after reopen")
	}
	if _, err := Init(path); err == nil {
		t.Fatal("init overwrote database")
	}
}

func TestValidationAndSchema(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "identity.db")
	store, err := Init(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, _, err := store.Issue("", time.Time{}); err == nil {
		t.Fatal("empty agent accepted")
	}
	if _, _, err := store.Issue("bad agent", time.Time{}); err == nil {
		t.Fatal("invalid agent accepted")
	}
	if _, _, err := store.Issue("creator", time.Now().Add(-time.Second)); err == nil {
		t.Fatal("past expiry accepted")
	}
	var count int
	if err := store.db.QueryRow("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("tables: %d %v", count, err)
	}
	var name string
	if err := store.db.QueryRow("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").Scan(&name); err != nil || name != "creator_keys" {
		t.Fatalf("table: %q %v", name, err)
	}
	if _, err := Open(filepath.Join(dir, "missing.db")); err == nil {
		t.Fatal("missing database opened")
	}
	if err := os.WriteFile(filepath.Join(dir, "bad.db"), []byte("not sqlite"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(filepath.Join(dir, "bad.db")); err == nil {
		t.Fatal("invalid database opened")
	}
}
