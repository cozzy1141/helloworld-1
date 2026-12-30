#!/usr/bin/env bash
# TESTCHAIN-R4 整链逐段扫描器（本 lane 自写，语义：每段独立 timeout + 逐段输出扫描）
# 用法: run_chain.sh <tree> <outfile.json> [tag]
# 产出:
#   <out>.tmp      每段 "idx rc cmd"
#   <out>.segs     段位表
#   <out>.log/     每段输出 (seg-NNN.log)
#   <out>          JSON: {segs,ran,rc_vector,fail_set,skip_env_set,internal_skip,hits}
set -uo pipefail
TREE=$1; OUT=$2; TAG=${3:-chain}
PER_SEG_TIMEOUT=${PER_SEG_TIMEOUT:-240}

cd "$TREE" || exit 9
node -e "
const p=require('./package.json');
const segs=p.scripts['test:unit'].split('&&').map(s=>s.trim());
console.log(JSON.stringify(segs));
" > "$OUT.segs.json" || exit 9
N=$(node -e "console.log(require('$OUT.segs.json').length)")
mkdir -p "$OUT.log"
: > "$OUT.tmp"
echo "tag=$TAG tree=$TREE segs=$N" >&2

node -e "require('$OUT.segs.json').forEach((s,i)=>console.log((i+1)+'\t'+s))" > "$OUT.segs"

while IFS=$'\t' read -r idx seg; do
  ( cd "$TREE" && timeout "$PER_SEG_TIMEOUT" sh -c "$seg" ) > "$OUT.log/seg-$(printf %03d "$idx").log" 2>&1
  rc=$?
  printf '%s %s %s\n' "$idx" "$rc" "$seg" >> "$OUT.tmp"
done < "$OUT.segs"

node -e "
const fs=require('fs');
const N=$N, OUT='$OUT';
const lines=fs.readFileSync(OUT+'.tmp','utf8').trim().split('\n').filter(Boolean);
const rows=lines.map(l=>{const [i,rc,...rest]=l.split(' ');return {seg:+i,rc:+rc,cmd:rest.join(' ')}});
// 逐段输出扫描：内部 skip 标记（node:test 的 '# skipped N' / 自写 'SKIP'）
const internalSkip=[];
for(const r of rows){
  const f=OUT+'.log/seg-'+String(r.seg).padStart(3,'0')+'.log';
  const out=fs.existsSync(f)?fs.readFileSync(f,'utf8'):'';
  let skipped=0;
  const m=out.match(/^# skipped (\d+)$/m); if(m) skipped=+m[1];
  const mk=out.match(/\bskipped\s+(\d+)\b/i); if(!skipped&&mk) skipped=+mk[1];
  const lab=(out.match(/^\s*SKIP[:-]?\s+(.+)$/mi)||[])[1];
  if(skipped>0||lab) internalSkip.push({seg:r.seg,skipped,label:lab||null});
}
const fail=rows.filter(r=>r.rc!==0).map(r=>r.seg);
fs.writeFileSync(OUT,JSON.stringify({tag:'$TAG',segs:N,ran:rows.length,rc_vector:rows.map(r=>r.rc),fail_set:fail,internal_skip:internalSkip,rows},null,1));
console.log('tag=$TAG segs='+N+' ran='+rows.length+' fail_set='+JSON.stringify(fail));
console.log('internal_skip='+JSON.stringify(internalSkip));
"
