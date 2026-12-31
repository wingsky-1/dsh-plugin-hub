/**
 * dsh-provider-usage — 用量统计拉取、缓存管理与互斥锁服务。
 *
 * 注册能力经实例调用（#768 B2：模型配置与适配器状态读写收进 AdapterRegistry
 * 实例方法，本域不直引 registry 门面值边；类型经门面以 type 复用）。
 */
import type { Context } from "@deepseek-ai/cordis";
import { Mutex } from "async-mutex";
import { errorMessage } from "../../../../../shared/host-utils.js";
import { atomicWrite, isReservedProvider, type NormalizedConfig } from "../../shared/interface.ts";
import type { HistoryStore } from "../history/interface.ts";
import {
  runV2Pipeline,
  runV2PanelPipeline,
  panelCacheKey,
  isPanelCacheStale,
  type PanelCacheEntry,
  type V2PipelineResult,
} from "./v2.ts";
import type { AdapterRegistry } from "../registry/interface.ts";
import type { UsageStatsAdapter } from "../../shared/interface.ts";
import type { UserAdapterRecord } from "../registry/interface.ts";

export interface StatsServiceOptions {
  ctx: Context;
  config: NormalizedConfig;
  historyRoot: string;
  registry: AdapterRegistry;
  history: HistoryStore;
  sanitizeDiagnostic: (s: string) => string;
  recordAdapterStateDiagnostic: (message: string) => void;
}

/**
 * 可落盘历史的样本判定（承担类型收窄）：ok + fresh + 带原始数据三者同时成立。
 * 错误帧与陈旧帧绝不以 fresh 身份进历史——这是「错误帧只渲染不留数」的单一口径。
 */
function isFreshSample(
  result: V2PipelineResult,
): result is V2PipelineResult & { status: "fresh"; rawData: Record<string, unknown> } {
  return result.ok && result.status === "fresh" && result.rawData !== undefined;
}

export class StatsService {
  readonly ctx: Context;
  readonly config: NormalizedConfig;
  readonly historyRoot: string;
  readonly registry: AdapterRegistry;
  readonly history: HistoryStore;
  readonly sanitizeDiagnostic: (s: string) => string;
  readonly recordAdapterStateDiagnostic: (message: string) => void;

  readonly cache = new Map<string, V2PipelineResult>();
  readonly panelCache = new Map<string, PanelCacheEntry>();
  readonly providerLocks = new Map<string, Mutex>();
  /** 取数失败观测面（health.fetchErrors）：同一 provider 成功取数一次即清除。 */
  private readonly fetchErrorByProvider = new Map<string, { at: number; error: string }>();

  // 缓存纪元——任何「清理缓存」入口递增 generation，
  // 在途 getStats 完成后校验纪元未变才 set，防「选择切换×在途取数」交错污染新缓存。
  private cacheGeneration = 0;
  /** 面板管道 in-flight 去重（同 key 并发 miss 共享一次执行）。 */
  private readonly panelInFlight = new Map<
    string,
    Promise<{ panelHtml?: string; error?: string }>
  >();

  private stateChain: Promise<void> = Promise.resolve();

  constructor(options: StatsServiceOptions) {
    this.ctx = options.ctx;
    this.config = options.config;
    this.historyRoot = options.historyRoot;
    this.registry = options.registry;
    this.history = options.history;
    this.sanitizeDiagnostic = options.sanitizeDiagnostic;
    this.recordAdapterStateDiagnostic = options.recordAdapterStateDiagnostic;
  }

  lockOf(provider: string): Mutex {
    let m = this.providerLocks.get(provider);
    if (m === undefined) {
      m = new Mutex();
      this.providerLocks.set(provider, m);
    }
    return m;
  }

  cacheFresh(provider: string): V2PipelineResult | undefined {
    const entry = this.cache.get(provider);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.fetchedAt > this.config.cacheDurationMs) {
      this.cache.delete(provider);
      return undefined;
    }
    return entry;
  }

  /** 只读观测口（health 响应字段名 cacheSize 保持，语义与直读 Map.size 等价）。 */
  cacheSize(): number {
    return this.cache.size;
  }

  /** 取数失败观测面（health 响应字段 fetchErrors）；成功取数即清除该 provider 条目。 */
  fetchErrors(): Array<{ provider: string; at: number; error: string }> {
    return [...this.fetchErrorByProvider.entries()].map(([provider, e]) => ({ provider, ...e }));
  }

  /** 全量清理（select/add/热更等选择变更挂点）：纪元失效防在途结果写回。 */
  purgeAllCaches(): void {
    this.cacheGeneration += 1;
    this.cache.clear();
    this.panelCache.clear();
    // 选择切换/清空后失败面随之失效，避免 health 残留已停用 provider 的旧错误
    // （#1167 评审批次 P2）。
    this.fetchErrorByProvider.clear();
  }

  purgePanelCacheForProvider(provider: string): void {
    const prefix = `${provider}\u0000`;
    for (const key of this.panelCache.keys()) {
      if (key.startsWith(prefix)) this.panelCache.delete(key);
    }
  }

  purgeCachesForProviders(providers: Iterable<string>): void {
    this.cacheGeneration += 1;
    for (const p of providers) {
      this.cache.delete(p);
      this.purgePanelCacheForProvider(p);
      this.fetchErrorByProvider.delete(p);
    }
  }

  /**
   * D7 面板结果（深模块）：key 归一 → 命中判定 → miss 删除 → 管道执行 → 失败不写。
   * 同 key 并发 miss 共享 in-flight（不双跑 formatPanel）；错误/无结果不入缓存。
   */
  async getPanelResult(
    provider: string,
    entry: { name: string; adapter: UsageStatsAdapter },
    range: { start: number; end: number },
  ): Promise<{ panelHtml?: string; error?: string }> {
    const cacheKey = panelCacheKey(provider, entry.name, range);
    const hit = this.panelCache.get(cacheKey);
    if (hit !== undefined && !isPanelCacheStale(hit, Date.now())) {
      return { panelHtml: hit.panelHtml, error: hit.error };
    }

    const inflight = this.panelInFlight.get(cacheKey);
    if (inflight !== undefined) return inflight;

    const run = (async (): Promise<{ panelHtml?: string; error?: string }> => {
      this.panelCache.delete(cacheKey);
      const result = await runV2PanelPipeline({
        adapter: entry.adapter,
        provider,
        history: this.history,
        range,
        timeoutMs: this.config.fetchTimeoutMs,
      });
      if (result.error === undefined) {
        this.panelCache.set(cacheKey, {
          panelHtml: result.panelHtml,
          error: result.error,
          at: Date.now(),
        });
      }
      return result;
    })().finally(() => {
      this.panelInFlight.delete(cacheKey);
    });
    this.panelInFlight.set(cacheKey, run);
    return run;
  }

  warmupProviders(providers: Iterable<string>): void {
    for (const p of providers) {
      if (this.registry.getEntry(p) !== undefined) {
        void this.getStats(p).catch(() => {});
      }
    }
  }

  scheduleWriteAdapterState(override?: Record<string, string | null>): void {
    const patch = Object.entries(override ?? {});
    this.stateChain = this.stateChain
      .catch(() => {})
      .then(async () => {
        const saved = await this.registry.readAdapterStateResult(this.historyRoot, {
          diagnostic: this.recordAdapterStateDiagnostic,
        });
        if (saved.status === "unreadable") {
          throw new Error(
            `读取旧 adapter-state.json 失败（${saved.detail ?? "未知错误"}），为避免覆盖旧状态已取消写入`,
          );
        }
        const merged: Record<string, string | null> = Object.assign(
          Object.create(null),
          saved.state,
          this.registry.snapshot().enabled,
        );
        for (const [provider, name] of patch) {
          if (isReservedProvider(provider)) continue;
          merged[provider] = name;
        }
        await this.registry.writeAdapterState(this.historyRoot, merged, (message) =>
          this.recordAdapterStateDiagnostic(this.sanitizeDiagnostic(message)),
        );
      })
      .catch((error: unknown) => {
        const detail = this.sanitizeDiagnostic(errorMessage(error));
        console.error(`[dsh-provider-usage] 启用选择落盘失败：${detail}`);
        this.registry.recordError("adapter-state", "load", `启用选择落盘失败：${detail}`);
      });
  }

  async persistUserAdapter(rec: UserAdapterRecord): Promise<void> {
    const write = async (): Promise<void> => {
      const list = await this.registry.readUserAdapters(this.historyRoot);
      if (list.some((r) => r.id === rec.id)) return;
      list.push(rec);
      const file = this.registry.userAdaptersFile(this.historyRoot);
      await atomicWrite(file, JSON.stringify({ version: 1, adapters: list }));
    };
    try {
      await (this.stateChain = this.stateChain.then(write));
    } catch (e: unknown) {
      this.registry.recordError(
        "user-adapters",
        "load",
        `清单落盘失败：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  async getStats(provider: string, signal?: AbortSignal): Promise<V2PipelineResult> {
    const cached = this.cacheFresh(provider);
    if (cached !== undefined) return { ...cached, status: "cached" };

    return this.lockOf(provider).runExclusive(async () => {
      const cachedInLock = this.cacheFresh(provider);
      if (cachedInLock !== undefined) return { ...cachedInLock, status: "cached" };

      // 纪元快照：在途期间若发生清理（select/热更/全清），完成后不再写回旧结果
      const gen = this.cacheGeneration;
      const entry = this.registry.getEntry(provider);
      const result =
        entry === undefined
          ? this.missingAdapterResult(provider)
          : await this.fetchStats(provider, entry, signal);
      this.commitIfGeneration(provider, gen, result);
      return result;
    });
  }

  /**
   * 无启用适配器时的错误帧（stale 纪元 + 未配置原因码）。无候选与有候选但全禁用
   * 分列两码（客户端可据此提示「装适配器」还是「启用一个」）。
   */
  private missingAdapterResult(provider: string): V2PipelineResult {
    return {
      ok: false,
      configured: false,
      reason: this.registry.hasCandidates(provider) ? "no-enabled-adapter" : "no-adapter",
      error: null,
      fetchedAt: Date.now(),
      provider,
      adapterName: provider,
      status: "stale",
    };
  }

  /**
   * 缓存准入：纪元未变才写回（纪元已变说明在途期间发生清理，此时写回会污染新缓存）。
   */
  private commitIfGeneration(provider: string, gen: number, result: V2PipelineResult): void {
    if (this.cacheGeneration === gen) this.cache.set(provider, result);
  }

  /** 锁内取数段：解析 provider 配置 → 跑 v2 管道 → fresh 结果落历史 + 失效面板缓存。 */
  private async fetchStats(
    provider: string,
    entry: NonNullable<ReturnType<AdapterRegistry["getEntry"]>>,
    signal?: AbortSignal,
  ): Promise<V2PipelineResult> {
    const providerConfig = await this.registry.resolveProviderConfig(provider, this.ctx, {
      apiEndpoint: this.config.apiEndpoint || undefined,
      apiKey: this.config.apiKey || undefined,
    });

    const result = await runV2Pipeline({
      adapter: entry.adapter,
      provider,
      config: { apiEndpoint: providerConfig.apiEndpoint, apiKey: providerConfig.apiKey },
      staticPath: this.config.staticPath,
      timeoutMs: this.config.fetchTimeoutMs,
      signal,
      history: this.history,
    });

    if (isFreshSample(result)) {
      const historyEntry = { time: result.fetchedAt, data: result.rawData };
      await this.history.append(provider, entry.name, historyEntry).catch(() => {});
      this.purgePanelCacheForProvider(provider);
    }
    // 失败可观测性：错误帧此前只活在胶囊 tooltip 里，health 看不到（#1163）。
    // 以 provider 为键覆盖式登记，成功取数即删除，不残留陈旧错误。
    if (result.error !== null && result.error !== undefined) {
      this.fetchErrorByProvider.set(provider, { at: result.fetchedAt, error: result.error });
    } else {
      this.fetchErrorByProvider.delete(provider);
    }
    return result;
  }

  dispose(): void {
    for (const lock of this.providerLocks.values()) lock.cancel();
    this.providerLocks.clear();
    this.cache.clear();
    this.panelCache.clear();
    this.fetchErrorByProvider.clear();
  }
}
