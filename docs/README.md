# 文档导航

首次了解项目见[项目首页](../README.md)。本目录包含使用与开发指南、长期规范；阶段安排、重要设计依据与验证摘要放在 `handovers/`。下表按需要确认的问题导航，参与开发前先读仓库根目录的 [AGENTS.md](../AGENTS.md)。

| 想确认的问题 | 负责文档 | 维护边界 |
|---|---|---|
| 如何使用、修改与再分发项目 | [授权声明](../COPYING.md)、[许可证全文](../LICENSE) | AGPL-3.0-or-later、第三方材料与用户内容边界、对应源码提供 |
| 如何阅读、观看视频、设置模型和保存讲解 | [使用指南](USAGE.md)、[视频操作](USAGE.md#导入和管理视频) | 日常操作、播放恢复、模型调用与费用、应用配置 |
| 如何准备开发环境、执行检查和生成快照 | [开发指南](DEVELOPMENT.md) | 依赖版本、开发命令、API 生成与快照工具 |
| 如何试用 Windows 并记录实机结果 | [Windows 验收清单](handovers/WINDOWS_ACCEPTANCE.md) | Windows 11 x64、PowerShell、Chrome／Edge 的实验性范围、操作与待验项目 |
| 怎样验证重启后能找回讲解并返回原句 | [真实学习闭环验收](DEVELOPMENT.md#真实学习闭环验收) | 仓库合成 EPUB、临时数据库和浏览器操作步骤 |
| 如何保留数据、升级和恢复旧库 | [升级与备份](UPGRADING.md) | 数据与 API 密钥备份、迁移入口、旧开发库处理边界 |
| 为什么做、长期怎样演进 | [PRODUCT_DIRECTION.md](PRODUCT_DIRECTION.md) | 动机、取舍与待验证设想；方向不自动成为实施要求 |
| 怎样把书籍或视频选区导出到 Anki | [EPUB 制卡](USAGE.md#在阅读器中制作-anki-卡片) · [视频字幕制卡](USAGE.md#用视频字幕制作-anki-卡片) | 连接、取材、媒体与发送；[接口契约](ARCHITECTURE.md#anki-单向导出接口) · [实机验收](handovers/anki/READER_EXPORT.md#后续实机验收) |
| 文本处理与学习资料如何解耦 | [文本分析与统计契约](ARCHITECTURE.md#314-文本分析与统计契约)、[文本与资料历史设计](handovers/archived/text-study/ACCEPTANCE.md#切片依赖与范围) | 现行契约由架构与 PRD 维护；主题摘要保留切片依赖、实施依据与验证结论，当前交付状态见实施基线 |
| 怎样按词性、词频、词形或读音查看一本书的词汇并返回原文 | [材料词汇页](INFORMATION_ARCHITECTURE.md#材料词汇页)、[使用指南](USAGE.md#词汇统计与检索) | 页面、筛选与返回规则由阅读与导航维护，频次与身份口径见 [PRD 材料词汇](PRD.md#材料词汇)与[统计契约](ARCHITECTURE.md#314-文本分析与统计契约)，验证范围见[历史验证](handovers/archived/reading-practice/ACCEPTANCE.md#材料词汇与自动统计) |
| 如何导入词典并在 EPUB、片段讲解和词卡里查词 | [使用步骤](USAGE.md#即时查词) | 原文与词卡操作见使用指南，范围与验收见[首轮试读记录](handovers/archived/epub-reading/DICTIONARY_PLAN.md)，后续验证见[EPUB 阶段入口](handovers/epub-reading/README.md#即时查词试读) |
| EPUB 阅读与学习衔接如何继续推进 | [EPUB 原生阅读阶段](handovers/epub-reading/README.md) | 切片顺序、准备条件，以及注音、选区学习、材料对话和讲解形成的边界 |
| 视频学习链路如何继续推进 | [视频计划](handovers/video-modality/PLAN.md) | 精确出处、片段与翻译、Anki 媒体制卡、统计和检索 |
| 如何在本书中搜索原文、片段、译文与书签 | [搜索交互](INFORMATION_ARCHITECTURE.md#本书搜索)、[使用指南](USAGE.md#目录搜索与书签) | 独立入口、分组、筛选、定位及会话恢复，交付状态见实施基线，验证范围见[搜索验收](handovers/archived/reading-practice/ACCEPTANCE.md#本书搜索) |
| 阅读实践还有哪些候选与验证事项 | [实际阅读评测计划](handovers/reading-practice/PLAN.md) | 复制与书签扩展、阅读设置迁移、编辑与保存保护、搜索的设备与性能验证 |
| 阅读设置如何分组，作用域与保存方式如何表达 | [阅读设置交互](INFORMATION_ARCHITECTURE.md#阅读设置分组与会话)、[历史结构调查](handovers/archived/reading-practice/ACCEPTANCE.md#阅读设置结构与会话) | 现行分组、保存范围与会话规则由阅读与导航维护；历史资料保留调查与低保真记录，未决迁移候选由阅读评测计划承接 |
| 目录、书籍管理、阅读器和注音有哪些现行契约 | [目录与书籍管理](INFORMATION_ARCHITECTURE.md#素材库与来源空间)、[阅读器](INFORMATION_ARCHITECTURE.md#阅读器-r11)、[编译与存储](ARCHITECTURE.md#epub-编译与存储格式)、[删除与清理](ARCHITECTURE.md#材料删除与来源清理)、[注音发布](ARCHITECTURE.md#注音代次发布与呈现) | 服务接口、缓存与发布机制、页面操作及状态恢复；验收限制从实施基线查找 |
| 首轮承诺什么行为、哪些决定未定 | [PRD.md](PRD.md) | 范围、产品行为、内容保护、验收与 `[TBD-xx]`；决定依据链接原始方案和验收，P0 不表示已经交付 |
| 名词指什么、身份与引用如何区分 | [GLOSSARY.md](GLOSSARY.md) | 定义、不变式、词表和反例；完整操作流程引用 PRD |
| 系统如何保证已确认行为 | [ARCHITECTURE.md](ARCHITECTURE.md) | 模型、执行校验、事务与恢复机制；未来草图明确标识 |
| 视觉基线、应用主题与阅读配色如何维护 | [设计系统](DESIGN_SYSTEM.md) | 现有视觉、颜色作用域与语义变量使用规则；实际色值由代码维护 |
| 当前内容如何找到、打开、参照与返回，界面怎样操作和呈现 | [INFORMATION_ARCHITECTURE.md](INFORMATION_ARCHITECTURE.md) | 页面职责、路由、焦点与快捷键、临时 UI 状态及具体表现参数 |
| 选了哪些技术、为什么 | [TECH_STACK.md](TECH_STACK.md) | 选型、采用状态、分发及明确不选的方案；执行细节引用架构 |
| 已做到哪里、首轮还缺什么 | [MVP 实施基线](handovers/MVP_IMPLEMENTATION_BASELINE.md) | 当前交付与提交状态、实现差额、未落实契约与验收入口 |
| 当时为什么这样决定、证据和限制是什么 | [阶段归档](handovers/README.md#archived)、[研究材料](../references/README.md)、[检索与 Git 追溯](DEVELOPMENT.md#检索实现规范与历史决定) | 保留的设计与验证结论、提交取舍和原件追溯；历史依据按当时范围理解，现行规则查负责规范 |

产品决定由 PRD 维护，当前交付状态由实施基线维护，阶段资料与历史证据从 [handovers/](handovers/README.md)查找。文档维护流程与写作规则见 [AGENTS 的文档维护入口](../AGENTS.md#文档维护)。
