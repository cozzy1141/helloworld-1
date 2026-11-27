/**
 * Contract: VFS
 * -----------------------------------------------------------------------------
 * 接口契约（冻结）。后续四组实现只准按本接口**消费**，不得修改字段/签名。
 *
 * 单写者约束（重要）：
 *   同一个会话的 VFS 由**唯一写者**持有（宿主主线程 / 单个 coordinator）。
 *   本接口不做跨写者的锁；并发写入的正确性由调用方串行化保证。工具执行若在
 *   WebContainer/Pyodide 内产生写操作，必须经写者代理回灌，禁止两个执行后端
 *   同时直接写同一路径。
 *
 * watch 采用 `stat().mtimeMs` 轮询实现（浏览器无可靠的跨实现 inotify）；
 * 轮询周期由实现决定，回调在 mtimeMs 变化时触发。
 *
 * 纯类型模块：不 import 任何运行时依赖。
 */

/** 文件类型。 */
export type VfsNodeType = "file" | "directory" | "symlink";

export interface VfsStat {
  /** 绝对/规范化路径。 */
  path: string;
  type: VfsNodeType;
  /** 字节大小（目录可为 0）。 */
  size: number;
  /**
   * 修改时间（毫秒，epoch）。watch 轮询以此字段判定变更：
   * 实现必须保证每次内容写入后 mtimeMs 单调递增（至少与真实时钟同步）。
   */
  mtimeMs: number;
  /** 创建时间（毫秒）。 */
  ctimeMs?: number;
}

export interface WriteOptions {
  /** true 时追加而非覆盖。 */
  append?: boolean;
  /** 若为 true，写入前自动创建父目录。 */
  createParents?: boolean;
}

export interface MkdirOptions {
  /** true 时目录已存在也不报错（类似 mkdir -p 的存在性宽容）。 */
  recursive?: boolean;
}

export interface RmOptions {
  /** true 时递归删除目录。 */
  recursive?: boolean;
  /** true 时目标不存在也不报错。 */
  force?: boolean;
}

export interface WatchOptions {
  /** 轮询周期（毫秒），默认由实现决定。 */
  intervalMs?: number;
  /** 是否在开始 watch 时立即回调一次当前 stat。 */
  immediate?: boolean;
}

/** 取消 watch 的句柄。 */
export type Unwatch = () => void;

/**
 * 虚拟文件系统。会话隔离；实现负责把路径规范化到会话根（如 /workspace）。
 * 二进制以 Uint8Array 表达，文本以 string 表达。
 */
export interface VFS {
  /** 读文本文件。 */
  read(path: string): Promise<string>;
  /** 读二进制文件。 */
  readBinary(path: string): Promise<Uint8Array>;
  /** 写文件（默认覆盖；见 WriteOptions）。 */
  write(path: string, data: string | Uint8Array, opts?: WriteOptions): Promise<void>;
  /** 建目录。 */
  mkdir(path: string, opts?: MkdirOptions): Promise<void>;
  /** 删除文件/目录。 */
  rm(path: string, opts?: RmOptions): Promise<void>;
  /** 取元数据（含 mtimeMs）。 */
  stat(path: string): Promise<VfsStat>;
  /** 列目录（非递归）。 */
  list(path: string): Promise<VfsStat[]>;
  /** 是否存在。 */
  exists(path: string): Promise<boolean>;
  /**
   * 轮询式监听：以 `stat().mtimeMs` 变化判定变更并回调。
   * 返回取消句柄。单写者约束下，变更来源应唯一（见文件头）。
   */
  watch(path: string, onChange: (stat: VfsStat) => void, opts?: WatchOptions): Unwatch;
}