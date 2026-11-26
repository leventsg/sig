# 域文档

工程技能在探索代码库时应如何使用本仓库的域文档。

## 探索之前，先读这些

- 仓库根目录的 **`CONTEXT.md`**，或
- 仓库根目录的 **`CONTEXT-MAP.md`**（若存在）：它指向每个上下文一个 `CONTEXT.md`。读与主题相关的每一份。
- **`docs/adr/`**：读与你即将工作的区域相关的 ADR。多上下文仓库里，还要查 `src/<context>/docs/adr/` 里上下文范围内的决策。

若这些文件不存在，**静默继续**。不要指出缺失；也不要一上来就建议创建它们。`/domain-modeling` 技能（经 `/grill-with-docs` 与 `/improve-codebase-architecture` 到达）会在术语或决策真正落定时惰性创建它们。

## 文件结构

单上下文仓库（多数仓库）：

```
/
├── CONTEXT.md
├── docs/adr/
│   ├── 0001-event-sourced-orders.md
│   └── 0002-postgres-for-write-model.md
└── src/
```

多上下文仓库（根目录存在 `CONTEXT-MAP.md`）：

```
/
├── CONTEXT-MAP.md
├── docs/adr/                          ← 系统级决策
└── src/
    ├── ordering/
    │   ├── CONTEXT.md
    │   └── docs/adr/                  ← 上下文专属决策
    └── billing/
        ├── CONTEXT.md
        └── docs/adr/
```

## 使用词汇表的用语

当你的输出命名一个域概念（issue 标题、重构提案、假设、测试名）时，使用 `CONTEXT.md` 定义的术语。不要漂移到词汇表明确回避的同义词。

如果你需要的概念还不在词汇表里，那是一个信号：要么你在发明项目不用的语言（重新考虑），要么存在真实缺口（记录给 `/domain-modeling`）。

## 标记 ADR 冲突

若你的输出与既有 ADR 矛盾，显式摆出来而不是静默覆盖：

> _与 ADR-0007（事件溯源订单）矛盾，但值得重开，因为……_
