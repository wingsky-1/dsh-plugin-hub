/**
 * dsh-provider-usage — server/shared 趋势数据原语叶子（#768 A波3/5/6，同一下沉符号族一次搬完）。
 *
 * canonical 落点（由 server/collect/types.ts + server/aggregate/aggregate-query.ts
 * metricValue 纯下沉，表达式逐字一致，零行为变更）：
 * TREND_DIR_MAX / TREND_ROW_VERSION / TREND_UNIDENTIFIED / sumToken / safeToken /
 * safeId / sanitizeDirName / hourOfDay / isValidShardRow / 行类型族 / TrendCell /
 * TrendMetric / metricValue。
 * 共享层准入：无单一所有者（config 目录范围 + ui-routes 趋势过滤 + aggregate 压实/
 * 查询 + execute 快照/目录候选多方消费）、零值依赖（零 import）、≥2 正当消费者。
 * 目录外经 server/shared/interface.ts 消费，旧址保留 re-export 门面
 * （生产与测试同源，均经 shared 门面）。
 *
 * dsh-provider-usage/trend — 会话用量趋势数据类型。
 *
 * 数据源与记账口径（0.1.5-rc.1 起，唯一事实源 = ctx.on("session/event") 官方契约）：
 * - 主信号：**结算事件**到达即定稿一次尝试——assistant/message（顶层 usage，缺失时
 *   回落内嵌 stream 的 usage）与 assistant/attempt（失败/中止且未提交消息，只在
 *   stream 里可能带 usage）。0.1.2 的逐 chunk 事件 assistant/chunk 已被官方移除。
 * - 副源：assistant/message.message.source（kind:"model"）仅在归属缺失时补齐；
 * - retry = 同 (session, turn, step) 内的结算序数，重试消耗逐次入账；
 * - 归属主源 = 逐会话折叠 request/header（EpochHeader.config 的 provider/model），
 *   归属缺失显式入「未识别」桶；
 * - 零 usage 语义：提交了消息的结算即便无 usage 也计调用次数、token 记 null 而非 0；
 *   未提交消息且无 usage 的 attempt 不计（无调用证据）；
 * - 时间与日界：event.time 非单调（seq 才单调）——按事件本地日 dayKey 落桶，
 *   时钟回拨时旧日事件追加进对应日分片（append-only，查询容忍）；禁缓存时区偏移（DST 安全）。
 *
 * 存储（两级聚合）：当日保留 per-step 明细行；日切压实为 day×provider(×model) 聚合行
 * 并丢弃明细。分片行一律自带 schema 版本 v 与 kind 判别字段（重启重建遇日切瞬间无歧义）。
 *
 * 小时维度——日切压实在 agg/dir 之外**同源**产出 day×hour 聚合行（kind:"hour"，
 * hour 为本地时区 0–23，与 dayKey 同源口径：同一事件的 day 与 hour 归属一致、DST
 * 逐时回退安全）。「落盘即定型」约定：hour 值只在折算点（rollupSnapshot 折算 helper，
 * 现算自 detail/counter 行的 time 字段）产生；rebuild/查询只信落盘字段、绝不重算
 * （防时区配置变更导致旧行漂移）。旧分片无 hour 行——报告侧时段维度
 * 物理缺失、由 coveredDays 守卫降级（不投影补造，见 generate.ts）。
 */

/**
 * 分片行 schema 版本：字段语义破坏性变更时递增（载入只认当前版本，其余跳过）。
 *
 * 目录维度（sanitizeDirName 净化 basename 或 TREND_UNIDENTIFIED）为
 * **加性可选键**，不递增版本——旧格式行（无 dir 键）原样读回（round-trip 不丢行、
 * 不因缺键拒绝）。重建语义：旧格式行只进 cells，**不补造 dir 行**——「未识别」
 * 目录桶仅由收集器路径产生（collector.dirOf 对 store 无 session / cwd 缺失 /
 * 获取抛错的会话显式归桶），折算与重建路径均不补造；目录维度日汇总（kind:"dir"）
 * 由 pending 行折算，分片读回经 rebuild dir 分支进内存 dirDays。
 *
 * 小时维度（kind:"hour"）同为**加性扩展**，不递增版本——旧行（无 hour 行）
 * 原样读回；新 kind 行由 isValidShardRow 分支判别。注意代价：插件版本回退后旧版
 * 压实会整日重写聚合分片（抹掉 hour 行），再升级 hour 行不可逆丢失——README
 * 「趋势时段维度」节注明，报告侧由 coveredDays 覆盖度守卫降级兜底。
 */
export const TREND_ROW_VERSION = 1;

/** 未识别归属桶键（provider/model 缺失显式入此桶，不静默丢弃）。 */
export const TREND_UNIDENTIFIED = "(unidentified)";

/** 归属（provider 路由 + 模型 id）。 */
export interface TrendAttribution {
  provider: string;
  model: string;
}

/** 一次定稿调用的 token 计量（缺失维度记 null——零 usage 不强造 0）。 */
export interface TrendTokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

/** 目录键防御校验上限（POSIX NAME_MAX=255 以字节计，JS 字符串按 UTF-16
 * 码元计长——255 字节至多 255 个字符（多字节字符只会更短），255 < 256，取 256 与
 * safeId 上限同口径留 1 字符安全余量；超长伪造行按坏行跳过）。
 * 导出供路由参数校验复用（routes/ui.ts 原先硬编码 128，致 129–256 字符
 * 的合法目录键被静默降级为「全目录聚合」——校验口径必须与数据层同一事实源）。 */
export const TREND_DIR_MAX = 256;

/** 分片行 dir 键防御校验：非空字符串且不超上限（旧格式行无该键，天然通过）。 */
function isValidDirKey(v: unknown): boolean {
  return typeof v === "string" && v.length > 0 && v.length <= TREND_DIR_MAX;
}

/**
 * 控制码点判定（C0 0x00–0x1F + DEL 0x7F + C1 0x80–0x9F，闭区间 0x7F–0x9F）。
 * 从 sanitizeDirName 提出，使后者只留编排（剥除口径的**判定**部分自成一处，
 * 权威性仍在下面那个函数——出口各处的「同口径」注释指的就是它）。
 */
function isControlCodePoint(c: number): boolean {
  return c < 0x20 || (c >= 0x7f && c <= 0x9f);
}

/**
 * cwd → 目录键归一化（数据层约定：dir 字段落盘即存 basename 净化值）；
 * **控制字符剥除口径的权威定义**：出口各处（generate.ts
 * 注入面 / report/config.ts normalizeReportDirectories / apply.ts listDirs）与
 * 客户端（trend-math.ts dirDisplayLabel）一律注明「与 sanitizeDirName 口径一致」，
 * 口径变更须同步全部引用方并跑对应断言。
 * 剥控制字符（C0/C1）→ basename（POSIX '/' 与 Windows '\' 分隔符同取——取两者
 * lastIndexOf 较大者切末段；尾斜杠取前段）。无效输入（非字符串/空白/根路径/
 * 剥后为空）返回 null → 归「未识别」桶。
 * 注意：不在数据层截断长度——截断属展示出口，数据层截断会把不同目录
 * 暗中合并为同桶（违反 B1 可区分性）。
 */
export function sanitizeDirName(cwd: unknown): string | null {
  if (typeof cwd !== "string") return null;
  let cleaned = "";
  for (const ch of cwd) {
    // for-of 逐**码点**产出（代理对整体给出），故 codePointAt(0) 必为数字，
    // ?? 0 分支不可达——用兜底代替 as 断言，剥除口径一字未改。
    const c = ch.codePointAt(0) ?? 0;
    if (isControlCodePoint(c)) continue; // C0 + DEL + C1 控制字符剥除
    cleaned += ch;
  }
  while (cleaned.endsWith("/") || cleaned.endsWith("\\")) cleaned = cleaned.slice(0, -1); // 尾部斜杠（两系）剥除
  const cut = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\")); // POSIX/Windows 分隔符同取，切 basename
  const base = cleaned.slice(cut + 1);
  // 空串/纯空白统一由 trim 后长度判定（空串 trim 长度必为 0，前者冗余， #1247）。
  if (base.trim().length === 0) return null; // 根路径/空段/纯空白 → 未识别
  // 盘符根（如 C:\）剥尾斜杠后剩 "C:"，非目录名（Windows Path.GetFileName 语义同样为空）→ 未识别
  if (/^[A-Za-z]:$/.test(base)) return null;
  return base;
}

/**
 * 本地时区小时（0–23；「落盘即定型」的唯一折算点）。
 * 与 dayKey（charts.ts）同源口径：同一事件按同一本地时区归 day 与 hour——日界处
 * 事件不会被劈到不同日（东八区 00:00–08:00 若用 UTC 会划入前一天，同 dayKey 注释）。
 * DST 安全：逐事件现算，不缓存时区偏移（与「禁缓存时区偏移」纪律一致）。
 * 注意：hour 值只在折算点（rollupSnapshot / 内存平行累加）由本函数产生；落盘为
 * hour 行后 rebuild/查询只信 row.hour，绝不重算（防时区配置变更导致旧行漂移）。
 */
export function hourOfDay(t: number): number {
  return new Date(t).getHours();
}

/** 当日 per-step 明细行（分片 kind:"detail"；每次定稿调用一行）。 */
export interface TrendDetailRow {
  v: number;
  kind: "detail";
  /** 定稿时间（event.time，epoch ms；非单调，日界按本地日判定）。 */
  time: number;
  /** 本地日 key（YYYY-MM-DD，自 time 计算）。 */
  day: string;
  session: string;
  turn: number;
  step: number;
  /** 同 (session,turn,step) 内第几次调用（retry 序号，自 1 起）。 */
  retry: number;
  /** 归属 provider（未识别时为 TREND_UNIDENTIFIED）。 */
  provider: string;
  /** 归属 model（缺失时 null；未识别桶 model 记 null）。 */
  model: string | null;
  /** 目录归属（sanitizeDirName 净化 basename 或 TREND_UNIDENTIFIED；新行必有，旧格式行无此键）。 */
  dir?: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  calls: 1;
  interrupted?: true;
}

/** 轮次/工具调用计数行（分片 kind:"counter"；turn/end 与 tool/call 的落盘载体）。 */
export interface TrendCounterRow {
  v: number;
  kind: "counter";
  time: number;
  day: string;
  session: string;
  provider: string;
  model: string | null;
  /** turn/end 计 1，否则 0。 */
  turns: 0 | 1;
  /** tool/call 计 1，否则 0。 */
  toolCalls: 0 | 1;
  /** 目录归属（同 detail 行约定；新行必有，旧格式行无此键）。 */
  dir?: string;
}

/** 日切压实后的 day×provider(×model) 聚合行（分片 kind:"agg"；append 后整日原子重写）。 */
export interface TrendAggRow {
  v: number;
  kind: "agg";
  day: string;
  provider: string;
  model: string | null;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  calls: number;
  turns: number;
  toolCalls: number;
}

/**
 * 日级目录汇总行（分片 kind:"dir"；落盘形态：会话归属为 session 级
 * 内存映射（per-session 缓存），日切时由明细/计数行折算为 day×dir 汇总行，
 * 与 kind:"agg" 同生命周期、整日原子重写）。
 * dir 为 TREND_UNIDENTIFIED 时即「未识别目录」桶（不静默丢弃约定）。
 */
export interface TrendDirRow {
  v: number;
  kind: "dir";
  day: string;
  /** 目录键（sanitizeDirName 净化 basename 或 TREND_UNIDENTIFIED）。 */
  dir: string;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  calls: number;
  turns: number;
  toolCalls: number;
}

/**
 * 日级小时汇总行（分片 kind:"hour"；与 agg/dir 同生命周期、整日原子重写）。
 * 由日切压实折算 detail/counter 行产出（rollupSnapshot 同源——与 agg/dir 是同一
 * 事实的第三个投影，天然不双算）；hour 为本地时区 0–23（hourOfDay，落盘即定型）。
 * 旧分片无此 kind → 报告侧 coveredDays 守卫降级，不投影补造。
 */
export interface TrendHourRow {
  v: number;
  kind: "hour";
  day: string;
  /** 本地时区钟点（0–23；hourOfDay 折算，落盘后不再重算）。 */
  hour: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  calls: number;
  turns: number;
  toolCalls: number;
}

export type TrendRow = TrendDetailRow | TrendCounterRow | TrendAggRow | TrendDirRow | TrendHourRow;

/**
 * 分片行 kind 判别联合——从 TrendRow 索引派生，**不另抄一份字面量**：新增或改名
 * 行类型时本联合自动跟上，不存在「联合与表各说各话」的第二事实源。
 *
 * 分片校验表按本类型取键（Record<ShardKind, …> 而非 Record<string, …>），把两个
 * 静默故障变成编译错误：键名笔误（`detaill:`）与漏写某个 kind。
 * 二者在原 Record<string, …> 形态下都只是运行期 `SHARD_CHECKS[kind] === undefined`，
 * 即该 kind 的**全部历史数据静默丢弃**（不抛不记，只是不收）。
 */
type ShardKind = TrendRow["kind"];

/** 内存聚合桶（day×provider×model 单元）。null token 语义：桶内无任何有效数字则保持 null。 */
export interface TrendCell {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  calls: number;
  turns: number;
  toolCalls: number;
}

/**
 * 两个 token 值求和（null 视为缺失；两者皆 null 返回 null）。
 *
 * 两个 null 分支不可合并为单侧判断：`number + null` 会把 -0 归一为 +0，分支直接返回
 * 原值才能保持 -0 符号（#1247 差分复核；边界断言见 s2-contracts.test.ts）。
 */
export function sumToken(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

/** 有限数判定（Number.isFinite 自身已拒绝非 number 值，无需重复 typeof 守卫；#1247）。 */
function isFiniteNumber(v: unknown): v is number {
  return Number.isFinite(v);
}

/** 整数判定（Number.isInteger 自身已拒绝非 number 值，无需重复 typeof 守卫；#1247）。 */
function isIntegerValue(v: unknown): v is number {
  return Number.isInteger(v);
}

/** 防御性有限整数（负数/非有限记 null——事件 payload 跨宿主边界不受信）。 */
export function safeToken(v: unknown): number | null {
  if (!isFiniteNumber(v) || v < 0) return null;
  return Math.round(v);
}

/** 防御性非空字符串（归属/会话 id 等标识字段）。 */
export function safeId(v: unknown, maxLen = 256): string | null {
  if (typeof v !== "string" || v.length === 0 || v.length > maxLen) return null;
  return v;
}

// 分片行校验局部 helper：防 "x" 等垃圾值进 sumToken 拼接、垃圾日键进内存桶。
/** day key 格式（YYYY-MM-DD；字典序即时间序的根基，垃圾日键会污染内存桶与 prune 判定）。 */
const TREND_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** token 计量字段：有限数或 null（NaN/Infinity/字符串一律拒绝；负数由采集侧 safeToken
 *  拦截，此处只做落盘行的结构性校验，不重复语义校验）。 */
function isNumOrNull(v: unknown): boolean {
  return v === null || isFiniteNumber(v);
}
/** 标识字段：字符串或 null。 */
function isStrOrNull(v: unknown): boolean {
  return v === null || typeof v === "string";
}

/** 必过校验链中的一项：取行、判真假、不改行。类型谓词形态的 checker（hour 行）同样入列。 */
type ShardChecker = (r: Record<string, unknown>) => boolean;
function checkShardDay(r: Record<string, unknown>): boolean {
  return typeof r.day === "string" && TREND_DAY_RE.test(r.day);
}
function checkShardTokens(r: Record<string, unknown>): boolean {
  return (
    isNumOrNull(r.input) &&
    isNumOrNull(r.output) &&
    isNumOrNull(r.cacheRead) &&
    isNumOrNull(r.cacheWrite)
  );
}
function checkShardCounts(r: Record<string, unknown>): boolean {
  return (
    typeof r.calls === "number" && typeof r.turns === "number" && typeof r.toolCalls === "number"
  );
}
function checkShardDirOpt(r: Record<string, unknown>): boolean {
  return r.dir === undefined || isValidDirKey(r.dir);
}
function checkDetailBase(r: Record<string, unknown>): boolean {
  return (
    typeof r.time === "number" && typeof r.session === "string" && typeof r.provider === "string"
  );
}
function checkDetailNums(r: Record<string, unknown>): boolean {
  return typeof r.turn === "number" && typeof r.step === "number" && typeof r.retry === "number";
}
function checkDetailCalls(r: Record<string, unknown>): boolean {
  return r.calls === 1;
}
function checkCounterBase(r: Record<string, unknown>): boolean {
  return (
    typeof r.time === "number" && typeof r.session === "string" && typeof r.provider === "string"
  );
}
function checkCounterFlags(r: Record<string, unknown>): boolean {
  return (r.turns === 0 || r.turns === 1) && (r.toolCalls === 0 || r.toolCalls === 1);
}
function checkAggBase(r: Record<string, unknown>): boolean {
  return typeof r.provider === "string";
}
/**
 * hour 字段的唯一不变量：0–23 的整数（hourOfDay 折算、落盘即定型，重建只信落盘值，
 * 按文件头约定绝不按当前时区重算）。
 *
 * 原先拆成 checkHourType（整数性）+ checkHourRange（区间）两条：二者同属「hour 值非法」
 * 这一种变化原因，拆开反而让区间判定拿不到 hour 的收窄，只能写 `(r.hour as number) >= 0`。
 * 合并为一条后收窄在本函数内闭合，且**返回类型谓词而非 boolean**——调用侧零断言。
 */
function checkHourRange(r: Record<string, unknown>): r is { hour: number } {
  const { hour } = r;
  return isIntegerValue(hour) && hour >= 0 && hour <= 23;
}

/**
 * 分片 kind → 必过校验链。键类型取 ShardKind 判别联合，故「键名笔误」与「漏写某个
 * kind」均为编译错误，而非运行期取到 undefined 后让该 kind 历史数据静默全丢。
 *
 * 这里保留 lookup 表而非 switch 分支：五种 kind 各收的字段集本身不同（detail 带
 * turn/step/retry/calls、counter 带 turns/toolCalls、agg 强制 provider、dir 强制 dir、
 * hour 强制 hour），属多维组合，查表即是查「这一类行的必过项」；一维同构的共用项
 * （day / tokens / counts / model / 可选 dir）保持共用同一 checker，不各写一份。
 */
const SHARD_CHECKS: Record<ShardKind, ShardChecker[]> = {
  detail: [
    checkShardDay,
    checkDetailBase,
    checkDetailNums,
    checkDetailCalls,
    checkShardTokens,
    (r) => isStrOrNull(r.model),
    checkShardDirOpt,
  ],
  counter: [
    checkShardDay,
    checkCounterBase,
    (r) => isStrOrNull(r.model),
    checkCounterFlags,
    checkShardDirOpt,
  ],
  agg: [
    checkShardDay,
    checkAggBase,
    (r) => isStrOrNull(r.model),
    checkShardTokens,
    checkShardCounts,
  ],
  dir: [checkShardDay, (r) => isValidDirKey(r.dir), checkShardTokens, checkShardCounts],
  hour: [checkShardDay, checkHourRange, checkShardTokens, checkShardCounts],
};

/**
 * kind 守卫：合法 kind 集 = SHARD_CHECKS 的**自有键集**（同一事实源，无第二份清单）。
 *
 * 用 Object.hasOwn 而非直接索引：直接索引会取到 Object.prototype 上的成员——
 * kind 为 "toString" 时拿到的是函数，随后 `.every` 抛 TypeError，载入分片时崩在坏行上。
 * isValidShardRow 依赖本守卫把 row.kind 收窄到 ShardKind，之后对表的索引才类型安全。
 */
function isShardKind(v: unknown): v is ShardKind {
  return typeof v === "string" && Object.hasOwn(SHARD_CHECKS, v);
}

/** 落盘行载荷守卫（JSON 解析结果的顶层形态：非 null 对象）。谓词形态让调用侧零断言。 */
function isRowRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** 判定明细/计数/聚合/目录汇总/小时汇总行是否完整可收（载入重建的防御校验；坏行跳过）。
 *  detail/counter 的 dir 为加性可选键——旧格式行（无 dir）不因缺键拒绝。 */
export function isValidShardRow(row: unknown): row is TrendRow {
  if (!isRowRecord(row)) {
    return false;
  }
  if (row.v !== TREND_ROW_VERSION) {
    return false;
  }
  if (!isShardKind(row.kind)) {
    return false;
  }
  return SHARD_CHECKS[row.kind].every(function (fn) {
    return fn(row);
  });
}
/** 聚合指标（序列查询的取值维度；total = 四项 token 之和）。 */
export type TrendMetric = "total" | "input" | "output" | "cacheRead" | "cacheWrite" | "calls";

/** cell 的指标取值（total = 四项 token 之和）。 */
export function metricValue(cell: TrendCell, metric: TrendMetric): number | null {
  switch (metric) {
    case "total":
      return sumToken(sumToken(cell.input, cell.output), sumToken(cell.cacheRead, cell.cacheWrite));
    case "input":
      return cell.input;
    case "output":
      return cell.output;
    case "cacheRead":
      return cell.cacheRead;
    case "cacheWrite":
      return cell.cacheWrite;
    case "calls":
      return cell.calls;
  }
}
