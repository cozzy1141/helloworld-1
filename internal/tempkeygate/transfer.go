package tempkeygate

import (
	"sort"
	"time"
)

// Transfer order is admission order (the design's default priority): the
// earliest pooled, unexpired member serves first; isolation or removal of
// the head transfers to the next member, then out of the temp layer to
// subq/STABLE (owned by channel-health, not this package).

func eligible(e Entry, nowMS int64) bool {
	if e.State == StateIsolated || e.State == StateRetiring || e.IsolatedAtMS > 0 || e.RetireAtMS > 0 {
		return false
	}
	if e.ExpiresAtMS > 0 && nowMS >= e.ExpiresAtMS {
		return false
	}
	return true
}

func ordered(entries []Entry, now time.Time) []Entry {
	nowMS := now.UTC().UnixMilli()
	out := make([]Entry, 0, len(entries))
	for _, e := range entries {
		if eligible(e, nowMS) {
			out = append(out, e)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAtMS != out[j].CreatedAtMS {
			return out[i].CreatedAtMS < out[j].CreatedAtMS
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// TransferChain returns eligible member names in serving order.
func TransferChain(entries []Entry, now time.Time) []string {
	ord := ordered(entries, now)
	names := make([]string, 0, len(ord))
	for _, e := range ord {
		names = append(names, e.Name)
	}
	return names
}

// TempModelAlias derives TEMP_MODEL = <provider>/<model> of the current
// best (head) member, or "" when the temp layer is empty.
func TempModelAlias(entries []Entry, now time.Time) string {
	ord := ordered(entries, now)
	if len(ord) == 0 || ord[0].Provider == "" || ord[0].Model == "" {
		return ""
	}
	return ord[0].Provider + "/" + ord[0].Model
}

// NextMember returns the member serving after name in the transfer chain.
func NextMember(entries []Entry, name string, now time.Time) (Entry, bool) {
	ord := ordered(entries, now)
	for i, e := range ord {
		if e.Name == name {
			if i+1 < len(ord) {
				return ord[i+1], true
			}
			return Entry{}, false
		}
	}
	// name itself is no longer eligible (just isolated): head is next.
	if len(ord) > 0 {
		return ord[0], true
	}
	return Entry{}, false
}
