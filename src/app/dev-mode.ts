/**
 * 开发者模式（developer mode）—— 默认关闭，状态持久化。
 *
 * 为什么单独一个模块：`providers/settings.ts` 的持久化投影
 * (`persistedSettings`) 被 vault 写侧契约锁定为「非密字段 + 思考级别」四键，
 * 而开发者模式既不是密钥也不是模型配置；把它塞进去会让那份投影多一个键，
 * 触发既有的形状断言，也让「设置」的语义（网关/模型/思考）混入 UI 偏好。
 * 这里用一个独立的 localStorage 键，读写都是纯函数 + 可注入 storage，
 * 便于在没有 DOM 的 SSR 渲染和测试里确定性降级为「关闭」。
 *
 * 失败语义：存储不可读/不可写时**不抛错**——读降级为关闭（默认安全），
 * 写返回 false 由调用方提示「状态未保存」，内存里的开关仍然生效。
 */

export const DEV_MODE_KEY = "oa-dev-mode-v1";

/** 只需要 getItem/setItem 两个面，注入 jsdom / 内存实现时不必造完整 Storage。 */
export interface DevModeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): DevModeStorage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : (localStorage as DevModeStorage);
  } catch {
    return undefined;
  }
}

/** 存 `"on"` / `"off"`：可读，且旧值/脏值一律落到「关闭」。 */
export function loadDevMode(storage: DevModeStorage | undefined = browserStorage()): boolean {
  try {
    const raw = storage?.getItem(DEV_MODE_KEY) ?? null;
    return raw === "on" || raw === "true" || raw === "1";
  } catch {
    return false;
  }
}

/** 返回是否真的落盘；false 表示只能当前会话内存生效。 */
export function saveDevMode(
  enabled: boolean,
  storage: DevModeStorage | undefined = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DEV_MODE_KEY, enabled ? "on" : "off");
    return true;
  } catch {
    return false;
  }
}
