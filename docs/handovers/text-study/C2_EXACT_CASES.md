# C2 固定样例与原生选区

[PRD 相邻语境预装](../../PRD.md#相邻语境预装)维护默认值与用户行为，[架构](../../ARCHITECTURE.md#精确出处与相邻语境)维护预算与出处契约。其他回归见[文本与资料回归入口](TEST_MATRIX.md)。

## 句界规则 `context-sentences-v1`

- 在章内 NFC 定位正文上识别句界。句末字符为 `。！？!?`，连续出现时与紧随的闭合符号 `」』）)]】〉》”’` 合为一组；句末字符与闭合符号可交替连续出现，均归入同一句。其后的空白归入前句。没有终止标点时以 LF 分段，连续空白及 CRLF 一并归入上一段。章首空白并入第一句，纯空白不独立计句。
- 以标点分句，不对引语做语法推断。ASCII 句点和省略号不作终止符，part、文本 DOM 节点、视觉换行和分词技术块也不截断句子。
- 从已确定的句界取目标两侧，纯空白残部并入该侧最近的外侧非空句。只有纯空白时结果为空且不截断。整理副本使用 Unicode White_Space，FEFF、零宽字符与变体选择符保留。

## 固定数据

[c2-context-cases.json](../../../frontend/src/materials/fixtures/c2-context-cases.json) 保留逐字句界、码点坐标、两侧结果及截断预期。[`study-context.test.ts`](../../../frontend/src/materials/study-context.test.ts) 核对全部 `sentences`、`contexts` 与 `chapter_cases`，并深比较调用前后的正文、预算与出处。[`reader-origin.test.ts`](../../../frontend/src/materials/reader-origin.test.ts) 用同一 `chapter_cases` 校验全部高亮区间和首个导航位置。

## Unicode 原生选区与回读

[`reader-selection.test.ts`](../../../frontend/src/materials/reader-selection.test.ts) 保留 U1–U6、U8–U9 的具体 DOM、UTF-16 端点和精确预期，覆盖正反方向、元素子节点下标、全局 NFC、ruby、非 BMP 与失效 frame。使用同章多资源 API fixture 验证跨资源原处回读，原生拖选限单 iframe。

需联验原生输入时，在同一正文的 emoji、分解组合字及 ruby 基字上分别前后拖选。切换全量注音、显隐、横竖排、字号及行距后重新划选，核对快照、码点和回读高亮保持一致。尝试空选、跨 iframe 或旧 frame，确认无部分提交。任一目标 frame 无法呈现时，应保留确切目标供重试，完成呈现后再保存位置或消费返回点。历史审查修正的空白残部、元素端点及设备限制见 [C2 验收](../archived/text-study/ACCEPTANCE.md#c2-阅读选区与资料往返)。
