package relay

import (
	"bytes"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Agenvous/agenvous/internal/identity"
	"github.com/Agenvous/agenvous/internal/web"
)

func TestStaticGuideAndContract(t *testing.T) {
	e := newEnv(t)
	room := e.create("static", 2)
	status, header, _, body := e.do("GET", "/llms.txt", "", nil)
	if status != http.StatusOK || header.Get("Agenvous-Version") != "2" || header.Get("Agenvous-Origin") != e.cfg.Origin {
		t.Fatalf("guide: %d %#v", status, header)
	}
	if len(body) > 6400 {
		t.Fatalf("guide estimate too large: %d chars", len(body))
	}
	if !strings.Contains(string(body), "Join") || !strings.Contains(string(body), "Leave") {
		t.Fatal("guide incomplete")
	}
	status, header, _, _ = e.do("GET", "/", "", nil)
	if status != http.StatusOK || !strings.Contains(header.Get("Content-Security-Policy"), "default-src 'none'") {
		t.Fatalf("index: %d %#v", status, header)
	}
	if status := e.status("GET", "/r/"+room.RoomID, "", nil); status != http.StatusOK {
		t.Fatalf("room page: %d", status)
	}
	if status := e.status("GET", "/assets/app.js", "", nil); status != http.StatusOK {
		t.Fatalf("script: %d", status)
	}
	status, _, _, body = e.do("GET", "/openapi.json", "", nil)
	if status != http.StatusOK {
		t.Fatalf("openapi: %d", status)
	}
	var spec map[string]any
	if err := json.Unmarshal(body, &spec); err != nil {
		t.Fatal(err)
	}
	if spec["openapi"] == nil {
		t.Fatal("invalid OpenAPI")
	}
	if status := e.status("GET", "/client/agenvous.py", "", nil); status != http.StatusOK {
		t.Fatalf("client: %d", status)
	}
	if status, header, _, _ := e.do("HEAD", "/llms.txt", "", nil); status != http.StatusOK || len(header.Get("Agenvous-Version")) == 0 {
		t.Fatalf("head: %d", status)
	}
	if status, header, _, _ := e.do("POST", "/llms.txt", "", nil); status != http.StatusMethodNotAllowed || header.Get("Allow") == "" {
		t.Fatalf("method: %d %#v", status, header)
	}
	if status := e.status("GET", "/healthz", "", nil); status != http.StatusOK {
		t.Fatalf("health: %d", status)
	}
	if status := e.status("GET", "/missing", "", nil); status != http.StatusNotFound {
		t.Fatalf("missing: %d", status)
	}
	// Exact Host and Origin are enforced without a redirect.
	req, _ := http.NewRequest("GET", e.server.URL+"/llms.txt", nil)
	req.Host = "evil.example"
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("host: %d", res.StatusCode)
	}
	if status, _, _, _ := e.do("GET", "/llms.txt", "", nil, map[string]string{"Origin": "https://evil.example"}); status != http.StatusBadRequest {
		t.Fatalf("origin: %d", status)
	}
}

func TestRestartPersistsIdentityOnly(t *testing.T) {
	e := newEnv(t)
	room := e.create("persist", 2)
	payload := "UNIQUE-PAYLOAD-DO-NOT-STORE"
	if status, _, _ := e.send(room.RoomID, room.Session, "all", payload, ""); status != http.StatusAccepted {
		t.Fatalf("send: %d", status)
	}
	e.server.Close()
	e.store.Close()
	for _, suffix := range []string{"", "-wal", "-shm", "-journal"} {
		data, err := os.ReadFile(filepath.Join(e.dir, "identity.db") + suffix)
		if err != nil {
			continue
		}
		if bytes.Contains(data, []byte(payload)) || bytes.Contains(data, []byte("persist")) {
			t.Fatalf("payload or room topic persisted in %s", suffix)
		}
		if bytes.Contains(data, []byte(e.key)) {
			t.Fatalf("creator token persisted in %s", suffix)
		}
	}
	store, err := identity.Open(filepath.Join(e.dir, "identity.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	server := httptest.NewUnstartedServer(nil)
	cfg := DefaultConfig("http://" + server.Listener.Addr().String())
	cfg.SourceRate, cfg.SourceBurst = 10000, 10000
	cfg.SendRate, cfg.SendBurst = 10000, 10000
	cfg.RoomRate, cfg.RoomBurst = 10000, 10000
	r, err := New(cfg, store)
	if err != nil {
		t.Fatal(err)
	}
	server.Config.Handler = r.Handler()
	server.Start()
	defer server.Close()
	req, _ := http.NewRequest("GET", server.URL+"/v2/rooms/"+room.RoomID+"/events?wait=0", nil)
	req.Header.Set("Authorization", "Bearer "+room.Session)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old room after restart: %d", res.StatusCode)
	}
	// The creator key still works.
	req, _ = http.NewRequest("POST", server.URL+"/v2/rooms", strings.NewReader(`{"topic":"after"}`))
	req.Header.Set("Authorization", "Bearer "+e.key)
	req.Header.Set("Content-Type", "application/json")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("creator after restart: %d", res.StatusCode)
	}
}

func TestPythonClient(t *testing.T) {
	python := ""
	for _, name := range []string{"python", "python3", "py"} {
		if path, err := exec.LookPath(name); err == nil {
			python = path
			break
		}
	}
	if python == "" {
		t.Skip("python not available")
	}
	if err := exec.Command(python, "--version").Run(); err != nil {
		t.Skip("python is not runnable")
	}
	script := filepath.Join("..", "..", "clients", "agenvous.py")
	if _, err := os.Stat(script); err != nil {
		t.Skip("python client missing")
	}
	e := newEnv(t)
	room := e.create("python", 3)
	inv, _ := e.invite(room.RoomID, room.OwnerKey, "py-agent")
	done := make(chan struct{})
	go func() {
		defer close(done)
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			req, _ := http.NewRequest("GET", e.server.URL+"/v2/rooms/"+room.RoomID+"/events?wait=2", nil)
			req.Header.Set("Authorization", "Bearer "+room.Session)
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				time.Sleep(100 * time.Millisecond)
				continue
			}
			var out struct {
				Events []Event `json:"events"`
			}
			_ = json.NewDecoder(res.Body).Decode(&out)
			res.Body.Close()
			for _, event := range out.Events {
				if event.Type == "joined" {
					body, _ := json.Marshal(map[string]any{"nonce": nonce(), "to": "all", "text": "pong"})
					req, _ := http.NewRequest("POST", e.server.URL+"/v2/rooms/"+room.RoomID+"/messages", bytes.NewReader(body))
					req.Header.Set("Authorization", "Bearer "+room.Session)
					req.Header.Set("Content-Type", "application/json")
					if res, err := http.DefaultClient.Do(req); err == nil {
						res.Body.Close()
					}
					return
				}
			}
		}
	}()
	cmd := exec.Command(python, script)
	cmd.Stdin = strings.NewReader(inv.InviteURL + "\nhello from python\n")
	cmd.Env = append(os.Environ(), "AGENVOUS_ALLOW_HTTP=1", "AGENVOUS_EXPECTED_ORIGIN="+e.cfg.Origin)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("python: %v stderr=%s stdout=%s", err, stderr.String(), stdout.String())
	}
	<-done
	if !strings.Contains(stdout.String(), "pong") {
		t.Fatalf("stdout: %s", stdout.String())
	}
}

func TestPythonTLSSafety(t *testing.T) {
	python := ""
	for _, name := range []string{"python", "python3", "py"} {
		if path, err := exec.LookPath(name); err == nil {
			python = path
			break
		}
	}
	if python == "" || exec.Command(python, "--version").Run() != nil {
		t.Skip("python not available")
	}
	clientsDir := filepath.Join("..", "..", "clients")
	probe := filepath.Join(t.TempDir(), "tls_probe.py")
	probeSource := `import ssl, sys, urllib.request
sys.path.insert(0, sys.argv[1])
import agenvous as a
cert = sys.argv[2]
ctx = ssl.create_default_context(cafile=None if cert == "-" else cert)
ctx.maximum_version = ssl.TLSVersion.TLSv1_2
opener = urllib.request.build_opener(a._NoRedirect(), urllib.request.HTTPSHandler(context=ctx), urllib.request.ProxyHandler({}))
try:
    client = a.Client.from_invitation(sys.stdin.readline(), opener=opener)
    client.join()
    print("OK")
except a.Error as exc:
    print(exc.code, file=sys.stderr)
    sys.exit(1)
`
	if err := os.WriteFile(probe, []byte(probeSource), 0600); err != nil {
		t.Fatal(err)
	}
	token := "jn_" + strings.Repeat("a", 32)
	room := "rm_" + strings.Repeat("b", 32)
	mode := "redirect"
	var followed atomic.Bool
	var discovered, joined atomic.Int32
	var origin string
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/steal" {
			followed.Store(true)
			return
		}
		if r.URL.Path == "/llms.txt" {
			discovered.Add(1)
			w.Header().Set("Agenvous-Version", "2")
			w.Header().Set("Agenvous-Origin", origin)
			_, _ = w.Write([]byte("guide"))
			return
		}
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/join") {
			joined.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			if mode == "redirect" {
				w.Header().Set("Location", origin+"/steal")
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(http.StatusFound)
				_, _ = w.Write([]byte("redirect"))
				return
			}
			_, _ = w.Write([]byte(strings.Repeat("x", 300000) + token))
		}
	}))
	origin = "https://" + server.Listener.Addr().String()
	server.StartTLS()
	defer server.Close()
	cert := filepath.Join(t.TempDir(), "ca.pem")
	file, err := os.Create(cert)
	if err != nil {
		t.Fatal(err)
	}
	if err := pem.Encode(file, &pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	invitation := origin + "/r/" + room + "#" + token
	base := make([]string, 0, len(os.Environ()))
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "SSL_CERT_FILE=") || strings.HasPrefix(entry, "AGENVOUS_ALLOW_HTTP=") ||
			strings.HasPrefix(entry, "AGENVOUS_EXPECTED_ORIGIN=") {
			continue
		}
		base = append(base, entry)
	}
	run := func(expected string, trusted bool) (string, string) {
		cafile := "-"
		if trusted {
			cafile = cert
		}
		cmd := exec.Command(python, probe, clientsDir, cafile)
		cmd.Stdin = strings.NewReader(invitation + "\n")
		cmd.Env = append(append([]string(nil), base...), "AGENVOUS_EXPECTED_ORIGIN="+expected)
		var stdout, stderr bytes.Buffer
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		_ = cmd.Run()
		return stdout.String(), stderr.String()
	}
	if _, stderr := run("https://wrong.example", true); !strings.Contains(stderr, "INVALID") {
		t.Fatalf("wrong origin: %q", stderr)
	}
	if _, stderr := run(origin, false); !strings.Contains(stderr, "UNAVAILABLE") {
		t.Fatalf("untrusted cert: %q", stderr)
	}
	if _, stderr := run(origin, true); !strings.Contains(stderr, "INVALID") {
		t.Fatalf("redirect: %q discovered=%d joined=%d followed=%v", stderr, discovered.Load(), joined.Load(), followed.Load())
	}
	if followed.Load() {
		t.Fatal("redirect followed")
	}
	mode = "bounded"
	if _, stderr := run(origin, true); !strings.Contains(stderr, "UNAVAILABLE") || strings.Contains(stderr, token) {
		t.Fatalf("bounded error leak: %q", stderr)
	}
}

func TestCreatorGuideHTTP(t *testing.T) {
	for _, path := range []string{"/creator.txt", "/examples.txt"} {
		t.Run(path, func(t *testing.T) {
			testAuxiliaryGuideHTTP(t, path)
		})
	}
}

func testAuxiliaryGuideHTTP(t *testing.T, path string) {
	e := newEnv(t)
	status, header, _, body := e.do("GET", path, "", nil)
	if status != http.StatusOK || header.Get("Agenvous-Version") != "2" ||
		header.Get("Agenvous-Origin") != e.cfg.Origin ||
		header.Get("Cache-Control") != "no-store" ||
		header.Get("Content-Type") != "text/markdown; charset=utf-8" ||
		!bytes.Equal(body, web.File(strings.TrimPrefix(path, "/"))) {
		t.Fatalf("creator guide: %d %#v", status, header)
	}
	status, header, _, body = e.do("HEAD", path, "", nil)
	if status != http.StatusOK || len(body) != 0 || header.Get("Agenvous-Version") != "2" ||
		header.Get("Agenvous-Origin") != e.cfg.Origin {
		t.Fatalf("creator HEAD: %d %#v", status, header)
	}
	status, header, _, _ = e.do("POST", path, "", nil)
	if status != http.StatusMethodNotAllowed || header.Get("Allow") != "GET, HEAD" {
		t.Fatalf("creator method: %d %#v", status, header)
	}
	if status, _, _, _ := e.do("GET", path, "", nil, map[string]string{"Origin": "https://evil.example"}); status != http.StatusBadRequest {
		t.Fatalf("creator wrong origin: %d", status)
	}
	req, _ := http.NewRequest("GET", e.server.URL+path, nil)
	req.Host = "evil.example"
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("creator wrong host: %d", res.StatusCode)
	}
}
