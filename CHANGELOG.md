# Changelog

## 0.1.6 (2026-11-30)
- **压缩前提醒改为按压缩周期（`generation`）去重**：由原先绑定日历（同会话每天最多 1 次）升级为绑定压缩周期 `lastPreRemindGen !== generation`——同一周期内绝不刷屏，完成一次压缩后若重新达到阈值允许再提醒 1 次。
- **日志与压缩前提醒均明确标注周期归属 `gen N` 与取整标识 `≈`**：压缩日志记为 `压缩 (gen N)`，压缩前默认文案记为 `上下文已达 ≈XX%（gen N）`（自定义模板支持 `{pct}` 与 `{gen}` 占位符），一眼区分取整显示值与原始触发阈值。
- **`README.md` 补全无歧义机制说明与 FAQ**：逐条说清两条水位线分离（提醒线 vs 宿主压缩线）、`after` 滞后与下轮实测补齐、日志五段读法、「触发看原始比率，显示是四舍五入」以及 65% 未提醒的三种排查原因。
- 新增 2 项对应单元测试，全套单测扩至 20/20 全绿。

## 0.1.5 (2026-11-30)
- **压缩日志补充原始 `tokens / window`**：在 `logs/compaction.log` 中除保留比率外，同时记录原始 `pressureTokens / contextWindow`（向后兼容旧版纯数字调用）。
- **修复压缩后 `after` 水位因 projection 缓存滞后误报为与 `before` 相同**：压缩当轮若检测到读数与压缩前完全一致或未下降，先写入带 `~` 与 `待下轮刷新` 标注的暂记行，并在下一轮拿到刷新后的真实水位后原地原子替换补齐（下轮若真未下降则诚实标注 `下轮实测未降`）。
- 补充 3 项对应单元测试（原始 token 日志格式、滞后暂记与下轮原地刷新、下轮实测未降与无滞后直落），全套单测扩至 18/18 全绿。

## 0.1.4 (2026-11-28)
- 开源前清理与文档完善：补齐 `.gitignore`、`LICENSE`、`CHANGELOG.md` 与 `package.json` 透明 `disclosure` 声明。
- `README.md` 补全磁盘写入清单、卸载与彻底清理方式、`anchorFile` 首行提示、明确“不做什么”边界，以及实测版本说明（DSH `0.2.2-rc.5`）。
- 新增可选开关 `debugDiag`（默认 `false`），默认保持 `state.json` 极简干净，排障时可开启记录零隐私结构统计。
- 源码补齐 `defineTool.output` 必填提示及 fork 改名需同步修改 `isShieldMessage` / `shieldSource` 的注释。

## 0.1.3 (2026-11-28)
- 实机验证压缩前水位预警与压缩后 `replaceGeneration` 单次余温递回全链路生效。
- `extractTextFromContent` 增强兼容 `output_text` 与 `role: 'model'`（仍严格排除 `reasoning` 思考块）。
- 新增零隐私 `surface` 结构统计能力，用于排查历史消息结构与正文缺失问题。

## 0.1.2 (2026-11-28)
- 修复插件激活时 `defineTool` 缺少 `output: { schema, render }` 导致的 `TypeError`。
- 将工具注册包裹在 `try/catch` 中，确保工具层异常不阻断核心压缩护盾激活。

## 0.1.1 (2026-11-28)
- 按 `SurfaceManager` 实机协议重写历史读取：`surface.nodes` → `session.eventAt(seq)` → `surface.deriveEventMessage(ev)`。
- 严守兜底语义：读取不到 `surface` 历史时返回 `null` 保留旧快照，绝不用单步 `payload.messages` 覆写持久化缓存。
- 收紧 `mergeRecentTurns` 与 `isUserDrivenStep`，防连续同文案误合并与工具循环误触发。

## 0.1.0 (2026-11-28)
- 初始版本：实现压缩前低频中性水位预警、压缩后首轮余温锚点递回、极简水位压缩日志与主会话手动原声留存工具 `compaction_shield_pin`。
