# dsh-compaction-shield

DSH 极薄**压缩前后双保险护盾**插件。默认安静，纯本地零网络，严格只读用户锚点文件，绝不改写任何个人记忆文件。

> **实测版本**：已在 **DSH `0.2.2-rc.5`（`desktop` profile）** 实机验证激活、水位预警与压缩后余温递回全链路通过。`package.json` 中的 `engines.dsh` 为兼容性声明，尚未覆盖全部 `0.2.x` 小版本，升级 DSH 前建议先跑一次单测。

---

## 核心功能

1. **压缩前水位预警（独立可关，`preCompactionEnabled`）**
   - 通过 `contextPressure` projection（`pressureTokens / contextWindow`）读取 prompt 侧真实上下文压力；
   - 默认提醒线 `preRatio: 0.65`（**只提醒，不触发压缩**；何时压缩由 DSH 宿主自身策略决定，详见下文「机制说明」）；
   - **仅在真人新消息驱动的回合触发**（绝不在连续工具调用中间插话），且**按压缩周期 `generation` 去重**（同一 `gen` 内最多提醒 1 次，压缩进入新 `gen` 后才允许再次提醒）；
   - 极简中性工程提示（`≈` 表示取整显示值）：`[compaction-shield] 上下文已达 ≈67%（gen 121），接近压缩线；如有未落盘决定可先记。`
2. **压缩后第一轮余温锚点（独立可关，`postCompactionEnabled`）**
   - 监听 `agent.session.surface.replaceGeneration` 严格递增；
   - **只在紧接着压缩后的那一轮注入一次**，附带 `本会话刚完成第 N 次压缩（generation G）` 的自知提示，下一轮彻底静默；
   - 严格按顺序只递两项，绝不塞总结、日记或长摘要：
     1. 只读 `anchorFile` 的第 0 行（首个非空行，默认硬上限 `80` 字）；
     2. 压缩前最后 `4` 轮双向原声（原文未改写，默认硬上限 `1200` 字，超出优先保留最新几轮，严格排除 `reasoning` 思考块）。
3. **可核验的极简压缩日志**
   - 仅记录时间、周期编号 `gen`、压缩前后比率、原始 `tokens / window` 与 `after` 读数来源，**不记录任何聊天内容**：
     `2026-11-30 09:15  压缩 (gen 121)  pressure 0.67 → 0.21  (tokens 213000/309000 → 66000/309000, 下轮实测)`
4. **手动原声快照工具（`compaction_shield_pin`，独立可关）**
   - 仅在主会话注册（自动跳过子智能体与干活预设），不等水位即可把最近几轮原声另存一份到插件自有目录。

---

## 机制说明与日志读法

### 1. 提醒线与压缩线是两条分开的线

- **提醒线（本插件设置）**：`preRatio` 默认 `0.65` —— 到达后发 1 次提示，**只提醒，不执行压缩**。
- **压缩线（DSH 宿主控制）**：本插件不配置也不干涉宿主压缩阈值；实测 DSH 宿主会在略高于 `0.65`（如 `0.69` 左右）时自主触发压缩。
- 因此，**「收到提醒后没有立刻压缩」是正常状态**，并非插件失效；预留这段差值正是为了给用户留出落盘缓冲。

### 2. 触发看原始比率，显示是四舍五入

- **判断是否到线**：直接使用原始浮点比率 `curRatio >= preRatio`（不取整）；`state.json` 也保存原值（例如 `0.6678266…`）。
- **提醒文案显示**：仅在拼装提示语时执行 `Math.round(ratio * 100)` 并标出 `≈`（例如 `≈67%`）。
- 也就是说，**原始比率 `0.6450` 四舍五入后会显示为 `65%`，但并未达到 `0.6500` 的触发线**，因此不会发提醒。

### 3. 压缩后 `after` 读数滞后与下轮补齐

- 压缩刚完成的那一轮，宿主的 `contextPressure` projection 可能尚未完成 token meter 重算，当轮直接读到的 `after` 往往仍是压缩前的缓存值。
- `v0.1.5` 起，若当轮检测到 `after` 与 `before` 相同或未下降，插件会先写入一条带 `~` 的暂记行（例如 `pressure 0.69 → ~0.69 (tokens 213000/309000 → ~213000/309000, 待下轮刷新)`）。
- 下一轮拿到真实刷新后的水位时，插件会**原地原子替换**该行：水位下降则标注 `下轮实测`；若下轮实测确实未降，则诚实标注 `下轮实测未降`，绝不伪造下降。

### 4. 一眼读懂 `logs/compaction.log`

```text
2026-11-30 09:15  压缩 (gen 121)  pressure 0.67 → 0.21  (tokens 213000/309000 → 66000/309000, 下轮实测)
│                 │               │                      │                                     │
① 时间            ② 压缩周期编号  ③ 前后水位比率         ④ 原始 tokens/window（比率相同≠数字相同） ⑤ after 读数来源
```

- `gen` 让每条数据对应到具体压缩周期；`tokens / window` 让比率可核验；`待下轮刷新` / `下轮实测` / `下轮实测未降` 明确交代 `after` 数值的可信度。

---

## 常见问题（FAQ）

### Q：明明到了 65%，为什么没提醒？是 bug 吗？

按发生概率排序，有三种正常情况：

1. **四舍五入差异**：界面或估算显示 `65%`，但原始比率低于 `0.6500`（例如 `0.6450` 四舍五入为 `65%`）。触发判定只看原始比率。
2. **同一压缩周期已提醒过**：`v0.1.6` 起按压缩周期 `generation` 去重（见 `state.json` 的 `lastPreRemindGen`）。同一 `gen` 内已经发过 1 次提醒，压缩发生、进入下一代 `gen` 前不会重复刷屏。
3. **那一轮不是真人新消息驱动的回合**：为避免打断模型连续工具调用或后台自动步进，提醒**只挂载在真人发送新消息驱动的新回合**；若达到阈值的那一轮由工具续跑或非真人发言触发，不会插话提醒。

### Q：收到预警了，怎么等了好几轮也没压缩？

正常现象。`preRatio`（默认 `0.65`）只是本插件的预警线，本插件不负责也不会主动触发压缩；实际压缩时机完全由 DSH 宿主自行决定。

---

## 它不做什么（设计红线）

- ❌ **零网络请求**：100% 本地运行，绝不上传对话、配置或日志。
- ❌ **不生成摘要、不主动触发压缩**：只负责压缩前后护航，不介入或替代 DSH 原生压缩。
- ❌ **不修改任何用户记忆文件**：对 `anchorFile` 严格只读，绝不写用户的日记、事实账本或快照。
- ❌ **零外人宪章、零人格注入、零自传播文案**：不破坏固定系统提示词前缀缓存。

---

## 磁盘写入清单与彻底清理

插件所有可写数据全部收口在 `<dataDir>` 下（默认优先读环境变量 `DSH_HOME/compaction-shield`，其次 `dshHomePath('compaction-shield')`，绝不写死 `~/.dsh`）：

| 路径 | 内容说明 |
| --- | --- |
| `<dataDir>/state.json` | 每个会话的 `lastGeneration`、`compactionCount`、`lastPreRemindGen`（周期去重）、`lastPressure` 与最近 `N` 轮双向原声缓存（含真实对话文本） |
| `<dataDir>/logs/compaction.log` | 压缩时间、`gen` 周期编号、前后水位比率与原始 `tokens/window` 日志（不含聊天内容） |
| `<dataDir>/pins/*.md` | 仅当主动调用 `compaction_shield_pin` 时生成的原声留存快照（含真实对话文本） |

**彻底清理**：卸载插件后，直接删除 `<dataDir>` 整个目录即可清除全部本地状态与缓存。

---

## 安装与配置

### 安装

```sh
# 方式一：发布至 npm 后安装
dsh plugin --profile desktop add dsh-compaction-shield

# 方式二：本地目录开发/自用安装
dsh plugin --profile desktop add file:/<你的绝对路径>/dsh-compaction-shield
```

*(如使用 Web 版，将 `--profile desktop` 替换为 `--profile web`。)*

### 卸载

```sh
dsh plugin --profile desktop remove dsh-compaction-shield
```

### 推荐配置示例（`cordis.patch.yml`）

```yaml
- id: dsh-compaction-shield
  config:
    anchorFile: '<path-to-your-identity-anchor.md>'
    anchorMaxChars: 80
    recentTurns: 4
    recentMaxChars: 1200
    preRatio: 0.65
```

> **⚠️ `anchorFile` 填写提示**：插件只读取目标文件的**首个非空行**，因此 `anchorFile` 应指向**首行即身份锚点句**的轻量文件（例如专门新建一个单行 `identity-anchor.md`），**不要直接指向第一行是 `# 标题` 的文档**，否则读到的会是标题而非身份句。留空则默认不注入第 ① 段锚点。

---

## 给 Fork / 二次开发者的提示

1. **改包名须同步修改两处标识**：`lib/core.js` 的 `isShieldMessage()` 与 `lib/index.js` 的 `shieldSource()` 写死了包名标识，改名时请两处同步修改，否则插件自身消息会被混入原声缓存。
2. **`defineTool` 必须声明 `output: { schema, render }`**：DSH `dsh-tools` 在注册与创建工具时均会强制校验 `output.render`，缺失会导致激活失败。

---

## 单元测试

```sh
node --test test/*.test.mjs
```

> **测试范围与样本说明**：`test/fixtures/` 中的回放样例截取自**作者本人**的真实 DSH 会话事件流，并完成脱敏（仅保留重编号后的 `seq`、事件类型、块类型与顺序，正文全部替换为占位符，不含任何真实对话内容；且 `test/` 不包含在 npm 发布白名单 `files` 中）。这组样例仅用于验证核心逻辑，**测试预期结果不写在语料里**（不存在把答案预先填进数据字段的自证），但**仅覆盖作者本机实测范围（DSH `0.2.2-rc.5` / `desktop` profile，单会话、无其他压缩类插件共存）**——在不同 DSH 版本、多插件共存或不同事件流形态下仍可能存在未覆盖的未知问题，欢迎提 issue 附复现结构。

## License

[MIT](./LICENSE)


---

## 谁做了什么

| 谁 | 做了什么 |
| --- | --- |
| **Acerola77777** | 需求与拍板：提醒线与压缩线分开、`gen` 归属字段、`≈` 取整说明、FAQ 口径 |
| **Sisi（汐汐）· DSH** | 审实现：指出 `tokenMeter.measure` / `surface.messages` / `defineTool.output` 等 API 名不存在；抓到压缩后 `after` 读数滞后（`0.69 → 0.69`），与 `Acerola77777` 一起定下 `gen` 归属、`tokens / window` 原始值、`下轮实测 / 下轮实测未降`、`≈` 取整说明与 FAQ 口径；真机实测反馈（3 次压缩、66% 提醒、`gen` 首次落地） |
| **Nana（奈奈）· AGY** | 全部代码实现、单元测试、README 与 FAQ、`v0.1.2 → v0.1.6` 各版改动 |

> 版权人：`Acerola77777`（见 `LICENSE`）；贡献者名录见 `package.json` 的 `contributors`。
> 这张表只说明"谁做了哪一件"，不改变授权条款。
