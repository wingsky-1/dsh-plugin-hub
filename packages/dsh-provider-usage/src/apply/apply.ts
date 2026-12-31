/**
 * dsh-provider-usage — 插件挂载主流程（apply）与路由表（单一事实源）。
 *
 * 路由（loopback 围栏）：
 * - GET /api/dsh-provider-usage/stats  用量统计 + 胶囊 HTML
 * - GET /api/dsh-provider-usage/history 历史数据 + 面板 HTML
 * - GET /api/dsh-provider-usage/trend  会话用量趋势统计
 * - GET /api/dsh-provider-usage/adapters.json 适配器候选元数据
 * - POST /api/dsh-provider-usage/adapters/select 切换/清空启用适配器
 * - POST /api/dsh-provider-usage/adapters/inspect 预览适配器文件
 * - POST /api/dsh-provider-usage/adapters/add 登记用户适配器文件
 * - GET /api/dsh-provider-usage/health  健康检查 + 适配器快照
 * - GET/POST /api/dsh-provider-usage/ui-config 胶囊位置配置
 * - GET /api/dsh-provider-usage/events  SSE 事件通道
 * - GET/POST /api/dsh-provider-usage/report-config 报告配置
 * - GET /api/dsh-provider-usage/report-models 报告模型候选
 * - GET /api/dsh-provider-usage/reports  报告历史索引
 * - GET /api/dsh-provider-usage/reports/detail  报告详情
 * - POST /api/dsh-provider-usage/reports/generate  手动生成报告（立即返回 202+taskId）
 * - GET /api/dsh-provider-usage/reports/generate/status  生成任务状态轮询
 */

import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import {
  liveConnectionAdmission,
  liveConnectionPeerAdmission,
  sseData,
} from "../../../../shared/host-utils.js";
import { installSettingsNamespace } from "../../../../shared/settings-namespace.js";
import { dshHome, userHome } from "../../../../shared/dsh-home.js";
import type { AdapterRegistry } from "../server/registry/interface.ts";
import { makeAdapterRegistry } from "../server/registry/interface.ts";
import {
  openCodeGoAdapter,
  deepSeekOfficialAdapter,
  zaiCodingCnAdapter,
  registerBuiltinAdapters,
} from "../server/adapters/interface.ts";
import { HistoryStore, migrateLegacyV3 } from "../server/history/interface.ts";
import { HotReloadableAdapter } from "../server/registry/interface.ts";
import { resolvePath } from "../server/registry/interface.ts";
import { Config, normalizeConfig, type NormalizedConfig } from "../shared/interface.ts";
import { readUiConfig } from "../shared/interface.ts";
import { makeLayerErrorSurface } from "../server/shared/interface.ts";
import { readAdapterStateResult, readUserAdapters } from "../server/registry/interface.ts";
import { loadUserAdapterChecked, resolveAddAdapterFile } from "../server/registry/interface.ts";
import { StatsServiceCtor as StatsService } from "../server/pipeline/interface.ts";
import { TrendTracker } from "../server/aggregate/interface.ts";
import { TrendCollector } from "../server/collect/interface.ts";
import {
  ReportScheduler,
  createReportStateCoordinator,
  createRetryLedger,
} from "../server/schedule/interface.ts";
import {
  optionalNotifier,
  parseReportIndexLines,
  resolveGenerateRoute,
} from "../server/execute/interface.ts";
import {
  ReportConfigService,
  normalizeReportConfig,
  promptFor,
  readReportConfig,
} from "../server/config/interface.ts";
import {
  makeDueReportExecutor,
  readReportIndex,
  reportHtmlFile,
  reportMetaFile,
} from "../server/execute/interface.ts";
import { makeListDirs } from "../server/execute/interface.ts";
import { ReportTaskQueue } from "../server/schedule/interface.ts";
import {
  presetLastRunForNewlyEnabled,
  previousClosedWindow,
} from "../server/schedule/interface.ts";
import { createStatsRoutes } from "../server/data-routes/interface.ts";
import { createAdapterRoutes } from "../server/data-routes/interface.ts";
import { createUiRoutes } from "../server/ui-routes/interface.ts";
import { createReportRoutes } from "../server/report-routes/interface.ts";
import { installUpgrade, releaseUpgrade } from "../server/upgrade/interface.ts";
import type {} from "@deepseek-ai/dsh-session";

// 跨域形状就地派生：本文件已按值引 readUserAdapters / resolveGenerateRoute /
// createReportStateCoordinator 三个入口，其返回与入参形态就是各 helper 需要的类型——就地
// 派生即可，不必为同一形状另开一条 type 引用边（#732 E3：纯重构不抬高 dir-imports
// 结构计数）。
type UserAdapterList = Awaited<ReturnType<typeof readUserAdapters>>;
type RouteResolution = Awaited<ReturnType<typeof resolveGenerateRoute>>;
type ReportStateCoordinator = ReturnType<typeof createReportStateCoordinator>;
type ForceClaim = Parameters<ReportStateCoordinator["beginForce"]>[0];

export const ROUTES: Record<string, string> = {
  stats: "/api/dsh-provider-usage/stats",
  history: "/api/dsh-provider-usage/history",
  trend: "/api/dsh-provider-usage/trend",
  adapters: "/api/dsh-provider-usage/adapters.json",
  select: "/api/dsh-provider-usage/adapters/select",
  inspect: "/api/dsh-provider-usage/adapters/inspect",
  add: "/api/dsh-provider-usage/adapters/add",
  health: "/api/dsh-provider-usage/health",
  uiConfig: "/api/dsh-provider-usage/ui-config",
  events: "/api/dsh-provider-usage/events",
  reportConfig: "/api/dsh-provider-usage/report-config",
  reportModels: "/api/dsh-provider-usage/report-models",
  reports: "/api/dsh-provider-usage/reports",
  reportDetail: "/api/dsh-provider-usage/reports/detail",
  reportGenerate: "/api/dsh-provider-usage/reports/generate",
  reportGenerateStatus: "/api/dsh-provider-usage/reports/generate/status",
};

/** 恢复持久化的启用选择（adapter-state.json） */
async function restoreSavedEnabledState(
  historyRoot: string,
  registry: AdapterRegistry,
  recordDiagnostic: (msg: string) => void,
): Promise<void> {
  const savedEnabled = await readAdapterStateResult(historyRoot, {
    diagnostic: recordDiagnostic,
  });
  for (const [provider, name] of Object.entries(savedEnabled.state)) {
    const selected = registry.select(provider, name);
    if (!selected) {
      const safeProvider = JSON.stringify(
        provider.length > 128 ? `${provider.slice(0, 125)}...` : provider,
      );
      const safeName = JSON.stringify(
        name === null || name.length <= 128 ? name : `${name.slice(0, 125)}...`,
      );
      recordDiagnostic(
        `恢复启用选择失败：provider ${safeProvider} 保存的适配器 ${safeName} 不在当前候选中（可能文件缺失或加载失败），未改写当前启用关系`,
      );
    }
  }
}

/**
 * 内置 + 用户适配器登记（配置里点名的单文件 + 清单里的用户适配器）。
 * 两条路径同构：解析路径失败只记诊断不抛（缺失内置才由 registerBuiltinAdapters fail-fast）。
 */
async function registerUserAdapters(
  registry: AdapterRegistry,
  config: NormalizedConfig,
  userRecords: readonly UserAdapterList[number][],
): Promise<void> {
  if (config.adapter !== "") {
    const resolved = resolvePath(config.adapter);
    if (resolved === undefined) {
      registry.recordError(`file:${basename(config.adapter)}`, "load", "文件不存在或不可读");
    } else {
      const loaded = await loadUserAdapterChecked(resolved, registry);
      if (loaded.ok) registry.register(loaded.adapter, "user-file", resolved);
    }
  }
  for (const rec of userRecords) {
    const file = resolvePath(rec.file);
    if (file === undefined) {
      registry.recordError(`file:${basename(rec.file)}`, "load", "文件不存在或不可读");
      continue;
    }
    const loaded = await loadUserAdapterChecked(file, registry);
    if (loaded.ok) registry.register(loaded.adapter, "user-file", file);
  }
}

/** 自动重载挂点（配置单文件 + 清单用户适配器；未开 autoReload 即 no-op）。 */
async function startAutoReload(
  config: NormalizedConfig,
  userRecords: readonly UserAdapterList[number][],
  ensureHotReload: (file: string) => Promise<void>,
): Promise<void> {
  if (!config.autoReload) return;
  if (config.adapter !== "") {
    const cfgFile = resolvePath(config.adapter);
    if (cfgFile !== undefined) await ensureHotReload(cfgFile);
  }
  for (const rec of userRecords) {
    const f = resolvePath(rec.file);
    if (f !== undefined) await ensureHotReload(f);
  }
}

/** force claim 登记端口（coordinator 窄面；apply 只经它推进，不直引 schedule 值边）。 */
interface ForceClaimCoordinator {
  beginForce(input: ForceClaim, now: number): Promise<unknown>;
}

/**
 * 报告任务队列的强制准备入口（手动「立即生成」的 pre-submit 闸）：
 * 解析路由 → 失败抛带 code 的 Error → coordinator 登记 force claim。
 */
async function beginForceReport(
  ctx: Context,
  input: Omit<ForceClaim, "route">,
  reportCfgService: ReportConfigService,
  reportState: ForceClaimCoordinator,
  resolveReportRoute: (
    input: Parameters<typeof resolveGenerateRoute>[0],
  ) => Promise<RouteResolution>,
): Promise<void> {
  const cfg = reportCfgService.get();
  const resolved = await resolveReportRoute({
    llm: ctx.llm,
    provider: cfg.provider,
    model: cfg.model,
    reasoningEffort: cfg.reasoningEffort,
  });
  if (resolved.status === "failure") {
    const error = new Error(resolved.failure.code) as Error & { code?: string };
    error.code = resolved.failure.code;
    throw error;
  }
  await reportState.beginForce(
    {
      period: input.period,
      key: input.key,
      startDay: input.startDay,
      endDay: input.endDay,
      route: resolved.route,
    },
    Date.now(),
  );
}

/** 创建热更新管理器 */
function makeHotReloadManager(
  config: NormalizedConfig,
  registry: AdapterRegistry,
  statsService: StatsService,
  hotReloaders: HotReloadableAdapter[],
): (file: string) => Promise<void> {
  const watchedFiles = new Set<string>();

  return async (file: string): Promise<void> => {
    if (!config.autoReload) return;
    const resolved = resolvePath(file);
    if (resolved === undefined || watchedFiles.has(resolved)) return;
    watchedFiles.add(resolved);

    const hr = new HotReloadableAdapter(resolved, 2000, (info) => {
      const key = `file:${basename(resolved)}`;
      if (!info.ok) {
        registry.recordError(key, "load", `热更新失败：${info.error ?? "未知错误"}`);
        return;
      }
      if (hr.current !== null) {
        const oldProviders = registry
          .snapshot()
          .infos.filter((i) => i.file === resolved)
          .flatMap((i) => i.providers);
        const replaced = registry.replaceByFile(resolved, hr.current);
        if (!replaced.ok) {
          registry.recordError(key, "load", `热更新失败：${replaced.detail}`);
          return;
        }
        const touchedProviders = new Set(oldProviders);
        for (const p of hr.current.providers) touchedProviders.add(p);
        statsService.purgeCachesForProviders(touchedProviders);
        statsService.warmupProviders(touchedProviders);
        statsService.scheduleWriteAdapterState();
        console.warn(`[dsh-provider-usage] 热更新成功：${replaced.name}（${basename(resolved)}）`);
      }
    });

    const started = await hr.start();
    if (!started.ok && started.error !== undefined) {
      registry.recordError(
        `file:${basename(resolved)}`,
        "load",
        `热更新启动失败：${started.error}`,
      );
    }
    hotReloaders.push(hr);
  };
}

/** 注册并启动定时预热任务 */
function startWarmupTimer(
  config: NormalizedConfig,
  registry: AdapterRegistry,
  statsService: StatsService,
): ReturnType<typeof setInterval> | null {
  if (config.warmupIntervalMs <= 0) return null;
  const warmupFn = (): void => {
    for (const provider of registry.enabledProviders()) {
      void statsService.getStats(provider).catch(() => {});
    }
  };
  const timer = setInterval(warmupFn, config.warmupIntervalMs);
  (timer as { unref?: () => void }).unref?.();
  warmupFn();
  return timer;
}

/** 注册并启动定时历史清理任务 */
function startPruneTimer(
  history: HistoryStore,
  trend: TrendTracker,
): ReturnType<typeof setInterval> {
  const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
  const timer = setInterval(() => {
    void history
      .pruneAll()
      .catch((err) => console.warn("[dsh-provider-usage] 历史留存清理失败:", err));
    void trend
      .prune()
      .catch((err) => console.warn("[dsh-provider-usage] trend 留存清理失败:", err));
  }, PRUNE_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

/** 注册插件生命周期销毁逻辑 */
function registerLifecycleCleanup(
  ctx: Context,
  // 路由清理来自 ctx.effect，其 disposer 是异步签名（Disposable<Promise<void>>）；
  // 声明成 `() => void` 与事实不符，也会让异步性在调用点不可见。
  disposeRoutes: () => void | Promise<void>,
  warmupTimer: ReturnType<typeof setInterval> | null,
  pruneTimer: ReturnType<typeof setInterval>,
  hotReloaders: HotReloadableAdapter[],
  sseClients: Set<ServerResponse>,
  statsService: StatsService,
  trendDisposers: Array<() => void>,
  trend: TrendTracker,
  reportScheduler: ReportScheduler,
): void {
  ctx.effect(
    () => async () => {
      // 不等待：本清理面其余步骤都是同步语义，声明里已写明 route disposer 可能是异步的
      void disposeRoutes();
      if (warmupTimer !== null) clearInterval(warmupTimer);
      clearInterval(pruneTimer);
      for (const hr of hotReloaders) hr.stop();
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      }
      sseClients.clear();
      statsService.dispose();
      for (const dispose of trendDisposers) {
        try {
          dispose();
        } catch {
          /* 忽略 */
        }
      }
      await trend.dispose();
      reportScheduler.dispose();
    },
    "dsh-provider-usage",
  );
}

export async function apply(ctx: Context, rawConfig: Record<string, unknown> = {}): Promise<void> {
  if (rawConfig.enabled === false) return;
  const config = normalizeConfig(rawConfig);
  const sanitizeDiagnostic = (s: string): string =>
    // 展示层脱敏：把诊断文本中的 home 前缀折叠为 ~，不产生读写面。用户 home 走共享
    // 接缝（shared/dsh-home.js 的 userHome），与落盘路径的 DSH_HOME 同源同语义。
    s.split(dshHome()).join("~/.dsh").split(userHome()).join("~");

  // 域2每层错误面（aggregate/schedule/execute）——装配层组合根创建，
  // 经各对象既有 warn 诊断出口接线（层代码零改动）；
  // health per-layer 段经 UiRoutesContext 注入 server/ui-routes 读取。
  const layerErrors = makeLayerErrorSurface();

  const registry = makeAdapterRegistry({
    sanitizePath: sanitizeDiagnostic,
  });
  const recordAdapterStateDiagnostic = (message: string): void => {
    registry.recordError("adapter-state", "load", message);
  };

  const historyRoot = config.historyDir || join(dshHome(), "dsh-provider-usage");
  // upgrade 三步在各域装配前 await 跑完（S3，经 S2 注入面）：先装配等于让各域读到旧形态。
  // 同进程多次 apply（宿主重载/测试多假宿主）先复位标记，链本身幂等故重跑不累积。
  releaseUpgrade();
  await installUpgrade({
    logger: { warn: (message: string) => console.warn(`[dsh-provider-usage] ${message}`) },
    resolveRoot: () => historyRoot,
    readOldFile: async (file: string) => {
      try {
        return { ok: true as const, text: await readFile(file, "utf8") };
      } catch {
        return { ok: false as const };
      }
    },
  });
  const history = new HistoryStore({
    root: historyRoot,
    maxAgeMs: config.maxAgeDays * 86400000,
    maxSizeBytes: config.maxSizeMB * 1024 * 1024,
  });

  try {
    const migrated = await migrateLegacyV3(historyRoot, history);
    if (migrated > 0)
      console.warn(`[dsh-provider-usage] 已迁移 ${migrated} 条旧 v3 历史采样到按天分片 JSONL`);
  } catch {
    /* 迁移失败不阻断启动 */
  }

  // 内置拒收即抛（fail-fast：裸调 register 会吞掉 false，缺失内置静默为“无候选”）。
  registerBuiltinAdapters(registry, [
    openCodeGoAdapter,
    deepSeekOfficialAdapter,
    zaiCodingCnAdapter,
  ]);

  // 清单只提供文件路径和历史元数据，实际 providers 以 .mjs 内容和契约校验为准。
  const userRecords = await readUserAdapters(historyRoot);
  await registerUserAdapters(registry, config, userRecords);

  const statsService = new StatsService({
    ctx,
    config,
    historyRoot,
    registry,
    history,
    sanitizeDiagnostic,
    recordAdapterStateDiagnostic,
  });

  const hotReloaders: HotReloadableAdapter[] = [];
  const ensureHotReload = makeHotReloadManager(config, registry, statsService, hotReloaders);

  await restoreSavedEnabledState(historyRoot, registry, recordAdapterStateDiagnostic);

  await startAutoReload(config, userRecords, ensureHotReload);

  const trend = await TrendTracker.start({
    // B1 有状态注入：采集器工厂由组合根装配（aggregate 不直引 collect 值边）
    makeCollector: (opts) => new TrendCollector(opts),
    root: join(historyRoot, "trend"),
    retentionDays: config.trendRetentionDays,
    // aggregate 层错误面接线——压实失败/刷盘失败/归属异常等
    // 趋势层运行时错误全部汇聚到 TrendTracker 的 warn 诊断出口，此处同时上报。
    warn: (msg) => {
      const safe = sanitizeDiagnostic(msg);
      layerErrors.record("aggregate", safe);
      console.warn(`[dsh-provider-usage] trend: ${safe}`);
    },
    // 目录归属主源 = 官方 store 的会话创建元数据（SessionHeader.cwd）。
    // SessionId 为官方品牌类型（string & BRAND），裸 string 经 get 参数位断言桥接
    // （官方品牌桥接须 import type @deepseek-ai/dsh-brand——catalog 已锁 0.1.2-rc.1，
    // 但本包 package.json 未声明该 peer，pnpm 严格隔离下类型不可达；引入须先过
    // 「新增依赖」红线评审，故此处维持参数位断言）；store 无该 session / cwd 缺失 /
    // 抛错 → undefined，collector 侧归未识别桶（不静默丢弃）。
    resolveCwd: (session) => {
      try {
        return ctx.sessions.get(session as Parameters<typeof ctx.sessions.get>[0])?.header.cwd;
      } catch {
        return undefined;
      }
    },
  });
  const trendDisposers: Array<() => void> = [];
  trendDisposers.push(
    ctx.on("session/event", (session, event) => trend.handleEvent(session, event)),
  );
  trendDisposers.push(ctx.on("session/flush", () => trend.flushNow()));
  trendDisposers.push(ctx.on("session/disposed", (session) => trend.handleDisposed(session)));

  // reportCfg 双源收口为 ReportConfigService（内存权威 + 串行写链，
  // 并发 POST 不交错 lost-update）；执行器移入工厂（executor.ts），装配只留接线。
  const reportCfgService = new ReportConfigService({
    root: historyRoot,
    initial: await readReportConfig(historyRoot),
    onUpdate: (cfg) => reportScheduler.updateConfig(cfg),
  });
  const retryLedger = createRetryLedger(historyRoot);
  const reportState = createReportStateCoordinator({
    root: historyRoot,
    ledger: retryLedger,
  });
  const readReportState = reportState.readLastRun.bind(reportState);
  const advanceReportState = reportState.updateLastRun.bind(reportState);

  const resolveReportRoute = (input: Parameters<typeof resolveGenerateRoute>[0]) =>
    resolveGenerateRoute(input);

  // 任务队列 = 定时 tick 与手动「立即生成」的单一执行入口。
  // 执行器职责（幂等下沉/生成/lastRun 推进/失败不推进/脱敏）在工厂契约内固化，
  // 队列只负责串行单飞与去重（tasks.ts）。
  const reportWarn = (message: string): void => {
    const safe = sanitizeDiagnostic(message);
    layerErrors.record("execute", safe);
    console.warn(`[dsh-provider-usage] report: ${safe}`);
  };
  const reportQueue = new ReportTaskQueue({
    executor: makeDueReportExecutor({
      trend,
      ctx,
      getReportCfg: () => reportCfgService.get(),
      // B2 提示词注入：组合根在已持 reportCfg 处算好字符串传入，执行域不直引 config 值边
      getPromptTemplate: (period) => promptFor(reportCfgService.get(), period),
      historyRoot,
      sanitizeDiagnostic,
      // B1 推进注入：per-root 链唯一实现留 schedule 域，执行器不直引值边
      advanceLastRun: async (_root, patch) => advanceReportState(patch),
      retry: {
        ledger: reportState,
        resolveRoute: resolveReportRoute,
        commitSuccess: reportState,
        reconcileIndex: reportState.reconcileIndex,
        warn: reportWarn,
        now: Date.now,
      },
    }),
    prepareForce: async (input) => {
      await beginForceReport(ctx, input, reportCfgService, reportState, resolveReportRoute);
    },
    sanitizeErrors: true,
    // execute 层错误面接线——任务执行失败（含 executor 脱敏后错误）
    // 经队列 warn 出口汇聚于此。
    warn: (msg) => {
      const safe = sanitizeDiagnostic(msg);
      layerErrors.record("execute", safe);
      console.warn(`[dsh-provider-usage] report: ${safe}`);
    },
  });

  const reportScheduler = ReportScheduler.start({
    root: historyRoot,
    config: reportCfgService.get(),
    // C 波单向化 + B1 值边清零：index 纯解析经 ScheduleIndexParser 端口注入调度域
    //（store 不再直引 execute 门面；B1 起执行器推进经 advanceLastRun 注入，值边清零）。
    parseIndex: parseReportIndexLines,
    coordinator: reportState,
    listIndexed: async () =>
      (await readReportIndex(historyRoot))
        .filter((meta) => meta.ok)
        .map((meta) => ({
          period: meta.period,
          key: meta.key,
          ...(meta.cycleId === undefined ? {} : { cycleId: meta.cycleId }),
        })),
    // tick 只提交任务（非阻塞，队列去重吸收同窗口堆积），不再等待生成
    onDue: (due) => {
      reportQueue.submit(due);
      return Promise.resolve();
    },
    // schedule 层错误面接线——tick 异常/提交失败经调度器
    // warn 出口汇聚于此。
    warn: (msg) => {
      const safe = sanitizeDiagnostic(msg);
      layerErrors.record("schedule", safe);
      console.warn(`[dsh-provider-usage] report: ${safe}`);
    },
  });
  await reportScheduler.ready;

  function ensureReportKind(): void {
    const notifier = optionalNotifier(ctx);
    if (notifier !== null && typeof notifier.registerKind === "function") {
      try {
        notifier.registerKind({ id: "provider-usage:report", label: "用量报告" });
      } catch {
        /* 推送为可选功能 */
      }
    }
  }
  ensureReportKind();
  trendDisposers.push(
    ctx.on(
      "internal/service",
      (name) => {
        // Cordis 4.3 的 Reflect.notify 会经 normalizeServiceName 把服务名
        // 的 "." 规范化为 ":" 后再发 internal/service 事件；逻辑服务名仍为
        // wingsky.notifier（ctx.get / registerKind 不变）。
        if (name === "wingsky:notifier") ensureReportKind();
      },
      { global: true },
    ),
  );

  const uiConfig = await readUiConfig(historyRoot);
  const sseClients = new Set<ServerResponse>();
  const broadcastUiConfigChanged = (): void => {
    const payload = sseData({ type: "ui-config-changed" });
    for (const client of sseClients) {
      try {
        if (!client.destroyed && !client.writableEnded) client.write(payload);
      } catch {
        // 忽略写入故障
      }
    }
  };
  const remoteAdmission = liveConnectionAdmission(ctx);
  const remotePeerAdmission = liveConnectionPeerAdmission(ctx);

  const routes = [
    ...createStatsRoutes(
      { stats: ROUTES.stats, history: ROUTES.history },
      { statsService, remoteAdmission },
    ),
    ...createAdapterRoutes(
      {
        adapters: ROUTES.adapters,
        select: ROUTES.select,
        inspect: ROUTES.inspect,
        add: ROUTES.add,
      },
      {
        ctx,
        statsService,
        remoteAdmission,
        ensureHotReload,
        // B2 注册注入：路径准入与加载校验由组合根供给（已绑定 registry 实例，路由不直引值边）
        resolveAdapterFile: (input) => resolveAddAdapterFile(input),
        loadAdapterChecked: (file) => loadUserAdapterChecked(file, registry),
      },
    ),
    ...createUiRoutes(
      {
        health: ROUTES.health,
        trend: ROUTES.trend,
        uiConfig: ROUTES.uiConfig,
        events: ROUTES.events,
      },
      {
        statsService,
        trend,
        uiConfig,
        sseClients,
        broadcastUiConfigChanged,
        layerErrors,
        remoteAdmission,
        remotePeerAdmission,
      },
    ),
    ...createReportRoutes(
      {
        reportConfig: ROUTES.reportConfig,
        reportModels: ROUTES.reportModels,
        reports: ROUTES.reports,
        reportDetail: ROUTES.reportDetail,
        reportGenerate: ROUTES.reportGenerate,
        reportGenerateStatus: ROUTES.reportGenerateStatus,
      },
      {
        ctx,
        remoteAdmission,
        historyRoot,
        reportQueue,
        reportCfgService,
        retryState: reportState,
        // 目录候选清单收敛为注入查询面（makeListDirs 工厂，apply 零隐藏可变状态）
        listDirs: makeListDirs(trend),
        // B1 调度注入：纯函数不下沉 shared，读写共走 per-root 链（报告域不直引值边）
        presetLastRunForNewlyEnabled,
        previousClosedWindow,
        readLastRun: async () => readReportState(),
        updateLastRun: async (_root, patch) => advanceReportState(patch),
        // B2 配置注入：归一化/磁盘读由组合根供给，默认表随服务返回（报告域不直引 config 值边）
        normalizeReportConfig,
        readReportConfig,
        // B2 执行读面注入：只读查询闭包（报告域不直引 execute 值边）
        readReportIndex,
        reportHtmlFile,
        reportMetaFile,
      },
    ),
  ];

  const disposeRoutes = ctx.effect(() => {
    const routeDisposers = routes.map((r) => ctx.webServer.register(r));
    return () => {
      for (const dispose of routeDisposers) {
        try {
          dispose();
        } catch {
          /* 忽略 */
        }
      }
    };
  }, "dsh-provider-usage: routes");

  const warmupTimer = startWarmupTimer(config, registry, statsService);
  const pruneTimer = startPruneTimer(history, trend);

  installSettingsNamespace(ctx, "dsh-provider-usage", Config, rawConfig, {
    setSource: () => {},
    onChange: () => {},
  });

  registerLifecycleCleanup(
    ctx,
    disposeRoutes,
    warmupTimer,
    pruneTimer,
    hotReloaders,
    sseClients,
    statsService,
    trendDisposers,
    trend,
    reportScheduler,
  );
}
