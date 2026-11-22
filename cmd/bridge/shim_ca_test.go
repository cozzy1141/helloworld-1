package main

import (
	"reflect"
	"strings"
	"testing"
)

func TestRemoteEnvArgv(t *testing.T) {
	t.Setenv("NODE_OPTIONS", "--max-old-space-size=128")
	t.Setenv("UV_THREADPOOL_SIZE", "2")
	got := remoteEnvArgv([]string{"pi", "--mode", "rpc"})
	want := []string{
		"/usr/bin/env",
		"NODE_OPTIONS=--max-old-space-size=128",
		"UV_THREADPOOL_SIZE=2",
		"/bin/sh", "-c", caShellScript, "sh",
		"pi", "--mode", "rpc",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("remoteEnvArgv = %#v, want %#v", got, want)
	}
}

func TestRemoteEnvArgvNoNodeTuning(t *testing.T) {
	t.Setenv("NODE_OPTIONS", "")
	t.Setenv("UV_THREADPOOL_SIZE", "")
	got := remoteEnvArgv([]string{"pi", "--mode", "rpc"})
	want := []string{
		"/usr/bin/env",
		"/bin/sh", "-c", caShellScript, "sh",
		"pi", "--mode", "rpc",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("remoteEnvArgv = %#v, want %#v", got, want)
	}
}

func TestCAShellScriptMentionsSystemBundles(t *testing.T) {
	for _, p := range []string{
		"/etc/ssl/certs/ca-certificates.crt",
		"/etc/ssl/cert.pem",
		"/etc/pki/tls/certs/ca-bundle.crt",
	} {
		if !strings.Contains(caShellScript, p) {
			t.Fatalf("caShellScript missing %s", p)
		}
	}
	if !strings.Contains(caShellScript, "NODE_EXTRA_CA_CERTS") || !strings.Contains(caShellScript, "SSL_CERT_FILE") {
		t.Fatalf("caShellScript missing CA env: %s", caShellScript)
	}
}
