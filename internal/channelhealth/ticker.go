package channelhealth

// Probe ticker: one ProbeAll pass persisted as one channel_probe_ticks row
// plus per-channel channel_probe_results rows. After each pass the ticker is
// the production caller of Decide(normal): the decision is persisted as a
// provider-fallback event in the tick summary for dash/keeper. It never
// dispatches work itself, rewrites the STABLE_MODEL binding or changes the
// lane queue.

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// TickerOptions controls one tick or a bounded ticker loop.
type TickerOptions struct {
	// Interval is the wait between ticks in RunProbeTicker.
	Interval time.Duration
	// Ticks bounds RunProbeTicker; <= 0 runs until ctx is cancelled.
	Ticks int
	// TickID is an optional base id. RunProbeTicker suffixes it with -1, -2...
	TickID string
	// Probe carries clock, credential lookup, timeout and inbox plumbing.
	Probe ProbeOptions
}

// RunProbeTick runs one ProbeAll pass and records it in the unified DB. The
// returned ProbeReport is the live decision view; the tick is the persisted
// shadow record. Probe errors are still recorded before being returned.
func RunProbeTick(ctx context.Context, cfg *Config, statePath string, store *bridgedb.Store, opts TickerOptions) (ProbeReport, bridgedb.ChannelProbeTick, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if store == nil {
		return ProbeReport{}, bridgedb.ChannelProbeTick{}, fmt.Errorf("nil channel probe store")
	}
	started := opts.Probe.now()
	rep, probeErr := ProbeAll(cfg, statePath, opts.Probe)
	finished := opts.Probe.now()

	// Production Decide caller: persist effective provider / all-down /
	// recovered as a durable event on this tick (dash badge + keeper read it).
	var pfState *bridgedb.ProviderFallbackState
	if cfg != nil {
		st, _ := LoadState(statePath)
		dec := Decide(cfg, st, TaskNormal, finished, opts.Probe.lookup())
		var prev *bridgedb.ProviderFallbackState
		if p, found, err := store.LatestProviderFallback(ctx); err == nil && found {
			prev = &p
		}
		pf := ProviderFallbackFromDecision(dec, prev)
		pfState = &pf
	}

	tickID := strings.TrimSpace(opts.TickID)
	if tickID == "" {
		tickID = fmt.Sprintf("probe-%d", started.UTC().UnixNano())
	}
	tick := bridgedb.ChannelProbeTick{
		TickID:       tickID,
		StartedAtMS:  nowMS(started),
		FinishedAtMS: nowMS(finished),
		IntervalMS:   opts.Interval.Milliseconds(),
		Mode:         "shadow",
		StatePath:    statePath,
		SummaryJSON:  bridgedb.MarshalChannelProbeSummaryJSONWithFallback(rep.Warnings, rep.Errors, pfState),
		Results:      make([]bridgedb.ChannelProbeResult, 0, len(rep.Results)),
	}
	for _, r := range rep.Results {
		tick.Results = append(tick.Results, bridgedb.ChannelProbeResult{
			TickID:              tickID,
			Channel:             r.Channel,
			State:               string(r.State),
			Classification:      string(r.Classification),
			HTTPStatus:          r.HTTPStatus,
			Code:                r.Code,
			Stage:               r.Stage,
			DurationMS:          r.DurationMS,
			Requests:            r.Requests,
			Skipped:             r.Skipped,
			ConsecutiveFailures: r.ConsecutiveFailures,
			ObservedPass:        r.ObservedPass,
			Quota:               r.Quota,
			CooldownUntilMS:     r.CooldownUntilMS,
			EventPath:           r.EventPath,
		})
	}
	recErr := store.RecordChannelProbeTick(ctx, tick)
	if probeErr != nil || recErr != nil {
		switch {
		case probeErr != nil && recErr != nil:
			return rep, tick, fmt.Errorf("%v; record probe tick: %w", probeErr, recErr)
		case probeErr != nil:
			return rep, tick, probeErr
		default:
			return rep, tick, recErr
		}
	}
	return rep, tick, nil
}

// RunProbeTicker runs Ticks probe passes (or until ctx is cancelled), waiting
// Interval between them. Each pass is persisted independently.
func RunProbeTicker(ctx context.Context, cfg *Config, statePath string, store *bridgedb.Store, opts TickerOptions) ([]bridgedb.ChannelProbeTick, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if opts.Interval <= 0 {
		opts.Interval = time.Minute
	}
	var out []bridgedb.ChannelProbeTick
	for i := 0; opts.Ticks <= 0 || i < opts.Ticks; i++ {
		select {
		case <-ctx.Done():
			return out, ctx.Err()
		default:
		}
		one := opts
		if base := strings.TrimSpace(opts.TickID); base != "" {
			one.TickID = fmt.Sprintf("%s-%d", base, i+1)
		} else {
			one.TickID = ""
		}
		_, tick, err := RunProbeTick(ctx, cfg, statePath, store, one)
		if err != nil {
			return out, err
		}
		out = append(out, tick)
		if opts.Ticks > 0 && i+1 >= opts.Ticks {
			break
		}
		timer := time.NewTimer(opts.Interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return out, ctx.Err()
		case <-timer.C:
		}
	}
	return out, nil
}
