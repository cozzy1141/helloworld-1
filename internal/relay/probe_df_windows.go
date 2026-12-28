//go:build windows

package relay

func probeDF(path string) (avail, total any) { return nil, nil }
