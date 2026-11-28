package web

import (
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// curlSection returns the shell blocks documented under "HTTPS with curl" in
// examples.txt, so the regression runs the published fragment, not a copy.
func curlSection(t *testing.T) []string {
	t.Helper()
	text := string(File("examples.txt"))
	start := strings.Index(text, "## HTTPS with curl")
	end := strings.Index(text, "## HTTPS with PowerShell")
	if start < 0 || end <= start {
		t.Fatal("curl section not found in examples.txt")
	}
	var blocks []string
	var current []string
	for _, line := range strings.Split(text[start:end], "\n") {
		switch {
		case strings.HasPrefix(line, "    "):
			current = append(current, line)
		default:
			if len(current) > 0 {
				blocks = append(blocks, strings.Join(current, "\n"))
				current = nil
			}
		}
	}
	if len(current) > 0 {
		blocks = append(blocks, strings.Join(current, "\n"))
	}
	if len(blocks) != 2 {
		t.Fatalf("expected 2 curl blocks, got %d", len(blocks))
	}
	return blocks
}

func TestCurlFragmentsCheckExitStatus(t *testing.T) {
	blocks := curlSection(t)
	for i, block := range blocks {
		if !strings.Contains(block, ") || exit 1") {
			t.Fatalf("curl block %d ignores the curl exit status", i+1)
		}
		if !strings.Contains(block, "|| exit 1") {
			t.Fatalf("curl block %d has no status guard", i+1)
		}
	}
	if !strings.Contains(blocks[0], `[ "$code" = 201 ] || exit 1`) {
		t.Fatal("join fragment does not check 201")
	}
	if !strings.Contains(blocks[1], `[ "${resp##*|}" = 200 ] || exit 1`) {
		t.Fatal("receive fragment does not check 200")
	}
}

// TestCurlFragmentRejectsIncompleteResponse runs the documented join fragment
// against a TLS server that sends a 201 with a truncated body. curl exits
// non-zero while still printing the status; the fragment must abort instead of
// accepting a partial response.
func TestCurlFragmentRejectsIncompleteResponse(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the documented fragment targets a POSIX shell; covered by the Linux CI job")
	}
	for _, tool := range []string{"bash", "curl"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not available", tool)
		}
	}

	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/rm_complete/") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			io.WriteString(w, `{"room_id":"rm_complete","session":"ss_test","self":"agent-b"}`)
			return
		}
		hijacker, ok := w.(http.Hijacker)
		if !ok {
			t.Error("test server cannot hijack")
			return
		}
		conn, buf, err := hijacker.Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		// 201 with a Content-Length that the body does not satisfy.
		buf.WriteString("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 200\r\nConnection: close\r\n\r\n")
		buf.WriteString(`{"room_id":"rm_truncated","session":"ss_`)
		buf.Flush()
	}))
	defer server.Close()

	ca := filepath.Join(t.TempDir(), "ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(ca, pemBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	join := curlSection(t)[0]
	run := func(room, block string) (string, int) {
		t.Helper()
		script := "set -u\n" +
			"origin=" + server.URL + "\n" +
			"room=" + room + "\n" +
			"join_token=jn_test\n" +
			block + "\n"
		file := filepath.Join(t.TempDir(), "fragment.sh")
		if err := os.WriteFile(file, []byte(script), 0o600); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("bash", file)
		cmd.Env = append(os.Environ(), "CURL_CA_BUNDLE="+ca, "SSL_CERT_FILE="+ca)
		out, err := cmd.CombinedOutput()
		if err == nil {
			return string(out), 0
		}
		if exit, ok := err.(*exec.ExitError); ok {
			return string(out), exit.ExitCode()
		}
		t.Fatalf("fragment run: %v", err)
		return "", -1
	}

	if out, code := run("rm_complete", join); code != 0 {
		t.Fatalf("complete response rejected: exit=%d out=%q", code, out)
	}

	out, code := run("rm_truncated", join)
	if code == 0 {
		t.Fatalf("truncated response accepted: out=%q", out)
	}

	// The status alone is not enough: the legacy form without the exit check
	// accepts the same truncated response, which is why the guard is required.
	legacy := strings.Replace(join, ") || exit 1", ")", 1)
	if out, code := run("rm_truncated", legacy); code != 0 {
		t.Fatalf("expected legacy form to accept the truncated status, got exit=%d out=%q", code, out)
	}
}
