package cloudflaredverify

import ("fmt";"strings";"time")

// AuditLine is the periodic-caller audit row: one keyword line per run for
// log/DB true-row probes (cloudflaredverify.Judge/single_writer/VERDICT).
func AuditLine(ts time.Time, checks []Check, b Budget) string {
 r := Judge(checks, b)
 v := "pass"; if !r.OK { v = "fail" }
 return fmt.Sprintf("ts=%s cloudflaredverify.Judge single_writer=%t writer=%s checks=%d failures=%d failure_list=%s VERDICT=%s",
  ts.UTC().Format(time.RFC3339), b.SingleWriter, b.WriterID, len(checks), len(r.Failures), strings.Join(r.Failures, ","), v)
}
