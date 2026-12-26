package main

import (
	"os"
	"strings"
	"testing"
)

func TestAppInitStartsStatusPollingBeforeOptionalRemoteFeatures(t *testing.T) {
	js, err := os.ReadFile("web/dist/js/app-init.js")
	if err != nil {
		t.Fatalf("read app-init.js: %v", err)
	}
	src := string(js)

	statusIdx := strings.Index(src, "await fetchStatus({ required: true });")
	pollIdx := strings.Index(src, "pollWhenVisible(fetchStatus, 2000,")
	bootIdx := strings.Index(src, "await loadWorkspaceData();")
	optionalIdx := strings.Index(src, "loadSelectedTab();")
	if statusIdx < 0 || pollIdx < 0 || bootIdx < 0 || optionalIdx < 0 || pollIdx > bootIdx || statusIdx > optionalIdx {
		t.Fatal("status polling must be registered and core data loaded before optional tab services")
	}
}

func TestAppTunnelDoesNotFallbackProfileTokenToLegacyConfig(t *testing.T) {
	js, err := os.ReadFile("web/dist/js/app-tunnel.js")
	if err != nil {
		t.Fatalf("read app-tunnel.js: %v", err)
	}
	src := string(js)

	if strings.Contains(src, "profile.token || cfg.token") {
		t.Fatalf("new or empty tunnel profiles must not inherit the legacy top-level token in the form")
	}
	if !strings.Contains(src, "$('token-input').value = profile ? (profile.token || '') : (cfg?.token || '');") {
		t.Fatalf("app-tunnel.js is missing the profile-safe token form binding")
	}
}

func TestBackupUIAssetsAreWired(t *testing.T) {
	index, err := os.ReadFile("web/dist/index.html")
	if err != nil {
		t.Fatalf("read index: %v", err)
	}
	src := string(index)
	for _, marker := range []string{
		`id="config-backup-export"`,
		`id="config-backup-import"`,
		`id="config-backup-export-dialog"`,
		`id="config-backup-import-dialog"`,
		`src="/js/app-backup.js"`,
	} {
		if !strings.Contains(src, marker) {
			t.Fatalf("index missing %s", marker)
		}
	}
	initJS, err := os.ReadFile("web/dist/js/app-init.js")
	if err != nil {
		t.Fatalf("read app-init.js: %v", err)
	}
	if !strings.Contains(string(initJS), "wireBackup") {
		t.Fatal("app-init.js does not wire backup UI")
	}
}
