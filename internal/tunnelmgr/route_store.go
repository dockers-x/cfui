package tunnelmgr

import (
	"context"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"strings"

	"cfui/internal/config"
	"cfui/internal/persist"

	cloudflare "github.com/cloudflare/cloudflare-go"
)

// DisabledEntry is a local snapshot, not an index in the live ingress array.
// Active means Cloudflare currently has a rule at the same hostname and path
// (e.g. a concurrent dashboard edit or an interrupted toggle).
type DisabledEntry struct {
	IngressRule
	ID         int64 `json:"id"`
	Active     bool  `json:"active"`
	RestoreDNS bool  `json:"restore_dns"`
}

type savedRoute struct {
	DisabledEntry
	raw jsontext.Value
	dns *cloudflare.DNSRecord
}

// Scope backups by the actual Cloudflare resource, not the editable profile key.
type routeStore struct {
	*sql.DB
	account, tunnel string
}

func (m *Manager) openRoutes(ctx context.Context, cfg config.TunnelManagementConfig) (*routeStore, error) {
	db, err := persist.OpenRawDB(m.cfgMgr.Dir())
	if err != nil {
		return nil, err
	}
	_, err = db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS disabled_tunnel_routes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id TEXT NOT NULL, tunnel_id TEXT NOT NULL,
		hostname TEXT NOT NULL, path TEXT NOT NULL, position INTEGER NOT NULL,
		rule BLOB NOT NULL, dns BLOB,
		UNIQUE (account_id, tunnel_id, hostname, path)
	)`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize disabled routes: %w", err)
	}
	return &routeStore{db, cfg.AccountID, cfg.TunnelID}, nil
}

func routeHost(host string) string {
	return strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
}

func (s *routeStore) save(ctx context.Context, r savedRoute) error {
	dns, err := json.Marshal(r.dns)
	if err != nil {
		return err
	}
	// The default WAL/NORMAL setting is sufficient for a process restart,
	// but this may soon be the only copy. Sync its commit before the PUT.
	conn, err := s.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "PRAGMA synchronous=FULL"); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, `INSERT INTO disabled_tunnel_routes
		(account_id, tunnel_id, hostname, path, position, rule, dns) VALUES (?,?,?,?,?,?,?)`,
		s.account, s.tunnel, routeHost(r.Hostname), r.Path, r.Index, []byte(r.raw), dns)
	return err
}

func (s *routeStore) remove(ctx context.Context, r savedRoute, dropSlot bool) error {
	tx, err := s.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `DELETE FROM disabled_tunnel_routes WHERE account_id=? AND tunnel_id=? AND id=?`, s.account, s.tunnel, r.ID); err != nil {
		return err
	}
	// Forgetting an inactive copy closes its slot. Restoring it instead fills
	// that slot with a live rule and must not shift other saved positions.
	if dropSlot {
		if _, err := tx.ExecContext(ctx, `UPDATE disabled_tunnel_routes SET position = position - 1
			WHERE account_id=? AND tunnel_id=? AND position>?`, s.account, s.tunnel, r.Index); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (m *Manager) savedRoutes(ctx context.Context, cfg config.TunnelManagementConfig) ([]savedRoute, error) {
	s, err := m.openRoutes(ctx, cfg)
	if err != nil {
		return nil, err
	}
	defer s.Close()
	return s.list(ctx)
}

func (s *routeStore) list(ctx context.Context) ([]savedRoute, error) {
	rows, err := s.QueryContext(ctx, `SELECT id, position, rule, dns FROM disabled_tunnel_routes
		WHERE account_id=? AND tunnel_id=? ORDER BY position, id`, s.account, s.tunnel)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var routes []savedRoute
	for rows.Next() {
		var r savedRoute
		var raw, dns []byte
		if err := rows.Scan(&r.ID, &r.Index, &raw, &dns); err != nil {
			return nil, err
		}
		var rule cloudflare.UnvalidatedIngressRule
		if err := json.Unmarshal(raw, &rule); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(dns, &r.dns); err != nil {
			return nil, err
		}
		r.raw = raw
		r.IngressRule = ingressEntry(r.Index, rule)
		r.RestoreDNS = r.dns != nil
		routes = append(routes, r)
	}
	return routes, rows.Err()
}

func configurationWithSaved(current cloudflare.TunnelConfigurationResult, saved []savedRoute) ConfigurationResponse {
	resp := toConfigurationResponse(current)
	for _, r := range saved {
		r.Active = r.match(current.Config.Ingress) >= 0
		resp.DisabledEntries = append(resp.DisabledEntries, r.DisabledEntry)
	}
	return resp
}
