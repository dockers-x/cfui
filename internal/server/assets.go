package server

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"cfui/internal/logger"

	"github.com/BurntSushi/toml"
)

// Only immutable resources embedded in this binary can use this handler. URLs
// are not fingerprinted, so revalidate on every visit, including after upgrades.
func publicAsset(name string, data []byte) http.HandlerFunc {
	contentType := mime.TypeByExtension(path.Ext(name))
	etag := fmt.Sprintf(`"%x"`, sha256.Sum256(data))
	var compressed []byte
	var compressedTag string
	if len(data) > 1024 && !strings.HasPrefix(contentType, "image/") {
		var buf bytes.Buffer
		writer, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
		_, _ = writer.Write(data)
		_ = writer.Close()
		compressed = buf.Bytes()
		compressedTag = fmt.Sprintf(`"%x"`, sha256.Sum256(compressed))
	}
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		body, tag := data, etag
		h := w.Header()
		h.Set("Cache-Control", "no-cache")
		h.Set("Content-Type", contentType)
		if compressed != nil {
			h.Add("Vary", "Accept-Encoding")
			if r.Header.Get("Range") == "" && acceptsGzip(r.Header.Get("Accept-Encoding")) {
				body, tag = compressed, compressedTag
				h.Set("Content-Encoding", "gzip")
				h.Set("Content-Length", strconv.Itoa(len(body)))
			}
		}
		h.Set("ETag", tag)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(body))
	}
}

func acceptsGzip(header string) bool {
	for item := range strings.SplitSeq(header, ",") {
		encoding, params, weighted := strings.Cut(item, ";")
		if !strings.EqualFold(strings.TrimSpace(encoding), "gzip") {
			continue
		}
		if !weighted {
			return true
		}
		key, value, _ := strings.Cut(params, "=")
		q, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
		return strings.EqualFold(strings.TrimSpace(key), "q") && err == nil && q > 0 && q <= 1
	}
	return false
}

func serveEmbeddedIndex(fsys fs.FS) http.HandlerFunc {
	data, err := fs.ReadFile(fsys, "index.html")
	if err != nil {
		return http.NotFound
	}
	return publicAsset("index.html", data)
}

func (s *Server) staticHandler(fsys fs.FS) http.Handler {
	index := serveEmbeddedIndex(fsys)
	fallback := http.FileServer(http.FS(fsys))
	files := make(map[string]http.HandlerFunc)
	// The build-time filesystem bounds the cache, not the set of requested URLs.
	_ = fs.WalkDir(fsys, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		switch path.Ext(name) {
		case ".css", ".js", ".webp", ".svg":
			if data, err := fs.ReadFile(fsys, name); err == nil {
				files["/"+name] = publicAsset(name, data)
			}
		}
		return nil
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case p == "/" && s.effectiveRunMode().DefaultWorkspace() == "cloudflare":
			http.Redirect(w, r, "/cloudflare", http.StatusFound)
		case p == "/", p == "/local", strings.HasPrefix(p, "/local/"), p == "/cloudflare", strings.HasPrefix(p, "/cloudflare/"):
			index(w, r)
		case files[p] != nil:
			files[p](w, r)
		default:
			fallback.ServeHTTP(w, r)
		}
	})
}

type localeCache struct {
	mu    sync.Mutex
	files map[string]http.HandlerFunc
}

func (s *Server) handleI18n(w http.ResponseWriter, r *http.Request) {
	lang := strings.TrimPrefix(r.URL.Path, "/api/i18n/")
	if lang == "" {
		lang = "en"
	}
	if !isValidLangCode(lang) {
		http.Error(w, "Language not found", http.StatusNotFound)
		return
	}
	handler, err := s.localeAsset(lang)
	if errors.Is(err, fs.ErrNotExist) {
		http.Error(w, "Language not found", http.StatusNotFound)
	} else if err != nil {
		if logger.Sugar != nil {
			logger.Sugar.Errorf("Failed to load translations for %s: %v", lang, err)
		}
		http.Error(w, "Failed to parse translations", http.StatusInternalServerError)
	} else {
		handler(w, r)
	}
}

func (s *Server) localeAsset(lang string) (http.HandlerFunc, error) {
	cache := &s.translations
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if handler := cache.files[lang]; handler != nil {
		return handler, nil
	}
	// Split files override legacy entries in lexical order. Cache successful
	// lookups only, and release the lock before serving the client.
	base := "locales/" + lang
	var files []string
	if _, err := fs.Stat(s.locales, base+".toml"); err == nil {
		files = append(files, base+".toml")
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	entries, err := fs.ReadDir(s.locales, base)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".toml") {
			files = append(files, base+"/"+entry.Name())
		}
	}
	if len(files) == 0 {
		return nil, fs.ErrNotExist
	}
	simple := make(map[string]string)
	for _, name := range files {
		data, err := fs.ReadFile(s.locales, name)
		if err != nil {
			return nil, err
		}
		var translations map[string]map[string]string
		if err := toml.Unmarshal(data, &translations); err != nil {
			return nil, fmt.Errorf("parse %s: %w", name, err)
		}
		for key, value := range translations {
			if other, ok := value["other"]; ok {
				simple[key] = other
			}
		}
	}
	data, err := json.Marshal(simple)
	if err != nil {
		return nil, err
	}
	handler := publicAsset(lang+".json", append(data, '\n'))
	if cache.files == nil {
		cache.files = make(map[string]http.HandlerFunc)
	}
	cache.files[lang] = handler
	return handler, nil
}
