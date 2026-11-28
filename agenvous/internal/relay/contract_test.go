package relay

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Agenvous/agenvous/internal/web"
)

func TestClientBudgetAndEmbeddedCopy(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "clients", "agenvous.py"))
	if err != nil {
		t.Fatal(err)
	}
	nonblank := 0
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) != "" {
			nonblank++
		}
	}
	if nonblank > 140 {
		t.Fatalf("client has %d nonblank lines", nonblank)
	}
	if !bytes.Equal(data, web.File("agenvous.py")) {
		t.Fatal("served client differs from clients/agenvous.py")
	}
}

func TestOpenAPIContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "protocol", "openapi.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, web.File("openapi.json")) {
		t.Fatal("served OpenAPI differs from protocol/openapi.json")
	}
	var spec struct {
		OpenAPI string                     `json:"openapi"`
		Paths   map[string]json.RawMessage `json:"paths"`
	}
	if err := json.Unmarshal(data, &spec); err != nil {
		t.Fatal(err)
	}
	if spec.OpenAPI != "3.1.0" {
		t.Fatalf("openapi: %q", spec.OpenAPI)
	}
	want := []string{
		"/llms.txt",
		"/creator.txt",
		"/examples.txt",
		"/v2/rooms",
		"/v2/creator/rooms",
		"/v2/creator/rooms/{id}",
		"/v2/creator/rooms/{id}/recover",
		"/v2/rooms/{id}/join",
		"/v2/rooms/{id}/messages",
		"/v2/rooms/{id}/events",
		"/v2/rooms/{id}/session",
		"/v2/rooms/{id}/invitations",
		"/v2/rooms/{id}/invitations/{invite_id}",
		"/v2/rooms/{id}/participants/{name}",
		"/v2/rooms/{id}",
		"/v2/rooms/{id}/ws-ticket",
		"/v2/rooms/{id}/ws",
	}
	for _, path := range want {
		if spec.Paths[path] == nil {
			t.Fatalf("missing path %s", path)
		}
	}
	if len(spec.Paths) != len(want) {
		t.Fatalf("unexpected path count %d", len(spec.Paths))
	}
}
