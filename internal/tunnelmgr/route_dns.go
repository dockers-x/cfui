package tunnelmgr

import (
	"context"
	"fmt"
	"slices"
	"strings"

	cloudflare "github.com/cloudflare/cloudflare-go"
)

// Only a CNAME pointing at this exact tunnel belongs to the toggle. Never
// repoint a record managed by another application or another tunnel.
func (c *routeChange) tunnelCNAME(ctx context.Context, host string) (*cloudflare.DNSRecord, error) {
	if host == "" || strings.Contains(host, "*") {
		return nil, fmt.Errorf("%w: keep DNS for wildcard or unnamed routes", ErrRouteConflict)
	}
	if c.zoneID == "" {
		zones, err := c.client.ListZonesContext(ctx, cloudflare.WithZoneFilters("", c.store.account, ""))
		if err != nil {
			return nil, err
		}
		zone := findZoneForHostname(host, zones.Result)
		if zone == nil {
			return nil, fmt.Errorf("%w: no matching zone for %s", ErrRouteConflict, host)
		}
		c.zoneID = zone.ID
	}
	records, err := listDNSRecordsByName(ctx, c.client, c.zoneID, host)
	if err != nil {
		return nil, err
	}
	// DNS lookups may be slow. Check the version again before changing the
	// tunnel or its CNAME, including when finishing a partial DNS restore.
	latest, err := c.client.GetTunnelConfiguration(ctx, cloudflare.AccountIdentifier(c.store.account), c.store.tunnel)
	if err != nil {
		return nil, err
	}
	if latest.TunnelID != c.store.tunnel || latest.Version != c.current.Version {
		return nil, fmt.Errorf("%w: configuration changed during DNS lookup; reload", ErrRouteConflict)
	}
	if len(records) == 0 {
		return nil, nil
	}
	r := records[0]
	if len(records) != 1 || r.Type != "CNAME" || r.ID == "" || routeHost(r.Name) != host || routeHost(r.Content) != routeHost(c.store.tunnel+".cfargotunnel.com") {
		return nil, fmt.Errorf("%w: DNS for %s does not belong exclusively to this tunnel", ErrRouteConflict, host)
	}
	return &r, nil
}

func (c *routeChange) removeCNAME(ctx context.Context, r savedRoute) error {
	host := routeHost(r.Hostname)
	if slices.ContainsFunc(c.current.Config.Ingress, func(other cloudflare.UnvalidatedIngressRule) bool { return routeHost(other.Hostname) == host }) {
		return fmt.Errorf("%w: hostname is still in use", ErrRouteConflict)
	}
	live, err := c.tunnelCNAME(ctx, host)
	if err != nil || live == nil {
		return err
	}
	if live.ID != r.dns.ID || !live.ModifiedOn.Equal(r.dns.ModifiedOn) {
		return fmt.Errorf("%w: DNS record changed", ErrRouteConflict)
	}
	return c.client.DeleteDNSRecord(ctx, cloudflare.ZoneIdentifier(c.zoneID), live.ID)
}

func (c *routeChange) restoreCNAME(ctx context.Context, r savedRoute) error {
	host := routeHost(r.Hostname)
	live, err := c.tunnelCNAME(ctx, host)
	if err != nil || live != nil {
		return err
	}
	record := r.dns
	_, err = c.client.CreateDNSRecord(ctx, cloudflare.ZoneIdentifier(c.zoneID), cloudflare.CreateDNSRecordParams{
		Type: "CNAME", Name: host, Content: c.store.tunnel + ".cfargotunnel.com", Proxied: record.Proxied, TTL: record.TTL,
		Comment: record.Comment, Tags: record.Tags, Settings: record.Settings,
	})
	return err
}
