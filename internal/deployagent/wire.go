package deployagent

// wire.go: real-container rebuild wiring (deploy-agent-wire).
// Without component_specs.run_args the agent copies the existing
// container's full run parameters from `docker inspect` (env, mounts,
// ports, network, user, entrypoint/cmd, healthcheck, restart, caps)
// so a digest swap never drops the mounts/flags the live container
// (e.g. bridge-dash) was started with. run_args remains an explicit
// override that skips the copy. A ticket may carry image:tag with no
// digest: the agent pulls the tag, resolves RepoDigests and then
// deploys digest-pinned exactly like a digest ticket.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const defaultDashEnvDir = "/home/collin/.config/bridge"

func isDashComponent(comp string, spec ComponentSpec) bool {
	return comp == "dash" || strings.Contains(spec.Container, "dash")
}

// dashEnvFiles always returns both env files for dash: dash.env
// (password gate) and account-node.env (account-node login state).
// Paths default under ~/.config/bridge; the ticket may override
// either, account-node defaults beside dash.env.
func dashEnvFiles(t ClaimTicket) []string {
	dash := t.DashEnvFile
	if dash == "" {
		dash = filepath.Join(defaultDashEnvDir, "dash.env")
	}
	account := t.AccountNodeEnvFile
	if account == "" {
		account = filepath.Join(filepath.Dir(dash), "account-node.env")
	}
	return []string{dash, account}
}

// envFileKeys collects KEY names from env files (values never read
// into argv/logs) so copied -e entries cannot resurrect stale values
// that the env files now own (e.g. a rotated dash password).
func envFileKeys(files []string) map[string]bool {
	keys := map[string]bool{}
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			if i := strings.Index(line, "="); i > 0 {
				keys[strings.TrimSpace(line[:i])] = true
			}
		}
	}
	return keys
}

// imageRepo strips any :tag and @digest, returning the repository.
func imageRepo(image string) string {
	if i := strings.Index(image, "@"); i >= 0 {
		image = image[:i]
	}
	if i := strings.LastIndex(image, ":"); i > strings.LastIndex(image, "/") {
		image = image[:i]
	}
	return image
}

// imageTag reports the explicit tag of an image reference, if any.
func imageTag(image string) (repo, tag string, ok bool) {
	if strings.Contains(image, "@") {
		return "", "", false
	}
	i := strings.LastIndex(image, ":")
	if i <= strings.LastIndex(image, "/") || i == len(image)-1 {
		return "", "", false
	}
	return image[:i], image[i+1:], true
}

// resolveTagDigest pulls the ticket image:tag and resolves its
// RepoDigest (legacy single-image entry; per-component resolution
// uses resolveImageTagDigest with each component's own image).
func (a *Agent) resolveTagDigest(ctx context.Context, t ClaimTicket) (string, error) {
	return a.resolveImageTagDigest(ctx, t.Image)
}

// resolveImageTagDigest pulls image:tag and resolves its RepoDigest
// so the deploy itself stays digest-pinned. No matching RepoDigest
// (locally built image, other repo, malformed output) is an error:
// the ticket is rejected rather than deploying a moving tag.
func (a *Agent) resolveImageTagDigest(ctx context.Context, image string) (string, error) {
	if _, err := a.Runner.Run(ctx, "docker", "pull", image); err != nil {
		return "", fmt.Errorf("pull %s: %w", image, err)
	}
	out, err := a.Runner.Run(ctx, "docker", "image", "inspect",
		"--format", "{{json .RepoDigests}}", image)
	if err != nil {
		return "", fmt.Errorf("image inspect %s: %w", image, err)
	}
	var digests []string
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &digests); err != nil {
		return "", fmt.Errorf("parse RepoDigests for %s: %w", image, err)
	}
	repo := imageRepo(image)
	for _, d := range digests {
		if strings.HasPrefix(d, repo+"@") {
			digest := strings.TrimPrefix(d, repo+"@")
			if err := ValidateDigest(digest); err == nil {
				return digest, nil
			}
		}
	}
	return "", fmt.Errorf("no RepoDigest for %s in %v", repo, digests)
}

type copiedRun struct {
	Args    []string
	Command []string
	Restart string
}

type containerInspect struct {
	Config struct {
		Env         []string `json:"Env"`
		Entrypoint  []string `json:"Entrypoint"`
		Cmd         []string `json:"Cmd"`
		User        string   `json:"User"`
		Healthcheck *struct {
			Test        []string `json:"Test"`
			Interval    int64    `json:"Interval"`
			Timeout     int64    `json:"Timeout"`
			Retries     int      `json:"Retries"`
			StartPeriod int64    `json:"StartPeriod"`
		} `json:"Healthcheck"`
	} `json:"Config"`
	HostConfig struct {
		Binds        []string `json:"Binds"`
		PortBindings map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"PortBindings"`
		NetworkMode   string `json:"NetworkMode"`
		RestartPolicy struct {
			Name              string `json:"Name"`
			MaximumRetryCount int    `json:"MaximumRetryCount"`
		} `json:"RestartPolicy"`
		Privileged bool     `json:"Privileged"`
		CapAdd     []string `json:"CapAdd"`
		ExtraHosts []string `json:"ExtraHosts"`
		DNS        []string `json:"Dns"`
		Devices    []struct {
			PathOnHost        string `json:"PathOnHost"`
			PathInContainer   string `json:"PathInContainer"`
			CgroupPermissions string `json:"CgroupPermissions"`
		} `json:"Devices"`
		Memory   int64 `json:"Memory"`
		NanoCPUs int64 `json:"NanoCpus"`
	} `json:"HostConfig"`
	Mounts []struct {
		Type        string `json:"Type"`
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
}

// inspectCopy reads the existing container and converts it to run
// args. Unparseable inspect output falls back to default args with a
// log line (never silently: the fallback is named), because blocking
// a deploy on a runner quirk is worse than the pre-wire behaviour.
func (a *Agent) inspectCopy(ctx context.Context, name string,
	skipEnv map[string]bool) *copiedRun {
	out, err := a.Runner.Run(ctx, "docker", "inspect",
		"--format", "{{json .}}", name)
	if err != nil {
		a.logf("deploy-agent: inspect %s for param copy failed, default run args: %v", name, err)
		return nil
	}
	copied, err := parseInspectCopy(out, skipEnv)
	if err != nil {
		a.logf("deploy-agent: inspect %s unparseable, default run args: %v", name, err)
		return nil
	}
	return copied
}

func parseInspectCopy(out string, skipEnv map[string]bool) (*copiedRun, error) {
	trimmed := strings.TrimSpace(out)
	var ci containerInspect
	if strings.HasPrefix(trimmed, "[") {
		var arr []containerInspect
		if err := json.Unmarshal([]byte(trimmed), &arr); err != nil {
			return nil, err
		}
		if len(arr) == 0 {
			return nil, fmt.Errorf("empty inspect array")
		}
		ci = arr[0]
	} else if err := json.Unmarshal([]byte(trimmed), &ci); err != nil {
		return nil, err
	}
	c := &copiedRun{}
	for _, e := range ci.Config.Env {
		key, _, _ := strings.Cut(e, "=")
		if key == "HOSTNAME" || skipEnv[key] {
			continue
		}
		c.Args = append(c.Args, "-e", e)
	}
	if len(ci.HostConfig.Binds) > 0 {
		for _, b := range ci.HostConfig.Binds {
			c.Args = append(c.Args, "-v", b)
		}
	} else {
		for _, m := range ci.Mounts {
			parts := []string{"type=" + m.Type}
			if m.Source != "" {
				parts = append(parts, "source="+m.Source)
			}
			parts = append(parts, "destination="+m.Destination)
			if !m.RW {
				parts = append(parts, "readonly")
			}
			c.Args = append(c.Args, "--mount", strings.Join(parts, ","))
		}
	}
	ports := make([]string, 0, len(ci.HostConfig.PortBindings))
	for p := range ci.HostConfig.PortBindings {
		ports = append(ports, p)
	}
	sort.Strings(ports)
	for _, p := range ports {
		for _, b := range ci.HostConfig.PortBindings[p] {
			spec := b.HostPort + ":" + p
			if b.HostIP != "" && b.HostIP != "0.0.0.0" && b.HostIP != "::" {
				ip := b.HostIP
				if strings.Contains(ip, ":") {
					ip = "[" + ip + "]"
				}
				spec = ip + ":" + spec
			}
			c.Args = append(c.Args, "-p", spec)
		}
	}
	switch mode := ci.HostConfig.NetworkMode; mode {
	case "", "default", "bridge":
	default:
		c.Args = append(c.Args, "--network", mode)
	}
	if ci.Config.User != "" {
		c.Args = append(c.Args, "--user", ci.Config.User)
	}
	for _, cap := range ci.HostConfig.CapAdd {
		c.Args = append(c.Args, "--cap-add", cap)
	}
	for _, h := range ci.HostConfig.ExtraHosts {
		c.Args = append(c.Args, "--add-host", h)
	}
	for _, d := range ci.HostConfig.DNS {
		c.Args = append(c.Args, "--dns", d)
	}
	if ci.HostConfig.Privileged {
		c.Args = append(c.Args, "--privileged")
	}
	for _, d := range ci.HostConfig.Devices {
		dev := d.PathOnHost + ":" + d.PathInContainer
		if d.CgroupPermissions != "" {
			dev += ":" + d.CgroupPermissions
		}
		c.Args = append(c.Args, "--device", dev)
	}
	if ci.HostConfig.Memory > 0 {
		c.Args = append(c.Args, "--memory", strconv.FormatInt(ci.HostConfig.Memory, 10))
	}
	if ci.HostConfig.NanoCPUs > 0 {
		cpus := strconv.FormatFloat(float64(ci.HostConfig.NanoCPUs)/1e9, 'f', -1, 64)
		c.Args = append(c.Args, "--cpus", cpus)
	}
	c.Args = append(c.Args, healthcheckArgs(ci)...)
	// docker run --entrypoint takes one executable; extra entrypoint
	// words prepend the command, preserving the original argv.
	c.Command = append([]string{}, ci.Config.Cmd...)
	if len(ci.Config.Entrypoint) > 0 {
		c.Args = append(c.Args, "--entrypoint", ci.Config.Entrypoint[0])
		c.Command = append(append([]string{}, ci.Config.Entrypoint[1:]...), c.Command...)
	}
	if name := ci.HostConfig.RestartPolicy.Name; name != "" {
		c.Restart = name
		if name == "on-failure" && ci.HostConfig.RestartPolicy.MaximumRetryCount > 0 {
			c.Restart = fmt.Sprintf("on-failure:%d",
				ci.HostConfig.RestartPolicy.MaximumRetryCount)
		}
	}
	return c, nil
}

// healthcheckArgs converts the inspect healthcheck to run flags.
func healthcheckArgs(ci containerInspect) []string {
	hc := ci.Config.Healthcheck
	if hc == nil || len(hc.Test) == 0 {
		return nil
	}
	switch hc.Test[0] {
	case "NONE":
		return []string{"--no-healthcheck"}
	case "CMD", "CMD-SHELL":
		args := []string{"--health-cmd", strings.Join(hc.Test[1:], " ")}
		for _, f := range []struct {
			flag string
			ns   int64
		}{
			{"--health-interval", hc.Interval},
			{"--health-timeout", hc.Timeout},
			{"--health-start-period", hc.StartPeriod},
		} {
			if f.ns > 0 {
				args = append(args, f.flag, time.Duration(f.ns).String())
			}
		}
		if hc.Retries > 0 {
			args = append(args, "--health-retries", strconv.Itoa(hc.Retries))
		}
		return args
	}
	return nil
}

// redactArgs hides -e/--env values in error messages: copied env may
// carry secrets and must not land in receipts or logs.
func redactArgs(args []string) string {
	redacted := make([]string, len(args))
	copy(redacted, args)
	for i, a := range redacted {
		if (a == "-e" || a == "--env") && i+1 < len(redacted) {
			if key, _, ok := strings.Cut(redacted[i+1], "="); ok {
				redacted[i+1] = key + "=***"
			}
		}
	}
	return strings.Join(redacted, " ")
}
