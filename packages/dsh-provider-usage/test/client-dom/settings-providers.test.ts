// @vitest-environment happy-dom
/**
 * dsh-provider-usage — 设置页「适配器」区块（settings/providers.tsx）行为判据。
 *
 * 守的事实：
 * - 手风琴折叠/展开（点击头切换 body 与 aria-expanded）、徽标启用态与 muted 弱化；
 * - 候选行开关：启用态/标题/错误近期消息，勾选调 onSwitch、取消勾选调 onDisable；
 * - 无候选引导与全局引导复制（写剪贴板原文、2s 复位、失败不排定时器）；
 * - 文件加载错误在顶部展示（key 去 file: 前缀）、候选错误落对应行；
 * - 自定义 provider 独立分组与主列表计数互不串扰；
 * - 添加表单全流程：检测中/回显卡/确认添加中/成功收起清空/失败留表单回显；
 * - 取消与重开重置表单状态；空/空白路径禁用检测；busy 全局禁用行动作。
 *
 * 时间纪律：仅复制复位用例显式伪造 setTimeout/clearTimeout/Date（2s 文案复位），
 * 改用例只经 act 排空 microtask，无真实 sleep。
 * 离线纪律：onSwitch/onDisable/onInspect/onAdd 均为手写记录窄假件；剪贴板为可记录假件。
 */
import * as React from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bindPlainLocale,
  bindTestLocale,
  settleMicrotasks,
  stubClipboard,
} from "./settings-test-utils.ts";

(globalThis as Record<string, unknown>).__DSH_ROUTES__ = undefined;
const { ProviderListSection } = await import("../../src/client/settings/providers.tsx");

interface HostFixture {
  name: string;
  label: string;
  providers: string[];
  source: "builtin" | "user-file";
  file?: string | null;
}

interface ErrorFixture {
  key: string;
  at: number;
  kind: string;
  message: string;
}

interface AdaptersMetaFixture {
  host?: HostFixture[];
  enabled?: Record<string, string>;
  modelProviders?: string[];
  errors?: ErrorFixture[];
}

interface ProviderItemFixture {
  provider: string;
  hasCandidates: boolean;
  enabledId: string | null;
}

interface InspectResultFixture {
  ok: boolean;
  adapter?: { name: string; label: string; providers: string[]; version: number };
  detail?: string;
}

interface AddResultFixture {
  ok: boolean;
  detail?: string;
}

interface ListOptions {
  meta?: AdaptersMetaFixture | null;
  main?: ProviderItemFixture[];
  extra?: ProviderItemFixture[];
  busy?: boolean;
  onInspect?: (file: string) => Promise<InspectResultFixture>;
  onAdd?: (provider: string, form: { file: string }) => Promise<AddResultFixture>;
}

interface ListCalls {
  switches: Array<{ provider: string; adapterName: string }>;
  disables: string[];
  inspects: string[];
  adds: Array<{ provider: string; file: string }>;
}

const DEFAULT_META: AdaptersMetaFixture = {
  host: [{ name: "a-enabled", label: "A Enabled", providers: ["provA"], source: "builtin" }],
};

const DEFAULT_MAIN: ProviderItemFixture[] = [
  { provider: "provA", hasCandidates: true, enabledId: "a-enabled" },
];

const INSPECTED = {
  name: "a-next",
  label: "A Next",
  providers: ["provA", "provB"],
  version: 2,
};

const GUIDE_COMMAND =
  "请为提供商 provB 创建用量统计适配器（v2 契约）：以该提供商在模型配置中的 API 端点（baseUrl）为起点，自行确认用量接口与鉴权方式，自主设计适配器方案（name/展示名/接口路径），先给我审核方案（含 API 端点），确认后生成 .mjs 文件、告诉保存路径并引导我在「用量统计」设置页添加适配器。按用量统计适配器开发引导文档（https://github.com/wingsky-1/dsh-plugin-hub/blob/main/packages/dsh-provider-usage/docs/adapter-guide.md）执行引导流程。";

const GLOBAL_GUIDE_COMMAND =
  "请帮我接入一个提供商的用量统计：以你在模型配置中该提供商的 API 端点（baseUrl）为起点，自行确认用量接口与鉴权方式、自主设计适配器方案并先给我审核（含 API 端点），确认后生成 .mjs 文件、告诉保存路径并引导我在「用量统计」设置页完成登记。按用量统计适配器开发引导文档（https://github.com/wingsky-1/dsh-plugin-hub/blob/main/packages/dsh-provider-usage/docs/adapter-guide.md）执行引导流程。";

let restoreClipboard: (() => void) | undefined;

function renderList(options: ListOptions = {}): {
  view: ReturnType<typeof render>;
  calls: ListCalls;
  setBusy: (busy: boolean) => void;
} {
  const calls: ListCalls = { switches: [], disables: [], inspects: [], adds: [] };
  const inspect =
    options.onInspect ??
    (async (): Promise<InspectResultFixture> => ({
      ok: false,
      detail: "inspect-unset",
    }));
  const add =
    options.onAdd ??
    (async (): Promise<AddResultFixture> => ({
      ok: false,
      detail: "add-unset",
    }));
  const propsFor = (busy: boolean): React.ComponentProps<typeof ProviderListSection> => ({
    meta: options.meta ?? null,
    main: options.main ?? [],
    extra: options.extra ?? [],
    busy,
    onSwitch: (provider, adapterName) => {
      calls.switches.push({ provider, adapterName });
    },
    onDisable: (provider) => {
      calls.disables.push(provider);
    },
    onInspect: async (file) => {
      calls.inspects.push(file);
      return inspect(file);
    },
    onAdd: async (provider, form) => {
      calls.adds.push({ provider, file: form.file });
      return add(provider, form);
    },
  });
  const view = render(React.createElement(ProviderListSection, propsFor(options.busy ?? false)));
  return {
    view,
    calls,
    setBusy: (busy: boolean) => {
      view.rerender(React.createElement(ProviderListSection, propsFor(busy)));
    },
  };
}

function headButton(view: ReturnType<typeof render>, provider: string): HTMLButtonElement {
  return view.getByRole("button", { name: new RegExp(provider) }) as HTMLButtonElement;
}

function openAddForm(
  options: ListOptions = {},
  file = "  /tmp/a-new.mjs  ",
): {
  view: ReturnType<typeof render>;
  calls: ListCalls;
  input: HTMLInputElement;
  setBusy: (busy: boolean) => void;
} {
  const result = renderList({
    meta: DEFAULT_META,
    main: DEFAULT_MAIN,
    ...options,
  });
  fireEvent.click(headButton(result.view, "provA"));
  fireEvent.click(result.view.getByRole("button", { name: "addAdapter" }));
  const input = result.view.getByPlaceholderText(
    "~/.dsh/.../xxx.mjs 或绝对路径",
  ) as HTMLInputElement;
  fireEvent.change(input, { target: { value: file } });
  return { ...result, input };
}

beforeEach(() => {
  bindTestLocale();
});

afterEach(() => {
  vi.useRealTimers();
  restoreClipboard?.();
  restoreClipboard = undefined;
  cleanup();
  bindPlainLocale();
});

describe("ProviderListSection：列表与手风琴", () => {
  it("折叠态只出头与徽标；展开显示候选开关/元信息，再点收起", () => {
    const { view, calls } = renderList({
      meta: {
        host: [
          { name: "a-enabled", label: "A Enabled", providers: ["provA"], source: "builtin" },
          {
            name: "a-alt",
            label: "A Alt",
            providers: ["provA"],
            source: "user-file",
            file: "/p/a-alt.mjs",
          },
        ],
      },
      main: [{ provider: "provA", hasCandidates: true, enabledId: "a-enabled" }],
    });

    expect(view.getByText("provTitle")).toBeTruthy();
    expect(view.getByText("provSub")).toBeTruthy();
    expect(view.getByText("provListHint[n=1]")).toBeTruthy();
    expect(view.queryByText("customProvTitle")).toBeNull();

    const badge = view.getByText("badgeEnabled[name=a-enabled]");
    expect(badge.getAttribute("data-dsu-muted")).toBeNull();
    const head = headButton(view, "provA");
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("A Enabled")).toBeNull();
    expect(view.queryByRole("checkbox")).toBeNull();

    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByText("A Enabled")).toBeTruthy();
    expect(view.getByText("a-enabled · adapterBuiltin")).toBeTruthy();
    expect(view.getByText("A Alt")).toBeTruthy();
    expect(view.getByText("a-alt · adapterCustom · /p/a-alt.mjs")).toBeTruthy();
    expect(view.getByTitle("switchOffTitle")).toBeTruthy();
    expect(view.getByTitle("switchOnTitle")).toBeTruthy();

    const boxes = view.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);

    fireEvent.click(boxes[1]!);
    expect(calls.switches).toEqual([{ provider: "provA", adapterName: "a-alt" }]);
    expect(calls.disables).toEqual([]);

    fireEvent.click(boxes[0]!);
    expect(calls.disables).toEqual(["provA"]);
    expect(calls.switches).toHaveLength(1);

    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(view.queryByText("A Enabled")).toBeNull();
    expect(view.queryByRole("checkbox")).toBeNull();
  });

  it("文件加载错误在顶部逐条展示（key 去 file: 前缀），候选错误落对应行", () => {
    const { view } = renderList({
      meta: {
        ...DEFAULT_META,
        errors: [
          { key: "file:broken.mjs", at: 1, kind: "load", message: "syntax bad" },
          { key: "file:second.mjs", at: 2, kind: "load", message: "bad export" },
          { key: "a-enabled", at: 3, kind: "exec", message: "timeout" },
        ],
      },
      main: DEFAULT_MAIN,
    });

    expect(view.getByText("fileLoadFail[f=broken.mjs,msg=syntax bad]")).toBeTruthy();
    expect(view.getByText("fileLoadFail[f=second.mjs,msg=bad export]")).toBeTruthy();
    expect(view.queryByText("lastError[msg=timeout]")).toBeNull();

    fireEvent.click(headButton(view, "provA"));
    expect(view.getByText("lastError[msg=timeout]")).toBeTruthy();
    expect(view.getAllByText(/^fileLoadFail/)).toHaveLength(2);
  });

  it("额外 provider 收进独立分组，主列表数量口径不把额外分组计入", () => {
    const { view } = renderList({
      meta: {
        host: [{ name: "a-enabled", label: "A Enabled", providers: ["provA"], source: "builtin" }],
      },
      main: [{ provider: "provA", hasCandidates: true, enabledId: null }],
      extra: [{ provider: "provCustom", hasCandidates: false, enabledId: null }],
    });

    expect(view.getByText("provListHint[n=1]")).toBeTruthy();
    expect(view.getByText("customProvTitle")).toBeTruthy();
    expect(view.getByText("customProvHint")).toBeTruthy();
    const badges = view.getAllByText("badgeOff");
    expect(badges).toHaveLength(2);
    expect(badges.every((badge) => badge.getAttribute("data-dsu-muted") === "true")).toBe(true);

    fireEvent.click(headButton(view, "provCustom"));
    expect(view.getByText("noCandidates")).toBeTruthy();
    fireEvent.click(headButton(view, "provA"));
    expect(view.getByText("A Enabled")).toBeTruthy();
  });

  it("busy 时禁用开关/引导/添加与表单动作，解除后恢复可操作", () => {
    const { view, setBusy } = renderList({
      meta: DEFAULT_META,
      main: DEFAULT_MAIN,
    });
    fireEvent.click(headButton(view, "provA"));
    fireEvent.click(view.getByRole("button", { name: "addAdapter" }));
    expect(view.getByText("filePath")).toBeTruthy();
    const boxes = view.getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.every((box) => !box.disabled)).toBe(true);
    expect((view.getByRole("button", { name: "cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    setBusy(true);
    expect(boxes.every((box) => box.disabled)).toBe(true);
    expect((view.getByRole("button", { name: "collapse" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((view.getByRole("button", { name: "cancel" }) as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByRole("button", { name: "copyGuide" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((view.getByRole("button", { name: "detectFile" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    setBusy(false);
    expect(boxes.every((box) => !box.disabled)).toBe(true);
    expect((view.getByRole("button", { name: "cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});

describe("ProviderListSection：引导指令复制", () => {
  it("无候选 provider 展开后复制专属引导原文，2s 后文案复位", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const written: string[] = [];
    restoreClipboard = stubClipboard(async (text) => {
      written.push(text);
    });
    const { view } = renderList({
      main: [{ provider: "provB", hasCandidates: false, enabledId: null }],
    });
    fireEvent.click(headButton(view, "provB"));
    expect(view.getByText("noCandidates")).toBeTruthy();

    const copyButtons = view.getAllByRole("button", { name: "copyGuide" });
    expect(copyButtons).toHaveLength(2);
    fireEvent.click(copyButtons[1]!);
    await settleMicrotasks();

    expect(written).toEqual([GUIDE_COMMAND]);
    expect(view.getAllByRole("button", { name: "copied" })).toHaveLength(1);
    expect(view.getAllByRole("button", { name: "copyGuide" })).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(view.queryByRole("button", { name: "copied" })).toBeNull();
    expect(view.getAllByRole("button", { name: "copyGuide" })).toHaveLength(2);
  });

  it("主列表为空时两处全局复制都写全局引导原文并共享「已复制」态、2s 复位", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const written: string[] = [];
    restoreClipboard = stubClipboard(async (text) => {
      written.push(text);
    });
    const { view } = renderList();
    expect(view.getByText("noProvHint")).toBeTruthy();
    const initial = view.getAllByRole("button", { name: "copyGuide" });
    expect(initial).toHaveLength(2);

    fireEvent.click(initial[0]!);
    await settleMicrotasks();
    expect(written).toEqual([GLOBAL_GUIDE_COMMAND]);
    expect(view.getAllByRole("button", { name: "copied" })).toHaveLength(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(view.queryByRole("button", { name: "copied" })).toBeNull();
    const again = view.getAllByRole("button", { name: "copyGuide" });
    expect(again).toHaveLength(2);

    fireEvent.click(again[1]!);
    await settleMicrotasks();
    expect(written).toEqual([GLOBAL_GUIDE_COMMAND, GLOBAL_GUIDE_COMMAND]);
    expect(view.getAllByRole("button", { name: "copied" })).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
  });

  it("复制失败不进入「已复制」且不排复位定时器", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    restoreClipboard = stubClipboard(() => Promise.reject(new Error("denied")));
    const { view } = renderList();
    fireEvent.click(view.getAllByRole("button", { name: "copyGuide" })[0]!);
    await settleMicrotasks();

    expect(view.getAllByRole("button", { name: "copyGuide" })).toHaveLength(2);
    expect(view.queryByRole("button", { name: "copied" })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("ProviderListSection：添加适配器表单", () => {
  it("检测成功回显适配器身份，确认添加成功收起表单并清空输入", async () => {
    let resolveInspect: (reply: InspectResultFixture) => void = () => {};
    const inspectPromise = new Promise<InspectResultFixture>((resolve) => {
      resolveInspect = resolve;
    });
    let resolveAdd: (reply: AddResultFixture) => void = () => {};
    const addPromise = new Promise<AddResultFixture>((resolve) => {
      resolveAdd = resolve;
    });
    const { view, calls, input } = openAddForm({
      onInspect: () => inspectPromise,
      onAdd: () => addPromise,
    });

    expect(input.value).toBe("  /tmp/a-new.mjs  ");
    expect(view.getByText("filePath")).toBeTruthy();
    expect(view.getByText("filePathOnly")).toBeTruthy();
    expect(view.getByText("pathKeyHint")).toBeTruthy();
    expect(view.getByRole("button", { name: "detectFile" }).hasAttribute("disabled")).toBe(false);
    const confirmBefore = view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement;
    expect(confirmBefore.disabled).toBe(true);
    expect(confirmBefore.getAttribute("title")).toBe("detectFirst");

    fireEvent.click(view.getByRole("button", { name: "detectFile" }));
    expect(calls.inspects).toEqual(["/tmp/a-new.mjs"]);
    const detecting = view.getByRole("button", { name: "detecting" }) as HTMLButtonElement;
    expect(detecting.disabled).toBe(true);

    await act(async () => {
      resolveInspect({ ok: true, adapter: INSPECTED });
    });
    await settleMicrotasks();

    expect(view.getByText("inspectKName")).toBeTruthy();
    expect(view.getByText("a-next")).toBeTruthy();
    expect(view.getByText("A Next")).toBeTruthy();
    expect(view.getByText("provA、provB")).toBeTruthy();
    expect(view.getByText("version 2 ✓")).toBeTruthy();
    const confirm = view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    expect(confirm.getAttribute("title")).toBeNull();

    fireEvent.click(confirm);
    expect(calls.adds).toEqual([{ provider: "provA", file: "/tmp/a-new.mjs" }]);
    const adding = view.getByRole("button", { name: "adding" }) as HTMLButtonElement;
    expect(adding.disabled).toBe(true);
    expect((view.getByRole("button", { name: "cancel" }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      resolveAdd({ ok: true });
    });
    await settleMicrotasks();

    expect(view.queryByText("filePath")).toBeNull();
    expect(view.getByRole("button", { name: "addAdapter" })).toBeTruthy();
    expect(view.queryByText("a-next")).toBeNull();
    expect(calls.adds).toHaveLength(1);
  });

  it("检测成功但 adapter.providers 为空时归属提供商回落到所属 provider 名", async () => {
    const { view } = openAddForm({
      onInspect: async () => ({
        ok: true,
        adapter: { name: "a-solo", label: "A Solo", providers: [], version: 3 },
      }),
    });
    fireEvent.click(view.getByRole("button", { name: "detectFile" }));
    await settleMicrotasks();
    expect(view.getByText("a-solo")).toBeTruthy();
    expect(view.getByText("version 3 ✓")).toBeTruthy();
    expect(view.getByText("inspectKProviders").nextElementSibling?.textContent).toBe("provA");
  });

  it.each([
    ["回显 detail", { ok: false, detail: "bad contract" }, "bad contract"],
    ["缺 detail 回落 inspectFail", { ok: false }, "inspectFail"],
  ] as Array<[string, InspectResultFixture, string]>)(
    "检测失败：%s，不出回显卡且确认保持禁用",
    async (_label, reply, message) => {
      const { view } = openAddForm({ onInspect: async () => reply });
      fireEvent.click(view.getByRole("button", { name: "detectFile" }));
      await settleMicrotasks();

      expect(view.getByText(message)).toBeTruthy();
      expect(view.queryByText("inspectKName")).toBeNull();
      expect((view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
      expect((view.getByRole("button", { name: "detectFile" }) as HTMLButtonElement).disabled).toBe(
        false,
      );
    },
  );

  it("添加失败逐档回显（detail / 回落 addFail），保留表单与输入并允许重试", async () => {
    const results: AddResultFixture[] = [{ ok: false, detail: "dup name" }, { ok: false }];
    const { view, calls, input } = openAddForm({
      onInspect: async () => ({ ok: true, adapter: INSPECTED }),
      onAdd: async () => results.shift() ?? { ok: true },
    });
    fireEvent.click(view.getByRole("button", { name: "detectFile" }));
    await settleMicrotasks();

    fireEvent.click(view.getByRole("button", { name: "confirmAdd" }));
    await settleMicrotasks();
    expect(view.getByText("dup name")).toBeTruthy();
    expect(input.value).toBe("  /tmp/a-new.mjs  ");
    expect(view.getByText("filePath")).toBeTruthy();
    expect((view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(calls.adds).toEqual([{ provider: "provA", file: "/tmp/a-new.mjs" }]);

    fireEvent.click(view.getByRole("button", { name: "confirmAdd" }));
    await settleMicrotasks();
    expect(view.getByText("addFail")).toBeTruthy();
    expect(view.queryByText("dup name")).toBeNull();
    expect(calls.adds).toHaveLength(2);
    expect(input.value).toBe("  /tmp/a-new.mjs  ");
  });

  it("取消/重开重置输入与回显卡；空或纯空白路径禁用检测", () => {
    const { view } = openAddForm({
      onInspect: async () => ({ ok: true, adapter: INSPECTED }),
    });
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    expect(view.queryByText("filePath")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "addAdapter" }));
    const reopened = view.getByPlaceholderText("~/.dsh/.../xxx.mjs 或绝对路径") as HTMLInputElement;
    expect(reopened.value).toBe("");
    expect((view.getByRole("button", { name: "detectFile" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((view.getByRole("button", { name: "confirmAdd" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.change(reopened, { target: { value: "   " } });
    expect((view.getByRole("button", { name: "detectFile" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(reopened, { target: { value: " /tmp/a.mjs " } });
    expect((view.getByRole("button", { name: "detectFile" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });
});
