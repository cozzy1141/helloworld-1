/**
 * ESLint rule: no-direct-code-fetch
 *
 * Direct `fetch()` / `window.fetch()` of a code host is forbidden; code-class
 * network must go through `src/execution/fetch.ts` (Worker proxy). The message
 * names the allowlist so the fix is obvious.
 *
 * Works as a normal ESLint rule (AST) and also exposes `analyzeSource()`, a
 * dependency-free scanner used by the backtest when ESLint is not installed.
 */

export const DEFAULT_CODE_HOSTS = [
  "registry.npmjs.org",
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "api.github.com",
  "models.dev",
];

function hostIn(text, hosts) {
  if (typeof text !== "string" || !text) return undefined;
  const lower = text.toLowerCase();
  return hosts.find((host) => lower.includes(host.toLowerCase()));
}

function staticText(node) {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    let text = "";
    for (let i = 0; i < node.quasis.length; i++) {
      text += node.quasis[i].value.cooked ?? "";
      if (i < node.expressions.length) text += "${}";
    }
    return text;
  }
  return undefined;
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description: "代码类网络必须经 Worker 代理，禁止直接 fetch 代码 host",
    },
    schema: [
      {
        type: "object",
        properties: {
          hosts: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      noDirectCodeFetch:
        "代码类网络必须经 Worker 代理：禁止直接 fetch({{host}})。白名单：{{hosts}}。请改用 src/execution/fetch.ts 的 codeNetwork.fetch(...)。",
    },
  },
  create(context) {
    const options = context.options[0] ?? {};
    const hosts = options.hosts ?? DEFAULT_CODE_HOSTS;

    function isFetchCallee(callee) {
      if (!callee || callee.type !== "Identifier" || callee.name !== "fetch") {
        if (callee && callee.type === "MemberExpression" && !callee.computed) {
          const object = callee.object;
          const prop = callee.property;
          if (prop && prop.type === "Identifier" && prop.name === "fetch") {
            return (
              object &&
              object.type === "Identifier" &&
              ["window", "globalThis", "self"].includes(object.name)
            );
          }
        }
        return false;
      }
      return true;
    }

    return {
      CallExpression(node) {
        if (!isFetchCallee(node.callee)) return;
        const first = node.arguments && node.arguments[0];
        const text = staticText(first);
        const host = hostIn(text, hosts);
        if (!host) return;
        context.report({
          node,
          messageId: "noDirectCodeFetch",
          data: { host, hosts: hosts.join(", ") },
        });
      },
    };
  },
};

export default rule;

/**
 * Regex scanner for environments without ESLint. Conservative: only sees
 * literal/template first arguments, which is exactly what a direct URL fetch
 * looks like. Multiline calls are covered by the AST rule, not this scanner.
 */
export function analyzeSource(source, options = {}) {
  const hosts = options.hosts ?? DEFAULT_CODE_HOSTS;
  const violations = [];
  const callRe = /\b(?:(?:window|globalThis|self)\s*\.\s*)?fetch\s*\(\s*(['"`])([\s\S]*?)\1/g;
  let match;
  while ((match = callRe.exec(source)) !== null) {
    const host = hostIn(match[2], hosts);
    if (!host) continue;
    const index = match.index;
    const before = source.slice(0, index);
    const line = before.split("\n").length;
    const column = index - before.lastIndexOf("\n");
    violations.push({ line, column, host, snippet: match[0].slice(0, 120) });
  }
  return violations;
}