// Command probe is the acceptance workload for the transcript zstd +
// tool_call_update truncation lane. It generates the same deterministic
// 20-lane transcript stream for every mode so baseline and optimized numbers
// are directly comparable.
//
// Modes:
//
//	baseline  plaintext JSONL, full tool output, no compression
//	optimized append-only zstd log + tool_call_update truncation/dedup
//
// The baseline mode deliberately exits non-zero: it proves the current
// transcript surface is plaintext-full (stored/raw = 1.0) and above the
// steady-state traffic budget. The shell wrapper treats that as expected.
package main

import (
	"bytes"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/transcriptz"
)

type options struct {
	mode   string
	dir    string
	lanes  int
	window time.Duration
	seed   int64
}

func main() {
	var o options
	flag.StringVar(&o.mode, "mode", "baseline", "baseline|optimized")
	flag.StringVar(&o.dir, "dir", "", "output directory (default: temp dir)")
	flag.IntVar(&o.lanes, "lanes", 20, "parallel transcript lanes")
	flag.DurationVar(&o.window, "window", 12*time.Second, "measured steady-state window")
	flag.Int64Var(&o.seed, "seed", 20261223, "deterministic workload seed")
	flag.Parse()

	if o.dir == "" {
		d, err := os.MkdirTemp("", "transcript-probe-")
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		o.dir = d
	}
	if err := os.MkdirAll(o.dir, 0o755); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	var err error
	switch o.mode {
	case "baseline":
		err = runBaseline(o)
	case "optimized":
		err = runOptimized(o)
	default:
		err = fmt.Errorf("unknown mode %q", o.mode)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "probe %s: %v\n", o.mode, err)
		if o.mode == "baseline" {
			os.Exit(1) // expected: baseline must fail the budget
		}
		os.Exit(2)
	}
}

const recordsPerMinute = 70

type rec struct {
	kind string
	line []byte
}

// laneGen is one deterministic transcript producer. Each lane has its own
// RNG so lane N is independent of how many lanes run.
type laneGen struct {
	id  int
	rng *rand.Rand
	seq int
	// toolBase/toolID model one long-running command whose output grows:
	// repeating it is what a real tool_call_update stream looks like.
	toolID   string
	toolBase string
	toolOff  int
}

func newLane(id int, seed int64) *laneGen {
	return &laneGen{
		id:     id,
		rng:    rand.New(rand.NewSource(seed + int64(id)*7919)),
		toolID: fmt.Sprintf("tc-%02d-%d", id, 1),
	}
}

func (l *laneGen) next() (kind string, line []byte) {
	l.seq++
	if l.id == 0 && l.seq%50 == 0 {
		return "smoke", l.smoke()
	}
	if l.seq%40 == 0 {
		return "marker", l.marker()
	}
	if l.seq%30 == 0 {
		return "tool_call_update", l.largeTool()
	}
	r := l.rng.Intn(100)
	switch {
	case r < 55:
		return "tool_call_update", l.toolUpdate()
	case r < 85:
		return "agent_message_chunk", l.agentChunk()
	case r < 97:
		return "tool_call_update", l.uniqueTool()
	default:
		if l.seq%40 == 0 {
			return "marker", l.marker()
		}
		return "turn_end", []byte(fmt.Sprintf(`{"k":"turn_end","p":{"stopReason":"end_turn","turn":%d}}`, l.seq))
	}
}

// largeTool is one oversized tool result (above the 8 KiB threshold), the
// shape that dominates real transcripts.
func (l *laneGen) largeTool() []byte {
	n := 9000 + l.rng.Intn(3000)
	var b strings.Builder
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "row %04d: file=internal/sessionfile/sync.go status=ok offset=%d sha=deadbeef%04d\n", i, i*64, i%997)
	}
	return l.toolLine(fmt.Sprintf("tc-%02d-big%d", l.id, l.seq), b.String())
}

func (l *laneGen) agentChunk() []byte {
	text := fmt.Sprintf("lane %02d step %d: reading internal/sessionfile/sync.go and checking the append-only cursor before the next pull", l.id, l.seq)
	return []byte(fmt.Sprintf(`{"k":"update","p":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":%q}}}`, text))
}

// toolUpdate grows an existing output by a small delta. The full text is
// repeated in every update (ACP semantics), so a dedup/delta store can keep
// only the suffix.
func (l *laneGen) toolUpdate() []byte {
	if l.toolBase == "" {
		l.toolBase = fmt.Sprintf("go test ./internal/sessionfile -run TestPuller -count=1\nok  \tgithub.com/stickland1101/bridge/internal/sessionfile\t%.3fs\n", 0.1+float64(l.id)/100)
	}
	if l.toolOff > 0 && l.toolOff%12 == 0 {
		// Cap the growing output: a new command starts, so the sample stays
		// at a realistic per-minute size instead of growing quadratically.
		l.toolID = fmt.Sprintf("tc-%02d-%d", l.id, l.toolOff/12+1)
		l.toolBase = ""
	}
	l.toolOff++
	// ACP re-sends the full cumulative output; every third update grows it and
	// the others repeat the same text. That is what makes dedup/zstd pay off.
	if l.toolOff%3 == 1 {
		l.toolBase += fmt.Sprintf("line %04d: ok file=internal/sessionfile/sync.go offset=%d sha=abcdef%04d\n", l.toolOff, l.toolOff*64, l.toolOff%997)
	}
	return l.toolLine(l.toolID, l.toolBase)
}

func (l *laneGen) uniqueTool() []byte {
	n := 100 + l.rng.Intn(400)
	var b strings.Builder
	fmt.Fprintf(&b, "grep -R tc-%02d-u%d .\n", l.id, l.seq)
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "internal/sessionfile/sync.go:%d: offset=%d status=ok lane=%02d\n", 100+i, l.rng.Intn(1<<20), l.id)
	}
	id := fmt.Sprintf("tc-%02d-u%d", l.id, l.seq)
	return l.toolLine(id, b.String())
}

func (l *laneGen) smoke() []byte {
	text := "SMOKE evidence " + strings.Repeat(fmt.Sprintf("lane=%02d ok marker-visible ", l.id), 400)
	return l.toolLine(fmt.Sprintf("tc-%02d-smoke", l.id), text)
}

func (l *laneGen) toolLine(id, text string) []byte {
	return []byte(fmt.Sprintf(`{"k":"update","p":{"sessionUpdate":"tool_call_update","toolCallId":%q,"status":"in_progress","content":[{"type":"content","content":{"type":"text","text":%q}}]}}`, id, text))
}

func (l *laneGen) marker() []byte {
	return []byte(fmt.Sprintf(`{"k":"marker","marker":"LANE-%02d-DONE","text":"TRANSCRIPT-ZSTD-TRUNCATE-20261223 marker lane=%02d seq=%d"}`, l.id, l.id, l.seq))
}

// minuteRecords is one simulated minute for a lane: recordsPerMinute plus a
// closing agent message and turn_end so settlement tail evidence is normal.
func minuteRecords(id int, seed int64) []rec {
	l := newLane(id, seed)
	out := make([]rec, 0, recordsPerMinute+2)
	for i := 0; i < recordsPerMinute; i++ {
		k, line := l.next()
		out = append(out, rec{k, line})
	}
	out = append(out, rec{"agent_message_chunk", l.agentChunk()})
	out = append(out, rec{"turn_end", []byte(`{"k":"turn_end","p":{"stopReason":"end_turn","turn":999}}`)})
	return out
}

func joinLines(rs []rec) []byte {
	var b bytes.Buffer
	for _, r := range rs {
		b.Write(r.line)
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// runBaseline writes the stream as plaintext JSONL and reports the current
// surface: stored bytes equal raw bytes, no truncation.
func runBaseline(o options) error {
	var rawBytes, toolBytes int64
	for lane := 0; lane < o.lanes; lane++ {
		rs := minuteRecords(lane, o.seed)
		data := joinLines(rs)
		for _, r := range rs {
			if r.kind == "tool_call_update" {
				toolBytes += int64(len(r.line)) + 1
			}
		}
		rawBytes += int64(len(data))
		if err := os.WriteFile(filepath.Join(o.dir, fmt.Sprintf("lane-%02d.jsonl", lane)), data, 0o600); err != nil {
			return err
		}
	}
	perMin := float64(rawBytes) // exactly one simulated minute per lane
	fmt.Printf("mode=baseline lanes=%d raw_bytes=%d stored_bytes=%d ratio=1.0000 tool_bytes=%d tool_share=%.3f\n",
		o.lanes, rawBytes, rawBytes, toolBytes, float64(toolBytes)/float64(rawBytes))
	fmt.Printf("mode=baseline steady_state=%.4f MiB/min threshold=0.1000 (sample: one simulated minute)\n", perMin/(1<<20))
	return fmt.Errorf("plaintext transcript surface is full-size (ratio=1.00, tool_share=%.2f); expected failure", float64(toolBytes)/float64(rawBytes))
}

type evidence struct {
	Kind       string
	HasTurnEnd bool
	StopReason string
	HasTool    bool
	AfterTool  int
	Silent     bool
	Normal     bool
}

func evidenceOf(path string) (evidence, error) {
	ev, err := lanequeue.InspectTranscriptTail(path, 0)
	if err != nil {
		return evidence{}, err
	}
	return evidence{
		Kind: ev.Kind, HasTurnEnd: ev.HasTurnEnd, StopReason: ev.StopReason,
		HasTool: ev.HasTool, AfterTool: ev.TextAfterTool, Silent: ev.Silent, Normal: ev.Normal,
	}, nil
}

// runOptimized stores the same stream through the append-only zstd log with
// tool truncation, then measures sample and real-time-window traffic.
func runOptimized(o options) error {
	baseDir := filepath.Join(o.dir, "baseline")
	matDir := filepath.Join(o.dir, "materialized")
	artDir := filepath.Join(o.dir, "artifacts")
	for _, d := range []string{baseDir, matDir, artDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			return err
		}
	}
	var rawBytes, storedBytes, toolIn, toolOut, storedRaw int64
	var markers, smokes int
	for lane := 0; lane < o.lanes; lane++ {
		rs := minuteRecords(lane, o.seed)
		base := joinLines(rs)
		basePath := filepath.Join(baseDir, fmt.Sprintf("lane-%02d.jsonl", lane))
		if err := os.WriteFile(basePath, base, 0o600); err != nil {
			return err
		}
		logPath := filepath.Join(o.dir, fmt.Sprintf("lane-%02d.jsonl.zst", lane))
		l, err := transcriptz.Open(logPath)
		if err != nil {
			return err
		}
		proc, err := transcriptz.NewProcessor(transcriptz.TruncateConfig{
			MaxBytes: 8 << 10, MaxBytesSource: "acceptance:probe", ReviewAtBytes: 8 << 10, HeadBytes: 256, TailBytes: 128, ArtifactDir: artDir,
		})
		if err != nil {
			l.Close()
			return err
		}
		for i := 0; i < len(rs); i += 30 {
			j := i + 30
			if j > len(rs) {
				j = len(rs)
			}
			stored, err := proc.Process(joinLines(rs[i:j]))
			if err != nil {
				return err
			}
			if err := l.Append(stored); err != nil {
				return err
			}
		}
		st, err := l.Verify()
		if err != nil {
			return fmt.Errorf("lane %d verify: %w", lane, err)
		}
		matPath := filepath.Join(matDir, fmt.Sprintf("lane-%02d.jsonl", lane))
		if err := l.Materialize(matPath); err != nil {
			return err
		}
		l.Close()
		proc.Close()
		ps := proc.Stats()

		mat, err := os.ReadFile(matPath)
		if err != nil {
			return err
		}
		for _, line := range bytes.Split(base, []byte("\n")) {
			if bytes.Contains(line, []byte(`"k":"marker"`)) {
				markers++
				if !bytes.Contains(mat, line) {
					return fmt.Errorf("lane %d marker not preserved verbatim", lane)
				}
			}
			if bytes.Contains(line, []byte("SMOKE evidence")) {
				smokes++
				if !bytes.Contains(mat, line) {
					return fmt.Errorf("lane %d smoke not preserved verbatim", lane)
				}
			}
		}
		bev, err := evidenceOf(basePath)
		if err != nil {
			return fmt.Errorf("lane %d baseline evidence: %w", lane, err)
		}
		mev, err := evidenceOf(matPath)
		if err != nil {
			return fmt.Errorf("lane %d materialized evidence: %w", lane, err)
		}
		if !reflect.DeepEqual(bev, mev) {
			return fmt.Errorf("lane %d settlement evidence changed: baseline=%+v optimized=%+v", lane, bev, mev)
		}
		rawBytes += int64(len(base))
		storedBytes += st.StoredSize
		storedRaw += st.RawBytes
		toolIn += ps.ToolInBytes
		toolOut += ps.ToolOutBytes
	}
	ratio := float64(storedBytes) / float64(rawBytes)
	sampleRate := float64(storedBytes) / (1 << 20) // one simulated minute
	toolShare := float64(toolIn) / float64(rawBytes)
	fmt.Printf("mode=optimized lanes=%d raw_bytes=%d stored_bytes=%d ratio=%.4f stored_raw=%d tool_share=%.3f tool_in=%d tool_out=%d\n",
		o.lanes, rawBytes, storedBytes, ratio, storedRaw, toolShare, toolIn, toolOut)
	fmt.Printf("mode=optimized sample_rate=%.4f MiB/min threshold=0.1000 (sample: one simulated minute)\n", sampleRate)
	if ratio > 0.08 {
		return fmt.Errorf("compression ratio %.4f > 0.08", ratio)
	}
	if sampleRate >= 0.1 {
		return fmt.Errorf("sample rate %.4f MiB/min >= 0.1", sampleRate)
	}

	winRate, winRaw, err := measuredWindow(o)
	if err != nil {
		return err
	}
	fmt.Printf("mode=optimized measured_window=%.4f MiB/min threshold=0.1000 window=%s raw_bytes=%d\n", winRate, o.window, winRaw)
	if winRate >= 0.1 {
		return fmt.Errorf("measured window rate %.4f MiB/min >= 0.1", winRate)
	}
	fmt.Printf("mode=optimized settlement_readability=ok lanes=%d markers=%d smoke=%d\n", o.lanes, markers, smokes)
	return nil
}

// measuredWindow appends the steady-state stream in real time and measures the
// stored bytes added during the window, so the rate is not just an estimate.
func measuredWindow(o options) (float64, int64, error) {
	dir := filepath.Join(o.dir, "window")
	art := filepath.Join(dir, "artifacts")
	if err := os.MkdirAll(art, 0o755); err != nil {
		return 0, 0, err
	}
	type lane struct {
		g *laneGen
		l *transcriptz.Log
		p *transcriptz.Processor
	}
	lanes := make([]*lane, o.lanes)
	for i := range lanes {
		l, err := transcriptz.Open(filepath.Join(dir, fmt.Sprintf("lane-%02d.zst", i)))
		if err != nil {
			return 0, 0, err
		}
		p, err := transcriptz.NewProcessor(transcriptz.TruncateConfig{MaxBytes: 8 << 10, MaxBytesSource: "acceptance:probe", ReviewAtBytes: 8 << 10, ArtifactDir: art})
		if err != nil {
			return 0, 0, err
		}
		lanes[i] = &lane{g: newLane(i, o.seed), l: l, p: p}
	}
	defer func() {
		for _, ln := range lanes {
			ln.l.Close()
			ln.p.Close()
		}
	}()
	size := func() int64 {
		var n int64
		for _, ln := range lanes {
			if st, err := os.Stat(ln.l.Path()); err == nil {
				n += st.Size()
			}
		}
		return n
	}
	start := time.Now()
	before := size()
	// Three batches per window: enough real-time samples without turning
	// every record into its own frame (headers would dominate a short log).
	const batches = 3
	total := int(float64(recordsPerMinute) * o.window.Minutes())
	perBatch := total / batches
	if perBatch < 1 {
		perBatch = 1
	}
	var raw int64
	for b := 0; b < batches; b++ {
		n := perBatch
		if b == batches-1 {
			n = total - perBatch*(batches-1)
			if n < 1 {
				n = 1
			}
		}
		for _, ln := range lanes {
			var buf bytes.Buffer
			for i := 0; i < n; i++ {
				_, line := ln.g.next()
				buf.Write(line)
				buf.WriteByte('\n')
				raw += int64(len(line)) + 1
			}
			stored, err := ln.p.Process(buf.Bytes())
			if err != nil {
				return 0, 0, err
			}
			if err := ln.l.Append(stored); err != nil {
				return 0, 0, err
			}
		}
		if b < batches-1 {
			time.Sleep(o.window / batches)
		}
	}
	if rest := o.window - time.Since(start); rest > 0 {
		time.Sleep(rest)
	}
	elapsed := time.Since(start)
	delta := size() - before
	return float64(delta) / (float64(elapsed) / float64(time.Minute)) / (1 << 20), raw, nil
}
