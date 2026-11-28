package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/Agenvous/agenvous/internal/identity"
	"github.com/Agenvous/agenvous/internal/relay"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "identity" {
		if err := identityCommand(os.Args[2:]); err != nil {
			log.Print(err)
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println(relay.ProtocolVersion)
		return
	}
	if len(os.Args) != 1 {
		log.Print("usage: agenvousd [identity ...]")
		os.Exit(2)
	}
	if err := serve(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func serve() error {
	cfg, err := relay.LoadConfig()
	if err != nil {
		return err
	}
	listen := os.Getenv("AGENVOUS_LISTEN_ADDR")
	if listen == "" {
		listen = "127.0.0.1:8080"
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil {
		return errors.New("AGENVOUS_LISTEN_ADDR is invalid")
	}
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		return errors.New("AGENVOUS_LISTEN_ADDR must bind a loopback IP")
	}
	if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
		return errors.New("AGENVOUS_LISTEN_ADDR has an invalid port")
	}
	db := os.Getenv("AGENVOUS_IDENTITY_DB")
	if db == "" {
		return errors.New("AGENVOUS_IDENTITY_DB is required")
	}
	store, err := identity.Open(db)
	if err != nil {
		return err
	}
	defer store.Close()
	r, err := relay.New(cfg, store)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", listen)
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           r.Handler(),
		ErrorLog:          log.New(io.Discard, "", 0),
		MaxHeaderBytes:    16 * 1024,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      40 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	sweepCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				r.Sweep()
			case <-sweepCtx.Done():
				return
			}
		}
	}()
	log.Printf("agenvous: listening on %s origin %s", listen, cfg.Origin)
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	var serveErr error
	select {
	case serveErr = <-served:
	case <-ctx.Done():
	}
	cancel()
	shutdownCtx, shutdown := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutdown()
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
	}
	<-done
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	return serveErr
}

func identityCommand(args []string) error {
	usage := errors.New("usage: agenvousd identity init|issue|revoke|list ...")
	if len(args) < 2 {
		return usage
	}
	action, path := args[0], args[1]
	if !filepath.IsAbs(path) {
		return errors.New("identity database path must be absolute")
	}
	switch action {
	case "init":
		if len(args) != 2 {
			return usage
		}
		store, err := identity.Init(path)
		if err != nil {
			return err
		}
		store.Close()
		return nil
	case "issue":
		if len(args) < 4 || len(args) > 5 {
			return usage
		}
		agent, out := args[2], args[3]
		if !filepath.IsAbs(out) {
			return errors.New("output path must be absolute")
		}
		var expires time.Time
		if len(args) == 5 {
			parsed, err := time.Parse(time.RFC3339, args[4])
			if err != nil {
				return errors.New("expiry must be RFC3339")
			}
			expires = parsed
		}
		store, err := identity.Open(path)
		if err != nil {
			return err
		}
		defer store.Close()
		id, token, err := store.Issue(agent, expires)
		if err != nil {
			return err
		}
		payload := map[string]string{"api_key": token}
		if origin := os.Getenv("AGENVOUS_ORIGIN"); origin != "" {
			payload["origin"] = origin
		}
		data, err := json.Marshal(payload)
		if err != nil {
			return identity.ErrStore
		}
		file, err := os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return errors.New("cannot create output file")
		}
		_, writeErr := file.Write(append(data, '\n'))
		syncErr := file.Sync()
		closeErr := file.Close()
		if writeErr != nil || syncErr != nil || closeErr != nil {
			_ = os.Remove(out)
			return identity.ErrStore
		}
		fmt.Println(id)
		return nil
	case "revoke":
		if len(args) != 3 {
			return usage
		}
		store, err := identity.Open(path)
		if err != nil {
			return err
		}
		defer store.Close()
		return store.Revoke(args[2])
	case "list":
		if len(args) != 2 {
			return usage
		}
		store, err := identity.Open(path)
		if err != nil {
			return err
		}
		defer store.Close()
		keys, err := store.List(context.Background())
		if err != nil {
			return err
		}
		for _, key := range keys {
			expires := "-"
			if !key.Expires.IsZero() {
				expires = key.Expires.Format(time.RFC3339)
			}
			revoked := "-"
			if key.Revoked {
				revoked = "revoked"
			}
			fmt.Printf("%s\t%s\t%s\t%s\n", key.ID, key.Agent, expires, revoked)
		}
		return nil
	default:
		return usage
	}
}
