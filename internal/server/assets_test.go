package server

import (
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"

	"cfui/internal/config"
	"cfui/internal/service"
)

func TestAssetRepresentations(t *testing.T) {
	body := strings.Repeat("hello;", 1024)
	handler := (&Server{}).staticHandler(fstest.MapFS{"js/test.js": {Data: []byte(body)}})
	get := func(method, encoding, etag, ranges string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/js/test.js", nil)
		req.Header.Set("Accept-Encoding", encoding)
		req.Header.Set("If-None-Match", etag)
		req.Header.Set("Range", ranges)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	raw := get("GET", "br, gzip;q=0", "", "")
	tag := raw.Header().Get("ETag")
	if raw.Code != 200 || raw.Body.String() != body || tag == "" || raw.Header().Get("Vary") != "Accept-Encoding" || raw.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("identity: %d %v", raw.Code, raw.Header())
	}
	gz := get("GET", "br, GZip; q=0.8", tag, "")
	gzTag := gz.Header().Get("ETag")
	if gz.Code != 200 || gzTag == tag || gzTag == "" || gz.Header().Get("Content-Encoding") != "gzip" || gz.Body.Len() >= len(body) {
		t.Fatalf("gzip: %d %v", gz.Code, gz.Header())
	}
	reader, err := gzip.NewReader(gz.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if data, err := io.ReadAll(reader); err != nil || string(data) != body {
		t.Fatalf("unexpected compressed body: %v", err)
	}
	for encoding, validator := range map[string]string{"gzip": gzTag, "identity": tag} {
		reload := get("GET", encoding, validator, "")
		if reload.Code != 304 || reload.Body.Len() != 0 {
			t.Fatalf("reload %s: %d", encoding, reload.Code)
		}
		head := get("HEAD", encoding, "", "")
		if head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("ETag") != validator {
			t.Errorf("HEAD %s: %d", encoding, head.Code)
		}
	}
	partial := get("GET", "gzip", "", "bytes=1-3")
	if partial.Code != 206 || partial.Body.String() != "ell" {
		t.Fatalf("range: %d %v", partial.Code, partial.Header())
	}
}

func TestLocaleAssetsScopedToEmbeddedFiles(t *testing.T) {
	for _, msg := range []string{"Hello", "Hi"} {
		s := &Server{locales: fstest.MapFS{"locales/en.toml": {Data: []byte("[hello]\nother = \"" + msg + "\"")}}}
		get := func(lang, etag string) *httptest.ResponseRecorder {
			rec := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodGet, "/api/i18n/"+lang, nil)
			r.Header.Set("If-None-Match", etag)
			s.handleI18n(rec, r)
			return rec
		}
		rec := get("en", "")
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), msg) || !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json") {
			t.Fatal(rec)
		}
		if get("", rec.Header().Get("ETag")).Code != 304 || get("zz", "").Code != 404 || len(s.translations.files) != 1 {
			t.Fatal("expected a single successful cached locale")
		}
	}
}

func TestTunnelStatusProjection(t *testing.T) {
	m, err := config.NewManager(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := m.Get()
	cfg.Tunnels[0].Token = "test-secret"
	if err := m.Save(cfg); err != nil {
		t.Fatal(err)
	}
	s := &Server{cfgMgr: m, runner: service.NewRunner(m)}
	get := func(query string) map[string]any {
		rec := httptest.NewRecorder()
		s.handleTunnels(rec, httptest.NewRequest(http.MethodGet, "/api/tunnels"+query, nil))
		var data map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &data); err != nil || rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(rec)
		}
		if strings.Contains(rec.Body.String(), "test-secret") != (query == "") {
			t.Fatalf("unexpected credential visibility for %q", query)
		}
		return data
	}
	full := get("")
	live := get("?view=status")
	if full["tunnels"] == nil || live["statuses"] == nil {
		t.Fatal("missing tunnels or statuses")
	}
	delete(full, "tunnels")
	if !reflect.DeepEqual(full, live) {
		t.Fatalf("live projection changed %v vs %v", live, full)
	}
}
