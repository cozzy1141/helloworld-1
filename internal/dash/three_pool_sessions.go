package dash

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/sessionlog"
)

const metricWindow = 24 * time.Hour

type sessionMetric struct {
	Samples   int
	Minutes   float64
	Completed int
	Ended     int
	Starts    []float64
	LossMin   float64
}

type sessionEvents struct {
	id     string
	events []sessionlog.Event
}

// loadSessionMetrics computes the 24h values from the raw lifecycle log. A
// session is counted when it overlaps the window, including sessions started
// before the cutoff and still running inside it.
func loadSessionMetrics(path string, now time.Time) map[string]sessionMetric {
	groups := map[string][]sessionlog.Event{}
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 2<<20)
	for sc.Scan() {
		var e sessionlog.Event
		if json.Unmarshal(sc.Bytes(), &e) == nil && e.ID != "" {
			groups[e.ID] = append(groups[e.ID], e)
		}
	}
	cutoff := float64(now.Add(-metricWindow).Unix())
	out := map[string]sessionMetric{}
	for _, events := range groups {
		if m, source, ok := measureSession(events, cutoff, float64(now.Unix())); ok {
			cur := out[source]
			cur.Samples += m.Samples
			cur.Minutes += m.Minutes
			cur.Completed += m.Completed
			cur.Ended += m.Ended
			cur.Starts = append(cur.Starts, m.Starts...)
			cur.LossMin += m.LossMin
			out[source] = cur
		}
	}
	return out
}

func measureSession(events []sessionlog.Event, cutoff, now float64) (sessionMetric, string, bool) {
	if len(events) == 0 {
		return sessionMetric{}, "", false
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].TS < events[j].TS })
	start := events[0].TS
	backend := ""
	for _, e := range events {
		if e.Kind == sessionlog.KindStart && e.TS < start {
			start = e.TS
		}
		if e.Backend != "" {
			backend = e.Backend
		}
	}
	end := now
	for _, e := range events {
		if e.Kind == sessionlog.KindEnd && float64(e.TS) > 0 {
			end = float64(e.TS)
		}
	}
	if end < cutoff {
		return sessionMetric{}, "", false
	}
	source := sourceForBackend(backend)
	if source == "" {
		return sessionMetric{}, "", false
	}
	m := sessionMetric{Samples: 1}
	var connected, interrupted *float64
	var startTS float64 = float64(start)
	for _, e := range events {
		t := eventSeconds(e, startTS)
		switch e.Kind {
		case sessionlog.KindStart:
			if startTS == 0 {
				startTS = t
			}
		case sessionlog.KindConnect, sessionlog.KindResume:
			if connected == nil {
				v := math.Max(t, cutoff)
				connected = &v
				if interrupted != nil {
					m.LossMin += math.Max(0, t-*interrupted) / 60
					interrupted = nil
				}
				if t >= cutoff && t-startTS >= 0 {
					m.Starts = append(m.Starts, t-startTS)
				}
			}
		case sessionlog.KindDisconnect:
			if connected != nil {
				m.Minutes += math.Max(0, t-*connected) / 60
				connected = nil
			}
			if t >= cutoff {
				v := t
				interrupted = &v
			}
		case sessionlog.KindEnd:
			if connected != nil {
				m.Minutes += math.Max(0, t-*connected) / 60
				connected = nil
			}
			if interrupted != nil {
				m.LossMin += math.Max(0, t-*interrupted) / 60
				interrupted = nil
			}
			m.Ended++
			if !e.Fail && e.Code == 0 {
				m.Completed++
			}
		}
	}
	if connected != nil {
		m.Minutes += math.Max(0, now-*connected) / 60
	}
	if interrupted != nil {
		m.LossMin += math.Max(0, now-*interrupted) / 60
	}
	return m, source, true
}

func eventSeconds(e sessionlog.Event, start float64) float64 {
	if e.MS > 0 {
		return start + float64(e.MS)/1000
	}
	return float64(e.TS)
}

func sourceForBackend(backend string) string {
	b := strings.ToLower(strings.TrimSpace(backend))
	switch {
	case strings.HasPrefix(b, "colab"):
		return "colab"
	case strings.HasPrefix(b, "kaggle"):
		return "kaggle"
	case strings.Contains(b, "modelscope-cn"), strings.HasPrefix(b, "ms-cn"):
		return "modelscope-cn"
	case strings.Contains(b, "modelscope-ai"), strings.HasPrefix(b, "ms-ai"):
		return "modelscope-ai"
	case strings.HasPrefix(b, "modelscope"), strings.HasPrefix(b, "ms-"):
		return "modelscope-cn"
	default:
		return ""
	}
}
