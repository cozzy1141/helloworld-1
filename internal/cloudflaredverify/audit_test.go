package cloudflaredverify

import ("strings";"testing";"time")
func bp(b bool)*bool{return &b}
func ip(v int64)*int64{return &v}
func good()([]Check,Budget){cs:=make([]Check,37);for i:=range cs{cs[i]=Check{Name:string(rune(97+i%26))+string(rune(48+i/26)),OK:bp(true)}}
return cs,Budget{DailyCapBytes:ip(10000000000),UsedTodayBytes:ip(0),EstimateBytes:ip(1),DiskFreeBytes:ip(900),DiskTotalBytes:ip(1000),DiskNeedBytes:ip(0),SingleWriter:true,WriterID:"w1"}}
func TestAuditLinePass(t *testing.T){c,b:=good();s:=AuditLine(time.Unix(1000,0),c,b)
for _,k:=range []string{"cloudflaredverify.Judge","single_writer","VERDICT=pass","failures=0"}{if !strings.Contains(s,k){t.Fatalf("missing %s in %s",k,s)}}}
func TestAuditLineFailMissing(t *testing.T){s:=AuditLine(time.Unix(0,0),nil,Budget{})
if !strings.Contains(s,"VERDICT=fail")||!strings.Contains(s,"budget_missing")||!strings.Contains(s,"single_writer"){t.Fatal(s)}}
func TestAuditLineDeterministic(t *testing.T){c,b:=good();b.SingleWriter=false
a:=AuditLine(time.Unix(5,0),c,b);d:=AuditLine(time.Unix(5,0),c,b)
if a!=d||!strings.Contains(a,"failures=1"){t.Fatal(a,d)}}
