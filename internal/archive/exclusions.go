package archive

// 工作区同步排除表：tar 打包、workspace manifest、目录大小估算必须共用这一份，
// 否则会出现「manifest 说一致但 tar 内容不同」「大小估算低估、整包照样超大」
// 这类漂移（BRIDGE-PUSH-FD-LEAK-20261223 的 580MB 包体排查就是被这类不一致
// 拖住的）。
//
// 收录标准（只有满足其一才进表）：
//   - 可重建：依赖安装/构建/编译缓存，远端用工具重建；
//   - 不可同步：控制面本地状态、恢复归档、含密钥的本地配置；
//   - 明确不属于工作区：版本库元数据（迁移路径用 IncludeGit 显式打开）。
//
// 不收录「正常但很大」的数据目录：那属于工作区内容，靠 composition 日志
// 诊断，而不是靠排除表或有限帽悄悄截断。

// SyncExclusion 是一条排除规则及其登记面说明。
type SyncExclusion struct {
	Name   string // 任意层级的目录/文件名
	Reason string // 为什么排除、谁负责重建
}

// SyncExclusions 是排除表的唯一真相源（顺序仅影响可读性）。
var SyncExclusions = []SyncExclusion{
	{".git", "版本库元数据；普通同步不需要，迁移隔离目录用 IncludeGit 显式包含"},
	{"node_modules", "npm/yarn 依赖，远端按 lockfile 重建"},
	{"dist", "前端/打包产物，远端构建"},
	{"build", "构建产物（曾只出现在 size 估算里，导致 tar/manifest 漂移）"},
	{".next", "Next.js 构建缓存"},
	{".nuxt", "Nuxt 构建缓存"},
	{".output", "Nuxt/Nitro 构建产物"},
	{".svelte-kit", "SvelteKit 构建缓存"},
	{".angular", "Angular 构建缓存"},
	{".parcel-cache", "Parcel 构建缓存"},
	{".turbo", "Turborepo 缓存"},
	{".cache", "通用工具缓存"},
	{".gradle", "Gradle 缓存/构建状态"},
	{"target", "Rust/Maven 构建产物"},
	{"__pycache__", "Python 字节码缓存"},
	{".venv", "Python 虚拟环境，远端重建"},
	{"venv", "Python 虚拟环境，远端重建"},
	{".mypy_cache", "mypy 缓存"},
	{".pytest_cache", "pytest 缓存"},
	{".ruff_cache", "ruff 缓存"},
	{".tox", "tox 环境"},
	{".ipynb_checkpoints", "Jupyter 自动检查点"},
	{".wrangler", "Wrangler 构建状态（调查 A1 兜底）"},
	{".dev.vars", "Wrangler 本地密钥（调查 A1 兜底，绝不同步）"},
	{".secrets", "本地敏感配置（调查 A1 兜底，绝不同步）"},
	{".terraform", "Terraform provider/state；state 可能含密钥"},
	{".recover", "控制面恢复归档（本仓本地状态）"},
	{".bridge-preserve", "控制面保留的 patch/未跟踪清单，含历史内容，只用于本地恢复"},
	{"probe-tmp", "探针临时目录"},
	{".tools", "本地工具安装目录"},
	{".offload-test", "离载测试临时目录"},
	{".lease-port", "租约端口临时状态"},
}

// ExclusionNames 返回排除表的名字集合。
func ExclusionNames() map[string]struct{} {
	m := make(map[string]struct{}, len(SyncExclusions))
	for _, e := range SyncExclusions {
		m[e.Name] = struct{}{}
	}
	return m
}
