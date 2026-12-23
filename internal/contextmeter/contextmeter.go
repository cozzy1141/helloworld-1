// Package contextmeter measures what a pi lane actually puts into the model
// context, from the session JSONL that bridge already syncs. It is read-only:
// it never rewrites a line, never truncates, and never creates an artifact.
//
// Segment bytes are the JSON bytes of each persisted content block (the same
// shape that is replayed to the model). Token estimates are a local heuristic;
// real usage fields from the transcript always take precedence for request
// totals and for the resend multiple.
package contextmeter

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

const (
	// Schema identifies the report shape.
	Schema = "bridge-context-meter/v1"

	SegmentSystem         = "system"
	SegmentTask           = "task"
	SegmentUserFollowup   = "user_followup"
	SegmentToolResult     = "tool_result"
	SegmentAssistantText  = "assistant_text"
	SegmentAssistantThink = "assistant_thinking"
	SegmentAssistantTool  = "assistant_tool_call"
	SegmentSummary        = "summary"
	SegmentOther          = "other"

	CompactionTriggered    = "TRIGGERED"
	CompactionNotTriggered = "NOT_TRIGGERED"
	CompactionUnknown      = "UNKNOWN"

	// SystemUnknownReason is used when the session file has no non-empty
	// system text. pi builds the real system prompt at request time (tools,
	// skills, environment), so an empty/missing persisted system message is
	// UNKNOWN, never an observed zero.
	SystemUnknownReason = "pi builds the system prompt at request time; session JSONL persists no system text"
)

// Options controls the meter. The zero value is disabled: Measure consumes
// nothing and returns an empty report. ContextWindow/ReserveTokens are inputs,
// not defaults: when either is 0 the compaction conclusion is UNKNOWN.
type Options struct {
	Enabled       bool
	ContextWindow int64
	ReserveTokens int64
	// KeepRecentTokens is recorded for the design (pi uses it for the
	// post-trigger cut point, not for shouldCompact).
	KeepRecentTokens int64
	// ShadowThresholdTokens only computes a T1 upper-bound estimate for
	// tool results above this token estimate. It never spools, truncates or
	// replaces anything; zero disables the estimate.
	ShadowThresholdTokens int64
}

// SegmentStat is one context segment. Known=false means the segment could not
// be observed at this layer (missing is not zero).
type SegmentStat struct {
	Name           string `json:"name"`
	Bytes          int64  `json:"bytes"`
	Blocks         int64  `json:"blocks"`
	TokensEstimate int64  `json:"tokens_estimate"`
	Known          bool   `json:"known"`
	Reason         string `json:"reason,omitempty"`
}

// PromptStats uses the real usage fields in the transcript. Prompt tokens are
// input+cacheRead+cacheWrite (the whole replayed context for that request).
type PromptStats struct {
	Requests            int     `json:"requests"`
	UsageRequests       int     `json:"usage_requests"`
	PromptTokensSum     int64   `json:"prompt_tokens_sum"`
	FinalPromptTokens   int64   `json:"final_prompt_tokens"`
	MaxPromptTokens     int64   `json:"max_prompt_tokens"`
	ResendMultiple      float64 `json:"resend_multiple"`        // sum / final
	ResendMultipleVsMax float64 `json:"resend_multiple_vs_max"` // sum / max
}

// RepeatStats is identification only: nothing is deleted or rewritten.
type RepeatStats struct {
	ToolResults               int64   `json:"tool_results"`
	UniqueToolResults         int64   `json:"unique_tool_results"`
	DuplicateOccurrences      int64   `json:"duplicate_occurrences"`
	DuplicateBytes            int64   `json:"duplicate_bytes"`
	ToolTextBytes             int64   `json:"tool_text_bytes"`
	DuplicateShareOfTool      float64 `json:"duplicate_share_of_tool"`
	ConsecutivePrefixPairs    int64   `json:"consecutive_prefix_pairs"`
	ConsecutivePrefixBytes    int64   `json:"consecutive_prefix_bytes"`
	StreamingPrefixObservable bool    `json:"streaming_prefix_observable"`
	StreamingPrefixReason     string  `json:"streaming_prefix_reason,omitempty"`
}

// CompactionEvent is one persisted compaction entry.
type CompactionEvent struct {
	RequestIndex int    `json:"request_index"`
	TokensBefore int64  `json:"tokens_before"`
	Timestamp    string `json:"timestamp,omitempty"`
	SummaryBytes int64  `json:"summary_bytes"`
}

// CompactionStats pairs the window declaration with the observed events.
// TriggerTokens follows pi's shouldCompact (compaction.js): it fires only when
// contextTokens > contextWindow-reserveTokens. keepRecentTokens controls the
// cut point after that decision, not the trigger.
type CompactionStats struct {
	Events            []CompactionEvent `json:"events"`
	TriggerTokens     int64             `json:"trigger_tokens"`
	Conclusion        string            `json:"conclusion"`
	MaxPromptTokens   int64             `json:"max_prompt_tokens"`
	DistanceToTrigger int64             `json:"distance_to_trigger,omitempty"`
	Evidence          string            `json:"evidence,omitempty"`
}

// ShadowStats is a design-only T1 upper bound. It assumes every qualifying
// tool result is spooled to disk, replaced by a fixed stub pointer, and never
// read back by the model. It does not change the transcript.
type ShadowStats struct {
	Enabled                  bool     `json:"enabled"`
	ThresholdTokens          int64    `json:"threshold_tokens"`
	StubBytes                int64    `json:"stub_bytes"`
	StubTokens               int64    `json:"stub_tokens"`
	QualifyingToolResults    int64    `json:"qualifying_tool_results"`
	BaselineResentBytes      int64    `json:"baseline_resent_bytes"`
	SavedBytesUpper          int64    `json:"saved_bytes_upper"`
	SavedTokensUpper         int64    `json:"saved_tokens_upper"`
	ResendMultipleBefore     float64  `json:"resend_multiple_before"`
	ResendMultipleAfterUpper float64  `json:"resend_multiple_after_upper"`
	Assumptions              []string `json:"assumptions,omitempty"`
}

// Report is one session's measurement.
type Report struct {
	Schema      string          `json:"schema"`
	Enabled     bool            `json:"enabled"`
	SessionID   string          `json:"session_id,omitempty"`
	Model       string          `json:"model,omitempty"`
	Lines       int64           `json:"lines"`
	Messages    int64           `json:"messages"`
	Requests    int             `json:"requests"`
	Segments    []SegmentStat   `json:"segments"`
	TotalBytes  int64           `json:"total_bytes"`
	BytesSent   int64           `json:"bytes_sent_sum_raw"`
	BytesFinal  int64           `json:"bytes_final_raw"`
	BytesResend float64         `json:"bytes_resend_multiple_raw"`
	Prompt      PromptStats     `json:"prompt"`
	Repeat      RepeatStats     `json:"repeat"`
	Compaction  CompactionStats `json:"compaction"`
	Shadow      ShadowStats     `json:"shadow"`
	Notes       []string        `json:"notes,omitempty"`
}

type rawLine struct {
	Type    string `json:"type"`
	ModelID string `json:"modelId"`
	Summary string `json:"summary"`
	Tokens  int64  `json:"tokensBefore"`
	TS      string `json:"timestamp"`
	Message struct {
		Role       string          `json:"role"`
		Content    json.RawMessage `json:"content"`
		Usage      json.RawMessage `json:"usage"`
		ToolCallID string          `json:"toolCallId"`
	} `json:"message"`
}

type usage struct {
	Input      int64 `json:"input"`
	Output     int64 `json:"output"`
	CacheRead  int64 `json:"cacheRead"`
	CacheWrite int64 `json:"cacheWrite"`
	Total      int64 `json:"totalTokens"`
}

type toolEvent struct {
	bytes, tokens int64
	atRequest     int
	epoch         int
}

// Measure reads pi session JSONL. Malformed lines are skipped (the file is
// append-only and may end mid-line); a read error is returned.
func Measure(r io.Reader, opts Options) (Report, error) {
	rep := Report{Schema: Schema, Enabled: opts.Enabled, Segments: []SegmentStat{}}
	if !opts.Enabled {
		return rep, nil
	}
	if r == nil {
		return rep, fmt.Errorf("contextmeter: nil reader")
	}

	seg := map[string]*SegmentStat{
		SegmentSystem: {Name: SegmentSystem, Known: false, Reason: SystemUnknownReason},
	}
	order := []string{SegmentSystem, SegmentTask, SegmentUserFollowup, SegmentToolResult,
		SegmentAssistantText, SegmentAssistantThink, SegmentAssistantTool, SegmentSummary, SegmentOther}
	add := func(name string, bytes, tokens int64) {
		s := seg[name]
		if s == nil {
			s = &SegmentStat{Name: name, Known: true}
			seg[name] = s
		}
		s.Bytes += bytes
		s.Blocks++
		s.TokensEstimate += tokens
	}

	var (
		cumulative     int64
		bytesSent      int64
		requests       int
		firstUserSeen  bool
		usageSeen      int
		promptSum      int64
		promptFinal    int64
		promptMax      int64
		lastToolText   string
		hasLastTool    bool
		seenTool       = map[string]int64{}
		seenToolBytes  = map[string]int64{}
		toolTextBytes  int64
		dupOccurrences int64
		dupBytes       int64
		prefixPairs    int64
		prefixBytes    int64
		events         []CompactionEvent
		toolEvents     []toolEvent
		epochEnds      []int
		epoch          int
		skipped        int64
	)

	addTool := func(text string) {
		h := sha256.Sum256([]byte(text))
		key := hex.EncodeToString(h[:])
		n := int64(len(text))
		toolEvents = append(toolEvents, toolEvent{bytes: n, tokens: EstimateTokens(text), atRequest: requests, epoch: epoch})
		seenTool[key]++
		seenToolBytes[key] += n
		toolTextBytes += n
		if hasLastTool && lastToolText != "" && strings.HasPrefix(text, lastToolText) {
			prefixPairs++
			prefixBytes += int64(len(lastToolText))
		}
		lastToolText, hasLastTool = text, true
	}

	br := bufio.NewReaderSize(r, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			rep.Lines++
			var rl rawLine
			if json.Unmarshal(line, &rl) != nil {
				skipped++
			} else {
				switch rl.Type {
				case "session":
					var h struct {
						ID string `json:"id"`
					}
					if json.Unmarshal(line, &h) == nil {
						rep.SessionID = h.ID
					}
				case "model_change":
					if rl.ModelID != "" {
						rep.Model = rl.ModelID
					}
				case "compaction":
					event := CompactionEvent{RequestIndex: requests, TokensBefore: rl.Tokens, Timestamp: rl.TS,
						SummaryBytes: int64(len(rl.Summary))}
					events = append(events, event)
					epochEnds = append(epochEnds, requests)
					epoch++
					add(SegmentSummary, event.SummaryBytes, EstimateTokens(rl.Summary))
					cumulative += event.SummaryBytes
				case "message":
					rep.Messages++
					role := strings.ToLower(strings.TrimSpace(rl.Message.Role))
					blocks := contentBlocks(rl.Message.Content)
					isFirstUser := role == "user" && !firstUserSeen
					if role == "assistant" {
						requests++
						bytesSent += cumulative
						if u, ok := parseUsage(rl.Message.Usage); ok {
							pt := u.Input + u.CacheRead + u.CacheWrite
							if pt == 0 && u.Total > u.Output {
								pt = u.Total - u.Output
							}
							if pt > 0 {
								usageSeen++
								promptSum += pt
								promptFinal = pt
								if pt > promptMax {
									promptMax = pt
								}
							}
						}
					}
					if role == "user" {
						firstUserSeen = true
					}
					var toolText strings.Builder
					for _, raw := range blocks {
						var head struct {
							Type     string          `json:"type"`
							Text     string          `json:"text"`
							Thinking string          `json:"thinking"`
							Content  json.RawMessage `json:"content"`
						}
						_ = json.Unmarshal(raw, &head)
						b := int64(len(raw))
						txt := head.Text
						if head.Type == "thinking" && head.Thinking != "" {
							txt = head.Thinking
						}
						if txt == "" && len(raw) > 0 && raw[0] == '"' {
							_ = json.Unmarshal(raw, &txt)
						}
						tokens := EstimateTokens(txt)
						if txt == "" {
							tokens = EstimateTokens(string(raw))
						}
						name := SegmentOther
						switch role {
						case "system":
							name = SegmentSystem
							if strings.TrimSpace(head.Text) != "" {
								seg[SegmentSystem].Known = true
								seg[SegmentSystem].Reason = ""
							}
						case "user":
							if isFirstUser {
								name = SegmentTask
							} else {
								name = SegmentUserFollowup
							}
						case "toolresult", "tool_result":
							name = SegmentToolResult
							tt := txt
							if tt == "" && len(head.Content) > 0 {
								var inner struct {
									Text string `json:"text"`
								}
								if json.Unmarshal(head.Content, &inner) == nil {
									tt = inner.Text
								}
							}
							toolText.WriteString(tt)
						case "assistant":
							switch head.Type {
							case "text":
								name = SegmentAssistantText
							case "thinking":
								name = SegmentAssistantThink
							case "toolCall":
								name = SegmentAssistantTool
							}
						}
						add(name, b, tokens)
						cumulative += b
					}
					if role == "toolresult" || role == "tool_result" {
						addTool(toolText.String())
					}
				}
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return rep, err
		}
	}

	for _, name := range order {
		if s := seg[name]; s != nil && (s.Blocks > 0 || name == SegmentSystem) {
			rep.Segments = append(rep.Segments, *s)
		}
	}
	for _, s := range rep.Segments {
		rep.TotalBytes += s.Bytes
	}
	rep.Requests = requests
	rep.BytesSent = bytesSent
	rep.BytesFinal = cumulative
	// BytesSent replays the same prefix for every request. Across a compaction
	// the old blocks are not subtracted here, so this is a raw upper bound; the
	// usage-based resend multiple is the authoritative one.
	if cumulative > 0 {
		rep.BytesResend = round3(float64(bytesSent) / float64(cumulative))
	}
	rep.Prompt = PromptStats{
		Requests: requests, UsageRequests: usageSeen, PromptTokensSum: promptSum,
		FinalPromptTokens: promptFinal, MaxPromptTokens: promptMax,
	}
	if promptFinal > 0 {
		rep.Prompt.ResendMultiple = round3(float64(promptSum) / float64(promptFinal))
	}
	if promptMax > 0 {
		rep.Prompt.ResendMultipleVsMax = round3(float64(promptSum) / float64(promptMax))
	}

	for k, n := range seenTool {
		rep.Repeat.ToolResults += n
		if n > 1 {
			dupOccurrences += n - 1
			dupBytes += seenToolBytes[k] * (n - 1) / n
		}
	}
	rep.Repeat.UniqueToolResults = int64(len(seenTool))
	rep.Repeat.DuplicateOccurrences = dupOccurrences
	rep.Repeat.DuplicateBytes = dupBytes
	rep.Repeat.ToolTextBytes = toolTextBytes
	if toolTextBytes > 0 {
		rep.Repeat.DuplicateShareOfTool = round6(float64(dupBytes) / float64(toolTextBytes))
	}
	rep.Repeat.ConsecutivePrefixPairs = prefixPairs
	rep.Repeat.ConsecutivePrefixBytes = prefixBytes
	rep.Repeat.StreamingPrefixObservable = false
	rep.Repeat.StreamingPrefixReason = "session JSONL stores final tool results; streamed tool_call_update prefixes are only visible in the ACP relay (internal/sessionclient/termdisplay.go)"

	if opts.ShadowThresholdTokens > 0 {
		epochEnds = append(epochEnds, requests)
		const stubBytes, stubTokens = int64(200), int64(50)
		sh := ShadowStats{Enabled: true, ThresholdTokens: opts.ShadowThresholdTokens,
			StubBytes: stubBytes, StubTokens: stubTokens, ResendMultipleBefore: rep.BytesResend}
		for _, e := range toolEvents {
			if e.tokens <= opts.ShadowThresholdTokens {
				continue
			}
			end := requests
			if e.epoch >= 0 && e.epoch < len(epochEnds) {
				end = epochEnds[e.epoch]
			}
			subsequent := int64(end - e.atRequest)
			if subsequent < 0 {
				subsequent = 0
			}
			sh.QualifyingToolResults++
			sh.BaselineResentBytes += e.bytes * subsequent
			if e.bytes > stubBytes {
				sh.SavedBytesUpper += (e.bytes - stubBytes) * subsequent
			}
			if e.tokens > stubTokens {
				sh.SavedTokensUpper += (e.tokens - stubTokens) * subsequent
			}
		}
		if rep.BytesFinal > 0 {
			sh.ResendMultipleAfterUpper = round3(float64(rep.BytesSent-sh.SavedBytesUpper) / float64(rep.BytesFinal))
		}
		sh.Assumptions = []string{
			"upper bound: every qualifying tool result is spooled and replaced by a 200-byte/50-token stub in every later request of its compaction epoch",
			"the model never reads a spooled result back; retrieval would add bytes and is not counted",
			"compaction's kept-recent messages are not modeled; savings stop at the next compaction entry",
			"tool sizes use EstimateTokens; real usage fields are per request, not per tool",
		}
		rep.Shadow = sh
	}

	rep.Compaction = compactionStats(events, opts, promptMax)
	if skipped > 0 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("%d malformed line(s) skipped", skipped))
	}
	return rep, nil
}

func contentBlocks(raw json.RawMessage) []json.RawMessage {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var arr []json.RawMessage
	if json.Unmarshal(raw, &arr) == nil {
		return arr
	}
	return []json.RawMessage{raw}
}

func parseUsage(raw json.RawMessage) (usage, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return usage{}, false
	}
	var u usage
	if json.Unmarshal(raw, &u) != nil {
		return usage{}, false
	}
	return u, true
}

func compactionStats(events []CompactionEvent, opts Options, maxPrompt int64) CompactionStats {
	c := CompactionStats{Events: events, MaxPromptTokens: maxPrompt, Conclusion: CompactionUnknown}
	if opts.ContextWindow > 0 && opts.ReserveTokens > 0 {
		c.TriggerTokens = opts.ContextWindow - opts.ReserveTokens
	}
	if len(events) > 0 {
		c.Conclusion = CompactionTriggered
		var maxBefore int64
		for _, e := range events {
			if e.TokensBefore > maxBefore {
				maxBefore = e.TokensBefore
			}
		}
		c.Evidence = fmt.Sprintf("compaction entries=%d max_tokens_before=%d trigger=%d", len(events), maxBefore, c.TriggerTokens)
		return c
	}
	switch {
	case c.TriggerTokens <= 0:
		c.Evidence = "context window or reserve tokens not provided; cannot decide"
	case maxPrompt < c.TriggerTokens:
		c.Conclusion = CompactionNotTriggered
		c.DistanceToTrigger = c.TriggerTokens - maxPrompt
		c.Evidence = fmt.Sprintf("no compaction entry; max_prompt=%d < trigger=%d", maxPrompt, c.TriggerTokens)
	default:
		c.Evidence = fmt.Sprintf("no compaction entry but max_prompt=%d >= trigger=%d; check auto-compaction enabled/keepRecent guard", maxPrompt, c.TriggerTokens)
	}
	return c
}

// EstimateTokens is a local heuristic, not a tokenizer: ASCII bytes/4 plus one
// token per non-ASCII rune (CJK is roughly rune-per-token). It excludes message
// framing, the system prompt and tool schemas, so for a full request it is a
// lower bound; English/code is usually within ~25%, CJK less certain. Real
// usage fields in the transcript are authoritative whenever present.
func EstimateTokens(s string) int64 {
	if s == "" {
		return 0
	}
	ascii, non := 0, 0
	for _, r := range s {
		if r < 128 {
			ascii++
		} else {
			non++
		}
	}
	return int64((ascii+3)/4 + non)
}

// Metric is one metrics_samples row (source context-meter).
type Metric struct {
	Subject string            `json:"subject"`
	Metric  string            `json:"metric"`
	Value   float64           `json:"value"`
	Unit    string            `json:"unit"`
	Labels  map[string]string `json:"labels,omitempty"`
}

// Metrics maps a report to current-state metric rows. Unknown segments emit no
// row (missing is not zero).
func (r Report) Metrics(_ int64) []Metric {
	if !r.Enabled {
		return nil
	}
	subject := r.SessionID
	if subject == "" {
		subject = "unknown"
	}
	labels := map[string]string{}
	if r.Model != "" {
		labels["model"] = r.Model
	}
	out := []Metric{
		{Subject: subject, Metric: "context.bytes.total", Value: float64(r.TotalBytes), Unit: "bytes", Labels: labels},
		{Subject: subject, Metric: "context.compaction.events", Value: float64(len(r.Compaction.Events)), Unit: "count", Labels: labels},
	}
	if r.Prompt.UsageRequests > 0 {
		out = append(out,
			Metric{Subject: subject, Metric: "context.prompt.tokens.sum", Value: float64(r.Prompt.PromptTokensSum), Unit: "tokens", Labels: labels},
			Metric{Subject: subject, Metric: "context.prompt.tokens.final", Value: float64(r.Prompt.FinalPromptTokens), Unit: "tokens", Labels: labels},
			Metric{Subject: subject, Metric: "context.prompt.tokens.max", Value: float64(r.Prompt.MaxPromptTokens), Unit: "tokens", Labels: labels},
			Metric{Subject: subject, Metric: "context.prompt.resend_multiple", Value: r.Prompt.ResendMultiple, Unit: "ratio", Labels: labels})
	}
	if r.Repeat.ToolResults > 0 {
		out = append(out,
			Metric{Subject: subject, Metric: "context.tool_result.duplicate_bytes", Value: float64(r.Repeat.DuplicateBytes), Unit: "bytes", Labels: labels},
			Metric{Subject: subject, Metric: "context.tool_result.duplicate_share", Value: r.Repeat.DuplicateShareOfTool, Unit: "ratio", Labels: labels})
	}
	for _, s := range r.Segments {
		if !s.Known {
			continue
		}
		out = append(out, Metric{Subject: subject, Metric: "context.segment." + s.Name + ".bytes",
			Value: float64(s.Bytes), Unit: "bytes", Labels: labels})
	}
	if r.Shadow.Enabled {
		l := map[string]string{"threshold_tokens": strconv.FormatInt(r.Shadow.ThresholdTokens, 10)}
		for k, v := range labels {
			l[k] = v
		}
		out = append(out,
			Metric{Subject: subject, Metric: "context.shadow.saved_bytes_upper", Value: float64(r.Shadow.SavedBytesUpper), Unit: "bytes", Labels: l},
			Metric{Subject: subject, Metric: "context.shadow.resend_multiple_after_upper", Value: r.Shadow.ResendMultipleAfterUpper, Unit: "ratio", Labels: l})
	}
	if r.Compaction.Conclusion == CompactionTriggered {
		l := map[string]string{"conclusion": r.Compaction.Conclusion}
		for k, v := range labels {
			l[k] = v
		}
		out = append(out, Metric{Subject: subject, Metric: "context.compaction.triggered", Value: 1, Unit: "bool", Labels: l})
	}
	if r.Compaction.Conclusion == CompactionNotTriggered {
		l := map[string]string{"conclusion": r.Compaction.Conclusion}
		for k, v := range labels {
			l[k] = v
		}
		out = append(out, Metric{Subject: subject, Metric: "context.compaction.triggered", Value: 0, Unit: "bool", Labels: l})
	}
	return out
}

func round3(v float64) float64 {
	return roundN(v, 1000)
}

func round6(v float64) float64 {
	return roundN(v, 1000000)
}

func roundN(v, scale float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*scale) / scale
}
