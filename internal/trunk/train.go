package trunk

import (
	"fmt"
	"sort"
	"time"
)

// FormOptions controls when a train forms. Zero values are safe: batch 3,
// oldest age 15m, cap 0 (unlimited).
type FormOptions struct {
	Batch     int
	OldestAge time.Duration
	TrainCap  int
	NowMS     int64
}

func (o FormOptions) normalized() FormOptions {
	if o.Batch <= 0 {
		o.Batch = 3
	}
	if o.Batch < 3 {
		o.Batch = 3 // configured B never drops below the minimum batch
	}
	if o.OldestAge <= 0 {
		o.OldestAge = 15 * time.Minute
	}
	if o.TrainCap < 0 {
		o.TrainCap = 0
	}
	if o.NowMS <= 0 {
		o.NowMS = time.Now().UTC().UnixMilli()
	}
	return o
}

// FormTrain deterministically orders ready QUEUED changes and decides whether
// a train should form. Dependencies block while they are queued, in another
// train, or gate-red; landed (or absent) dependencies are ready. P0 forms a
// single-change train immediately. A train otherwise forms when the oldest
// ready change is older than OldestAge or at least Batch changes are ready.
// TrainCap 0 means unlimited.
func FormTrain(repo string, changes []Change, opts FormOptions) (Train, bool, error) {
	opts = opts.normalized()
	byID := make(map[string]Change, len(changes))
	for _, c := range changes {
		byID[c.ChangeID] = c
	}
	ready := func(c Change) bool {
		for _, dep := range c.DependsOn {
			if d, ok := byID[dep]; ok && d.State != ChangeLanded {
				return false
			}
		}
		return true
	}

	var queued []Change
	for _, c := range changes {
		if c.State == ChangeQueued && ready(c) {
			queued = append(queued, c)
		}
	}
	sort.SliceStable(queued, func(i, j int) bool {
		if queued[i].QueuedAtMS != queued[j].QueuedAtMS {
			return queued[i].QueuedAtMS < queued[j].QueuedAtMS
		}
		return queued[i].ChangeID < queued[j].ChangeID
	})

	if len(queued) == 0 {
		return Train{}, false, nil
	}
	// P0 jumps the batch, still as a single-change train.
	for _, c := range queued {
		if c.P0 {
			return newTrain(repo, "p0", []Change{c}, opts.NowMS), true, nil
		}
	}

	// Stable topological order: repeatedly take the earliest queued change
	// whose dependencies are either already in the train or not pending.
	remaining := append([]Change(nil), queued...)
	ordered := make([]Change, 0, len(remaining))
	inTrain := map[string]bool{}
	for len(remaining) > 0 {
		picked := -1
		for i, c := range remaining {
			ok := true
			for _, dep := range c.DependsOn {
				if d, present := byID[dep]; present && d.State != ChangeLanded && !inTrain[dep] {
					ok = false
					break
				}
			}
			if ok {
				picked = i
				break
			}
		}
		if picked < 0 {
			break // dependency cycle: refuse to guess an order
		}
		c := remaining[picked]
		ordered = append(ordered, c)
		inTrain[c.ChangeID] = true
		remaining = append(remaining[:picked], remaining[picked+1:]...)
	}
	if len(ordered) == 0 {
		return Train{}, false, nil
	}

	reason := ""
	if len(ordered) >= opts.Batch {
		reason = "batch"
	} else if opts.NowMS-ordered[0].QueuedAtMS >= opts.OldestAge.Milliseconds() {
		reason = "oldest-age"
	}
	if reason == "" {
		return Train{}, false, nil
	}
	if opts.TrainCap > 0 && len(ordered) > opts.TrainCap {
		ordered = ordered[:opts.TrainCap]
	}
	return newTrain(repo, reason, ordered, opts.NowMS), true, nil
}

func newTrain(repo, reason string, changes []Change, nowMS int64) Train {
	return Train{
		TrainID:     fmt.Sprintf("train:%s:%s:%d", repo, changes[0].ChangeID, len(changes)),
		Repo:        repo,
		Reason:      reason,
		Changes:     changes,
		CreatedAtMS: nowMS,
	}
}
