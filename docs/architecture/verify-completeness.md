# 验证完整性（历史规格说明）

> 本页原为治理线的验证完整性规格，逐条引用旧的阈值声明表、变异拓扑、豁免台账与门禁脚本。
> 这些旧门禁与登记表已在 CI 棘轮重建中整体退役；当前口径只看一份策略文件与一页说明：
>
> - 阈值、覆盖率/变异测量面与受保护路径：[ci/policy.json](../../ci/policy.json)
> - 四个时刻、命令、退出码三态与质量报告：[docs/ci.md](../ci.md)
> - PR/main 必过检查清单：[ci/manifest.mjs](../../ci/manifest.mjs)
> - 单调比较与红线审批：[ci/policy-compare.mjs](../../ci/policy-compare.mjs)
>
> 旧术语（候选测量、正式锚、豁免台账、prose counts、observe 班次、overlay 基线等）不再有
> 对应数据文件或执行点；质量流程全量测量、按 policy 下限判分，判红或故障时按固定标题
> `chore(quality): 质量棘轮未达标` 开/追 issue。本页仅保留占位说明，避免旧链接悬空。
