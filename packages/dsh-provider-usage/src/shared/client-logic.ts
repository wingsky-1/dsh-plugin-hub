/**
 * dsh-provider-usage — 客户端行为纯函数（设置页提供商列表拆分，v2 精简版）。
 *
 * 定位：不持有 DOM/模块状态；输入全部经参数注入，
 * smoke 经 lib/index.js 做行为级断言，client bundle 由 esbuild 内联同一实现。
 */

import { isReservedProvider } from "./provider.ts";

// ------------------------------------------------------------------ 设置页·提供商列表

/** 提供商列表拆分的输入（全部来自 adapters.json 响应）。 */
export interface ProviderListInput {
  /** provider → 已注册候选列表（adapters.json host[] 按 providers 分组）。 */
  candidatesByProvider: Record<string, Array<{ name: string; label: string; source: string }>>;
  /** 运行时启用映射（provider → adapterName）。 */
  enabled?: Record<string, string>;
  /** 模型配置页提供商路由（adapters.json modelProviders，主列表权威清单）。 */
  modelProviders?: string[];
}

/** 提供商列表项（设置页手风琴一行的数据面）。 */
export interface ProviderListItem {
  provider: string;
  /** 是否有已注册候选（false = 无候选，展示引导文案）。 */
  hasCandidates: boolean;
  /** 当前启用 adapterName（null = 未启用/已清空）。 */
  enabledId: string | null;
}

function toListItem(input: ProviderListInput, provider: string): ProviderListItem {
  const { candidatesByProvider: candidates, enabled } = input;
  return {
    provider,
    hasCandidates: Object.hasOwn(candidates, provider) && (candidates[provider]?.length ?? 0) > 0,
    enabledId: enabled && Object.hasOwn(enabled, provider) ? (enabled[provider] ?? null) : null,
  };
}

/**
 * 设置页提供商列表拆分：
 * - main：与模型配置页提供商列表精确一致（= modelProviders，数量与集合对齐、
 *   顺序随宿主；无候选的保留展示并给引导文案）；
 * - extra：候选或启用态指向不在 modelProviders 的 provider（用户适配器自定义
 *   路由），收进尾部独立分组避免静默消失，不计入主列表数量。
 */
export function splitProviderList(input: ProviderListInput): {
  main: ProviderListItem[];
  extra: ProviderListItem[];
} {
  const models = (input.modelProviders ?? []).filter((p) => !isReservedProvider(p));
  const modelSet = new Set(models);
  const main = models.map((p) => toListItem(input, p));
  const extraKeys = new Set([
    ...Object.keys(input.candidatesByProvider),
    ...Object.keys(input.enabled ?? {}),
  ]);
  const extra = [...extraKeys]
    .filter((p) => !modelSet.has(p) && !isReservedProvider(p))
    .sort((a, b) => a.localeCompare(b))
    .map((p) => toListItem(input, p));
  return { main, extra };
}

/** 折叠态徽标文案（适配器级语义：显示「已启用: <adapter-name>」或「未启用适配器」）。
 *  i18n：传 t 时走字典（badgeEnabled/badgeOff）；缺省保持中文原文
 *  （共享模块零 client 依赖，宿主 bundle 不引入字典；兼容既有调用方与测试）。 */
export function providerBadgeText(
  item: Pick<ProviderListItem, "enabledId">,
  t?: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (t !== undefined) {
    return item.enabledId !== null ? t("badgeEnabled", { name: item.enabledId }) : t("badgeOff");
  }
  return item.enabledId !== null ? `已启用: ${item.enabledId}` : "未启用适配器";
}
