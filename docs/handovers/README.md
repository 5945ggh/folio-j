# 阶段安排与验证依据

这里维护当前交付状态、待办和仍有用途的设计与验证结论。产品行为以 [PRD](../PRD.md) 为准，长期规范从[文档导航](../README.md)进入。普通执行过程由提交说明承接，不按每次修改新增验收文件。

## 活动入口

| 要确认的问题 | 入口与职责 |
| --- | --- |
| 已实现什么、还有哪些缺口与验证限制 | [MVP 实施基线](MVP_IMPLEMENTATION_BASELINE.md) |
| EPUB 材料对话与讲解如何继续推进 | [阶段安排](epub-reading/README.md#下一阶段接力顺序)，包含接手准备、未决行为和阅读辅助后续验证 |
| 视频学习链路如何继续推进 | 下一切片为 [V5 文本统计、词汇与剧内搜索](video-modality/PLAN.md#v5-文本统计词汇与剧内搜索)。底座和导入见[验证摘要](video-modality/VALIDATION.md)，系统窗口与启动页见[原生选择实测](video-modality/NATIVE_PICKER_ACCEPTANCE.md)。 |
| 阅读实践还有哪些待评估事项 | [阅读评测计划](reading-practice/PLAN.md)，查词与保护结论见[查词证据](reading-practice/DICTIONARY_EVIDENCE.md)和[数据保护](reading-practice/PROTECTION_EVIDENCE.md) |
| Anki 完整卡面与媒体怎样验证 | [阅读器实机清单](anki/READER_EXPORT.md#后续实机验收)；已完成的协议读写见[后端实测](anki/BACKEND_ACCEPTANCE.md) |
| Windows 源码、冻结包和设备体验怎样验证 | [Windows 实机清单](WINDOWS_ACCEPTANCE.md)，未完成项不因已有 CI 而视为通过 |
| 文本、句界与语境预算有哪些固定预期 | [文本与资料矩阵](text-study/TEST_MATRIX.md)、[C2 精确样例](text-study/C2_EXACT_CASES.md)；这些是回归输入与要求，不等同于通过记录 |

## Archived

保留历史资料是为了理解设计与验证边界。以下摘要注明当时版本、环境、实际结论和未验证项；旧接口及旧交互不作为现行要求。仍影响当前交付的限制由基线或活动计划承接。

| 主题 | 保留依据 |
| --- | --- |
| EPUB 身份、定位与章节 | [材料定位设计](archived/epub-reading/MATERIAL_BASELINE.md)、[章节调查](archived/epub-reading/CHAPTER_RESEARCH.md)、[阶段验证](archived/epub-reading/ACCEPTANCE.md)；后续方向见[历史讨论](archived/epub-reading/DIRECTION.md) |
| 阅读器、注音与素材管理 | [阅读器](archived/reader-r1/ACCEPTANCE.md)、[全量注音](archived/full-ruby/ACCEPTANCE.md)、[素材库与封面](archived/library-a1/ACCEPTANCE.md)、[书籍管理](archived/book-management/ACCEPTANCE.md)、[来源空间](archived/sources-s2/ACCEPTANCE.md) |
| 文本、片段与阅读学习 | [文本与资料](archived/text-study/ACCEPTANCE.md)、[翻译与朗读](archived/text-study/TRANSLATION_AND_SPEECH_ACCEPTANCE.md)、[阅读会话测量](archived/text-study/READER_SESSION_ACCEPTANCE.md)、[片段布局](archived/segment-layout/ACCEPTANCE.md) |
| 阅读实践与设置 | [搜索、书签、复制与保护](archived/reading-practice/ACCEPTANCE.md)、[真实词典试读](archived/epub-reading/DICTIONARY_PLAN.md)、[设置验证](archived/settings-refresh/ACCEPTANCE.md)、[早期前端设计](archived/frontend-refresh/ACCEPTANCE.md) |
| 存储、事务与讨论 | [存储及迁移](archived/STORAGE_HISTORY.md)、[讨论与资料工具](archived/DISCUSSION_HISTORY.md)、[阅读状态与迟到隔离](archived/READER_STATE_HISTORY.md) |
| 性能 | [读取与加载测量](archived/READER_PERFORMANCE_HISTORY.md)、[图片查看器测量](archived/epub-reading/IMAGE_VIEWER_PERFORMANCE_ACCEPTANCE.md)；测量仅适用于各自版本和环境 |
| 测试契约与维护成本 | [测试契约审计与后续处理](archived/TEST_CONTRACT_AUDIT.md)；保留 `71778715` 的隔离反事实、后续修复映射和阅读会话测量边界 |
| 工程、设备与发行 | [Windows、冻结包与测试维护](archived/ENGINEERING_HISTORY.md)、[beta 源码包与恢复验证](RELEASE_VALIDATION.md) |
| 未定设计与实验 | [学习方向备忘](archived/frontend-refresh/FUTURE_NOTES.md)、[研究索引](../../references/README.md)；候选方案不自动成为实施要求 |

重复的阶段任务书、API 快照和普通验收流水账已退出当前目录树，原文及附件可从整理前版本 `c586da95` 查回，操作见[Git 追溯](../DEVELOPMENT.md#检索实现规范与历史决定)。摘要保留理解结论所需的内容，不要求源码快照读者逐条恢复旧文档。

原书截图等私有资产仍在本机被忽略的目录，见[本机证据说明](archived/LOCAL_EVIDENCE.md)。历史临时路径不保证仍可访问；公共路径检查、私有证据检查与标题锚点的边界见[开发指南](../DEVELOPMENT.md#文档与检查基准)。
