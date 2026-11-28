package web

import (
	"os/exec"
	"testing"
)

func TestBrowserInteraction(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	cmd := exec.Command(node, "--test", "app_test.js")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node test: %v\n%s", err, out)
	}
}
