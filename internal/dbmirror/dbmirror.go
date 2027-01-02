// Package dbmirror is the DB-hub P0 read-only mirror judge: five-count
// reconciliation (+gate_events), whole-batch zstd transfer, broker
// data-plane byte counter as traffic proxy, over-limit machine judge.
// The mirror never writes back to the source file stream; diffs go to a
// conflict queue for CAS three-way comparison, never auto-adjudicated.
package dbmirror

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"sort"
	"strings"

	"github.com/klauspost/compress/zstd"
)

// EvidenceKeyword is the persistent-surface true-row token (evidence_events
// row / durable log), fixed at red stage. Container stdout does not count.
const EvidenceKeyword = "db_hub_mirror_reconcile"

// DailyTrafficBudgetBytes caps mirror traffic at 0.02% of the 10GB/day
// new-server budget.
const DailyTrafficBudgetBytes = 2_000_000

// Over-limit triggers (strictly greater-than; exact edge is not over).
const (
	maxDFPct            = 70.0
	maxDBBytes          = 2_000_000_000
	maxBlobCASBytes     = 1_000_000_000
	maxEnvelopeDailyNew = 500
)

// Counts is the reconciliation dimension set: envelope five counts plus
// keeper gate_events.
type Counts struct {
	Candidate  int64 `json:"candidate"`
	Applied    int64 `json:"applied"`
	Unknown    int64 `json:"unknown"`
	Skipped    int64 `json:"skipped"`
	Mismatch   int64 `json:"mismatch"`
	GateEvents int64 `json:"gate_events"`
}

func (c Counts) dims() []struct {
	name string
	val  int64
} {
	return []struct {
		name string
		val  int64
	}{
		{"candidate", c.Candidate}, {"applied", c.Applied}, {"unknown", c.Unknown},
		{"skipped", c.Skipped}, {"mismatch", c.Mismatch}, {"gate_events", c.GateEvents},
	}
}

// Input is one mirror reconcile observation. BrokerBytes nil means the
// broker metrics surface was unreadable: UNKNOWN, never filled with 0.
type Input struct {
	Source           Counts  `json:"source"`
	Mirror           Counts  `json:"mirror"`
	BrokerBytes      *int64  `json:"broker_bytes"`
	HasData          bool    `json:"has_data"`
	PrevCursor       int64   `json:"prev_cursor"`
	Cursor           int64   `json:"cursor"`
	BatchBytes       int64   `json:"batch_bytes"`
	DFPct            float64 `json:"df_pct"`
	DBBytes          int64   `json:"db_bytes"`
	BlobCASBytes     int64   `json:"blobcas_bytes"`
	EnvelopeDailyNew int64   `json:"envelope_daily_new"`
}

// Result is the machine verdict. AutoAdjudicated is structurally false:
// conflicts queue for CAS comparison, no automatic ruling.
type Result struct {
	Verdict         string           `json:"verdict"` // pass|conflict|unknown
	Diffs           map[string]int64 `json:"diffs"`
	ConflictQueue   []string         `json:"conflict_queue"`
	AutoAdjudicated bool             `json:"auto_adjudicated"`
	BrokerBytes     string           `json:"broker_bytes"` // number or UNKNOWN
	OverLimit       []string         `json:"over_limit"`
	Red             bool             `json:"red"`
	Presentation    string           `json:"presentation"`
	KeeperLine      string           `json:"keeper_line"`
	EvidenceLine    string           `json:"evidence_line"`
}

// Reconcile judges one observation. It never mutates the input (read-only
// mirror, source file stream untouched).
func Reconcile(in Input) Result {
	r := Result{Diffs: map[string]int64{}, BrokerBytes: "UNKNOWN"}
	src, mir := in.Source.dims(), in.Mirror.dims()
	for i := range src {
		d := src[i].val - mir[i].val
		r.Diffs[src[i].name] = d
		if d != 0 {
			r.ConflictQueue = append(r.ConflictQueue,
				fmt.Sprintf("%s:source=%d mirror=%d diff=%d", src[i].name, src[i].val, mir[i].val, d))
		}
	}
	if in.Cursor < in.PrevCursor {
		r.ConflictQueue = append(r.ConflictQueue,
			fmt.Sprintf("cursor:prev=%d cursor=%d regression", in.PrevCursor, in.Cursor))
	}
	if in.BrokerBytes != nil {
		r.BrokerBytes = fmt.Sprint(*in.BrokerBytes)
	}
	r.OverLimit = overLimit(in)
	r.Verdict = verdictOf(len(r.ConflictQueue) > 0, in.BrokerBytes == nil)
	r.Red = r.Verdict == "conflict" || len(r.OverLimit) > 0
	r.Presentation = presentation(in, r)
	r.KeeperLine = fmt.Sprintf("DB镜像 对账 候选%d 应用%d 未知%d 跳过%d 不匹配%d gate_events%d broker_bytes=%s verdict=%s",
		in.Source.Candidate, in.Source.Applied, in.Source.Unknown, in.Source.Skipped,
		in.Source.Mismatch, in.Source.GateEvents, r.BrokerBytes, r.Verdict)
	r.EvidenceLine = fmt.Sprintf("%s verdict=%s candidate=%d applied=%d unknown=%d skipped=%d mismatch=%d gate_events=%d broker_bytes=%s cursor=%d batch_bytes=%d conflicts=%d over_limit=%s",
		EvidenceKeyword, r.Verdict, in.Source.Candidate, in.Source.Applied, in.Source.Unknown,
		in.Source.Skipped, in.Source.Mismatch, in.Source.GateEvents, r.BrokerBytes,
		in.Cursor, in.BatchBytes, len(r.ConflictQueue), strings.Join(r.OverLimit, ","))
	return r
}

// verdictOf is the single verdict classification point: conflict beats
// unknown beats pass; missing metrics never masquerade as zero-diff pass.
func verdictOf(conflict, brokerMissing bool) string {
	switch {
	case conflict:
		return "conflict"
	case brokerMissing:
		return "unknown"
	default:
		return "pass"
	}
}

func overLimit(in Input) []string {
	var out []string
	if in.DFPct > maxDFPct {
		out = append(out, fmt.Sprintf("df_pct=%.1f>70", in.DFPct))
	}
	if in.DBBytes > maxDBBytes {
		out = append(out, fmt.Sprintf("db_bytes=%d>2000000000", in.DBBytes))
	}
	if in.BlobCASBytes > maxBlobCASBytes {
		out = append(out, fmt.Sprintf("blobcas_bytes=%d>1000000000", in.BlobCASBytes))
	}
	if in.EnvelopeDailyNew > maxEnvelopeDailyNew {
		out = append(out, fmt.Sprintf("envelope_daily_new=%d>500", in.EnvelopeDailyNew))
	}
	if in.BatchBytes > DailyTrafficBudgetBytes {
		out = append(out, fmt.Sprintf("batch_bytes=%d>%d", in.BatchBytes, DailyTrafficBudgetBytes))
	}
	return out
}

func presentation(in Input, r Result) string {
	if !in.HasData && len(r.ConflictQueue) == 0 && len(r.OverLimit) == 0 {
		return "镜像暂无数据（预期空态）"
	}
	if len(r.ConflictQueue) > 0 {
		return "对账差进冲突队列: " + strings.Join(r.ConflictQueue, "; ")
	}
	if len(r.OverLimit) > 0 {
		return "超限: " + strings.Join(r.OverLimit, "; ")
	}
	return "对账零差"
}

// CompressBatch packs the whole batch into ONE zstd frame (never per-file):
// sorted names, length-prefixed entries, single compression stream.
func CompressBatch(files map[string][]byte) ([]byte, error) {
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	var raw bytes.Buffer
	var tmp [binary.MaxVarintLen64]byte
	put := func(v uint64) {
		n := binary.PutUvarint(tmp[:], v)
		raw.Write(tmp[:n])
	}
	put(uint64(len(names)))
	for _, n := range names {
		put(uint64(len(n)))
		raw.WriteString(n)
		put(uint64(len(files[n])))
		raw.Write(files[n])
	}
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		return nil, err
	}
	return enc.EncodeAll(raw.Bytes(), nil), nil
}

// DecompressBatch reverses CompressBatch; garbage input errors cleanly.
func DecompressBatch(blob []byte) (map[string][]byte, error) {
	dec, err := zstd.NewReader(nil)
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	raw, err := dec.DecodeAll(blob, nil)
	if err != nil {
		return nil, err
	}
	rd := bytes.NewReader(raw)
	get := func() (uint64, error) { return binary.ReadUvarint(rd) }
	count, err := get()
	if err != nil {
		return nil, err
	}
	out := make(map[string][]byte, count)
	for i := uint64(0); i < count; i++ {
		nl, err := get()
		if err != nil {
			return nil, err
		}
		name := make([]byte, nl)
		if _, err := rd.Read(name); err != nil {
			return nil, err
		}
		vl, err := get()
		if err != nil {
			return nil, err
		}
		val := make([]byte, vl)
		if _, err := rd.Read(val); err != nil {
			return nil, err
		}
		out[string(name)] = val
	}
	return out, nil
}

// Registry tracks the mirror source lifecycle (S7 four questions: keeper
// registers, main-session removes, removal keeps history with neutral
// presentation, restore re-registers and resumes from cursor).
type Registry struct {
	state   string
	owner   string
	removed string
	cursor  int64
	history bool
}

func NewRegistry() *Registry { return &Registry{state: "unregistered"} }

func (r *Registry) Register(owner string) {
	r.state, r.owner, r.history = "active", owner, true
}

func (r *Registry) Remove(by string) {
	r.state, r.removed = "removed", by // history retained, source untouched
}

func (r *Registry) Restore(cursor int64) {
	r.state, r.cursor = "active", cursor
}

func (r *Registry) State() string         { return r.state }
func (r *Registry) Cursor() int64         { return r.cursor }
func (r *Registry) HistoryRetained() bool { return r.history }
