/**
 * 频道状态呈现原子：时间戳格式化、状态摘要/状态点、per-channel 测试按钮、失败徽标。
 *
 * statusMap / sendTest / t 由调用方显式传入：原子层不读卡片状态，否则「搬走的函数捕获的仍是
 * 旧 state」这类闭包语义变化不会有任何编译期信号。
 */
import * as React from "react";
import { reasonText, soundWarningText } from "../../reason-text.ts";
import { isSoundWarningCode } from "../../../shared/interface.ts";
import type { Translate } from "../../locale.ts";
import type { HistoryRecordView } from "../types.ts";
import { Status } from "../../../../../../shared/client/ui/index.js";
import type { Tone } from "../../../../../../shared/client/ui/index.js";

/** 频道状态表（键 = 频道 id；/status 载荷逐项透传，读侧只取自己认识的字段）。 */
interface ChannelStatus {
  lastTs?: number;
  lastStatus?: string;
  lastError?: unknown;
  lastSoundWarning?: unknown;
}
export type ChannelStatusMap = Record<string, ChannelStatus | undefined>;

export function padTime(ts: number) {
  const d = new Date(ts);
  const pad = function (n: number) {
    return n < 10 ? "0" + n : String(n);
  };
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}

/**
 * 该频道在历史中的最新 skipped 明细（#912 症状2“历史直达”的读面）。
 * history 是倒序（最近在前，见 index.tsx fetchHistory），从头找第一条命中即最新。
 * 只认 status 全等于 "skipped" 且 channelId 全等的明细——skipped 不进 statusMap
 * （值域 ok/failed 锁死，见服务端 `stores/impl/status/type.ts` 的 ChannelStatusEntry），
 * 这里是它在状态行唯一的可见出口。
 */
function latestSkippedDelivery(
  channelKey: string,
  history: HistoryRecordView[] | null | undefined,
): { reason?: unknown } | undefined {
  if (!Array.isArray(history)) return undefined;
  for (const record of history) {
    const channels = (record as { channels?: unknown }).channels;
    if (!Array.isArray(channels)) continue;
    for (const item of channels) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const delivery = item as { channelId?: unknown; status?: unknown; reason?: unknown };
      if (delivery.channelId === channelKey && delivery.status === "skipped") return delivery;
    }
  }
  return undefined;
}

/**
 * 本端警告投影（窄）：合法的声音警告 code 才成文案所需的值，否则按无警告处理。
 * statusText 与 statusTone 共用这一处——两处各判一次就是把「什么算合法警告」写成两份。
 * 坏的可选字段只丢警告本身：调用方（状态行/状态点）回落各自的无警告形态。
 */
function soundWarningCodeOf(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const code = (raw as Record<string, unknown>).code;
  return typeof code === "string" && isSoundWarningCode(code) ? code : undefined;
}

/** 频道状态摘要（上提卡头 statusDot + statusTxt；完整错误经 title 提示）。 */
export function statusText(
  channelKey: string,
  statusMap: ChannelStatusMap,
  t: Translate,
  history?: HistoryRecordView[] | null,
): string {
  const st = statusMap[channelKey];
  if (!st || !st.lastTs) {
    // 无终态条目：ok/failed 值域里没有 skipped 的位置（#912 选历史直达，不改值域）——
    // 历史中有该频道的 skipped 明细时，把原因摆出来并指向通知记录，否则仍是“尚未投递”。
    const skipped = latestSkippedDelivery(channelKey, history);
    if (skipped === undefined) return t("chNeverSent");
    const skippedWhy = reasonText(skipped.reason, t);
    return t("chNeverSent") + (skippedWhy ? " · " + skippedWhy : "") + t("chSkippedSeeHistory");
  }
  if (st.lastStatus === "ok") {
    const base = t("chLastOk") + " · " + padTime(st.lastTs);
    // 警告文案走集中投影（自有上下文）；非法警告忽略，主体成功标记保留。
    const warning = soundWarningText(st.lastSoundWarning, t);
    return warning === "" ? base : base + " · " + warning;
  }
  const why = reasonText(st.lastError, t);
  return t("chLastFail") + " · " + padTime(st.lastTs) + (why ? "：" + why : "");
}

/**
 * 频道状态点（R2：状态点本体上提到跨包原语层 shared/client/ui 的 Status）。
 *
 * 为什么改口径：原来这里返回的是**本包领域类名**（""/ "ok" / "fail"），色值与尺寸全在
 * notifier 自己的 style.css 里。档 C 原语层把这层「圆点 + 三档色调」收成一处，跨包可复用，
 * 故本函数改为返回原语的语义档 Tone，呈现交给 <Status>。
 *
 * 映射逐条对应旧类名，行为不变：无终态条目 = off（原 ""，即中性灰）；ok = ok；
 * 其余（含 skipped 等非 ok 值）= err（原 "fail"）。
 * 部分声音失败（ok + 合法 lastSoundWarning）= warn：lastStatus / failStreak 不动，
 * 只是状态点如实呈现「成功但提示音未出」（不属于策略扩展，无新状态值）。
 * 视觉差异（有意接受，收敛的代价）：点径 7px→8px、off 档底色由 border-l2 换成
 * label-tertiary、右侧多 6px 外边距（原样式表里没有）。三处都是原语层的统一口径，
 * 换来的是这一个圆点不再有第二份实现。
 */
export function statusTone(channelKey: string, statusMap: ChannelStatusMap): Tone {
  const st = statusMap[channelKey];
  if (!st || !st.lastTs) return "off";
  if (st.lastStatus !== "ok") return "err";
  return soundWarningCodeOf(st.lastSoundWarning) === undefined ? "ok" : "warn";
}

/** 状态点渲染原子（三张频道卡共用）。装饰点语义：可访问名由旁边的状态文字承担。 */
export function statusDot(channelKey: string, statusMap: ChannelStatusMap) {
  return <Status tone={statusTone(channelKey, statusMap)} />;
}

/**
 * per-channel 测试按钮：dirty 时切文案 + 脏徽标 + title（#912 症状1 B-S1-3）。
 * dirty 缺省 false——无脏时渲染与此前逐字一致（client-dom 旧断言不动）。
 */
export function testBtn(
  channelId: string | undefined,
  sendTest: (id?: string) => void,
  t: Translate,
  dirty?: boolean,
) {
  return (
    <button
      type="button"
      className={"dn-set-btn dn-set-btnSmall" + (dirty === true ? " dn-test-dirty" : "")}
      title={dirty === true ? t("chTestDraftTitle") : undefined}
      onClick={function () {
        sendTest(channelId);
      }}
    >
      {dirty === true ? t("chTestDraft") : t("chTest")}
      {dirty === true ? <span className="dn-test-dirtyBadge">{t("chTestDraftBadge")}</span> : null}
    </button>
  );
}

/**
 * 删除二次确认按钮：bark / webhook / 内置三张卡的这段逐字相同（一次点击上膛，3 秒后自动
 * 解除），故收成一个原子——三处各留一份时，改确认时长只会改到其中一张卡。
 *
 * 定时器仍在 onClick 闭包里就地创建（不持 ref、不走 effect）：这三张卡都不持有 state/ref，
 * 上膛状态由 SettingsCard 顶层的 delArmedId 反传，闭包捕获的只有 setter 与 id。
 */
export function delArmedBtn(
  armed: boolean,
  channelId: string,
  remove: () => void,
  setArmedId: (v: string | null) => void,
  t: Translate,
) {
  return (
    <button
      type="button"
      className={"dn-set-btn dn-set-btnSmall" + (armed ? " dn-set-btnDanger" : "")}
      onClick={function () {
        if (armed) {
          remove();
          setArmedId(null);
        } else {
          setArmedId(channelId);
          setTimeout(function () {
            setArmedId(null);
          }, 3000);
        }
      }}
    >
      {armed ? t("chDeleteConfirm") : t("chDelete")}
    </button>
  );
}

/** 投递失败徽标：最近投递失败时上提至卡头 summary 行，收起态仍可见。 */
export function failBadge(channelKey: string, statusMap: ChannelStatusMap, t: Translate) {
  const st = statusMap[channelKey];
  if (!st || !st.lastTs || st.lastStatus !== "failed") return null;
  return <span className="dn-ch-failBadge">{t("chLastFail") + " · " + padTime(st.lastTs)}</span>;
}
