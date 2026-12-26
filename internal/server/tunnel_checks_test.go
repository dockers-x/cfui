package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTunnelManagerChecksHandlerValidatesMethodAndBody(t *testing.T) {
	s := newServerTestServer(t)

	getRec := httptest.NewRecorder()
	s.handleTunnelManagerChecks(getRec, httptest.NewRequest(http.MethodGet, "/api/tunnel-manager/checks", nil))
	if getRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d", getRec.Code)
	}

	badRec := httptest.NewRecorder()
	s.handleTunnelManagerChecks(badRec, httptest.NewRequest(http.MethodPost, "/api/tunnel-manager/checks", strings.NewReader(`{"indexes":`)))
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("malformed body status = %d: %s", badRec.Code, badRec.Body.String())
	}

	disabledRec := httptest.NewRecorder()
	s.handleTunnelManagerChecks(disabledRec, httptest.NewRequest(http.MethodPost, "/api/tunnel-manager/checks", strings.NewReader(`{"indexes":[]}`)))
	if disabledRec.Code != http.StatusConflict {
		t.Fatalf("disabled manager status = %d: %s", disabledRec.Code, disabledRec.Body.String())
	}
}

func TestTunnelManagerEntryStateHandler(t *testing.T) {
	s := newServerTestServer(t)
	foreign := httptest.NewRequest(http.MethodPost, "/api/tunnel-manager/entries/state", nil)
	foreign.Header.Set("Origin", "https://unrelated.example")
	rec := httptest.NewRecorder()
	s.handleTunnelManagerEntryState(rec, foreign)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross-origin status = %d", rec.Code)
	}
	for _, tc := range []struct {
		method, body string
		status       int
	}{
		{"GET", "", 405},
		{"POST", `{"action":"disable","tunnel_id":"t1","index":0}`, 400},
		{"POST", `{"action":"enable","tunnel_id":"t1","version":5,"id":1,"remove_dns":true}`, 400},
		{"POST", `{"action":"disable","tunnel_id":"t1","version":5,"index":0,"raw":{}}`, 400},
		{"POST", `{"action":"disable","tunnel_id":"t1","version":5,"index":0}`, 409},
	} {
		w := httptest.NewRecorder()
		s.handleTunnelManagerEntryState(w, httptest.NewRequest(tc.method, "/api/tunnel-manager/entries/state", strings.NewReader(tc.body)))
		if w.Code != tc.status {
			t.Fatalf("%s %s: %d: %s", tc.method, tc.body, w.Code, w.Body.String())
		}
	}
}
