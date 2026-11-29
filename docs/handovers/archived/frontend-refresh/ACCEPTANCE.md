# 素材库与来源目录首轮调整

本页记录当时的设计与验收。现行规则见 [PRD](../../../PRD.md)和[架构](../../../ARCHITECTURE.md)，当前交付见[实施基线](../../MVP_IMPLEMENTATION_BASELINE.md)。

## 目录与页面取舍

2026-10-04，后端及生成契约 `e1ca96f`、前端及审查修正 `0c82ac1`。本轮先实现素材库、来源内素材／片段／讲解三个视图与展开窗口，保留旧接口兼容和原有阅读／讲解能力。优先提供可查的真实条件、可返回的目录位置与使用状态，进度条、新书架和学习模型留待另议。后续未定产品想法见[学习行为与词汇身份备忘](FUTURE_NOTES.md)。

## 状态与封面验证

当时以首次阅读生成使用状态，既有位置回填旧材料；手动状态与阅读位置独立，并以请求身份与版本条件隔离迟到写入。首版封面只识别 EPUB 声明的有界静态 PNG／JPEG，按需求后台提取并记住成功或失败，目录读取不解压整书。候选回退由[素材库 A.1](../library-a1/ACCEPTANCE.md)续接。

独立库及离线模型响应配合 Chromium 最终构建验证了书库和来源的宽窄屏、目录和历史修订返回、导入失败保留已创建来源、横竖排恢复，以及任务失败后仍可查看已存成果。数据核对与工程检查通过，日常库未迁移。真实模型、实体触屏、跨浏览器及更多 EPUB 样式未实测。私有证据目录为 `data/acceptance-evidence/frontend-refresh-acceptance/`。

原记录为本目录的 `ACCEPTANCE.md`、`API.md`、`PLAN.md`。在 Git 历史中按原路径查阅，例如 `git show c586da95:docs/handovers/archived/frontend-refresh/ACCEPTANCE.md`。
