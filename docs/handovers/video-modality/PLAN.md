# 视频模态实施计划（Timed-Text 与多模态底座）

> 状态：V0-A 已合入本地 `main`（`3b50ae7f`），验收与限制见 [V0-A 验收](V0A_ACCEPTANCE.md)；V0-B 的实施与验证见 [V0-B 验收](V0B_ACCEPTANCE.md)，V1 字幕导入与素材管理见 [V1 验收](V1_ACCEPTANCE.md)，系统路径选择接替 V0-B 的目录浏览弹窗，见[原生选择验收](NATIVE_PICKER_ACCEPTANCE.md)。下一切片为 V2。实施起点：`main`（`003a849f`）。
> 产品行为以 [PRD](../../PRD.md) 与 [领域术语](../../GLOSSARY.md) 为准；各切片验收后，将已落地的契约与实现细节回写至 [架构设计](../../ARCHITECTURE.md)、[阅读与导航](../../INFORMATION_ARCHITECTURE.md)、[技术选型](../../TECH_STACK.md) 与 [MVP 实施基线](../MVP_IMPLEMENTATION_BASELINE.md)。

本计划指导 Folio-J 引入本地视频模态，并在底层模型、文本分析、精确出处与播放控制上建立面向多模态（EPUB、视频及后续音频／漫画）的清晰接缝。

## 1. 目标与边界

### 本阶段纳入

- **素材形态**：本地视频（覆盖 MKV／MP4／WebM）配合外部日语字幕（ASS／SRT），支持单语日语、主副双文件及中日双语单文件（按 Style 分轨或 `\N` 双语行拆分）。
- **播放与即时学习**：浏览器内同步播放、DOM 双语主／副字幕层、逐句字幕侧栏、按句跳转与复读、字幕时间轴偏移微调、播放进度记忆、字幕即时查词（复用词典与 Sudachi 词法）。
- **核心学习闭环**：按单句或跨相邻连续字幕保存为 `Segment`（带精确出处与前后句自动语境预装）、从片段返回原视频时间戳、选句翻译（复用翻译队列与历史）。
- **Anki 制卡**：自动截取对应字幕区间的 MP3 音频与 JPEG 静态截图填入制卡草稿，支持在制卡界面按需截取短 MP4 视频片段，经现有 AnkiConnect 链路导出。
- **文本分析与检索**：复用 Sudachi 分词资产、文本统计（词次、词种、覆盖率曲线、汉字统计）、材料词表（点击回跳字幕时间戳）与剧内字幕／记录搜索。
- **基础体验升级**：统一使用系统窗口选择视频、字幕、媒体工具和启动数据路径；新增设置页本机媒体工具（`ffmpeg`／`ffprobe`）探测与路径配置。

### 明确不纳入

- 内置语音转写（ASR／Whisper）与无字幕自动生成字幕。
- 在线视频网站抓取、浏览器扩展联动或有声书专用流程。
- 音频模态的导入入口与播放界面（底层持久化与契约预留命名，现阶段不开放音频功能）。
- 新的剧集／合集层级或标签系统（本阶段沿用 `Source` 组织多集素材）。
- 完整随机访问的动态按需 HLS 分片服务（留作后续长片与多音轨增强）。

## 2. 面向未来的领域与存储架构

### 2.1 冷热分离与表结构拆分

字幕与学习记录体积小且属于核心学习资产，托管在 SQLite 内并随现有备份保留；视频大文件保留在用户磁盘，通过可变绑定引用，不入库、不进入备份包，也不因删除素材而被删除。

通过规范的 Alembic 增量迁移将 `materials` 拆为纯公共表与模态专有子表（命名同时覆盖未来音频模态，现阶段不新增音频业务代码）：

| 表 | 职责与核心字段 | 生命周期与不变式 |
| --- | --- | --- |
| `materials`（公共身份表，零大 BLOB） | `id`、`source_id`、`material_type`（现开放 `'book' \| 'video'`，未来可扩展 `'audio'`）、`title`、`metadata_revision`、`source_sha256`、`version_id`、`product_sha256`、`contract_version`、`created_at`、`deleted_at` | 活跃唯一索引按 `(source_id, material_type, source_sha256) WHERE deleted_at IS NULL`；`source_sha256` 对 EPUB 为原书字节摘要，对视频为导入字幕原始输入摘要。保留删除墓碑供历史出处引用。 |
| `epub_materials` | `material_id`（PK／FK）、`original_bytes`、`compiled_bundle`、`warnings` | 承接既有 EPUB 不可变存储（`contract_version = "epub-reading-v2"`）；增量迁移无损迁入存量 EPUB 数据。 |
| `timed_text_materials` | `material_id`（PK／FK）、`raw_bundle`、`compiled_bundle`、`warnings`、`duration_ms` | 承接不可变时间轴文本资产（`contract_version = "timed-text-v1"`），当前仅 `video` 写入，未来 `audio` 直接复用。 |
| `media_file_bindings` | `material_id`（PK／FK）、`media_path`、`media_fingerprint`、`probe_json`、`preferred_audio_stream`、`sync_offset_ms`、`binding_revision`、`updated_at` | 可选、可变本机媒体绑定。重绑路径、切换音轨或微调 `sync_offset_ms` 不改变 `version_id`，不破坏分词、统计与精确出处。 |
| `media_playback_positions` | `material_id`（PK／FK）、`position_ms`、`playback_rate`、`display_prefs_json`、`revision`、`updated_at` | 时间轴播放进度与呈现偏好，独立于 EPUB 的 `reading_positions`／`chapter_reading_positions`。`material_usage` 继续全模态共享。 |

### 2.2 四个核心深模块与 Seam

设计遵循 `.agents/skills/codebase-design/SKILL.md` 的深模块原则，把复杂度收在少量清晰 interface 后方：

1. **材料身份与内容装载（`MaterialIdentity` / `load_material_content`）**
   - 目录、使用状态、删除门禁、翻译可见性等公共流程只读 `MaterialIdentity`（来自轻量 `materials` 表），不再接触 EPUB BLOB 或分散书写 `defer(...)`。
   - 具体内容解包由模态 loader 按 `material_type` 分发返回不可变产物。
2. **统一文本学习接缝（`MaterialText`）**
   - 各模态提供两个最小能力：`text_resources() -> Sequence[TextResource]` 与 `navigation_targets(span: TextSpan) -> Iterator[NavigationTarget]`。
   - **字幕资源粒度**：每条规范化日语主字幕 Cue 对应一个 `TextResource`（`resource_id = cue_id`）。由此确保相同台词在不同时间出现不被 `nlp/statistics.py` 误去重、字符统计不受拼接分隔符污染、词表命中直接 O(1) 映射回 `cue_id` 与 `[start_ms, end_ms]`。
   - `nlp/tokenization.py`、`nlp/statistics.py`、`nlp/vocabulary.py` 与 `dictionary_lookup.py` 保持模态无关，直接复用。
3. **多态精确出处与导航投影（Discriminated Union）**
   - 精确出处、译文目标、词表出现项与目录出处摘要统一使用判别联合：EPUB 为 `epub_ranges_v1`，时间轴字幕为 `timed_text_v1`（包含有序 `cue_id`、cue 内码点半开范围 `start/end`、`exact`、`text_sha256`，以及派生时间区间 `[start_ms, end_ms]`）。
   - `timed_text_v1` 支持单条字幕局部选词及跨相邻连续字幕选句；旧 EPUB 数据在反序列化与幂等比对边界保持向后兼容，不破坏既有 `translations.accept` 与 Segment 收据语义。
   - 字幕出处核验独立于视频文件可用性：视频路径失联时，已入库字幕、Segment、译文与讲解继续完整可读。
4. **播放准备状态机（`PlaybackPlan`）**
   - 前端打开视频时向后端提交浏览器探测到的解码能力，后端结合 `ffprobe` 返回类型化播放计划：
     - `ready`：`mode = "direct"`（原生 HTTP Range 直出）或 `mode = "cached_mp4"`（命中本地代理缓存），附 `stream_url` 与音轨列表；
     - `preparing`：附 `job_id`、当前阶段说明与真实进度百分比（解析 FFmpeg `-progress`），准备期间字幕侧栏、查词与搜索立即可用；
     - `subtitle_only`：未绑定视频、文件失联、指纹变更或缺少 FFmpeg，附精确诊断原因与修复入口。
   - 未来若为超长高码率影片引入动态按需 HLS，仅需扩展 `mode = "hls"`，播放页与学习工具无需推倒重来。

## 3. 关键技术契约与安全约束

### 3.1 字幕解析与 `timed-text-v1` 格式

- **依赖引入**：后端引入 `pysubs2==1.8.0`（MIT 许可、支持 Python ≥ 3.9、零运行期传递依赖；锁定版本以兼容仓库 Python 3.11 基线）。不使用其 `plaintext` 与 `remove_miscellaneous_events`。
- **处理流水线**：原始字节 → 显式编码解码（优先 UTF-8 BOM／UTF-16 BOM／严格 UTF-8，回退可选 CP932 并在导入前预览确认，禁用静默替换）→ `pysubs2` 语法解析 → 自建 ASS 清洗器（区分 `\N`／`\n`／`\h`、完整识别 `{...}` 覆盖块、跟踪 `\p1` 绘图模式仅剔除绘图坐标、保留日语单字短句）→ 双语分轨（独立副文件 / 按 Style 分类勾选 / `\N` 双语行拆分预览）→ 整条 Cue 做 NFC 规范化 → 生成不可变 `timed-text-v1` 压缩包（含 `primary_cues` 与可选 `secondary_cues`）。
- **边界保护**：限制字幕文件体积、最大事件数与单行长度；仅 `primary_cues` 进入 `TextResource` 与精确出处，`secondary_cues` 作为参考译文轨独立呈现，不污染日语词频和汉字统计。

### 3.2 FFmpeg 探测、播放代理与 Anki 媒体切片

- **能力探测与降级**：视频入口始终开放。设置页提供自动 PATH 探测与手动指定 `ffmpeg`／`ffprobe` 可执行文件路径，并按本机实际编译结果动态探测可用编码器（`libx264`、`aac`、`libmp3lame`、`mjpeg` 等）。未配置 FFmpeg 时，浏览器原生可播 MP4／WebM 与纯字幕学习仍正常可用，需要 FFmpeg 的能力（MKV 代理、封面提取、Anki 切片）给出清晰提示与设置入口。
- **播放策略（MVP：A + C）**：
  - 优先能力确认后的原文件 HTTP Range 直出（A）；
  - 容器或音轨不兼容时，按需触发完整 MP4 缓存代理（C）：视频可直通时 `-c:v copy -c:a aac -b:a 160k -ac 2 -movflags +faststart`，视频不兼容时转码 H.264 8-bit `yuv420p` + AAC；写入独立缓存目录并按容量上限执行 LRU 淘汰（活跃播放保留租约，不进备份）。
- **Anki 切片契约**：统一基于「字幕时间 + `sync_offset_ms`」从**原媒体文件**截取，不做代理二次压缩。
  - 首期默认导出 MP3（单声道 96k，支持前后 padding）与 JPEG 截帧（默认字幕中点可微调，宽上限 1280px）；
  - 制卡浮窗提供显式按需按钮生成短 MP4 片段（受限时长与体积）；
  - 全部严格遵守现有 [Anki 接口契约](../../ARCHITECTURE.md#anki-单向导出接口)（单件 ≤ 11 MiB，单次总计 ≤ 24 MiB）。
- **进程与跨平台安全**：
  - 所有 `ffmpeg`／`ffprobe` 调用封装在独立工作线程的 `subprocess.Popen`（参数数组、禁止 shell、固定滤镜模板、限制本地文件输入协议、总超时与无进展超时、取消时主动终止回收），规避 Windows 下 Uvicorn `--reload` 使用 SelectorEventLoop 无法运行 `asyncio.create_subprocess_exec` 的限制。
  - 所有媒体读取与切片端点均只接收已登记的 `material_id`，由后端解析已绑定路径并核验普通文件，不开放任意路径读取。

### 3.3 本机路径选择与配对

- 仅当请求来自本机回环地址时允许访问；只返回目录项名称、类型（目录／文件）、大小与修改时间，支持按扩展名白名单过滤与同目录视频／字幕配对辅助，**不提供任何文件字节读取能力**。
- 启动页与主应用共用原生选择服务并保留手动路径。目录元信息查询供视频与字幕配对，具体契约见[本机目录与媒体工具服务](../../ARCHITECTURE.md#本机目录与媒体工具服务)。

### 3.4 备份校验与删除清理

- **[backup.py](../../../backend/src/app/backup.py)**：`_check_database` 按数据库 revision 与 `material_type` 分别校验：`book` 校验 `epub_materials`，`video` 校验 `timed_text_materials` 的产物摘要、协议版本与结构；旧 revision 备份在迁移前仍按原表结构校验。本机视频路径与派生缓存不进入备份清单，外部视频缺失不判定数据库损坏。
- **[material_cleanup.py](../../../backend/src/app/services/material_cleanup.py)**：统一在单事务内标记 `materials.deleted_at`，按模态清理 `epub_materials` 或 `timed_text_materials`、`media_file_bindings`、`media_playback_positions` 以及共享的封面、使用状态与分词资产，保留公共墓碑与历史出处；提交后异步清理对应磁盘播放代理缓存，**绝不删除路径指向的用户原始视频文件**。

## 4. 分阶段实施切片与验收标准

每个切片对应一条从最新 `main` 切出的独立 `codex/*` 分支，遵循「实施 → 独立 CR → `just lint`／`just test`／`just check-docs`／浏览器验证 → 合入 `main`」节奏。

| 切片 | 目标范围 | 关键交付与退出标准 |
| --- | --- | --- |
| **V0-A** | 多模态材料底座与文本接缝重构 | Alembic 增量迁移（拆出 `epub_materials`，新建 `timed_text_materials`、`media_file_bindings`、`media_playback_positions`，`materials` 加 `material_type`）；抽离 `MaterialIdentity`／`MaterialText` 接缝；适配 `backup.py`（含旧版备份恢复回归）与 `material_cleanup.py`。全部既有 EPUB 行为与测试零回归。 |
| **V0-B** | 本机路径选择与媒体工具设置 | 系统选择窗口用于启动页与主应用，回环受限目录查询用于配对；设置页新增「媒体工具」分类，实现 `ffmpeg`／`ffprobe` 自动探测、手动路径保存与可用编码器诊断（Windows／macOS 子进程线程化封装）。 |
| **V1** | 字幕解析引擎、视频导入与素材库接入 | 引入 `pysubs2==1.8.0` 与自建 ASS／SRT 清洗／双语分轨引擎（含单元测试与脏样例回归）；实现字幕分轨预览与视频导入 API（含抽样指纹）；解锁素材库「视频」页签、视频导入弹窗（支持同目录配对）、视频详情与删除清理闭环；同步 `just gen-api`。 |
| **V2** | 播放器、MKV 代理播放与字幕即时查词 | 实现 `ffprobe` 探测、`PlaybackPlan` 状态机、A／C 播放代理与 LRU 缓存；前端 `/materials/:id` 模态分发与视频播放器（DOM 双语字幕、逐句侧栏、按句跳转、单句复读、盲听显隐、`sync_offset_ms` 微调、播放进度记忆、视频失联降级与路径重绑）；接入现有 `Dictionary` 即时查词浮卡与 Sudachi 词法。 |
| **V3** | 多态精确出处、Segment 保存与选句翻译 | 落实 `epub_ranges_v1`／`timed_text_v1` 判别联合与兼容边界；支持单句／跨相邻连续字幕保存 Segment、前后句自动语境预装、字幕参考译文可选预填、片段详情返回原视频时间戳；打通视频选句翻译与历史回看。 |
| **V4** | 视频 Anki 制卡（MP3 + JPEG + 可选短 MP4） | 解耦前端 `AnkiComposer` 对 EPUB 章节的依赖；实现后端按 `material_id` + 字幕区间截取 MP3（可调 padding）、JPEG 截帧（可调时刻）及按需短 MP4 切片；在播放器内打通制卡浮窗预览与 AnkiConnect 发送。 |
| **V5** | 文本统计、材料词表与剧内字幕搜索 | 打通视频详情的文本统计与覆盖曲线、材料词汇页（点击出现项直跳视频对应字幕时间戳并高亮）及剧内字幕／片段／译文搜索；补齐整套长期规范文档与实施基线更新。 |

## 5. 协作与验收约束

- **不越权修改规范与历史**：每个切片改动后端 Schema 后运行 `just gen-api` 提交生成类型；禁止测试访问真实网络或外部大模型；FFmpeg 单元测试用合成极短媒体或受控 mock，真实 MKV 端到端播放在浏览器实机验证中单独记录。
- **文档回写时机**：本计划在全部切片完成前作为活动阶段入口；每完成一个切片，同步记录验收结果并在对应规范（`ARCHITECTURE.md`、`INFORMATION_ARCHITECTURE.md`、`TECH_STACK.md`、`PRD.md`、`MVP_IMPLEMENTATION_BASELINE.md`）更新已交付事实。
