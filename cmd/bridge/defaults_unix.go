//go:build !windows

package main

import "os"

func defaultRootsFlag() string { return "/work,/tmp" }

func defaultChildHomeFlag() string { return os.TempDir() }
