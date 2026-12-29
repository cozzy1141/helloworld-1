package deploymanifest

import "errors"

// DeclarativeSpec is the gate-7 declarative deploy spec (stub: red stage).
type DeclarativeSpec struct {
	Method        string `json:"deploy_method"`
	ComposeFile   string `json:"compose_file"`
	Image         string `json:"image"`
	PreviousImage string `json:"previous_image"`
}

type Gate7EvidenceRow struct {
	ComposePinUsed    bool   `json:"compose_pin_used"`
	DeployMethod      string `json:"deploy_method"`
	ImageDigestPinned bool   `json:"image_digest_pinned"`
	RollbackDrillRow  string `json:"rollback_drill_row"`
}

func ValidateDeclarativeSpec(DeclarativeSpec) error { return errors.New("not implemented") }
func RollbackPlan(DeclarativeSpec) (DeclarativeSpec, error) {
	return DeclarativeSpec{}, errors.New("not implemented")
}
func Gate7Evidence(DeclarativeSpec, string, string) Gate7EvidenceRow { return Gate7EvidenceRow{} }
