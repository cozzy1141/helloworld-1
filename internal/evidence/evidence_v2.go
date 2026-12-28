package evidence

import (
	"context"
	"database/sql"
	"encoding/json"
	"strconv"
)

// v2 (B1/B4): content identity separate from transport identity.
// content_id = sha256(Canon{kind, schema_version, subject_ref, stage,
// fields minus volatile, numbers normalized 1==1.0}). Replay lookup
// precedes truth validation: head movement / resolver outage never
// changes the verdict on already-registered evidence.

var volatileKeys = map[string]bool{
	"submitted_at": true, "client_ts": true, "request_id": true,
}

// StripVolatile deep-copies v removing volatile keys at any level.
func StripVolatile(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, e := range t {
			if !volatileKeys[k] {
				out[k] = StripVolatile(e)
			}
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = StripVolatile(e)
		}
		return out
	default:
		return v
	}
}

// StripSelfJudgement deep-copies v removing self-judgement keys
// (state/reason/verdict/done) at any level, for gate evidence rows
// entering C1 (B4-6): C1 stores inputs only, never a self verdict.
// Factual fields like apply_result are kept.
func StripSelfJudgement(v any) any {
	switch t := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, e := range t {
			switch k {
			case "state", "reason", "verdict", "done":
				continue
			}
			out[k] = StripSelfJudgement(e)
		}
		return out
	case []any:
		out := make([]any, len(t))
		for i, e := range t {
			out[i] = StripSelfJudgement(e)
		}
		return out
	default:
		return v
	}
}

func schemaVersionOf(p map[string]any) int {
	if n, ok := p["schema_version"].(json.Number); ok {
		if iv, err := n.Int64(); err == nil {
			return int(iv)
		}
	}
	if f, ok := p["schema_version"].(float64); ok {
		return int(f)
	}
	return 1
}

// ContentID is the evidence identity of a submission payload.
func ContentID(p map[string]any) string {
	fields, _ := p["fields"].(map[string]any)
	return hashStr(Canon(map[string]any{
		"kind": str(p["kind"]), "schema_version": schemaVersionOf(p),
		"subject_ref": str(p["subject_ref"]), "stage": str(p["stage"]),
		"fields": StripVolatile(fields),
	}))
}

// EvidenceRowID is the identity of one appended evidence fact;
// observed_at is excluded (same fact, later observation = same row).
func EvidenceRowID(ev map[string]any) string {
	inputs := ev["verdict_inputs"]
	if inputs == nil {
		inputs = map[string]any{}
	}
	return hashStr(Canon(map[string]any{
		"kind": ev["kind"], "sha_or_digest": ev["sha_or_digest"],
		"source": ev["source"], "verdict_inputs": StripVolatile(inputs),
	}))
}

// shapeReject is V0 only: shape-bad payloads have no identity, so
// replay lookup must not run before it.
func shapeReject(p map[string]any) *Reject {
	if p == nil || len(Canon(p)) > 65536 {
		return &Reject{422, "V0", []string{"shape:object_required_or_too_large"}}
	}
	var gaps []string
	for _, f := range []string{"idempotency_key", "kind", "subject_ref", "stage", "fields"} {
		if _, ok := p[f]; !ok {
			gaps = append(gaps, "missing:"+f)
		}
	}
	if len(gaps) > 0 {
		return &Reject{422, "V0", gaps}
	}
	if !Stages[str(p["stage"])] {
		return &Reject{422, "V0", []string{"stage:unknown:" + str(p["stage"])}}
	}
	return nil
}

// migrateV2 adds content_id / evidence_row_id / alias table to
// pre-v2 databases and backfills identities from stored fields.
// Legacy rows keep provenance/evidence_state; nothing is upgraded.
func (r *Registry) migrateV2(ctx context.Context) error {
	addCol := func(table, col string) error {
		rows, err := r.db.QueryContext(ctx, `SELECT name FROM pragma_table_info(?)`, table)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil && name == col {
				return nil
			}
		}
		_, err = r.db.ExecContext(ctx, `ALTER TABLE `+table+` ADD COLUMN `+col+` TEXT`)
		return err
	}
	if err := addCol("submissions", "content_id"); err != nil {
		return err
	}
	if err := addCol("evidence_rows", "evidence_row_id"); err != nil {
		return err
	}
	for _, q := range []string{
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_content ON submissions(content_id)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_ev_rowid ON evidence_rows(submission_id, evidence_row_id)`,
		`CREATE TABLE IF NOT EXISTS submission_key_aliases(
		   idempotency_key TEXT PRIMARY KEY, submission_id TEXT NOT NULL,
		   payload_hash TEXT NOT NULL, created_at TEXT NOT NULL)`,
	} {
		if _, err := r.db.ExecContext(ctx, q); err != nil {
			return err
		}
	}
	// Backfill submissions.content_id (unique index tolerates NULLs;
	// duplicate legacy content keeps NULL on later rows, first wins).
	rows, err := r.db.QueryContext(ctx,
		`SELECT id,kind,schema_version,subject_ref,stage,fields_json
		 FROM submissions WHERE content_id IS NULL ORDER BY created_at`)
	if err != nil {
		return err
	}
	type sub struct {
		id, kind, subject, stage, fields string
		ver                              int
	}
	var subs []sub
	for rows.Next() {
		var s sub
		if err := rows.Scan(&s.id, &s.kind, &s.ver, &s.subject, &s.stage, &s.fields); err != nil {
			rows.Close()
			return err
		}
		subs = append(subs, s)
	}
	rows.Close()
	for _, s := range subs {
		fields, _ := Decode([]byte(s.fields))
		cid := ContentID(map[string]any{
			"kind": s.kind, "schema_version": json.Number(strconv.Itoa(s.ver)),
			"subject_ref": s.subject, "stage": s.stage, "fields": fields})
		// OR IGNORE semantics via WHERE NOT EXISTS: first row wins.
		if _, err := r.db.ExecContext(ctx,
			`UPDATE submissions SET content_id=? WHERE id=? AND NOT EXISTS
			 (SELECT 1 FROM submissions WHERE content_id=?)`, cid, s.id, cid); err != nil {
			return err
		}
	}
	// Backfill evidence_rows.evidence_row_id.
	erows, err := r.db.QueryContext(ctx,
		`SELECT seq,kind,sha_or_digest,source,verdict_inputs
		 FROM evidence_rows WHERE evidence_row_id IS NULL ORDER BY seq`)
	if err != nil {
		return err
	}
	type erow struct {
		seq    int64
		kind   string
		sha    sql.NullString
		source string
		inputs string
	}
	var evs []erow
	for erows.Next() {
		var e erow
		if err := erows.Scan(&e.seq, &e.kind, &e.sha, &e.source, &e.inputs); err != nil {
			erows.Close()
			return err
		}
		evs = append(evs, e)
	}
	erows.Close()
	for _, e := range evs {
		inputs, _ := Decode([]byte(e.inputs))
		var sha any
		if e.sha.Valid {
			sha = e.sha.String
		}
		rid := EvidenceRowID(map[string]any{
			"kind": e.kind, "sha_or_digest": sha, "source": e.source,
			"verdict_inputs": inputs})
		if _, err := r.db.ExecContext(ctx,
			`UPDATE evidence_rows SET evidence_row_id=? WHERE seq=? AND NOT EXISTS
			 (SELECT 1 FROM evidence_rows x WHERE x.submission_id=evidence_rows.submission_id
			  AND x.evidence_row_id=?)`, rid, e.seq, rid); err != nil {
			return err
		}
	}
	return nil
}
