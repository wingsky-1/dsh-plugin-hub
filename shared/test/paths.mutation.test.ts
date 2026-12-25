import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { pluginHome } from "../paths.ts";

describe("shared/paths：pluginHome 拼装", () => {
  it("等同 join(base, ...segments)，默认形态逐字节不变", () => {
    expect(pluginHome("/tmp/dsh-home", "mcp-manager")).toBe(join("/tmp/dsh-home", "mcp-manager"));
    expect(pluginHome("/tmp/dsh-home", "notifier", "config.json")).toBe(
      join("/tmp/dsh-home", "notifier", "config.json"),
    );
  });

  it("无子段时返回 base 本身（join 的零段语义）", () => {
    expect(pluginHome("/tmp/dsh-home")).toBe(join("/tmp/dsh-home"));
    expect(pluginHome("relative-base")).toBe(join("relative-base"));
  });
});
