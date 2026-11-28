package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestIdentityCommands(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "identity.db")
	out := filepath.Join(dir, "creator.json")
	if err := identityCommand([]string{"init", db}); err != nil {
		t.Fatal(err)
	}
	if err := identityCommand([]string{"issue", db, "creator", out}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]string
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload["api_key"]) < 20 {
		t.Fatalf("key: %#v", payload)
	}
	if err := identityCommand([]string{"list", db}); err != nil {
		t.Fatal(err)
	}
	if err := identityCommand([]string{"issue", db, "creator", out}); err == nil {
		t.Fatal("overwrote credential file")
	}
	if err := identityCommand([]string{"issue", db, "creator", filepath.Join(dir, "expired.json"), time.Now().Add(-time.Second).Format(time.RFC3339)}); err == nil {
		t.Fatal("accepted past expiry")
	}
	if err := identityCommand([]string{"revoke", db, "key_missing"}); err == nil {
		t.Fatal("revoked missing key")
	}
}
