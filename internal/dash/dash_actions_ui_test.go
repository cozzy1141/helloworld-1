package dash

import (
	"strings"
	"testing"
)

// GitHub Actions 账号派发区块 UI 静态断言（change_kind=ui，快照类）。
// 场景：S4 空态/添加入口、S9 账号卡+派发测试状态流转、S10 Colab 脚本运行标注、
// S12 表单只收 cred ref 不收明文。Then 冻结，执行者不改断言凑绿。
func TestDashActionsUISection(t *testing.T) {
	markers := map[string]string{
		"nav 入口":         `data-sec="actions"`,
		"nav id":         `id="navActions"`,
		"section":        `<section class="view" id="actions" hidden>`,
		"标题":             `GitHub Actions`,
		"账号卡片容器":         `id="actionsCards"`,
		"单字段 token":       `id="actToken" type="password"`,
		"高级选项折叠":         `id="actAdvanced"`,
		"高级 repo 覆盖":     `id="actRepoOverride"`,
		"高级分支覆盖":         `id="actBranchOverride"`,
		"添加表单并发":         `id="actConcurrency"`,
		"add-token op":   `op:'add-token'`,
		"提交后清空":          `$('#actToken').value=''`,
		"添加按钮":           `id="actAddBtn"`,
		"刷新按钮":           `id="actionsReload"`,
		"notice":         `id="actionsNotice"`,
		"只填 token 说明":    `只填 token`,
		"自动派生说明":         `自动识别账号`,
		"并发 0 不限":        `0 = 不限`,
		"列表 API":         `api/actions/accounts`,
		"派发测试 API":       `/dispatch-test`,
		"派发状态轮询 API":     `api/actions/dispatches/`,
		"启停操作":           `data-act-toggle`,
		"删除操作":           `data-act-del`,
		"派发测试操作":         `data-act-dispatch`,
		"删除二次确认":         `confirm('删除 Actions 账号 `,
		"健康点":            `act-health`,
		"最近 run UNKNOWN": `UNKNOWN`,
		"verdict 显示":     `act-verdict`,
		"run 链接":         `act-run-link`,
		"触控 44 按钮":       `#actions .btn{min-height:44px`,
		"触控 44 输入":       `#actions .input{min-height:44px`,
		"单列卡片":           `.actions-cards{display:grid;grid-template-columns:1fr`,
		"进入区块加载":         `if(id==='actions') loadActions();`,
		"标题映射":           `actions:'GitHub Actions'`,
		"admin 可见":       `showActions`,
	}
	for name, want := range markers {
		if !strings.Contains(Page, want) {
			t.Errorf("%s 缺失：Page 中找不到 %q", name, want)
		}
	}
	// 单字段表单：旧六字段不得残留；高级选项默认折叠（details 无 open）。
	sec := pageSection(t, `id="actions"`, `id="creds"`)
	for _, bad := range []string{`id="actName"`, `id="actOwner"`, `id="actTokenRef"`, `<details id="actAdvanced" open`} {
		if strings.Contains(sec, bad) {
			t.Errorf("旧表单残留 %q", bad)
		}
	}
	if !strings.Contains(Page, "尚无 Actions 账号") || strings.Contains(sec, ">Error<") {
		t.Errorf("S8 空态须中性文案不显 Error")
	}
}

func TestDashColabScriptRunnerWording(t *testing.T) {
	markers := map[string]string{
		"设置段标题":      `脚本运行策略段（临时执行端`,
		"session 默认": `session 派发默认走 GitHub Actions`,
		"只跑脚本":       `临时执行端只跑脚本类任务`,
		"执行端提示":      `if(n==='colab') return '脚本运行';`,
		"Sched 卡标注":  `脚本运行 · `,
	}
	for name, want := range markers {
		if !strings.Contains(Page, want) {
			t.Errorf("%s 缺失：Page 中找不到 %q", name, want)
		}
	}
	// 回归：Colab 设置保存字段 id 不改名（payload 契约不变）。
	for _, id := range []string{"scLeasedEnabled", "scLeasedMaxLoad", "scLeasedRequireLease"} {
		if !strings.Contains(Page, `id="`+id+`"`) {
			t.Errorf("Colab 设置字段 %s 被改名/删除，保存契约破坏", id)
		}
	}
}

func pageSection(t *testing.T, start, end string) string {
	t.Helper()
	i := strings.Index(Page, start)
	j := strings.Index(Page, end)
	if i < 0 || j < 0 || j <= i {
		t.Fatalf("section 锚点缺失 start=%d end=%d", i, j)
	}
	return Page[i:j]
}
