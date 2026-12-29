package supplywater
import "sort"
type Sample struct { Pool string; Live, Warm *int; SampledAt int64 }
type Config struct { MinLive int; MaxAgeSec int64; MinPools int }
type Alert struct { Code, Pool, Severity string }
func Severity(code string) string {
 switch code { case "low_water","unknown_live","missing_sample": return "critical"; default: return "warning" }
}
func Evaluate(samples []Sample, cfg Config, now int64) []Alert {
 var out []Alert
 add:=func(code,pool string){out=append(out,Alert{code,pool,Severity(code)})}
 if len(samples)==0 { add("missing_sample","") }
 seen:=map[string]bool{}; pools:=0
 for _,s:=range samples {
  if s.Pool=="" { add("missing_pool_name",""); continue }
  if seen[s.Pool] { add("duplicate_pool",s.Pool); continue }
  seen[s.Pool]=true; pools++
  if s.Live==nil { add("unknown_live",s.Pool) } else if *s.Live<cfg.MinLive { add("low_water",s.Pool) }
  if s.Warm==nil { add("unknown_warm",s.Pool) } else if *s.Warm<0 { add("invalid_warm",s.Pool) }
  if s.SampledAt<=0||s.SampledAt>now||now-s.SampledAt>cfg.MaxAgeSec { add("stale",s.Pool) }
 }
 if pools<cfg.MinPools { add("pool_count_low","") }
 sort.Slice(out,func(i,j int)bool{ if out[i].Pool!=out[j].Pool {return out[i].Pool<out[j].Pool}; return out[i].Code<out[j].Code })
 return out
}
