package main

import "github.com/stickland1101/bridge/internal/pionlymanifest"

// piOnlyProbeReport is the production caller for pionlymanifest.
func piOnlyProbeReport() string {
	d := pionlymanifest.Default()
	return pionlymanifest.Judge(d, "pi", d["pi"].SHA256) +
		" pi_default=on claude_default=off opencode_default=off keep2=pi,loader"
}
