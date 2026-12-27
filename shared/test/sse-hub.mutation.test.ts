// 时间纪律：全部使用假钟（显式 toFake: setInterval / clearInterval / Date），
// 通过 advanceTimersByTime 推进心跳与回收窗口；不依赖真实 sleep。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerResponse } from "node:http";

import { createSseHub, type SseEvictStats, type SseHub } from "../sse-hub.ts";

const T0 = 1_000_000;
const PING = 'data: {"type":"ping"}\n\n';

class FakeSseResponse {
  destroyed = false;
  writableEnded = false;
  throwOnWrite = false;
  destroyThrows = false;
  autoEmitClose = false;
  destroyCount = 0;
  writeResult: boolean | (() => boolean) = true;
  readonly writes: string[] = [];
  readonly keepAliveCalls: Array<[boolean, number]> = [];
  readonly listeners = new Map<string, Array<() => void>>();
  socket: { setKeepAlive?: (enable: boolean, delay: number) => unknown } | undefined = {
    setKeepAlive: (enable: boolean, delay: number) => {
      this.keepAliveCalls.push([enable, delay]);
    },
  };

  on(event: string, listener: () => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }

  write(text: string): boolean {
    if (this.throwOnWrite) throw new Error("write boom");
    this.writes.push(text);
    return typeof this.writeResult === "function" ? this.writeResult() : this.writeResult;
  }

  destroy(): void {
    this.destroyCount += 1;
    this.destroyed = true;
    if (this.destroyThrows) throw new Error("destroy boom");
    if (this.autoEmitClose) this.emit("close");
  }
}

function cast(res: FakeSseResponse): ServerResponse {
  return res as unknown as ServerResponse;
}

function emptyStats(): SseEvictStats {
  return { close: 0, error: 0, stalled: 0, maxage: 0, destroyed: 0, dispose: 0 };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("shared/sse-hub：注册 / 健康快照 / 保活", () => {
  it("register 入表、挂监听、setKeepAlive(60s)，connHealth 按注册序给状态", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(res));
    expect(hub.size()).toBe(1);
    expect(res.keepAliveCalls).toEqual([[true, 60_000]]);
    expect([...res.listeners.keys()].sort()).toEqual(["close", "error"]);

    expect(hub.connHealth()).toEqual([{ ageMs: 0, lastWriteAgoMs: 0, stalledMs: -1 }]);
    vi.advanceTimersByTime(500);
    expect(hub.connHealth()).toEqual([{ ageMs: 500, lastWriteAgoMs: 500, stalledMs: -1 }]);
    expect(hub.connHealth(T0 + 200)).toEqual([{ ageMs: 200, lastWriteAgoMs: 200, stalledMs: -1 }]);
    hub.dispose();
  });

  it("socket 缺失或 setKeepAlive 抛错时 register 不抛", () => {
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    const noSocket = new FakeSseResponse();
    noSocket.socket = undefined;
    expect(() => hub.register(cast(noSocket))).not.toThrow();

    const throwing = new FakeSseResponse();
    throwing.socket = {
      setKeepAlive() {
        throw new Error("keepalive boom");
      },
    };
    expect(() => hub.register(cast(throwing))).not.toThrow();
    expect(hub.size()).toBe(2);
    hub.dispose();
  });

  it("evictStats 返回副本，外部改写不影响内部计数", () => {
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    const stats = hub.evictStats();
    stats.close = 99;
    expect(hub.evictStats()).toEqual(emptyStats());
    hub.dispose();
  });
});

describe("shared/sse-hub：broadcast 与判死收口", () => {
  it("广播写帧成功刷新 lastWriteAt，并按注册序更新每条连接", () => {
    const first = new FakeSseResponse();
    const second = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(first));
    hub.register(cast(second));
    vi.advanceTimersByTime(100);
    hub.broadcast("data: hi\n\n");
    expect(first.writes).toEqual(["data: hi\n\n"]);
    expect(second.writes).toEqual(["data: hi\n\n"]);
    expect(hub.connHealth(T0 + 300)).toEqual([
      { ageMs: 300, lastWriteAgoMs: 200, stalledMs: -1 },
      { ageMs: 300, lastWriteAgoMs: 200, stalledMs: -1 },
    ]);
    hub.dispose();
  });

  it("write 返回 false 置 stalled 且窗口起点不重置；成功写清零", () => {
    const res = new FakeSseResponse();
    res.writeResult = false;
    const hub = createSseHub({ heartbeatMs: 1_000_000, stalledTimeoutMs: 50 });
    hub.register(cast(res));

    hub.broadcast("one");
    expect(hub.evictStats()).toEqual(emptyStats());
    expect(hub.connHealth()[0].stalledMs).toBe(0);
    vi.advanceTimersByTime(20);
    hub.broadcast("two");
    expect(hub.connHealth()[0].stalledMs).toBe(20);
    expect(hub.size()).toBe(1);

    res.writeResult = true;
    hub.broadcast("three");
    expect(hub.connHealth()).toEqual([{ ageMs: 20, lastWriteAgoMs: 0, stalledMs: -1 }]);
    hub.dispose();
  });

  it("write 抛错累计 failStreak：成功写清零，连续第三次才 evict error", () => {
    const res = new FakeSseResponse();
    res.throwOnWrite = true;
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(res));

    hub.broadcast("one");
    hub.broadcast("two");
    expect(hub.size()).toBe(1);
    expect(hub.evictStats().error).toBe(0);

    res.throwOnWrite = false;
    hub.broadcast("reset");
    res.throwOnWrite = true;
    hub.broadcast("three");
    hub.broadcast("four");
    expect(hub.size()).toBe(1);

    hub.broadcast("five");
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().error).toBe(1);
    expect(res.destroyCount).toBe(1);
    hub.dispose();
  });

  it("broadcast 遇到 destroyed / writableEnded 连接立即 evict destroyed", () => {
    const dead = new FakeSseResponse();
    dead.destroyed = true;
    const ended = new FakeSseResponse();
    ended.writableEnded = true;
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(dead));
    hub.register(cast(ended));
    hub.broadcast("frame");
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().destroyed).toBe(2);
    expect(dead.destroyCount).toBe(1);
    expect(ended.destroyCount).toBe(1);
    hub.dispose();
  });

  it("unregister 幂等：先出表再 destroy，close 事件稍后到达不重复计数", () => {
    const res = new FakeSseResponse();
    res.autoEmitClose = true;
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(res));
    hub.unregister(cast(res));
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().close).toBe(1);
    expect(res.destroyCount).toBe(1);

    hub.unregister(cast(res));
    res.emit("close");
    res.emit("error");
    expect(hub.evictStats().close).toBe(1);
    expect(hub.evictStats().error).toBe(0);
    expect(res.destroyCount).toBe(1);
    hub.dispose();
  });

  it("register 挂的 close / error 事件分别记到对应原因（后续事件幂等）", () => {
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    const closed = new FakeSseResponse();
    hub.register(cast(closed));
    closed.emit("close");
    closed.emit("error");
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().close).toBe(1);
    expect(hub.evictStats().error).toBe(0);

    const errored = new FakeSseResponse();
    hub.register(cast(errored));
    errored.emit("error");
    errored.emit("close");
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().error).toBe(1);
    expect(errored.destroyCount).toBe(1);
    hub.dispose();
  });

  it("evict 时 destroy 抛错被吞掉，连接仍出表并计数", () => {
    const res = new FakeSseResponse();
    res.destroyThrows = true;
    const hub = createSseHub({ heartbeatMs: 1_000_000 });
    hub.register(cast(res));
    expect(() => hub.unregister(cast(res))).not.toThrow();
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().close).toBe(1);
    expect(res.destroyCount).toBe(1);
    hub.dispose();
  });
});

describe("shared/sse-hub：心跳 tick", () => {
  it("缺省心跳间隔 30s（与 dsh-notifier 对齐）", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({});
    hub.register(cast(res));
    vi.advanceTimersByTime(29_999);
    expect(res.writes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(res.writes).toEqual([PING]);
    hub.dispose();
  });

  it("每周期写 data ping，activity=false 不刷 lastWriteAt", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 1_000 });
    hub.register(cast(res));
    vi.advanceTimersByTime(999);
    expect(res.writes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(res.writes).toEqual([PING]);
    expect(hub.connHealth()[0].lastWriteAgoMs).toBe(1_000);
    vi.advanceTimersByTime(1_000);
    expect(res.writes).toEqual([PING, PING]);
    expect(hub.connHealth()[0].lastWriteAgoMs).toBe(2_000);
    hub.dispose();
  });

  it("心跳对 destroyed / writableEnded 连接先 evict destroyed，其余正常写 ping", () => {
    const dead = new FakeSseResponse();
    const ended = new FakeSseResponse();
    const alive = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 100 });
    hub.register(cast(dead));
    hub.register(cast(ended));
    hub.register(cast(alive));
    dead.destroyed = true;
    ended.writableEnded = true;
    vi.advanceTimersByTime(100);
    expect(hub.size()).toBe(1);
    expect(hub.evictStats().destroyed).toBe(2);
    expect(dead.writes).toEqual([]);
    expect(ended.writes).toEqual([]);
    expect(alive.writes).toEqual([PING]);
    hub.dispose();
  });

  it("stalled 超窗：心跳先 evict stalled（窗口边界 >=），恢复写可避免误杀", () => {
    const stuck = new FakeSseResponse();
    stuck.writeResult = false;
    const hub = createSseHub({ heartbeatMs: 30_000, stalledTimeoutMs: 90_000 });
    hub.register(cast(stuck));
    hub.broadcast("seed");

    vi.advanceTimersByTime(30_000);
    expect(hub.size()).toBe(1);
    expect(stuck.writes).toEqual(["seed", PING]);
    vi.advanceTimersByTime(30_000);
    expect(hub.size()).toBe(1);
    expect(stuck.writes).toEqual(["seed", PING, PING]);
    vi.advanceTimersByTime(30_000);
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().stalled).toBe(1);
    expect(stuck.writes).toEqual(["seed", PING, PING]);
    hub.dispose();
  });

  it("stalled 在超窗前恢复成功写：心跳成功清 stalled，不误杀也不刷 lastWriteAt", () => {
    const res = new FakeSseResponse();
    res.writeResult = false;
    const hub = createSseHub({ heartbeatMs: 30_000, stalledTimeoutMs: 60_000 });
    hub.register(cast(res));
    hub.broadcast("seed");
    res.writeResult = true;
    vi.advanceTimersByTime(30_000);
    expect(hub.size()).toBe(1);
    expect(hub.connHealth()[0].stalledMs).toBe(-1);
    expect(hub.connHealth()[0].lastWriteAgoMs).toBe(30_000);
    vi.advanceTimersByTime(30_000);
    expect(hub.size()).toBe(1);
    expect(hub.evictStats().stalled).toBe(0);
    hub.dispose();
  });

  it("maxAge：超过 maxAge 且业务空闲超过 idle 才轮换；心跳不算业务活动", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 100, maxAgeMs: 400, idleTimeoutMs: 200 });
    hub.register(cast(res));
    vi.advanceTimersByTime(300);
    expect(hub.size()).toBe(1);
    expect(res.writes).toHaveLength(3);
    vi.advanceTimersByTime(100);
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().maxage).toBe(1);
    expect(res.writes).toHaveLength(3);
    hub.dispose();
  });

  it("maxAge 空闲边界：idle 恰好等于门槛不轮换，超过后才轮换；业务写刷新空闲窗口", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 100, maxAgeMs: 400, idleTimeoutMs: 300 });
    hub.register(cast(res));
    vi.advanceTimersByTime(300);
    hub.broadcast("activity");
    vi.advanceTimersByTime(300);
    expect(hub.size()).toBe(1);
    expect(hub.evictStats().maxage).toBe(0);
    vi.advanceTimersByTime(100);
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().maxage).toBe(1);
    hub.dispose();
  });

  it("maxAgeMs=0 关闭轮换：长时间运行仍只写心跳不回收", () => {
    const res = new FakeSseResponse();
    const hub = createSseHub({ heartbeatMs: 100, maxAgeMs: 0, idleTimeoutMs: 0 });
    hub.register(cast(res));
    vi.advanceTimersByTime(1_000);
    expect(hub.size()).toBe(1);
    expect(hub.evictStats().maxage).toBe(0);
    expect(res.writes).toHaveLength(10);
    hub.dispose();
  });
});

describe("shared/sse-hub：dispose", () => {
  it("停心跳并 destroy 全部连接（记 dispose），重复调用幂等且之后不写帧", () => {
    const first = new FakeSseResponse();
    const second = new FakeSseResponse();
    const hub: SseHub = createSseHub({ heartbeatMs: 100 });
    hub.register(cast(first));
    hub.register(cast(second));
    hub.dispose();
    expect(hub.size()).toBe(0);
    expect(hub.evictStats().dispose).toBe(2);
    expect(first.destroyCount).toBe(1);
    expect(second.destroyCount).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(first.writes).toEqual([]);
    expect(second.writes).toEqual([]);
    hub.dispose();
    expect(hub.evictStats().dispose).toBe(2);
  });
});
