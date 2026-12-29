/**
 * dsh-notifier stores 域 —— 通知历史实现（jsonl）：写队列串行化 + 原子写 + 滚动上限与按时效过滤。
 *
 * 保留天数每次读时现取：装配期取快照会在用户改设置后失效。
 */
import { readFile } from "node:fs/promises";
import {
  writeTextAtomic,
  HISTORY_FILE_NAME,
  normalizeReason,
  normalizeSoundWarning,
  notifierFile,
} from "../../../shared/interface.ts";
import type {
  ChannelDelivery,
  ClearOutcome,
  HistoryDeps,
  HistoryEntry,
  ParsedHistoryLine,
} from "./type.ts";

/** 通知历史滚动上限（行数；超出后从尾部截断重写）。 */
const HISTORY_LIMIT = 200;
const WINDOWS_LOCK_CODES: readonly unknown[] = ["EPERM", "EBUSY", "EACCES"];
const READ_RETRY_MS = [5, 10, 20, 40, 60, 75, 85, 85] as const;

/** 一天的毫秒数：按天清理与按天过滤是同一个刻度。 */
const DAY_MS = 86_400_000;

/** 队列的尾哨：只用来把「已消费掉的失败」变成一次正常的落定，不做任何事。 */
const NOOP = (): void => {};

/** 未装配时的占位：装配是必经路径，能力写成抛错，真被读到应当场暴露而不是静默按默认设置清理。 */
const UNINSTALLED: HistoryDeps = {
  logger: { warn: () => {} },
  config: {
    readConfig: () => {
      throw new Error("dsh-notifier: 历史存储尚未装配");
    },
  },
};

/** 通知历史：jsonl 追加写，读时滚动截断与按天过滤。 */
class HistoryStore {
  /** 是否已装配；单例实例重复装配是编程错误，当场暴露。 */
  private installed = false;
  /** 落盘路径：DSH home 由环境决定、进程内不变，故随实例一次性定下。 */
  private readonly file = notifierFile(HISTORY_FILE_NAME);
  /** 装配入参（失败出口）。 */
  private deps: HistoryDeps = UNINSTALLED;
  /** 写队列串行化：并发「读-改-写」会互相覆盖丢记录。 */
  private queue: Promise<void> = Promise.resolve();

  /** 装配：单次生效。 */
  install(deps: HistoryDeps): void {
    if (this.installed) throw new Error("dsh-notifier: 历史存储只能装配一次");
    this.installed = true;
    this.deps = deps;
  }

  /** 卸载：放开装配入参。在飞的写入不等待——它们各有自己的失败出口。 */
  release(): void {
    this.installed = false;
    this.deps = UNINSTALLED;
  }

  /**
   * 追加一条记录：入队即返回（不阻塞通知主流程），失败仅经日志出口告警。
   *
   * 经 `enqueue` 而不是直接 `this.queue = this.queue.then(...)`：直接赋值时排在本条之后的那次
   * 写会挂在一个可能被拒绝的 promise 上，一次失败就让此后每一条历史静默不写。与 clear 共用
   * 入队口，这条护栏就不必在两条写上各记得一次。
   */
  append(entry: HistoryEntry): void {
    // 装配入参在调用点取一次：写发生在稍后，卸载会把 deps 换回占位，取晚一步就连失败日志都落不下来。
    const deps = this.deps;
    void this.enqueue(async () => {
      try {
        const lines = await this.currentLines();
        lines.push(JSON.stringify(entry));
        // 写入是唯一能减少行数的时机，读侧的过滤只是兜底。
        const keepDays = deps.config.readConfig().historyMaxAgeDays;
        const kept =
          keepDays > 0
            ? lines.filter((line) => withinRetention(line, entry.ts - keepDays * DAY_MS))
            : lines;
        const trimmed = kept.length > HISTORY_LIMIT * 2 ? kept.slice(-HISTORY_LIMIT) : kept;
        const written = await writeTextAtomic(this.file, `${trimmed.join("\n")}\n`);
        if (!written.ok) {
          deps.logger.warn(`dsh-notifier: 历史记录写入失败: ${written.reason}`);
        }
      } catch (cause) {
        deps.logger.warn(
          `dsh-notifier: 历史记录写入失败: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    });
  }

  /** 最近记录（尾部最多 `HISTORY_LIMIT` 条；保留期 > 0 时先按天过滤）。 */
  async read(): Promise<HistoryEntry[]> {
    // 与 append/clear 同纪律：装配入参在调用点取一次，读失败告警落到本次读的 logger。
    const deps = this.deps;
    const lines = await this.currentLines().catch((cause: unknown) => {
      // 底层 errno/路径只进服务端日志；路由只得到固定安全摘要，不把绝对路径返回客户端。
      deps.logger.warn(
        `dsh-notifier: 历史记录读取失败: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      throw new Error("历史记录读取失败", { cause });
    });
    if (lines.length === 0) return [];
    const keepDays = deps.config.readConfig().historyMaxAgeDays;
    // 截止点用「现在」：调小保留天数后应立刻看不到旧记录，不必等下一次写入顺手清理。
    const cutoff = keepDays > 0 ? Date.now() - keepDays * DAY_MS : 0;
    const records: HistoryEntry[] = [];
    for (const line of lines.slice(-HISTORY_LIMIT * 2)) {
      const parsed = parseLine(line);
      if (!parsed.ok) continue;
      if (cutoff > 0 && typeof parsed.entry.ts === "number" && parsed.entry.ts < cutoff) continue;
      records.push(parsed.entry);
    }
    // 上限是读语义：手改文件绕过写侧时，读面仍只交出最近 HISTORY_LIMIT 条。
    records.splice(0, Math.max(0, records.length - HISTORY_LIMIT));
    return records;
  }

  /**
   * 清空全部记录。**进写队列**（#1016 残留 1）。
   *
   * 为什么不进队列是一条真数据竞态，不只是顺序问题：清空在队列外时，一次在飞的 append 会
   * 「读旧行 → 追加新行 → 写回」，而清空恰好插在它读与写之间——清空把文件截空之后，那一次
   * append 用它读到的旧行把**整段旧记录原样写回**。用户看到「已清空 N 条」，刷新后记录全在。
   * 落进同一条队列后次序唯一：先到的 append 落完盘再清空，后到的 append 落在清空之后。
   *
   * 返回两态而不是条数：落盘失败必须让调用方**看得见**（返回裸条数时端点只能答 200，界面提示
   * 「已清空 N 条」而文件纹丝未动）。**本方法不抛错**——抛错经路由的失败出口转成 500，error
   * 字段是 Node 错误原文（带 errno 与绝对路径），与 issue #1016「errno/路径不外送」直接冲突。
   */
  async clear(): Promise<ClearOutcome> {
    // 装配入参在调用点取一次：写发生在稍后，卸载会把 deps 换回占位，取晚一步连告警都落不下来。
    const deps = this.deps;
    return this.enqueue(async () => {
      // 计条数与写入之间不再有并发写：整段在队列内，前面排队的写都已落盘。
      let removed = 0;
      try {
        removed = (await readFile(this.file, "utf8")).split("\n").filter(Boolean).length;
      } catch {
        // 文件不存在：没有记录可清，清空动作本身照做（把文件补出来）。
      }
      const written = await writeTextAtomic(this.file, "");
      if (!written.ok) {
        // 告警保留（诊断要），但**不再由它决定返回值**：日志是给人看的，返回值是给端点与界面的。
        deps.logger.warn(`dsh-notifier: 清空历史失败: ${written.reason}`);
        return { ok: false, reason: "unavailable" };
      }
      return { ok: true, removed };
    });
  }

  /**
   * 把一次写挂到队列尾。写法照抄 config 域的同名方法。
   *
   * 前两条是**同一道护栏的两个冗余机制**，各自都足以挡住「前一次抛错 ⇒ 此后每一条历史都静默不写」：
   * 1. `.then(task, task)`——两个分支都给同一个 task，前一次无论成败后一次都照常执行。
   * 2. `result.then(NOOP, NOOP)` 中和之后**赋回队列的才是它**，于是队列上永远不挂 rejected promise。
   *    append 的 task 自己 try/catch 住了；clear 的 task 若在兜底之外抛出（判据推翻了「绝不抛」的
   *    前提），接住那次抛出的是第 1 条——第 2 条在**当前这个双分支写法下并不是**「抛出后后续写被
   *    跳过」的原因，那个症状要退回单分支 `.then(task)` 才成立。
   *
   * **正因冗余，改掉任何一条单独看都判不出来**：实测单独去掉第 2 条全绿、单独退回单分支 `.then(task)`
   * 也全绿，**两条一起去掉**才红，且只红 `test/unit/stores/history.test.ts` 里「清空的 task 抛错后，
   * 紧随其后的 append 仍然落盘」那一条。这既是它们必须一起保留的理由（少一条时行为不变，但缓冲
   * 归零），也是那条判据只能断**性质**、断不了某一条写法的原因。
   *
   * 3. task 内**绝不再入队**：enqueue 同步把队列设成 `result.then(...)`，task 里再入队就是等自己
   *    刚挂上去的 tail，而那个 tail 排在自己后面，自己不返回它就不 resolve（死锁）。config 域为
   *    此把 apply 与 commit 之间的经队列路径在结构上写死，这里靠同一条纪律。
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    this.queue = result.then(NOOP, NOOP);
    return result;
  }

  /** 只有文件不存在时从空历史开始；其他读错误必须中止追加，避免覆盖旧历史。 */
  private async currentLines(): Promise<string[]> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return (await readFile(this.file, "utf8")).split("\n").filter(Boolean);
      } catch (cause) {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
        if (code === "ENOENT") return [];
        if (
          process.platform !== "win32" ||
          attempt >= READ_RETRY_MS.length ||
          !WINDOWS_LOCK_CODES.includes(code)
        ) {
          throw cause;
        }
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS[attempt]));
      }
    }
  }
}

/** 按天清理时一行的去留：坏行保守保留——「读不出来」不等于「过期」，删掉等于毁掉还有救的内容。 */
function withinRetention(line: string, cutoff: number): boolean {
  const parsed = parseLine(line);
  if (!parsed.ok) return true;
  return typeof parsed.entry.ts === "number" && parsed.entry.ts >= cutoff;
}

/** 解析一行 jsonl：只把 JSON 对象算作读到一行——非对象的合法 JSON 取字段会抛，当坏行处理。 */
function parseLine(line: string): ParsedHistoryLine {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { ok: false };
    return { ok: true, entry: normalizeEntry(parsed as HistoryEntry) };
  } catch {
    return { ok: false };
  }
}

/**
 * 归一化一条历史记录：只重写 `channels` 里的理由——升级前的行存的是散文，之后存结构化对象，
 * 客户端不该为「同一字段两种形态」各写一遍渲染。其余字段原样透传：历史是持久格式，可能躺着
 * 早已退役的种类，本域不认识不等于该丢。
 */
function normalizeEntry(entry: HistoryEntry): HistoryEntry {
  const hasInvalidTestId =
    "testId" in entry && (typeof entry.testId !== "string" || entry.testId.trim().length === 0);
  const hasChannels = Array.isArray(entry.channels);
  if (!hasInvalidTestId && !hasChannels) return entry;
  const next: HistoryEntry = { ...entry };
  if (hasInvalidTestId) delete next.testId;
  if (hasChannels) {
    const channels: ChannelDelivery[] = [];
    for (const delivery of entry.channels!) {
      const normalized = normalizeDelivery(delivery);
      if (normalized !== undefined) channels.push(normalized);
    }
    next.channels = channels;
  }
  return next;
}

/** 逐出口明细的值域校验：陌生状态与读不出的理由都不该透传到设置页（那里直接渲染它们）。 */
function normalizeDelivery(value: unknown): ChannelDelivery | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (typeof source.channelId !== "string") return undefined;
  if (source.status !== "ok" && source.status !== "failed" && source.status !== "skipped") {
    return undefined;
  }
  const delivery: ChannelDelivery = { channelId: source.channelId, status: source.status };
  const reason = normalizeReason(source.reason);
  if (reason !== undefined) delivery.reason = reason;
  const warning = warningOf(source);
  if (warning !== undefined) delivery.soundWarning = warning;
  return delivery;
}

/**
 * ok 随行警告的窄投影：坏的可选警告只丢该字段，主记录（状态与主理由）不受影响。
 * 有界：上限走 normalizeSoundWarning 缺省（与既有 300 同值）；旧主 reason 的开放语义不改。
 */
function warningOf(source: Record<string, unknown>): ChannelDelivery["soundWarning"] {
  if (source.status !== "ok") return undefined;
  return normalizeSoundWarning(source.soundWarning);
}

/** 本域唯一的存储实例：类不外放，外面 `new` 不出第二份写队列。 */
export const historyStore = new HistoryStore();
