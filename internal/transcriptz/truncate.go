package transcriptz

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/klauspost/compress/zstd"
)

// TruncateConfig bounds large tool output before it is persisted.
//
// MaxBytes is the per-string threshold. A larger tool text is replaced by
// HeadBytes/TailBytes plus a sha256 and an artifact reference. Marker and
// smoke text is never truncated: it is the evidence settlement reports quote.
type TruncateConfig struct {
	MaxBytes     int
	HeadBytes    int
	TailBytes    int
	ArtifactDir  string
	MarkerTokens []string
}

func (c TruncateConfig) normalized() TruncateConfig {
	if c.MaxBytes <= 0 {
		c.MaxBytes = 8 << 10
	}
	if c.HeadBytes <= 0 || c.HeadBytes >= c.MaxBytes {
		c.HeadBytes = c.MaxBytes / 2
	}
	if c.TailBytes <= 0 || c.TailBytes >= c.MaxBytes {
		c.TailBytes = c.MaxBytes / 4
	}
	if len(c.MarkerTokens) == 0 {
		c.MarkerTokens = []string{"-DONE", "MARKER", "SMOKE"}
	}
	return c
}

// TruncateStats is the fail-first evidence: how much of the transcript was
// tool_call_update traffic, and how much of it survived truncation/dedup.
type TruncateStats struct {
	Lines        int64 `json:"lines"`
	ToolLines    int64 `json:"tool_lines"`
	MarkerLines  int64 `json:"marker_lines"`
	Truncated    int64 `json:"truncated"`
	Deduped      int64 `json:"deduped"`
	Delta        int64 `json:"delta"`
	Artifacts    int64 `json:"artifacts"`
	InBytes      int64 `json:"in_bytes"`
	OutBytes     int64 `json:"out_bytes"`
	ToolInBytes  int64 `json:"tool_in_bytes"`
	ToolOutBytes int64 `json:"tool_out_bytes"`
}

func (s TruncateStats) ToolShare() float64 {
	if s.InBytes == 0 {
		return 0
	}
	return float64(s.ToolInBytes) / float64(s.InBytes)
}

func (s TruncateStats) SavedBytes() int64 { return s.InBytes - s.OutBytes }

type seenInfo struct {
	count int
	bytes int
}

type toolState struct {
	hash string
	full int
}

// Processor is a stateful JSONL truncator. It must see lines in order so that
// repeated and growing tool outputs can be turned into references/deltas.
type Processor struct {
	cfg     TruncateConfig
	enc     *zstd.Encoder
	seen    map[string]*seenInfo
	perTool map[string]*toolState
	stats   TruncateStats
}

func NewProcessor(cfg TruncateConfig) (*Processor, error) {
	cfg = cfg.normalized()
	enc, err := zstd.NewWriter(nil,
		zstd.WithEncoderLevel(zstd.SpeedBetterCompression),
		zstd.WithEncoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	return &Processor{cfg: cfg, enc: enc, seen: map[string]*seenInfo{}, perTool: map[string]*toolState{}}, nil
}

func (p *Processor) Stats() TruncateStats { return p.stats }

func (p *Processor) Close() {
	if p.enc != nil {
		p.enc.Close()
		p.enc = nil
	}
}

// Process transforms a chunk of complete JSONL lines. Non-tool lines and
// marker/smoke lines are returned byte-for-byte unchanged.
func (p *Processor) Process(data []byte) ([]byte, error) {
	var out bytes.Buffer
	for len(data) > 0 {
		i := bytes.IndexByte(data, '\n')
		var line []byte
		if i < 0 {
			line, data = data, nil
		} else {
			line, data = data[:i+1], data[i+1:]
		}
		got, err := p.ProcessLine(line)
		if err != nil {
			return nil, err
		}
		out.Write(got)
	}
	return out.Bytes(), nil
}

// ProcessLine transforms one line (with or without its trailing newline).
func (p *Processor) ProcessLine(line []byte) ([]byte, error) {
	body, nl := line, []byte(nil)
	if len(body) > 0 && body[len(body)-1] == '\n' {
		body, nl = body[:len(body)-1], []byte("\n")
	}
	p.stats.Lines++
	p.stats.InBytes += int64(len(line))
	if len(bytes.TrimSpace(body)) == 0 {
		p.stats.OutBytes += int64(len(line))
		return line, nil
	}
	if p.isMarker(body) {
		p.stats.MarkerLines++
		p.stats.OutBytes += int64(len(line))
		return line, nil
	}
	if !couldBeTool(body) {
		p.stats.OutBytes += int64(len(line))
		return line, nil
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		p.stats.OutBytes += int64(len(line))
		return line, nil
	}
	kind, toolID := toolRecord(v)
	if kind == "" {
		p.stats.OutBytes += int64(len(line))
		return line, nil
	}
	p.stats.ToolLines++
	p.stats.ToolInBytes += int64(len(line))

	changed := false
	var walkErr error
	walkStrings(v, "", func(key, s string) string {
		if walkErr != nil || !eligibleKey(key) || len(s) <= p.cfg.MaxBytes || p.containsMarker(s) {
			return s
		}
		rep, err := p.truncate(toolID, s)
		if err != nil {
			walkErr = err
			return s
		}
		changed = true
		return rep
	})
	if walkErr != nil {
		return nil, walkErr
	}
	if !changed {
		p.stats.OutBytes += int64(len(line))
		p.stats.ToolOutBytes += int64(len(line))
		return line, nil
	}
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	b = append(b, nl...)
	p.stats.OutBytes += int64(len(b))
	p.stats.ToolOutBytes += int64(len(b))
	return b, nil
}

func (p *Processor) truncate(toolID, s string) (string, error) {
	sum := sha256.Sum256([]byte(s))
	hash := hex.EncodeToString(sum[:])
	if _, err := p.writeArtifact(hash, s, toolID); err != nil {
		return "", err
	}
	prev := p.perTool[toolID]
	var rep string
	switch {
	case prev != nil && prev.hash != hash && prev.full > 0 && len(s) > prev.full && p.hasPrefixArtifact(prev.hash, prev.full, s):
		suffix := s[prev.full:]
		rep = fmt.Sprintf("[bridge-delta base=%s off=%d sha256=%s bytes=%d ref=artifact:%s]\n%s",
			prev.hash, prev.full, hash, len(s), hash, p.clip(suffix))
		p.stats.Delta++
	case p.seen[hash] != nil && p.seen[hash].count > 0:
		rep = fmt.Sprintf("[bridge-repeat sha256=%s bytes=%d ref=artifact:%s]", hash, len(s), hash)
		p.stats.Deduped++
	default:
		rep = p.clipWithMarker(s, hash)
		p.stats.Truncated++
	}
	si := p.seen[hash]
	if si == nil {
		si = &seenInfo{bytes: len(s)}
		p.seen[hash] = si
	}
	si.count++
	p.perTool[toolID] = &toolState{hash: hash, full: len(s)}
	return rep, nil
}

// hasPrefixArtifact checks that s extends the previously stored text without
// keeping that text in memory: the artifact is the source of truth.
func (p *Processor) hasPrefixArtifact(hash string, full int, s string) bool {
	if p.cfg.ArtifactDir == "" || len(s) < full {
		return false
	}
	prev, err := p.readArtifact(hash)
	if err != nil || len(prev) != full {
		return false
	}
	return bytes.HasPrefix([]byte(s), prev)
}

func (p *Processor) readArtifact(hash string) ([]byte, error) {
	payload, err := os.ReadFile(filepath.Join(p.cfg.ArtifactDir, hash+".zst"))
	if err != nil {
		return nil, err
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	return dec.DecodeAll(payload, nil)
}

func (p *Processor) clipWithMarker(s, hash string) string {
	return fmt.Sprintf("%s\n[bridge-truncated sha256=%s bytes=%d ref=artifact:%s]\n%s",
		p.head(s), hash, len(s), hash, p.tail(s))
}

func (p *Processor) clip(s string) string {
	if len(s) <= p.cfg.MaxBytes {
		return s
	}
	sum := sha256.Sum256([]byte(s))
	return fmt.Sprintf("%s\n[bridge-clipped sha256=%s bytes=%d]\n%s",
		p.head(s), hex.EncodeToString(sum[:]), len(s), p.tail(s))
}

func (p *Processor) head(s string) string { return runePrefix(s, p.cfg.HeadBytes) }

func (p *Processor) tail(s string) string {
	i := len(s) - p.cfg.TailBytes
	if i <= 0 {
		return s
	}
	for i < len(s) && (s[i]&0xC0) == 0x80 {
		i++
	}
	return s[i:]
}

func runePrefix(s string, n int) string {
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && (s[i]&0xC0) == 0x80 {
		i--
	}
	return s[:i]
}

func (p *Processor) isMarker(line []byte) bool {
	for _, tok := range p.cfg.MarkerTokens {
		if bytes.Contains(line, []byte(tok)) {
			return true
		}
	}
	return false
}

func (p *Processor) containsMarker(s string) bool {
	for _, tok := range p.cfg.MarkerTokens {
		if strings.Contains(s, tok) {
			return true
		}
	}
	return false
}

func (p *Processor) writeArtifact(hash, text, toolID string) (string, error) {
	if p.cfg.ArtifactDir == "" {
		return "artifact:" + hash, nil
	}
	if err := os.MkdirAll(p.cfg.ArtifactDir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(p.cfg.ArtifactDir, hash+".zst")
	if _, err := os.Stat(path); err == nil {
		return "artifact:" + hash, nil
	}
	payload := p.enc.EncodeAll([]byte(text), nil)
	tmp, err := os.CreateTemp(p.cfg.ArtifactDir, ".artifact-*")
	if err != nil {
		return "", err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return "", err
	}
	if _, err := tmp.Write(payload); err != nil {
		tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(name, path); err != nil {
		return "", err
	}
	meta, _ := json.Marshal(map[string]any{
		"sha256": hash, "bytes": len(text), "tool_call_id": toolID, "codec": "zstd",
	})
	_ = os.WriteFile(filepath.Join(p.cfg.ArtifactDir, hash+".json"), append(meta, '\n'), 0o600)
	p.stats.Artifacts++
	return "artifact:" + hash, nil
}

func couldBeTool(line []byte) bool {
	return bytes.Contains(line, []byte("tool_call_update")) ||
		bytes.Contains(line, []byte("tool_call")) ||
		bytes.Contains(line, []byte("toolResult")) ||
		bytes.Contains(line, []byte("tool_result"))
}

func eligibleKey(k string) bool {
	switch strings.ToLower(k) {
	case "text", "data", "output", "stdout", "stderr", "delta", "rawoutput", "raw_output", "result":
		return true
	}
	return false
}

// toolRecord recognizes both ACP transcript shapes (p/update/params.update
// with sessionUpdate) and pi's message toolResult records.
func toolRecord(v any) (kind, toolID string) {
	m, ok := v.(map[string]any)
	if !ok {
		return "", ""
	}
	for _, key := range []string{"p", "update"} {
		if sub, ok := m[key].(map[string]any); ok {
			if k := stringField(sub, "sessionUpdate"); k == "tool_call_update" || k == "tool_call" {
				return k, firstString(sub, "toolCallId", "tool_call_id", "id")
			}
		}
	}
	if params, ok := m["params"].(map[string]any); ok {
		if sub, ok := params["update"].(map[string]any); ok {
			if k := stringField(sub, "sessionUpdate"); k == "tool_call_update" || k == "tool_call" {
				return k, firstString(sub, "toolCallId", "tool_call_id", "id")
			}
		}
	}
	if stringField(m, "type") == "message" {
		if msg, ok := m["message"].(map[string]any); ok {
			role := strings.ToLower(stringField(msg, "role"))
			if role == "toolresult" || role == "tool_result" {
				return "tool_result", firstString(msg, "toolCallId", "tool_call_id", "id")
			}
		}
	}
	if k := stringField(m, "sessionUpdate"); k == "tool_call_update" || k == "tool_call" {
		return k, firstString(m, "toolCallId", "tool_call_id", "id")
	}
	return "", ""
}

func stringField(m map[string]any, key string) string {
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s := stringField(m, k); s != "" {
			return s
		}
	}
	return ""
}

// walkStrings visits every string value with its immediate object key.
func walkStrings(v any, key string, fn func(key, s string) string) {
	switch x := v.(type) {
	case map[string]any:
		for k, child := range x {
			if s, ok := child.(string); ok {
				x[k] = fn(k, s)
				continue
			}
			walkStrings(child, k, fn)
		}
	case []any:
		for i, child := range x {
			if s, ok := child.(string); ok {
				x[i] = fn(key, s)
				continue
			}
			walkStrings(child, key, fn)
		}
	}
}
