package tunnelmgr

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"cfui/internal/config"

	cloudflare "github.com/cloudflare/cloudflare-go"
)

var ErrRouteConflict = errors.New("tunnel route conflict")

type EntryStateRequest struct {
	Action    string `json:"action"`
	TunnelID  string `json:"tunnel_id"`
	Version   *int   `json:"version"`
	Index     *int   `json:"index"`
	ID        int64  `json:"id"`
	RemoveDNS bool   `json:"remove_dns"`
}

// Do not interleave whole-config read/modify/write operations within this
// manager. This is not a lock on independent writers in the Cloudflare console.
func (m *Manager) beginWrite(cfg config.TunnelManagementConfig) (func(), error) {
	key := [2]string{cfg.AccountID, cfg.TunnelID}
	if _, busy := m.writing.LoadOrStore(key, struct{}{}); busy {
		return nil, fmt.Errorf("%w: another update is in progress; reload and retry", ErrRouteConflict)
	}
	return func() { m.writing.Delete(key) }, nil
}

// Keep the original wire values, including future fields the typed SDK and
// the web form do not model. Only the ingress array is changed on a toggle.
type routeDocument struct {
	Config struct {
		Ingress []jsontext.Value `json:"ingress"`
		Other   jsontext.Value   `json:",embed"`
	} `json:"config"`
}

type routeChange struct {
	store    *routeStore
	client   cloudflareClient
	endpoint string
	zoneID   string // One hostname per change; re-read records, not the zone list.
	current  cloudflare.TunnelConfigurationResult
	doc      routeDocument
	saved    []savedRoute
	warning  string
}

func (req EntryStateRequest) validate() error {
	if req.Version == nil || req.TunnelID == "" {
		return errors.New("tunnel_id and version are required")
	}
	switch req.Action {
	case "disable":
		if req.Index == nil || req.ID != 0 {
			return errors.New("active route index is required")
		}
	case "enable", "forget":
		if req.ID <= 0 || req.Index != nil || req.RemoveDNS {
			return errors.New("saved route id is required without index or remove_dns")
		}
	default:
		return errors.New("action disable, enable or forget is required")
	}
	return nil
}

// ChangeEntryStateFor accepts a reference to a live or locally saved rule,
// never a client-supplied backup or DNS record.
func (m *Manager) ChangeEntryStateFor(ctx context.Context, tunnelKey string, req EntryStateRequest) (ConfigurationResponse, error) {
	if err := req.validate(); err != nil {
		return ConfigurationResponse{}, err
	}
	cfg, client, err := m.clientFor(tunnelKey)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	if cfg.TunnelID != req.TunnelID {
		return ConfigurationResponse{}, fmt.Errorf("%w: selected tunnel changed; reload", ErrRouteConflict)
	}
	release, err := m.beginWrite(cfg)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	defer release()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	store, err := m.openRoutes(ctx, cfg)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	defer store.Close()
	c := routeChange{
		store: store, client: client,
		endpoint: fmt.Sprintf("/accounts/%s/cfd_tunnel/%s/configurations", url.PathEscape(cfg.AccountID), url.PathEscape(cfg.TunnelID)),
	}
	// The factory makes a fresh SDK client per call. Never blindly retry a
	// whole-config PUT or a DNS mutation after losing a response.
	if api, ok := client.(*cloudflare.API); ok {
		if err := cloudflare.UsingRetryPolicy(0, 0, 0)(api); err != nil {
			return ConfigurationResponse{}, err
		}
	}
	remote, err := client.Raw(ctx, http.MethodGet, c.endpoint, nil, nil)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	if !remote.Success {
		return ConfigurationResponse{}, errors.New("tunnel configuration read not confirmed")
	}
	if err := json.Unmarshal(remote.Result, &c.current); err != nil {
		return ConfigurationResponse{}, err
	}
	if c.current.TunnelID != req.TunnelID || c.current.Version != *req.Version {
		return ConfigurationResponse{}, fmt.Errorf("%w: remote configuration changed; reload", ErrRouteConflict)
	}
	if err := json.Unmarshal(remote.Result, &c.doc); err != nil {
		return ConfigurationResponse{}, err
	}
	c.saved, err = store.list(ctx)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	if req.Action == "disable" {
		err = c.disable(ctx, *req.Index, req.RemoveDNS)
	} else {
		i := slices.IndexFunc(c.saved, func(r savedRoute) bool { return r.ID == req.ID })
		if i == -1 {
			return ConfigurationResponse{}, fmt.Errorf("%w: saved route not found; reload", ErrRouteConflict)
		}
		if req.Action == "forget" {
			r := c.saved[i]
			err = store.remove(ctx, r, r.match(c.current.Config.Ingress) < 0)
		} else {
			err = c.enable(ctx, c.saved[i])
		}
	}
	if err != nil {
		return ConfigurationResponse{}, err
	}
	saved, err := store.list(ctx)
	if err != nil {
		return ConfigurationResponse{}, err
	}
	resp := configurationWithSaved(c.current, saved)
	resp.Warning = c.warning
	return resp, nil
}

func (c *routeChange) publish(ctx context.Context) error {
	body, err := json.Marshal(c.doc)
	if err != nil {
		return err
	}
	updated, err := c.client.Raw(ctx, http.MethodPut, c.endpoint, body, nil)
	if err != nil {
		return fmt.Errorf("tunnel update not confirmed; reload to check the saved copy: %w", err)
	}
	if !updated.Success {
		return errors.New("tunnel configuration update not confirmed; reload to check the saved copy")
	}
	var result cloudflare.TunnelConfigurationResult
	if err := json.Unmarshal(updated.Result, &result); err != nil {
		return err
	}
	if result.TunnelID != c.store.tunnel || result.Version <= c.current.Version || len(result.Config.Ingress) != len(c.doc.Config.Ingress) {
		return fmt.Errorf("%w: unexpected update response; reload", ErrRouteConflict)
	}
	// Check the published copy, not the outgoing body, before removing any backup.
	c.doc = routeDocument{}
	if err := json.Unmarshal(updated.Result, &c.doc); err != nil {
		return err
	}
	c.current = result
	return nil
}

func (r savedRoute) match(rules []cloudflare.UnvalidatedIngressRule) int {
	return slices.IndexFunc(rules, func(rule cloudflare.UnvalidatedIngressRule) bool {
		return routeHost(rule.Hostname) == routeHost(r.Hostname) && rule.Path == r.Path
	})
}

func isFallback(rule cloudflare.UnvalidatedIngressRule) bool {
	host := routeHost(rule.Hostname)
	return (host == "" || host == "*") && strings.TrimSpace(rule.Path) == ""
}

func (c *routeChange) disable(ctx context.Context, index int, removeDNS bool) error {
	rules := c.current.Config.Ingress
	if index < 0 || index >= len(rules) {
		return fmt.Errorf("entry index %d is out of range", index)
	}
	entry := ingressEntry(index, rules[index])
	host := routeHost(entry.Hostname)
	if isFallback(rules[index]) {
		return fmt.Errorf("%w: cannot disable the catch-all rule", ErrRouteConflict)
	}
	for i, other := range rules {
		if i != index && routeHost(other.Hostname) == host && (other.Path == entry.Path || removeDNS) {
			return fmt.Errorf("%w: duplicate route or shared hostname; keep shared DNS", ErrRouteConflict)
		}
	}
	// Count the slots of earlier disabled rules so multiple routes can be
	// restored in either order without changing first-match routing.
	for _, r := range c.saved {
		if removeDNS && routeHost(r.Hostname) == host {
			return fmt.Errorf("%w: saved routes also use this hostname; keep shared DNS", ErrRouteConflict)
		}
		if active := r.match(rules); active == index {
			return fmt.Errorf("%w: a saved copy already exists; review it first", ErrRouteConflict)
		} else if active < 0 && r.Index <= entry.Index {
			entry.Index++
		}
	}
	r := savedRoute{DisabledEntry: DisabledEntry{IngressRule: entry}, raw: c.doc.Config.Ingress[index]}
	if removeDNS {
		record, err := c.tunnelCNAME(ctx, host)
		if err != nil {
			return err
		}
		r.dns = record
	}
	// Commit the recovery copy before the first remote side effect. A failed
	// or ambiguous response must not destroy the only copy of this rule.
	if err := c.store.save(ctx, r); err != nil {
		return err
	}
	c.doc.Config.Ingress = slices.Delete(c.doc.Config.Ingress, index, index+1)
	if err := c.publish(ctx); err != nil {
		return err
	}
	if r.match(c.current.Config.Ingress) >= 0 {
		return fmt.Errorf("%w: route is still active", ErrRouteConflict)
	}
	if r.dns != nil {
		if err := c.removeCNAME(ctx, r); err != nil {
			c.warning = fmt.Sprintf("Route disabled. DNS removal not confirmed: %v", err)
		}
	}
	return nil
}

// Compare complete rules, including origin options unknown to the SDK. Keep
// integer precision: RFC 8785 canonicalization would round large integers.
func (r savedRoute) matchesRaw(live jsontext.Value) bool {
	a, b := r.raw.Clone(), live.Clone()
	order := jsontext.ReorderRawObjects(true)
	return a.Format(order) == nil && b.Format(order) == nil && bytes.Equal(a, b)
}

func (c *routeChange) enable(ctx context.Context, r savedRoute) error {
	rules := c.current.Config.Ingress
	if active := r.match(rules); active >= 0 {
		// Only finish an interrupted DNS restore. Do not replace a matching
		// hostname/path or publish a duplicate after a lost PUT response.
		if r.dns == nil || !r.matchesRaw(c.doc.Config.Ingress[active]) {
			return fmt.Errorf("%w: the hostname and path are already active", ErrRouteConflict)
		}
	} else {
		// Fail before exposing the origin if another application now owns DNS.
		if r.dns != nil {
			if _, err := c.tunnelCNAME(ctx, routeHost(r.Hostname)); err != nil {
				return err
			}
		}
		index := r.Index
		for _, other := range c.saved {
			if other.Index < r.Index && other.match(rules) < 0 {
				index--
			}
		}
		if !hasCatchAll(rules) {
			return fmt.Errorf("%w: missing catch-all rule", ErrRouteConflict)
		}
		index = max(0, min(index, len(rules)-1))
		c.doc.Config.Ingress = slices.Insert(c.doc.Config.Ingress, index, r.raw)
		if err := c.publish(ctx); err != nil {
			return err
		}
		if active := r.match(c.current.Config.Ingress); active != index || !r.matchesRaw(c.doc.Config.Ingress[index]) {
			return fmt.Errorf("%w: restore not confirmed; saved copy retained", ErrRouteConflict)
		}
	}
	if r.dns != nil {
		if err := c.restoreCNAME(ctx, r); err != nil {
			c.warning = fmt.Sprintf("Route active. DNS restore not confirmed; saved copy retained: %v", err)
			return nil
		}
	}
	return c.store.remove(ctx, r, false)
}
