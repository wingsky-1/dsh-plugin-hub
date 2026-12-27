/**
 * dsh-mcp-manager — nested MCP 转发的 ToolStep 准入形态回归：
 * 0.4 PTC 模式下外层 ws_mcp_call 是 run_code 内的程序绑定（不在根 toolStep.declarations 里），
 * 非 PTC 模式下 ws_mcp_call 是根声明工具；两种外层都必须在真实存活时放行精确 nested 目标，
 * 并在 token 失效、agent 作用域不符或根声明撤回时 fail closed。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ToolDefinition,
  ToolExecutionResult,
  ToolRunContext,
  ToolStep,
} from "@deepseek-ai/dsh-tools";
import {
  createForwardingFixture,
  createMiddlewareShapeSupport,
  installMiddlewareShapeComposition,
  releaseMiddlewareShapeComposition,
} from "./middleware-shape-support.ts";

const { fullServerName } = await import("../../src/server/workspace/interface.ts");

const middlewareShape = createMiddlewareShapeSupport();
const ROOT = middlewareShape.root;
const forwardingFixture = createForwardingFixture(middlewareShape);

beforeEach(installMiddlewareShapeComposition);
afterEach(releaseMiddlewareShapeComposition);
afterEach(async () => {
  await middlewareShape.cleanup();
});

function makePtcStep(
  agent: NonNullable<ToolRunContext["agent"]>,
  runCodeDefinition: ToolDefinition,
): ToolStep {
  const declarations = [runCodeDefinition];
  return {
    agent,
    declarations,
    declares(definition: unknown) {
      return declarations.includes(definition as ToolDefinition);
    },
  } as unknown as ToolStep;
}

describe("nested MCP 转发：PTC 程序绑定外层与根声明外层的准入边界", () => {
  it("PTC 下 toolStep 只声明 run_code（不声明 ws_mcp_call）时仍执行精确 nested 工具", async () => {
    const fixture = forwardingFixture(async () => ({
      isError: false,
      content: [{ type: "text", text: "remote-ok" }],
      value: { content: [{ type: "text", text: "remote-ok" }] },
    }));
    const runCodeDefinition = { name: "run_code" } as ToolDefinition;
    const ptcStep = makePtcStep(fixture.agent, runCodeDefinition);
    expect(ptcStep.declares(fixture.call)).toBe(false);

    const out = (await fixture.call.execute(
      { server: fullServerName(ROOT, "py"), tool: "echo", arguments: { q: "hello" } },
      { ...fixture.runContext, toolStep: ptcStep } as ToolRunContext,
    )) as { content: Array<{ text: string }> };

    expect(fixture.pipeline.stages).toEqual(["prepare", "dispatch", "complete"]);
    expect(fixture.pipeline.dispatchCalls).toBe(1);
    expect(out.content).toEqual([{ type: "text", text: "remote-ok" }]);
  });

  it("PTC 下外层结束后或 agent 作用域不符时仍 fail closed", async () => {
    let mismatchResolved: unknown = "unset";
    const fixture = forwardingFixture(async (exec) => {
      const source = fixture.pipeline.sources[0]!;
      const otherAgent = {
        id: "ptc-other-agent",
        session: { header: { cwd: ROOT } },
      } as unknown as NonNullable<ToolRunContext["agent"]>;
      mismatchResolved = source.get!(exec.name, otherAgent, exec.toolStep);
      return {
        isError: false,
        content: [{ type: "text", text: "remote-ok" }],
        value: { content: [{ type: "text", text: "remote-ok" }] },
      } as ToolExecutionResult;
    });
    const ptcStep = makePtcStep(fixture.agent, { name: "run_code" } as ToolDefinition);
    await fixture.call.execute(
      { server: fullServerName(ROOT, "py"), tool: "echo", arguments: {} },
      { ...fixture.runContext, toolStep: ptcStep } as ToolRunContext,
    );
    expect(mismatchResolved).toBeUndefined();

    const source = fixture.pipeline.sources[0]!;
    expect(source.get!("mcp__id-py__echo", fixture.agent, ptcStep)).toBeUndefined();
    expect(fixture.pipeline.dispatchCalls).toBe(1);
  });

  it("根声明外层的 ws_mcp_call 在本步撤回声明（declares=false）时仍拒绝 nested", async () => {
    let nestedDuringWithdrawal: unknown = "unset";
    const fixture = forwardingFixture(async (exec) => {
      const source = fixture.pipeline.sources[0]!;
      const rootStep = exec.toolStep as ToolStep;
      const withdrawnRootStep = {
        agent: rootStep.agent,
        declarations: [fixture.call],
        declares: () => false,
      } as unknown as ToolStep;
      nestedDuringWithdrawal = source.get!(exec.name, exec.agent, withdrawnRootStep);
      return {
        isError: false,
        content: [{ type: "text", text: "remote-ok" }],
        value: { content: [{ type: "text", text: "remote-ok" }] },
      } as ToolExecutionResult;
    });
    const runContext = fixture.runContext as ToolRunContext & {
      toolStep?: { declarations?: ToolDefinition[] };
    };
    // 根声明外层：toolStep.declarations 含 ws_mcp_call 根条目。
    runContext.toolStep = {
      agent: fixture.agent,
      declarations: [fixture.call],
      declares: (d: unknown) => d === fixture.call,
    } as unknown as ToolStep;
    await fixture.call.execute(
      { server: fullServerName(ROOT, "py"), tool: "echo", arguments: {} },
      runContext as ToolRunContext,
    );
    expect(nestedDuringWithdrawal).toBeUndefined();
    expect(fixture.pipeline.stages).toEqual(["prepare", "dispatch", "complete"]);
  });
});
