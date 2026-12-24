/**
 * api 域流块：SSE 连接、序号与断线补拉（共享层枢纽只管连接表、心跳与主动回收）。**序号**持久化在 `seq.json` 且重启后
 * 接着数——重置会让重连客户端把旧帧当新的，表现为「偶尔少一条通知」；**补拉**走显式 `?since=N`（EventSource 自动重连
 * 不带 query）。缺省 / 非法 / 非正数的 `since` 一律视为**无水位=新会话**，不回放任何旧帧（`since=0` 与缺省同义）。
 *
 * 回放窗口有界：最近 `REPLAY_LIMIT` 条且 5 分钟内的帧。每次连接先发 `hello {seq, covered}`——客户端据此区分
 * fresh（播种水位）/ resume（不抬水位，等补拉帧）/ gap（显式提示可能错过）；`replayFrom/replayTo` 只进 `/health`。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createSseHub,
  type SseEvictStats,
  type SseHub,
} from "../../../../../../../shared/sse-hub.js";
import {
  readTextFileSync,
  writeTextAtomic,
  SEQ_FILE_NAME,
  notifierFile,
} from "../../../shared/interface.ts";
import type { OutgoingFrame, RemoteAccessPort } from "../../deps.ts";
import type { StreamBuildPort, StreamDeps, StreamEvent } from "./type.ts";

/** 补拉缓冲上限（条）：断线重连能回放的窗口，超出后只能从最新开始接。 */
const REPLAY_LIMIT = 200;

/** 补拉窗口时长（毫秒）：与条数上限并列的第二道有界条件，过期帧不再回放。 */
const REPLAY_TTL_MS = 5 * 60_000;

/** 心跳间隔（毫秒）：与客户端 60s 看门狗对齐，留足两次失败的余地。 */
const HEARTBEAT_MS = 30000;

/** 开流锚点。注释帧客户端不解析，它的作用是**立即 flush 响应头**：Node 会缓冲响应头直到第一次写入，没有这一行，
 * 客户端要等到第一个心跳（30s 后）才从 CONNECTING 进入 OPEN。 */
const CONNECTED = ": connected\n\n";

/** 线协议里的通知事件（`ping` 之外的那一支）。 */
type NotifyEvent = Extract<StreamEvent, { type: "notify" }>;

/** 未装配时的占位。占位值不会被真正读到（`installed` 守卫），它的作用是让字段有确定的类型、不必每个使用点判空。 */
const UNINSTALLED: StreamDeps = {
  logger: { warn: () => {} },
};

/** 未装配的枢纽：连接表为空，`dispose` 幂等。返回形状必须与真实枢纽逐键一致，否则「未装配」与
 * 「已装配但一条都没淘汰」在 `/health` 上长得不一样。 */
const UNINSTALLED_HUB: SseHub = {
  register: () => {},
  unregister: () => {},
  broadcast: () => {},
  size: () => 0,
  evictStats: () => ({
    close: 0,
    error: 0,
    stalled: 0,
    maxage: 0,
    destroyed: 0,
    dispose: 0,
  }),
  connHealth: () => [],
  dispose: () => {},
};

/** 生产默认建面：真读盘、真建表（端口不是为测试开的后门，生产恒走这一份）。 */
const REAL_BUILD: StreamBuildPort = {
  open(file) {
    return { seq: readSeq(file), hub: createSseHub({ heartbeatMs: HEARTBEAT_MS }) };
  },
  now: () => Date.now(),
};

/** 流枢纽：连接表在共享层，序号与补拉在本块。 */
class StreamHub {
  /** 是否已装配；单例实例重复装配是编程错误，当场暴露。 */
  private installed = false;
  /** 装配入参（失败出口）。 */
  private deps: StreamDeps = UNINSTALLED;
  /** 枢纽：心跳与回收由共享层跑。 */
  private hub: SseHub = UNINSTALLED_HUB;
  /** 单调序号：上次进程留下的值往后接着数。 */
  private seq = 0;
  /** 补拉缓冲：只留最近 `REPLAY_LIMIT` 条（读取时再按 TTL 过滤）。 */
  private replay: NotifyEvent[] = [];
  /** 序号落盘位置：DSH home 由环境决定、进程内不变，故随实例一次性定下。 */
  private readonly file = notifierFile(SEQ_FILE_NAME);
  /** 建面端口：进程事实的边界，默认就是真实建面（换端口走 `installStreamBuild`）。 */
  private build: StreamBuildPort = REAL_BUILD;

  /**
   * 装配：读回上次的序号，建起连接表与心跳。**建面抛错即整单失败**，本块自己不留半装配——
   * 唯一的复位面是 `release()`，由调用方在回滚里调。
   */
  install(deps: StreamDeps): void {
    if (this.installed) throw new Error("dsh-notifier: api 流只能装配一次");
    // 闸先翻再建面：建面失败时本块的 `installed` 已经是真，唯一能把它放回去的是调用方回滚时
    // 走的那次 `release()`（故这行不能挪到建面之后——那样「失败即未装配」就成立，
    // 调用方那次 release 反而多余，而本块自己无从知道该不该收面）。
    this.installed = true;
    this.deps = deps;
    const opened = this.build.open(this.file);
    this.seq = opened.seq;
    this.hub = opened.hub;
  }

  /** 换掉建面端口（只给测试注入失败面用；生产不调——默认值就是真实建面）。 */
  useBuild(port: StreamBuildPort): void {
    this.build = port;
  }

  /** 卸载：停心跳、关连接、忘掉缓冲。序号留在盘上，下次接着数。 */
  release(): void {
    this.hub.dispose();
    this.hub = UNINSTALLED_HUB;
    this.replay = [];
    this.installed = false;
  }

  /** 当前连接数。语义是**服务端未释放的句柄数**，不是「在线设备数」：两者混起来会让刷新页面的残留句柄看起来像多了
   * 一台设备。 */
  size(): number {
    return this.hub.size();
  }

  /** 回收原因计数：`/health` 的 `sseEvicts` 观测面（常量大小的聚合）。per-conn 明细（`connHealth`）
   * 故意不上去——它随连接数增长，而 `/health` 经 lan-proxy 对局域网可见。 */
  evictStats(): SseEvictStats {
    return this.hub.evictStats();
  }

  /** GET /events：接上一条 SSE 连接；先发 hello 前导，只在显式带正水位 `?since=N` 时回放其后的帧。 */
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    remote: RemoteAccessPort,
  ): 401 | 403 | 503 | undefined {
    if (!this.installed) {
      res.writeHead(503);
      res.end();
      return undefined;
    }
    const admission = remote.admitStream(req);
    if ("rejection" in admission) return admission.rejection;

    let closed = false;
    let peerEnded = false;
    let disposePeer: (() => void) | undefined;
    const closeStream = (): void => {
      if (closed) return;
      closed = true;
      this.hub.unregister(res);
    };
    res.on("close", () => {
      closeStream();
      const dispose = disposePeer;
      disposePeer = undefined;
      if (!peerEnded) dispose?.();
    });
    if (admission.peer !== undefined) {
      try {
        disposePeer = remote.bindPeer(
          admission.peer,
          () => {
            peerEnded = true;
            closeStream();
          },
          "dsh-notifier: raw SSE bound to admitted Peer",
        );
      } catch {
        return 403;
      }
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      // 反代缓冲会把 SSE 攒成一次性大响应，客户端看起来像「连上了但一直没消息」。
      "x-accel-buffering": "no",
    });
    res.write(CONNECTED);
    const since = sinceOf(req);
    // 一次取时刻、hello 与回放共用：两次取时刻会落在 TTL 边界的两侧，hello 说「覆盖」
    // 而回放却已把帧滤掉（或反之），同一次握手里的窗口必须自洽。
    const now = this.build.now();
    // 顺序是契约：CONNECTED（flush 响应头）→ hello（水位前导）→ 回放 → register（进入广播面）。
    res.write(encode(this.hello(since, now)));
    for (const event of this.since(since, now)) res.write(encode(event));
    this.hub.register(res);
    return undefined;
  }

  /**
   * 广播一条通知帧：翻成线协议 → 编号 → 入缓冲 → 落序号 → 推给所有连接。翻译（`body`→`message`、
   * `pop`→`playOnly`）在这里而不在裁决管线：线协议是**浏览器出口**的约定，管线对外给的是内部帧，
   * 翻译上移会让内部词汇被线协议反向锁死。
   */
  publish(payload: OutgoingFrame): void {
    if (!this.installed) return;
    this.seq += 1;
    const { frame } = payload;
    const now = this.build.now();
    const event: NotifyEvent = {
      type: "notify",
      seq: this.seq,
      kind: payload.kind,
      title: frame.title,
      message: frame.body,
      ts: now,
      sound: frame.sound,
      // 可见性判定归浏览器出口，帧自描述：客户端拿到就能执行，不必回查自己那份可能已过期的配置快照。
      whenVisible: frame.whenVisible,
    };
    // 缺席而不是 `false`：客户端判的是 `=== true`，而缺席让不认识这个字段的旧客户端收到的帧
    // 与从前逐字节一致。
    if (!frame.pop) event.playOnly = true;
    this.replay.push(event);
    if (this.replay.length > REPLAY_LIMIT) this.replay.splice(0, this.replay.length - REPLAY_LIMIT);
    // 序号是 fire-and-forget：写失败只让下次重启回退几条，不值得挡住广播。
    void writeTextAtomic(this.file, `${this.seq}\n`);
    this.hub.broadcast(encode(event));
  }

  /** 序号大于 `since` 且在 TTL 窗口内的帧，按序；无水位（`undefined`，即新会话）时一帧都不回放。 */
  private since(value: number | undefined, now: number): NotifyEvent[] {
    if (value === undefined) return [];
    return this.window(now).filter((event) => event.seq > value);
  }

  /** 当前连接该收到的 hello：高水位 + 请求水位是否被回放窗口完整覆盖。 */
  private hello(since: number | undefined, now: number): Extract<StreamEvent, { type: "hello" }> {
    const seq = this.seq;
    if (since === undefined || since === seq) {
      // 无水位 = 没有要补的东西；刚好追平 = 也不缺。
      return { type: "hello", seq, covered: true };
    }
    if (since > seq) {
      // 序号回退（如 seq.json 丢失后重启）：客户端水位比服务端还新，窗口不可能覆盖。
      return { type: "hello", seq, covered: false };
    }
    const window = this.window(now);
    const from = window[0]?.seq;
    const to = window[window.length - 1]?.seq;
    // 覆盖条件：窗口里有 since+1 起的所有帧（from <= since+1），且最后一帧就是当前高水位（to === seq）。
    const covered = from !== undefined && to === seq && since + 1 >= from;
    return { type: "hello", seq, covered };
  }

  /** TTL 过滤后的窗口端点：只供 `/health` 诊断（replayFrom / replayTo），不上线协议。空窗口为 null。 */
  replayBounds(): { readonly from: number | null; readonly to: number | null } {
    const window = this.window(this.build.now());
    return {
      from: window[0]?.seq ?? null,
      to: window[window.length - 1]?.seq ?? null,
    };
  }

  /** 最近 `REPLAY_LIMIT` 条里仍在 5 分钟内的帧，按序（`now` 由调用方取一次，同一次握手共用）。 */
  private window(now: number): NotifyEvent[] {
    const cutoff = now - REPLAY_TTL_MS;
    return this.replay.filter((event) => event.ts >= cutoff);
  }
}

/** 一帧的 SSE 文本：`data:` 行加空行结束（客户端按 `onmessage` 收）。 */
function encode(event: StreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** 从请求 URL 取 `?since=`；缺失、非法、负数与 0 一律视为**无水位**（新会话，不回放；`since=0` 不再表示「全量」）。 */
function sinceOf(req: IncomingMessage): number | undefined {
  const query = (req.url ?? "").split("?")[1];
  if (query === undefined) return undefined;
  const raw = new URLSearchParams(query).get("since");
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** 读回上次进程留下的序号；文件缺失或内容不是正数都从 0 起算。 */
function readSeq(file: string): number {
  const read = readTextFileSync(file);
  if (!read.ok) return 0;
  const parsed = Number.parseInt(read.text.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/** 本域唯一的流实例：类不外放，外面 `new` 不出第二份序号。 */
export const streamHub = new StreamHub();

/**
 * 装载建面端口（只给测试用；生产不调用——默认值就是真实建面）。
 *
 * 与 `channels/impl/system/deps.ts` 的 `installSystemDeps` 同款：真实实现是缺省值，
 * 端口槽只是把「建面会抛错」这个今天不可达的事实变成可注入的。
 */
export function installStreamBuild(port: StreamBuildPort): void {
  streamHub.useBuild(port);
}

/** 复位建面端口，与 `installStreamBuild` 配对；重复调用无害。 */
export function releaseStreamBuild(): void {
  streamHub.useBuild(REAL_BUILD);
}
