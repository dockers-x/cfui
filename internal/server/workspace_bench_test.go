package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"cfui/internal/config"
	"cfui/internal/service"
)

// Count the serialized body without measuring network I/O or a recorder's buffer.
type countingResponse struct {
	header http.Header
	bytes  int
	status int
}

func (w *countingResponse) Header() http.Header    { return w.header }
func (w *countingResponse) WriteHeader(status int) { w.status = status }
func (w *countingResponse) Write(p []byte) (int, error) {
	w.bytes += len(p)
	return len(p), nil
}

func BenchmarkWorkspaceHandlers(b *testing.B) {
	manager, err := config.NewManager(b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	cfg := manager.Get()
	cfg.Tunnels = make([]config.TunnelProfileConfig, 128)
	for i := range cfg.Tunnels {
		cfg.Tunnels[i] = config.DefaultTunnelProfileConfig()
		cfg.Tunnels[i].Key = fmt.Sprintf("profile-%d", i)
	}
	if err := manager.Save(cfg); err != nil {
		b.Fatal(err)
	}
	s := &Server{cfgMgr: manager, runner: service.NewRunner(manager), locales: os.DirFS("../..")}
	for _, tc := range []struct {
		url     string
		handler http.HandlerFunc
	}{
		{"/api/i18n/zh", s.handleI18n},
		{"/api/tunnels?view=status", s.handleTunnels},
	} {
		b.Run(tc.url, func(b *testing.B) {
			r := httptest.NewRequest(http.MethodGet, tc.url, nil)
			w := &countingResponse{header: make(http.Header), status: http.StatusOK}
			tc.handler(w, r) // warm up the cache
			if w.status != http.StatusOK || w.bytes == 0 {
				b.Fatalf("status %d, bytes %d", w.status, w.bytes)
			}
			b.ReportAllocs()
			for b.Loop() {
				clear(w.header)
				w.bytes = 0
				tc.handler(w, r)
			}
			b.ReportMetric(float64(w.bytes), "body-B")
		})
	}
}
