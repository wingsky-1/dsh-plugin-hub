/**
 * dsh-provider-usage — client-unit：settings 页提供商列表拆分与徽标文案（#1248）。
 *
 * 被测对象为 src/shared/client-logic.ts 真实源码（经 shared/interface.ts 门面消费）；
 * 全部纯函数，无 DOM / 模块状态 / 时钟 / 落盘，i18n 用记录调用的手写假件。
 */
import { describe, expect, it } from "vitest";
import { providerBadgeText, splitProviderList } from "../../src/shared/interface.ts";
import type { ProviderListInput } from "../../src/shared/interface.ts";

describe("splitProviderList：主列表与额外分组", () => {
  it("主列表严格跟随 modelProviders 顺序（不重排）", () => {
    const result = splitProviderList({
      modelProviders: ["beta", "alpha"],
      candidatesByProvider: {
        alpha: [{ name: "a", label: "A", source: "builtin" }],
        beta: [{ name: "b", label: "B", source: "builtin" }],
      },
    });
    expect(result.main.map((item) => item.provider)).toEqual(["beta", "alpha"]);
  });

  it("主列表取候选是否存在与启用 adapterName", () => {
    const result = splitProviderList({
      modelProviders: ["has", "empty", "missing"],
      candidatesByProvider: {
        has: [{ name: "h", label: "H", source: "builtin" }],
        empty: [],
      },
      enabled: { has: "adapter-h", empty: "" },
    });
    expect(result.main).toEqual([
      { provider: "has", hasCandidates: true, enabledId: "adapter-h" },
      { provider: "empty", hasCandidates: false, enabledId: "" },
      { provider: "missing", hasCandidates: false, enabledId: null },
    ]);
  });

  it("模型配置页无提供商且只有候选时 main 为空、extra 按 provider 名排序", () => {
    const result = splitProviderList({
      candidatesByProvider: {
        zeta: [{ name: "z", label: "Z", source: "user" }],
        alpha: [{ name: "a", label: "A", source: "builtin" }],
        mu: [],
      },
    });
    expect(result.main).toEqual([]);
    expect(result.extra).toEqual([
      { provider: "alpha", hasCandidates: true, enabledId: null },
      { provider: "mu", hasCandidates: false, enabledId: null },
      { provider: "zeta", hasCandidates: true, enabledId: null },
    ]);
  });

  it("modelProviders 显式空数组与缺省行为一致", () => {
    const input: ProviderListInput = {
      modelProviders: [],
      candidatesByProvider: { custom: [{ name: "c", label: "C", source: "user" }] },
    };
    expect(splitProviderList(input)).toEqual({
      main: [],
      extra: [{ provider: "custom", hasCandidates: true, enabledId: null }],
    });
  });

  it("候选与启用态指向同一非主列表 provider 时 extra 去重", () => {
    const result = splitProviderList({
      modelProviders: ["main"],
      candidatesByProvider: {
        main: [{ name: "m", label: "M", source: "builtin" }],
        custom: [{ name: "c", label: "C", source: "user" }],
      },
      enabled: { main: "adapter-main", custom: "adapter-custom" },
    });
    expect(result.extra).toEqual([
      { provider: "custom", hasCandidates: true, enabledId: "adapter-custom" },
    ]);
  });

  it("只在启用映射出现的 provider 进入 extra 且无候选", () => {
    const result = splitProviderList({
      modelProviders: ["main"],
      candidatesByProvider: { main: [] },
      enabled: { main: "adapter-main", orphan: "adapter-orphan" },
    });
    expect(result.extra).toEqual([
      { provider: "orphan", hasCandidates: false, enabledId: "adapter-orphan" },
    ]);
  });

  it("主列表内的 provider 不因候选/启用键进入 extra", () => {
    const result = splitProviderList({
      modelProviders: ["opencode-go"],
      candidatesByProvider: { "opencode-go": [] },
      enabled: { "opencode-go": "adapter-oc" },
    });
    expect(result).toEqual({
      main: [{ provider: "opencode-go", hasCandidates: false, enabledId: "adapter-oc" }],
      extra: [],
    });
  });

  it("extra 合并候选与启用两侧并排序去重", () => {
    const result = splitProviderList({
      modelProviders: [],
      candidatesByProvider: {
        zeta: [],
        alpha: [],
      },
      enabled: { mu: "adapter-mu", alpha: "adapter-alpha" },
    });
    expect(result.extra.map((item) => item.provider)).toEqual(["alpha", "mu", "zeta"]);
  });

  it("空输入 candidatesByProvider={} → 两组皆空", () => {
    expect(splitProviderList({ candidatesByProvider: {} })).toEqual({ main: [], extra: [] });
  });

  it("异常旧响应隐藏保留名，合法名也不从原型继承候选或启用状态", () => {
    const legacy = [{ name: "legacy", label: "Legacy", source: "user-file" }];
    const result = splitProviderList({
      modelProviders: ["constructor", "safe", "inherited"],
      candidatesByProvider: Object.setPrototypeOf({ constructor: legacy }, { inherited: legacy }),
      enabled: Object.setPrototypeOf({ safe: "safe-adapter" }, { inherited: "legacy" }),
    });
    expect(result.main).toEqual([
      { provider: "safe", hasCandidates: false, enabledId: "safe-adapter" },
      { provider: "inherited", hasCandidates: false, enabledId: null },
    ]);
    expect(result.extra).toEqual([]);
  });
});

describe("providerBadgeText：折叠态徽标文案", () => {
  it("未传 t 且已启用 → 中文已启用文案", () => {
    expect(providerBadgeText({ enabledId: "adapter-x" })).toBe("已启用: adapter-x");
  });

  it("未传 t 且未启用（null） → 中文未启用文案", () => {
    expect(providerBadgeText({ enabledId: null })).toBe("未启用适配器");
  });

  it("未传 t 且 enabledId 为空串仍按已启用分支渲染", () => {
    expect(providerBadgeText({ enabledId: "" })).toBe("已启用: ");
  });

  it("显式 undefined t 与缺省一致", () => {
    expect(providerBadgeText({ enabledId: "adapter-x" }, undefined)).toBe("已启用: adapter-x");
  });

  it("传 t 且已启用时调用 badgeEnabled 并带 name 参数", () => {
    const calls: Array<{ key: string; params: Record<string, unknown> | undefined }> = [];
    const t = (key: string, params?: Record<string, unknown>): string => {
      calls.push({ key, params });
      return `translated:${key}`;
    };
    const text = providerBadgeText({ enabledId: "adapter-x" }, t);
    expect(calls).toEqual([{ key: "badgeEnabled", params: { name: "adapter-x" } }]);
    expect(text).toBe("translated:badgeEnabled");
  });

  it("传 t 且未启用时调用 badgeOff 不带参数", () => {
    const calls: Array<{ key: string; params: Record<string, unknown> | undefined }> = [];
    const t = (key: string, params?: Record<string, unknown>): string => {
      calls.push({ key, params });
      return `translated:${key}`;
    };
    const text = providerBadgeText({ enabledId: null }, t);
    expect(calls).toEqual([{ key: "badgeOff", params: undefined }]);
    expect(text).toBe("translated:badgeOff");
  });
});
