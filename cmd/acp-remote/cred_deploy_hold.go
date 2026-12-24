package main

import (
	"errors"
	"fmt"
	"io/fs"
	"net"
	"os"
	"strings"
	"syscall"
	"time"
)

// credPlaneProbeTimeout bounds the deploy-gate readiness probe. A missing
// admin socket or a stopped broker fails immediately; a hung listener must
// not stall admission for longer than one probe.
const credPlaneProbeTimeout = 300 * time.Millisecond

// 部署窗终局分型（6246）：排队预算在 cred 面仍不可用时耗尽，与普通
// 无候选耗尽区分，inbox 带 requeue 标记供 successor 补派消费。
// recoverable 仍为 false——本进程终局不变，只是可被上层补派。
const (
	credDeployWindowErrorCode      = "dispatch_queue_exhausted_cred_deploy_window"
	credDeployWindowClassification = "deploy-window"
)

// credPlaneDialTransient keeps the deploy hold narrow: only a socket that is
// absent/refusing/timing out is a deploy window. Permission or path-length
// errors are configuration bugs and must keep their immediate, explicit
// failure instead of hiding behind a ten-minute queue budget.
func credPlaneDialTransient(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EAGAIN) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// credPlaneUnavailableReason reports why a credential-plane spawn cannot be
// admitted right now (deploy/container rebuild window). Empty means ready.
//
// The admin socket is the process the parent-lease binding and capability
// issuance talk to; dialing it is the cheapest truthful readiness check. In
// lease mode the parent token is also re-read on every dispatch, so a missing
// token file is the same transient deploy condition and is held, not burned.
func (r *acpRunner) credPlaneUnavailableReason() string {
	d := r.credDispatch
	if d == nil || d.err != nil {
		return ""
	}
	cfg := d.cfg
	var reasons []string
	if sock := strings.TrimSpace(cfg.AdminSocket); sock != "" {
		conn, err := net.DialTimeout("unix", sock, credPlaneProbeTimeout)
		if err != nil {
			if credPlaneDialTransient(err) {
				reasons = append(reasons, fmt.Sprintf("admin socket %s: %v", sock, err))
			}
		} else {
			_ = conn.Close()
		}
	}
	if cfg.credDispatchLeaseMode() {
		if f := strings.TrimSpace(cfg.LeaseTokenFile); f != "" {
			if _, err := os.Stat(f); os.IsNotExist(err) {
				reasons = append(reasons, fmt.Sprintf("lease token %s: %v", f, err))
			}
		}
	}
	return strings.Join(reasons, "; ")
}

func (r *acpRunner) credHoldLogf(format string, args ...any) {
	if r.logf != nil {
		r.logf(format, args...)
	}
}

func (r *acpRunner) credHoldTrace() string {
	if r.cfg == nil {
		return ""
	}
	return r.cfg.trace
}

// holdForCredPlane is the deploy drain/pause gate for an already-queued spawn.
// It waits for the credential plane with the normal recheck backoff, bounded
// by the same queue deadline as every other admission wait. True means the
// plane is ready (or this runner is not in deferred/queued mode); false means
// the budget expired or the run was cancelled, and the caller must surface an
// explicit queue-exhausted error instead of cancelling the spawn silently.
// Only a deadline expiry with the plane still unavailable sets the typed
// credDeployWindowExhausted state queueExhausted classifies on; resume and
// cancellation clear it, so it never sticks across admission rounds.
func (r *acpRunner) holdForCredPlane(deadline time.Time) bool {
	if r.dh == nil {
		r.credDeployWindowExhausted = false
		return true
	}
	reason := r.credPlaneUnavailableReason()
	if reason == "" {
		r.credDeployWindowExhausted = false
		return true
	}
	held := time.Now()
	r.credHoldLogf("DISPATCH-CRED-DEPLOY-HOLD trace=%s reason=%s", r.credHoldTrace(), reason)
	for {
		if r.ctx != nil && r.ctx.Err() != nil {
			// ctx 取消不是部署窗耗尽：清除分型，普通终局。
			r.credDeployWindowExhausted = false
			return false
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			// 到期时复探：cred 面恰已恢复则不算部署窗终局（曾 hold
			// 后恢复再普通耗尽同理，resume 路径已清除分型）。
			if r.ctx != nil && r.ctx.Err() != nil {
				r.credDeployWindowExhausted = false
				return false
			}
			if still := r.credPlaneUnavailableReason(); still == "" {
				r.credDeployWindowExhausted = false
				r.credHoldLogf("DISPATCH-CRED-DEPLOY-RESUME trace=%s held=%s",
					r.credHoldTrace(), time.Since(held).Round(time.Millisecond))
				return true
			} else {
				reason = still
			}
			r.credDeployWindowExhausted = true
			r.credHoldLogf("DISPATCH-CRED-DEPLOY-TIMEOUT trace=%s held=%s reason=%s",
				r.credHoldTrace(), time.Since(held).Round(time.Millisecond), reason)
			return false
		}
		wait := dispatchRecheck()
		if wait > remaining {
			wait = remaining
		}
		if r.ctx != nil {
			select {
			case <-time.After(wait):
			case <-r.ctx.Done():
				r.credDeployWindowExhausted = false
				return false
			}
		} else {
			time.Sleep(wait)
		}
		if r.credPlaneUnavailableReason() == "" {
			r.credDeployWindowExhausted = false
			r.credHoldLogf("DISPATCH-CRED-DEPLOY-RESUME trace=%s held=%s",
				r.credHoldTrace(), time.Since(held).Round(time.Millisecond))
			return true
		}
	}
}
