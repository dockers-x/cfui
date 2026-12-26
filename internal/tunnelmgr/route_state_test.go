package tunnelmgr

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"cfui/internal/config"

	cloudflare "github.com/cloudflare/cloudflare-go"
)

func TestDisableRestartAndRestoreIngress(t *testing.T) {
	client := routeFixture(t)
	mgr := newTestManager(t, client)
	before := client.rawConfig.Clone()
	disabled, err := mgr.ChangeEntryStateFor(t.Context(), "", client.disable(0, false))
	if err != nil {
		t.Fatal(err)
	}
	if len(disabled.Entries) != 2 || len(disabled.DisabledEntries) != 1 || disabled.DisabledEntries[0].Hostname != "a.example.com" || disabled.DisabledEntries[0].Active || client.dnsListCalls != 0 {
		t.Fatalf("unexpected disabled state: %+v, DNS calls: %d", disabled, client.dnsListCalls)
	}
	if disabled.Entries[0].Hostname != "b.example.com" || disabled.Entries[1].Service != "http_status:404" {
		t.Fatal(disabled.Entries)
	}
	// Read through a fresh manager, not an in-memory copy of the disabled rule.
	cfg, err := config.NewManager(mgr.cfgMgr.Dir())
	if err != nil {
		t.Fatal(err)
	}
	mgr = NewManagerWithClient(cfg, mgr.newClient)
	loaded, err := mgr.Fetch(t.Context())
	if err != nil || !reflect.DeepEqual(loaded.DisabledEntries, disabled.DisabledEntries) {
		t.Fatalf("reload: %+v, %v", loaded, err)
	}
	req := client.enable(loaded.DisabledEntries[0].ID)
	restored, err := mgr.ChangeEntryStateFor(t.Context(), "", req)
	if err != nil {
		t.Fatal(err)
	}
	if len(restored.DisabledEntries) != 0 || len(restored.Entries) != 3 {
		t.Fatal(restored)
	}
	if err := before.Format(jsontext.ReorderRawObjects(true)); err != nil {
		t.Fatal(err)
	}
	after := client.rawConfig.Clone()
	if err := after.Format(jsontext.ReorderRawObjects(true)); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(before, after) {
		t.Fatalf("config changed:\n%s\n%s", before, after)
	}
	if _, err := mgr.ChangeEntryStateFor(t.Context(), "", req); !errors.Is(err, ErrRouteConflict) || len(client.updates) != 2 {
		t.Fatalf("stale retry: %v", err)
	}
	t.Logf("active: 3 → 2 → 3; after restart: %d disabled; original position, catch-all, originRequest and unknown JSON fields preserved", len(loaded.DisabledEntries))
}

func routeFixture(t *testing.T) *fakeCFClient {
	t.Helper()
	client := &fakeCFClient{rawConfig: jsontext.Value(`{"ingress":[
		{"hostname":"a.example.com","path":"^/private","service":"https://localhost:8443","originRequest":{"httpHostHeader":"local.test","noTLSVerify":true,"http2Origin":true,"connectTimeout":8,"access":{"required":true,"teamName":"team","audTag":["app"]},"futureSetting":{"opaque":9007199254740993}}},
		{"hostname":"b.example.com","service":"http://localhost:8080","other":42},
		{"service":"http_status:404"}],"warp-routing":{"enabled":true},"futureGlobal":true}`)}
	client.config.TunnelID = "tunnel-1"
	client.config.Version = 7
	if err := json.Unmarshal(client.rawConfig, &client.config.Config); err != nil {
		t.Fatal(err)
	}
	return client
}

func (f *fakeCFClient) disable(index int, removeDNS bool) EntryStateRequest {
	return EntryStateRequest{Action: "disable", TunnelID: f.config.TunnelID, Version: new(f.config.Version), Index: new(index), RemoveDNS: removeDNS}
}

func (f *fakeCFClient) enable(id int64) EntryStateRequest {
	return EntryStateRequest{Action: "enable", TunnelID: f.config.TunnelID, Version: new(f.config.Version), ID: id}
}

// Use wire JSON rather than the SDK's typed model so the fixture exercises
// fields that are unknown to this version of the Cloudflare SDK.
func (f *fakeCFClient) Raw(ctx context.Context, method, endpoint string, data any, _ http.Header) (cloudflare.RawResponse, error) {
	if endpoint != "/accounts/account-1/cfd_tunnel/tunnel-1/configurations" {
		return cloudflare.RawResponse{}, errors.New("wrong tunnel endpoint")
	}
	if method == http.MethodPut {
		var request struct {
			Config jsontext.Value `json:"config"`
		}
		if err := json.Unmarshal(data.([]byte), &request); err != nil {
			return cloudflare.RawResponse{}, err
		}
		var cfg cloudflare.TunnelConfiguration
		if err := json.Unmarshal(request.Config, &cfg); err != nil {
			return cloudflare.RawResponse{}, err
		}
		f.rawConfig = request.Config
		if _, err := f.UpdateTunnelConfiguration(ctx, nil, cloudflare.TunnelConfigurationParams{Config: cfg}); err != nil {
			return cloudflare.RawResponse{}, err
		}
		if f.lostResponse {
			return cloudflare.RawResponse{}, context.DeadlineExceeded
		}
	}
	result, err := json.Marshal(map[string]any{"tunnel_id": f.config.TunnelID, "version": f.config.Version, "config": f.rawConfig})
	return cloudflare.RawResponse{Response: cloudflare.Response{Success: true}, Result: result}, err
}

func TestRouteWriteAheadAndLostResponse(t *testing.T) {
	ctx := t.Context()
	f := routeFixture(t)
	mgr := newTestManager(t, f)
	store, err := mgr.openRoutes(ctx, mgr.cfgMgr.Get().TunnelManagement)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if _, err := store.Exec(`CREATE TRIGGER no_space BEFORE INSERT ON disabled_tunnel_routes BEGIN SELECT RAISE(ABORT, 'disk full'); END`); err != nil {
		t.Fatal(err)
	}
	req := f.disable(0, false)
	if _, err := mgr.ChangeEntryStateFor(ctx, "", req); err == nil || !strings.Contains(err.Error(), "disk full") || len(f.updates) != 0 {
		t.Fatalf("local failure did not stop remote mutation: %v, %d updates", err, len(f.updates))
	}
	if _, err := store.Exec(`DROP TRIGGER no_space`); err != nil {
		t.Fatal(err)
	}
	f.lostResponse = true
	if _, err := mgr.ChangeEntryStateFor(ctx, "", req); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if _, err := mgr.ChangeEntryStateFor(ctx, "", req); !errors.Is(err, ErrRouteConflict) {
		t.Fatal(err)
	}
	loaded, err := mgr.Fetch(ctx)
	if err != nil || len(loaded.DisabledEntries) != 1 || loaded.DisabledEntries[0].Active || len(f.updates) != 1 {
		t.Fatalf("ambiguous disable: %+v, %v", loaded, err)
	}
	id := loaded.DisabledEntries[0].ID
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id)); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	loaded, err = mgr.Fetch(ctx)
	if err != nil || len(loaded.DisabledEntries) != 1 || !loaded.DisabledEntries[0].Active || len(loaded.Entries) != 3 {
		t.Fatalf("ambiguous enable: %+v, %v", loaded, err)
	}
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id)); !errors.Is(err, ErrRouteConflict) {
		t.Fatal(err)
	}
	forget := f.enable(id)
	forget.Action = "forget"
	cleared, err := mgr.ChangeEntryStateFor(ctx, "", forget)
	if err != nil || len(cleared.DisabledEntries) != 0 || len(f.updates) != 2 || len(cleared.Entries) != 3 {
		t.Fatalf("forget: %+v, %v", cleared, err)
	}
	t.Logf("SQLite insert failure: 0 PUTs; lost disable + enable responses, retries and local cleanup: %d total PUTs, %d live rules", len(f.updates), len(cleared.Entries))
}

func TestRouteDNSRecovery(t *testing.T) {
	ctx := t.Context()
	f := routeFixture(t)
	mgr := newTestManager(t, f)
	cname := cloudflare.DNSRecord{ID: "dns-1", Name: "a.example.com", Type: "CNAME", Content: "tunnel-1.cfargotunnel.com", Proxied: new(false), TTL: 120, Comment: "homelab", Tags: []string{"service:home"}}
	f.dnsRecords = []cloudflare.DNSRecord{cname}
	disabled, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, true))
	if err != nil || len(f.dnsRecords) != 0 || !disabled.DisabledEntries[0].RestoreDNS {
		t.Fatalf("disable: %+v %v", disabled, err)
	}
	id := disabled.DisabledEntries[0].ID
	// A different app took the name. Do not overwrite it or re-publish ingress.
	other := cname
	other.Content = "other.example.com"
	f.dnsRecords = []cloudflare.DNSRecord{other}
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id)); !errors.Is(err, ErrRouteConflict) || len(f.updates) != 1 || f.dnsRecords[0].Content != other.Content {
		t.Fatalf("DNS conflict: %v", err)
	}
	f.dnsRecords = nil
	f.createErr = errors.New("permission denied")
	partial, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id))
	if err != nil || partial.Warning == "" || !partial.DisabledEntries[0].Active || len(f.dnsRecords) != 0 {
		t.Fatalf("partial result: %+v %v", partial, err)
	}
	f.createErr = nil
	live := f.rawConfig
	f.rawConfig = jsontext.Value(strings.Replace(live.String(), "local.test", "other.test", 1))
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id)); !errors.Is(err, ErrRouteConflict) || len(f.dnsRecords) != 0 {
		t.Fatalf("changed origin: %v", err)
	}
	f.rawConfig = live
	recovered, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(id))
	if err != nil || recovered.Warning != "" || len(recovered.DisabledEntries) != 0 || len(f.updates) != 2 || !reflect.DeepEqual(f.dnsRecords, []cloudflare.DNSRecord{cname}) {
		t.Fatalf("recovery: %+v %v DNS: %+v", recovered, err, f.dnsRecords)
	}
	t.Logf("CNAME: 1 → 0 → 1; failed creation and DNS-only retry: %d total ingress PUTs; TTL=%d, proxied=%t, comment=%q", len(f.updates), f.dnsRecords[0].TTL, *f.dnsRecords[0].Proxied, f.dnsRecords[0].Comment)
	f.deleteErr = errors.New("permission denied")
	partial, err = mgr.ChangeEntryStateFor(ctx, "", f.disable(0, true))
	if err != nil || partial.Warning == "" || len(f.dnsRecords) != 1 || len(partial.Entries) != 2 {
		t.Fatalf("DNS removal failure not reported: %+v %v", partial, err)
	}
}

func TestRouteGuardsAndOrdering(t *testing.T) {
	ctx := t.Context()
	f := routeFixture(t)
	mgr := newTestManager(t, f)
	wrong := f.disable(0, false)
	wrong.TunnelID = "another"
	for _, req := range []EntryStateRequest{wrong, f.disable(2, false), f.enable(123)} {
		if _, err := mgr.ChangeEntryStateFor(ctx, "", req); !errors.Is(err, ErrRouteConflict) {
			t.Fatalf("%+v: %v", req, err)
		}
	}
	before := f.rawConfig
	f.rawConfig = jsontext.Value(strings.Replace(before.String(), "b.example.com", "a.example.com", 1))
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, true)); !errors.Is(err, ErrRouteConflict) || len(f.updates) > 0 || f.dnsListCalls != 0 {
		t.Fatalf("shared hostname: %v", err)
	}
	f.rawConfig = jsontext.Value(strings.Replace(before.String(), "a.example.com", "*.example.com", 1))
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, true)); !errors.Is(err, ErrRouteConflict) || len(f.updates) > 0 || f.dnsListCalls != 0 {
		t.Fatalf("wildcard DNS: %v", err)
	}
	f.rawConfig = before
	release, err := mgr.beginWrite(mgr.cfgMgr.Get().TunnelManagement)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, false)); !errors.Is(err, ErrRouteConflict) {
		t.Fatal(err)
	}
	if _, err := mgr.DeleteEntry(ctx, 0); !errors.Is(err, ErrRouteConflict) {
		t.Fatal(err)
	}
	release()
	for _, first := range []int{0, 1} {
		if _, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, false)); err != nil {
			t.Fatal(err)
		}
		both, err := mgr.ChangeEntryStateFor(ctx, "", f.disable(0, false))
		if err != nil || len(both.DisabledEntries) != 2 || len(both.Entries) != 1 {
			t.Fatalf("two disabled: %+v %v", both, err)
		}
		cfg := mgr.cfgMgr.Get().TunnelManagement
		cfg.AccountID = "other"
		if rows, err := mgr.savedRoutes(ctx, cfg); err != nil || len(rows) != 0 {
			t.Fatal("cross-account read", err)
		}
		for _, i := range []int{first, 1 - first} {
			if _, err := mgr.ChangeEntryStateFor(ctx, "", f.enable(both.DisabledEntries[i].ID)); err != nil {
				t.Fatal(err)
			}
		}
		if !(savedRoute{raw: before}).matchesRaw(f.rawConfig) {
			t.Fatal("order or settings changed", f.rawConfig)
		}
	}
}

type concurrentDNSClient struct {
	*fakeCFClient
	changeOnLookup int
}

func (f concurrentDNSClient) ListDNSRecords(ctx context.Context, rc *cloudflare.ResourceContainer, params cloudflare.ListDNSRecordsParams) ([]cloudflare.DNSRecord, *cloudflare.ResultInfo, error) {
	records, info, err := f.fakeCFClient.ListDNSRecords(ctx, rc, params)
	if f.dnsListCalls == f.changeOnLookup {
		f.config.Version++ // Another writer edited the tunnel during DNS lookup.
	}
	return records, info, err
}

func TestRouteDNSConcurrentTunnelChange(t *testing.T) {
	for _, lookup := range []int{1, 2} {
		f := routeFixture(t)
		f.dnsRecords = []cloudflare.DNSRecord{{ID: "dns-1", Name: "a.example.com", Type: "CNAME", Content: "tunnel-1.cfargotunnel.com"}}
		mgr := newTestManager(t, f)
		mgr.newClient = func(config.TunnelManagementConfig) (cloudflareClient, error) {
			return concurrentDNSClient{f, lookup}, nil
		}
		resp, err := mgr.ChangeEntryStateFor(t.Context(), "", f.disable(0, true))
		if len(f.dnsRecords) != 1 || len(f.updates) != lookup-1 {
			t.Fatalf("lookup %d: %d DNS records, %d PUTs", lookup, len(f.dnsRecords), len(f.updates))
		}
		if lookup == 1 && !errors.Is(err, ErrRouteConflict) {
			t.Fatalf("before PUT: %v", err)
		}
		if lookup == 2 && (err != nil || resp.Warning == "" || len(resp.DisabledEntries) != 1) {
			t.Fatalf("after PUT: %+v, %v", resp, err)
		}
		t.Logf("tunnel changed during DNS lookup %d: %d ingress PUTs, CNAME retained", lookup, len(f.updates))
	}
}

func TestRouteCloudflareSDK(t *testing.T) {
	f := routeFixture(t)
	mgr := newTestManager(t, f)
	var puts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/accounts/account-1/cfd_tunnel/tunnel-1/configurations" || r.Header.Get("Authorization") != "Bearer token-1" {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL)
			w.WriteHeader(400)
			return
		}
		switch r.Method {
		case http.MethodGet:
			fmt.Fprintf(w, `{"success":true,"result":{"tunnel_id":"tunnel-1","version":7,"config":%s}}`, f.rawConfig)
		case http.MethodPut:
			puts.Add(1)
			var doc routeDocument
			if err := json.UnmarshalRead(r.Body, &doc); err != nil || len(doc.Config.Ingress) != 2 || !strings.Contains(doc.Config.Other.String(), "futureGlobal") {
				t.Errorf("body %+v: %v", doc, err)
			}
			w.WriteHeader(503)
			fmt.Fprint(w, `{"success":false,"errors":[{"code":1000,"message":"unavailable"}]}`)
		default:
			t.Error(r.Method)
		}
	}))
	defer server.Close()
	mgr.newClient = func(cfg config.TunnelManagementConfig) (cloudflareClient, error) {
		return cloudflare.NewWithAPIToken(cfg.APIToken, cloudflare.BaseURL(server.URL), cloudflare.UsingRateLimit(10000))
	}
	if _, err := mgr.ChangeEntryStateFor(t.Context(), "", f.disable(0, false)); err == nil || puts.Load() != 1 {
		t.Fatalf("503: %d PUT(s), %v", puts.Load(), err)
	}
	saved, err := mgr.savedRoutes(t.Context(), mgr.cfgMgr.Get().TunnelManagement)
	if err != nil || len(saved) != 1 {
		t.Fatalf("expected recovery copy: %v", err)
	}
	t.Logf("real cloudflare-go SDK → HTTP 503: %d PUT, %d recovery copy, no automatic retries", puts.Load(), len(saved))
}

func TestForgetDisabledRouteClosesOnlyItsSlot(t *testing.T) {
	f := routeFixture(t)
	mgr := newTestManager(t, f)
	ctx := t.Context()
	f.rawConfig = jsontext.Value(strings.Replace(f.rawConfig.String(), `{"service":"http_status:404"}`, `{"hostname":"c.example.com","service":"http://app"},{"service":"http_status:404"}`, 1))
	change := func(req EntryStateRequest) ConfigurationResponse {
		t.Helper()
		cfg, err := mgr.ChangeEntryStateFor(ctx, "", req)
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	change(f.disable(0, false))
	both := change(f.disable(0, false))
	forget := f.enable(both.DisabledEntries[0].ID)
	forget.Action = "forget"
	one := change(forget)
	if len(f.updates) != 2 || len(one.DisabledEntries) != 1 || one.DisabledEntries[0].Index != 0 {
		t.Fatal(one)
	}
	restored := change(f.enable(one.DisabledEntries[0].ID))
	if restored.Entries[0].Hostname != "b.example.com" || restored.Entries[1].Hostname != "c.example.com" {
		t.Fatal(restored.Entries)
	}
}
