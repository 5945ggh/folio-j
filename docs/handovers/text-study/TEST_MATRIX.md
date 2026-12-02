# 文本与资料回归入口

用 `just test` 运行离线后端和前端逻辑测试，用 `just test-browser` 运行隔离 Chrome 场景。产品要求见 [PRD](../../PRD.md)、[架构](../../ARCHITECTURE.md)与[阅读交互](../../INFORMATION_ARCHITECTURE.md#选区与资料往返)。历史交付结果见[文本与资料验收](../archived/text-study/ACCEPTANCE.md)。

## 文本分析、统计与讲解

| 原切片 | 验证内容与入口 |
| --- | --- |
| B1 文本分析 | 正文、非 BMP、兼容字符、空资源、技术分块和偏移见[固定分词结果](../../../backend/tests/test_tokenization_baseline.py)、[分词逻辑](../../../backend/tests/test_tokenization.py)、[分词资产校验](../../../backend/tests/test_readings_assets.py)。重复 spine、同结果重建、失败保留、代次隔离和删除门禁见[分词发布](../../../backend/tests/test_material_readings.py)、[已删材料](../../../backend/tests/test_material_deletion.py)。 |
| B2 统计口径 | 猫、犬、鸟手算样例及身份去重、正／零跨度、词典形、Unicode 汉字、空态和有界覆盖率曲线见[统计逻辑](../../../backend/tests/test_statistics.py)。元信息变化、分词代次、并发合并、容量与失败重试见[统计接口](../../../backend/tests/test_material_statistics.py)、[计算资源管理](../../../backend/tests/test_statistics_runtime.py)。详情与词汇入口见[材料词汇浏览器测试](../../../frontend/browser-tests/material-vocabulary.tsx)。 |
| A1 阅读与讨论 | 无模型配置直达确切修订、暂离保留草稿和后续工作台状态见[讲解阅读](../../../frontend/browser-tests/analysis-reading.tsx)、[工作台活动](../../../frontend/browser-tests/workbench-activity.tsx)。 |
| A2 人工保存与全文修订 | 原文、人工全文和 Agent 块编辑竞争，同键重试与冲突，无变化保存、失败回滚、原文固定和旧回执兼容见[人工讲解接口](../../../backend/tests/test_manual_analyses.py)。 |
| C1 持久出处 | 同章连续多范围归一、重复 spine、跨章／跨来源、NFC 组装、幂等和删除竞争见[出处接口](../../../backend/tests/test_segment_provenance.py)。默认保留及可选清理关联资料见[删除回归](../../../backend/tests/test_material_learning_deletion.py)。 |

## C2 自动预装语境

| 原样例 | 验证内容与入口 |
| --- | --- |
| C2-01、12、13 | 固定提交目标、保存与核实见[选区保存浏览器测试](../../../frontend/browser-tests/record-saving.tsx)，已有片段的显式选用、出处拒绝及回滚见[出处接口](../../../backend/tests/test_segment_provenance.py)。 |
| C2-02–08、16、18 | 双侧句数和码点预算、零与无效值、近端裁切、句间空白、NFC、章内资源组装和确切回读见[C2 固定样例](C2_EXACT_CASES.md)。配置输入与持久化见[语境偏好接口](../../../backend/tests/test_segment_context_settings.py)。 |
| C2-09–11、14、17 | 编辑及清空保护、目标和重试身份、手填上限见[草稿状态测试](../../../frontend/src/materials/study-draft.test.ts)。实际清空按钮与迟到预填见[浏览器语境场景](../../../frontend/browser-tests/main.tsx)，设置往返见[设置回归](../../../frontend/browser-tests/settings-return.tsx)。 |
| C2-15 | 保存不调用模型、任务冻结实际已保存语境、后续修改仅影响新任务见[持久输入快照](../../../backend/tests/test_material_context_snapshot.py)。 |

人工联验补充以下组合场景。

- 新建草稿时关闭默认预装，调整本次预算后显式摘录。已编辑的文字在用户确认替换前保留，换目标后旧结果失效。核对下一份草稿及刷新后仍使用已保存默认值。显式选用已有 Segment 后核对其前后文。
- 模拟语境读取失败，确认目标仍可重试、手填或以空语境保存。换成出处失配或材料已删除后，确认同样的保存操作拒绝提交，随后用有效材料复查正常路径。

## C2 阅读标记与只读出处

| 验证内容 | 入口 |
| --- | --- |
| 原生选区、书签及记录高亮、跨资源回读、布局变更、阅读准备失败后重试 | [C2 固定样例](C2_EXACT_CASES.md)、[记录与标记](../../../frontend/browser-tests/chapter-records.tsx)、[排版切换](../../../frontend/browser-tests/reader-layout-switch.tsx)、[出处准备失败](../../../frontend/browser-tests/segment-origin-stability.tsx) |
| 真实留白与命中区、聚合入口、开合与焦点、译文与片段直达 | [页边几何](../../../frontend/src/materials/study-margin.test.ts)、[真实页边入口](../../../frontend/browser-tests/margin-record-targets.tsx)、[本章记录及预览](../../../frontend/browser-tests/chapter-records.tsx) |
| 过百条记录、空游标页、分页前拒绝公布半份标记、两项显示偏好与旧值升级 | [片段列表接口](../../../backend/tests/test_material_chapter_segments.py)、[标记分页](../../../frontend/src/materials/study-marks.test.ts)、[译文及本章记录](../../../frontend/src/materials/chapter-records.test.ts)、[显示偏好](../../../frontend/src/materials/preferences.test.ts) |
| 改名、删除、失效版本、NFC 与重复 spine 下的兼容百分比，界面的结构化章名和只读历史呈现 | [出处接口](../../../backend/tests/test_segment_provenance.py)、[片段资料浏览器测试](../../../frontend/browser-tests/segment-materials.tsx) |

涉及标记或草稿时，按影响联验正文轻点、拖选、双击、键盘扩选与复制，横竖排下的 ruby 和独立搜索高亮，切章以后迟到 frame 与删除结果，以及成功保存后的阅读位置、焦点和提示。复核显示偏好在换书、刷新和跨标签同步时的独立性。在窄屏验证没有可用页边留白时仍可从本章记录进入。涉及统计详情时，另观察加载、空态和失败回退是否影响返回目录或触发阅读准备。现行呈现见[片段标记和页边入口](../../INFORMATION_ARCHITECTURE.md#片段标记与页边入口)，历史观察见[阅读标记、语境与保存表单](../archived/text-study/ACCEPTANCE.md#阅读标记语境与保存表单)。
