/**
 * dsh-provider-usage — ui 路由装配形状与创建面（server/ui-routes 域，
 * #768 D12 由 domain2/routes/ui.ts 迁入，零行为变更）。
 *
 * 本文件是域内跨块值文件（四特征块 health/trend/ui-config/events 共享的装配形状，
 * 与 server/aggregate/index.ts 的 TrendTracker 组合根同形）：UiRoutesContext
 * 深封装（「路由 context 类」，与 server/pipeline 的 StatsServiceCtor 同形，
 * #768 D13 表述对齐）+ createUiRoutes 路由装配器。目录外（apply 装配）
 * 只经构造入口装配依赖并交给 createUiRoutes；字段保持只读、无行为逻辑；
 * 特征块经 `import type` 取用本形状
 * （类型边，运行时无环：本文件按值引用四块，四块只按类型引用本文件）。
 */
import type { ServerResponse } from "node:http";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import type { UiPlacementConfig } from "../../shared/interface.ts";
import type { LayerErrorSurface } from "../shared/interface.ts";
import type { StatsService } from "../pipeline/interface.ts";
import type { TrendTracker } from "../aggregate/interface.ts";
import type {
  RemoteAdmissionSource,
  RemotePeerAdmissionSource,
} from "../../../../../shared/host-utils.js";
import { handleHealth } from "./health.ts";
import { handleTrend } from "./trend.ts";
import { handleUiConfig } from "./ui-config.ts";
import { handleEvents } from "./events.ts";

/**
 * 官方 connection admission 类型面统一复用 shared/host-utils 的 0.3 口径
 * （短请求与长连接拒绝面均含 401 / 403 / 503；长连接成功面带 PeerScope）。
 * 这里保留同名出口供本域类型面与测试引用，不再自建 401|403 镜像。
 */
export type {
  RemoteAdmission,
  RemoteAdmissionRejection,
  RemoteAdmissionSource,
  RemotePeerAdmission,
  RemotePeerAdmissionResult,
  RemotePeerAdmissionSource,
  RemotePeerScope,
} from "../../../../../shared/host-utils.js";

/** UiRoutesContext 依赖装配形状（路由 context 类的构造入口）。 */
export interface UiRoutesContextOptions {
  statsService: StatsService;
  trend: TrendTracker;
  uiConfig: UiPlacementConfig;
  sseClients: Set<ServerResponse>;
  broadcastUiConfigChanged: () => void;
  /** 域2每层错误面：health 响应 per-layer 段数据源。 */
  layerErrors: LayerErrorSurface;
  /** 非回环请求实时查询官方 connection admission；缺席时 shared guard fail-closed。 */
  remoteAdmission?: RemoteAdmissionSource;
  /** SSE 长连接专用：保留官方 PeerScope 并把关闭登记到 Peer 生命周期。 */
  remotePeerAdmission?: RemotePeerAdmissionSource;
}

/**
 * 路由 context 类（深封装）：把路由依赖收敛为类实例，目录外只经构造
 * 入口装配后交给 createUiRoutes；字段保持只读、无行为逻辑（只做面）。
 */
export class UiRoutesContext {
  readonly statsService: StatsService;
  readonly trend: TrendTracker;
  readonly uiConfig: UiPlacementConfig;
  readonly sseClients: Set<ServerResponse>;
  readonly broadcastUiConfigChanged: () => void;
  readonly layerErrors: LayerErrorSurface;
  readonly remoteAdmission?: RemoteAdmissionSource;
  readonly remotePeerAdmission?: RemotePeerAdmissionSource;

  constructor(opts: UiRoutesContextOptions) {
    this.statsService = opts.statsService;
    this.trend = opts.trend;
    this.uiConfig = opts.uiConfig;
    this.sseClients = opts.sseClients;
    this.broadcastUiConfigChanged = opts.broadcastUiConfigChanged;
    this.layerErrors = opts.layerErrors;
    this.remoteAdmission = opts.remoteAdmission;
    this.remotePeerAdmission = opts.remotePeerAdmission;
  }
}

export function createUiRoutes(
  routes: { health: string; trend: string; uiConfig: string; events: string },
  context: UiRoutesContext,
): WebRoute[] {
  return [
    {
      kind: "exact",
      path: routes.health,
      auth: "anonymous",
      handler: (req, res) => handleHealth(req, res, context),
    },
    {
      kind: "exact",
      path: routes.trend,
      auth: "anonymous",
      handler: (req, res) => handleTrend(req, res, context),
    },
    {
      kind: "exact",
      path: routes.uiConfig,
      auth: "anonymous",
      handler: (req, res) => handleUiConfig(req, res, context),
    },
    {
      kind: "exact",
      path: routes.events,
      auth: "anonymous",
      handler: (req, res) => handleEvents(req, res, context),
    },
  ];
}
