/** upgrade 域升级链的步骤表。**新增版本时必须在此追加一项**，哪怕这一步没有数据要改（`run` 给空实现）：链的推进
 * 以步骤为刻度，漏掉的版本会让存储刻度永久停在旧值上。 */
import type { UpgradeStep } from "../../../../../../../shared/upgrade-chain.js";
import { tickUpgradeVersionSync } from "../../../../../../../shared/upgrade-tick.js";
import type { UpgradeDeps } from "../../deps.ts";
import { migrateCanonicalKeys } from "./canonical-keys.ts";
import { migrateConfigShape } from "./config-shape.ts";
import { migrateQuietWindows } from "./quiet-windows.ts";
import { migrateReasonShape } from "./reason-shape.ts";
import { migrateStorageLayout } from "./storage-layout.ts";

/** 0.2.3 → 0.2.4：存储布局归位 + 配置形态割接 + 投递理由形态割接——同一次版本迁移的三半，合成一步。 */
function migrateToNewLayout(deps: UpgradeDeps): void {
  // 顺序有意义：布局归位先建出新位置的初始形态，理由割接才有文件可读（旧位置的文件已被搬走）。
  migrateStorageLayout();
  migrateConfigShape(deps.legacySettings);
  migrateReasonShape();
}

/** 0.2.5 → 0.2.6：免打扰多时间窗（#936）——旧的 start/end 搬进 windows[0] 并删除旧键。 */
function migrateToV026(): void {
  migrateQuietWindows();
}

/** 0.2.8 → 0.2.9：配置形态清理（#1016 S3）——读面不再兜底，兜底搬到这里。
 * 形态清理不能挂 0.2.8：那一版已发布且对 notifier 是空步（dsh 0.2.0-rc.2 适配），刻度已推进过。
 */
function migrateToV029(): void {
  migrateCanonicalKeys();
}

/** 按目标版本升序维护；执行顺序由链驱动排序决定，此处顺序只为便于阅读。 */
export const STEPS: readonly UpgradeStep<UpgradeDeps>[] = [
  { fromVersion: "0.2.3", targetVersion: "0.2.4", run: migrateToNewLayout },
  // 0.2.4 → 0.2.5 为空步（客户端半区分层重构，无形态变化）：run 指共享空函数，不再为新版本加空函数。
  { fromVersion: "0.2.4", targetVersion: "0.2.5", run: tickUpgradeVersionSync },
  { fromVersion: "0.2.5", targetVersion: "0.2.6", run: migrateToV026 },
  // 0.2.6 → 0.2.7 为空步（本版不含 notifier 存储形态变化）：run 指共享空函数。
  { fromVersion: "0.2.6", targetVersion: "0.2.7", run: tickUpgradeVersionSync },
  // 0.2.7 → 0.2.8 为空步（dsh 0.2.0-rc.2 适配，无存储形态变化）：run 指共享空函数。
  { fromVersion: "0.2.7", targetVersion: "0.2.8", run: tickUpgradeVersionSync },
  // 0.2.8 → 0.2.9：配置形态清理（#1016 S3）——读面不再兜底，兜底搬到这里。
  { fromVersion: "0.2.8", targetVersion: "0.2.9", run: migrateToV029 },
  // 0.2.9 → 0.2.10 为空步（本版无 notifier 存储形态变化）：run 指共享空函数，只推进刻度。
  { fromVersion: "0.2.9", targetVersion: "0.2.10", run: tickUpgradeVersionSync },
  // 0.2.10 → 0.2.11 为空步（rc.1 适配不改变 notifier 存储形态）：run 指共享空函数，只推进刻度。
  { fromVersion: "0.2.10", targetVersion: "0.2.11", run: tickUpgradeVersionSync },
  // 0.2.11 → 0.2.12 为空步（rc.3 适配不改变 notifier 存储形态）：run 指共享空函数，只推进刻度。
  { fromVersion: "0.2.11", targetVersion: "0.2.12", run: tickUpgradeVersionSync },
  // 0.2.12 → 0.2.13 为空步（rc.5 适配不改变 notifier 存储形态）：run 指共享空函数，只推进刻度。
  { fromVersion: "0.2.12", targetVersion: "0.2.13", run: tickUpgradeVersionSync },
  // 0.2.13 → 0.2.14 为空步（0.3.0-rc.5 LAN admission 修复不改变 notifier 存储形态）：只推进刻度。
  { fromVersion: "0.2.13", targetVersion: "0.2.14", run: tickUpgradeVersionSync },
  // 0.2.14 → 0.2.15 为空步（0.4.0-rc.1 唯一基线适配不改变 notifier 存储形态）：只推进刻度。
  { fromVersion: "0.2.14", targetVersion: "0.2.15", run: tickUpgradeVersionSync },
];
