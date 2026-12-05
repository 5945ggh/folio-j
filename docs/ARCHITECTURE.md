# 架构设计

> 草案 v0.3。本文维护模型、模块、执行机制与不变式，未来草图单独标明。配套文档：[PRD.md](PRD.md)、[TECH_STACK.md](TECH_STACK.md)、[GLOSSARY.md](GLOSSARY.md)。`[TBD-xx]` 编号与 PRD 一致。
> 当前交付状态与验收入口见 [MVP 实施基线](handovers/MVP_IMPLEMENTATION_BASELINE.md)；接口以代码、模板和生成 OpenAPI 为准。

## 1. 总览

```mermaid
flowchart LR
  UI[React SPA] -- REST / 轮询 --> API[FastAPI 路由]
  API --> SVC[服务层]
  SVC --> CTX[上下文管理器]
  SVC --> NORM[规范化器]
  SVC -. 未来 .-> EXT[提取器]
  SVC --> CHAT[讨论服务]
  SVC --> JOBS[Job 队列 + Worker]
  SVC --> MAT[材料与阅读服务]
  SVC --> CAT[目录与使用状态]
  CTX --> PROMPTS[(prompts/*.j2)]
  JOBS --> LLM[LLM 层]
  CHAT --> LLM
  LLM --> PROV[OpenAI-compatible providers]
  SVC --> DB[(SQLite)]
  JOBS --> DB
  MAT --> DB
  CAT --> DB
```

分层规则：

- **路由层**只负责参数校验、调用服务层和序列化返回，不包含业务逻辑。
- **服务层**负责编排业务数据写入（Job worker 通过服务层写入）；服务／Job执行层负责持久记录每次经LLM层发起的调用及其Run。
- **LLM 层**是唯一允许发起模型请求的地方。适配器负责协议与流式输出；服务／Job执行层在调用前后持久记录Run并协调预算。当前SDK关闭自动重试（`max_retries=0`），本地开发缓存尚未实现。
- **规范化器**是纯函数，不访问数据库，也不访问网络。

## 2. 核心数据流

当前有两条内容路径：Source 下的 Material 承载 EPUB 阅读，Segment 承载片段讨论与讲解。材料中的选区学习和材料对话按 [PRD 4.7](PRD.md#47-当前-epub-阶段安排)接入。下图同时标出已有关系与未来的 Occurrence 路径。

```mermaid
flowchart LR
  Source --> Segment
  Source --> Material[EPUB Material]
  Material --> Position[ReadingPosition]
  Material --> ChapterPosition[ChapterReadingPosition]
  Material --> Usage[MaterialUsage]
  Material --> Cover[MaterialCover 缓存]
  Segment --> ChatThread[独立讨论线程]
  Segment --> Analysis[多份自足 Analysis]
  Analysis --> Revision[不可变 AnalysisRevision]
  Revision --> Section[Section]
  Segment -. 未来 .-> Occurrence[Occurrence]
  Section -. 未来 .-> Occurrence
  ChatThread -. 明确保存意图、整理后 .-> Analysis
  Revision -. 可选批量提取 .-> Occurrence
```

讨论、成果保存和条目整理的产品路径见[PRD 6.3–6.5](PRD.md#63-形成并阅读讲解)。实现以Segment为共同归属：新建Analysis创建独立身份，编辑已有Analysis创建不可变Revision；Occurrence须定位目标原文并引用实际保存的Revision／Section，历史引用不漂移。当前Analysis已实现，Occurrence和可选提取尚未实现；用户直接整理不伪造Run。

删除范围及用户确认见[PRD F2](PRD.md#f2-source-与片段)。当前 Source／Material／Segment／Analysis 使用 deleted_at 逻辑删除，相关事务和迟到结果检查阻止内容重新可见；独立 Material 删除默认保留 Source、Segment 及其学习内容，可按本书精确出处一并删除片段及其学习内容。Section 删除只在新修订中移除。Occurrence 关联删除与最终物理清理仍待其持久化契约落实。

## 3. 领域模型

当前模型覆盖 Source／Segment、设置与模型验证、讨论与 Analysis，以及材料、阅读位置、使用状态、封面缓存和独立翻译。来源与片段的公开字段见[生成的 OpenAPI](../backend/openapi.json)，Analysis 执行见第 3.5 节，材料与目录见第 3.1 节，翻译见第 4.8 节。

设置按界面分组保存：`PATCH /api/settings` 接收完整的可选 profile 分组和字段可选的 defaults，仅校验、更新明确提交的字段；同次 profile 与 defaults 在一个事务提交，失败不部分写入。省略字段保留存量值，模型及预设身份显式 null 表示清除。既有 PUT 接口保留完整替换契约。验证历史按 Run 中保存的 Provider／登记模型身份及状态过滤后分页，不依赖配置仍然存在；只返回未软删的 verification Run。

Source、Material、Segment 使用 `deleted_at` 逻辑删除；删除来源在同一写事务中标记来源、所属材料及学习内容，并清理全部下属材料的托管副本与派生阅读数据，具体范围见第 3.1 节。独立材料删除保留 Material 身份墓碑并清理其托管副本及派生阅读数据，默认保留学习积累。显式选择一并删除时，同事务处理精确关联片段及其讲解、讨论和任务，具体规则见第 3.1 节。独立翻译任务按第 4.8 节撤销。接受问答、成功保存持久讲解或建立精确材料出处时，在对应短写事务中首次设置 `text_locked_at`；共同保护函数不提交事务、不递增片段记录 revision，也不重写已有锁定时间。原文编辑、来源／片段删除共用事务校验边界。

数据库生命周期由应用 lifespan 管理。`0001_schema_baseline` 以固定 Alembic DDL 建立原有 28 张业务表，包括材料软删除与活跃材料部分唯一索引、精确出处、语境设置及翻译表；`0002_context_copy_settings` 新增独立复制设置表，`0003_material_bookmarks` 新增位置书签表，`0004_translation_reader_removal` 为翻译任务新增可空的阅读移除时间，随后 `0005_anki_settings` 新增 Anki 连接设置和个人导出配置表，`0006_multimodal_materials` 拆出 EPUB 内容并新增时间轴文本、媒体绑定和播放进度表，`0007_media_tool_settings` 新增媒体工具路径设置单例，`0008_media_binding_revisions` 保存解绑后的最后修订号，`0009_video_catalog_subtitles` 为目录保存字幕轨数，`0010_remove_analysis_model` 删除已停用的默认讲解模型字段。当前 head 共 38 张业务表。空库顺序执行十份脚本，既有基线库只执行新增脚本；版本脚本不导入运行时 ORM，也不调用自动建表。旧开发阶段的回填、批量重建及中间 revision 已移除，历史编号与当时的数据保护事实保留在阶段验收中。

迁移与应用读取同一配置的数据库路径，连接始终启用外键。迁移使用显式 `BEGIN IMMEDIATE` 与事务性 DDL，提交前执行全库 `foreign_key_check`；执行或校验失败会回滚 DDL、数据及版本记录。初始基线支持显式完整降级到 base，该操作删除全部应用表，包含自引用历史的降级回归已通过。`just dev`／`just start` 先执行迁移，不自动删库或修改版本标签。需保留日常数据或发布第一版后继续维护增量升级路径；旧开发库边界见[升级与备份](UPGRADING.md#当前迁移基线)，等价性及本机对齐证据见[迁移基线验收](handovers/archived/STORAGE_HISTORY.md#开发期迁移基线)。

### 本机目录与媒体工具服务

`POST /api/local-fs/pick` 与无需数据库的 `POST /_startup/fs/pick` 共用 `services/native_picker.py`。启动页额外检查 Origin 与 token。服务接收文件／目录模式、标题、初始路径与扩展名，返回经类型和扩展名核验的绝对路径或系统取消。平台 Adapter 生成固定命令并解析结果。服务进程只允许一个活跃选择，竞争请求立即返回 409。网页中止、请求协程取消、应用退出及十分钟总超时均停止子进程，回收进程树后才释放执行权。超时返回 504，缺少桌面工具、启动或执行失败返回 503。

`GET /api/local-fs/list` 为选定的本机视频查询同目录字幕候选。`services/local_fs.py` 在线程中解析本机路径、检查权限并筛选扩展名，按目录优先排序，最多返回 2000 项元信息。

文件选择、同目录查询和三条[视频制卡切片路由](#anki-单向导出接口)共用回环访问校验，检查真实 ASGI peer 和请求来源，不信任转发头；官方启动器和开发服务禁用 Uvicorn proxy headers。测试显式指定回环 ASGI client，不在生产代码放行测试主机名。

`media_tool_settings` 以 `id = 1` 保存可空的 `ffmpeg_path`／`ffprobe_path`、`revision` 和 `updated_at`。`GET/PUT /api/settings/media-tools` 读取与 CAS 保存整组路径，空值恢复自动查找；`POST /api/settings/media-tools/probe` 无 body 时检测当前配置，有 body 时检测临时路径而不写库。页面检测已保存配置时附带 `expected_revision`，服务读取配置快照后核对版本，不匹配则返回 409，页面重新读取配置再检测，避免将另一配置的结果显示在旧路径旁。跨系统恢复的已保存路径直接进入工具诊断；新草稿仍按当前平台校验路径。探测结果不持久化，配置随主数据库备份，不备份工具可执行文件。

`services/media_tools.py` 集中解析自定义路径、PATH 与同目录 FFprobe，执行固定版本及编码器命令并汇总能力。工作线程使用参数数组调用 `subprocess.Popen`，禁止 shell，有界捕获输出，不使用 asyncio 子进程 API。每次命令独立管理进程树：POSIX 创建独立进程组，结束时先清理组内派生进程再回收组长；Windows 先挂起创建、加入独立 Job Object 后恢复执行，退出时关闭 Job，覆盖成功、失败、超时和取消。Windows Job 定义由后端与开发启动器共用。编码器按实际 `ffmpeg -hide_banner -encoders` 输出识别，不由工具存在推定可用。四项能力为 MKV 代理准备、H.264/AAC 视频转码、MP3 音频切片与 JPEG 截帧；仅表示所需工具与编码器已探测，不代表已验证媒体输入或播放器支持。

### 3.1 实体

本机应用与离线备份通过 `platform_io` 共用数据库旁的内核排他锁，POSIX 使用 `flock`，Windows 使用 `msvcrt` 字节范围锁；锁文件保留，句柄关闭或进程退出即释放。应用初始化、后台任务与资源关闭全部完成后才释放锁。备份先校验并刷写暂存文件，再以平台对应的目录重命名发布；目标必须是新目录。Windows 锁与备份检查能重定向路径的 reparse tag，普通云占位或压缩标记可通过。词典发布和新库发布共用不覆盖文件的操作；Windows 在同卷重命名，macOS 和 Linux 优先使用排他重命名，无法使用时要求卷支持硬链接。离线备份仅对同一词典目录内可证明为同一文件的正式索引与发布暂存名配对，只保存正式索引快照。Windows 保留文件内容刷盘，目录元数据没有与 POSIX `fsync` 等价的保证；本机单用户权限由用户目录继承，不额外设置 ACL。操作与验证限制见[升级与备份](UPGRADING.md)及 [Windows 验收](handovers/WINDOWS_ACCEPTANCE.md)。

Windows 开发模式由 `scripts/dev_reload.py` 用共享进程事件请求 Uvicorn worker 停止，热重载与正常退出均等待旧 worker 完成 ASGI 资源清理。启动器的信号处理器只记录本次停止请求，由监控循环进入关闭流程；连续请求不会抛出异常打断清理。正常关闭时等待后端完成，前端保留有限等待；异常结束启动器时，由 Job Object 清理剩余进程。停止标记与共享事件只控制当前启动器及 worker，不持久化应用状态。

#### 实体身份与字段

Source、Segment、Material、Analysis 等独立记录使用 ULID 身份；Profile／Defaults 为单例整数主键，全书阅读位置、使用状态与封面以 `material_id` 为主键，各章位置以 `material_id` + `chapter_id` 为主键。下表概述已实现实体及 Occurrence 的未来草图，字段以 ORM 和生成 DTO 为准。模型位于 `models.py`、`settings_models.py`、`chat_models.py`、`analysis_models.py` 、`material_models.py` 与 `segment_context_models.py`。

| 实体 | 关键字段／关系 | 说明 |
|---|---|---|
| 学习背景（`Profile`） | `native_language`、`explain_language`、`level_note` | 单用户学习背景 |
| 讲解预设（`Style`） | `name`、`body_md` | 命名预设，默认选择由 `Defaults.style_id` 维护 |
| `Defaults` | 对话与提取模型 ID、`style_id`、`permission_mode` | 新操作与新线程采用的默认设置 |
| `SegmentContextSettings` | enabled、两侧句数／字符上限、revision | 独立单例，版本条件保存；读取缺省不写库 |
| `ContextCopySettings` | include_source、两侧句数／字符上限、revision | 独立复制偏好单例，完整配置后写生效；revision 用于缓存排序，读取缺省不写库 |
| `SegmentMaterialProvenance` | segment_id、material_id、version_id、范围 payload、请求身份及请求依据 | 一对一精确出处与创建凭据，材料删除后保留 |
| `Source` | `title`、`note`、来源描述 | 用户声明的来源范围；未来可容纳不同形式的输入，不等于文件或 Collection |
| `Segment` | `source_id`、`text`、译文、语境、备注、听写、`source_ref`、`text_locked_at` | 学习目标原文入库做 NFC；`source_ref` 为自由文本出处，精确材料出处经独立关系保存；片段分词数据待后续接入 |
| `Material` | `source_id`、`material_type`、标题、源字节摘要、`version_id`、产物摘要、契约版本 | 零大 BLOB 的公共身份表；同 Source、同模态、同源字节的活跃材料复用身份，删除后保留墓碑 |
| `EpubMaterial` | `material_id` PK/FK、`original_bytes`、`compiled_bundle`、`warnings` | EPUB 不可变内容，增量迁移保留原字节与编译包 |
| `TimedTextMaterial` | `material_id` PK/FK、`raw_bundle`、`compiled_bundle`、`warnings`、`duration_ms`、`subtitle_tracks` | 视频不可变字幕资产；时长覆盖两轨全部 Cue |
| `MediaFileBinding` | `material_id` PK/FK、本机路径、指纹、探测 JSON、首选音轨、同步偏移、绑定 revision、更新时间 | 可选媒体绑定，变更不改变材料版本；不托管外部文件 |
| `MediaPlaybackPosition` | `material_id` PK/FK、毫秒位置、倍速、呈现偏好 JSON、revision、更新时间 | 独立于 EPUB 阅读位置的时间轴播放状态底座 |
| `MaterialCustomCover` | `material_id`、媒体类型、用户上传图片字节 | 持久展示覆盖，独立于可重建封面缓存；信息修订由 Material 的 `metadata_revision` 管理 |
| `ReadingPosition` | `material_id`、`revision`、位置与三项阅读设置的 `payload`、`updated_at` | 每材料最多一条，按条件版本更新；位置绑定具体版本、章、part 和资源 |
| `MaterialBookmark` | material_id、version_id、position、chapter_title、excerpt、note、request_id、revision、deleted_at | 独立持久回访点；书中排序字段由验证后的原文和图片位置派生，材料删除后保留并隐藏 |
| `ChapterReadingPosition` | `material_id` + `chapter_id` 复合主键、位置 `payload`、`revision`、`updated_at` | 各章最后位置；revision 为该次材料位置写入的版本，与全书最后位置原子更新 |
| `MaterialUsage` | `material_id`、状态、独立 `revision`、`last_opened_at`、`last_action_id` | 每材料最多一条；未开始／进行中／已完成与最近打开独立于位置保存 |
| `MaterialCover` | `material_id`、媒体类型、图片字节、`rule_version`、诊断原因 | 每材料最多一条可重建缓存；`data=NULL` 表示无可用封面，版本 2 可重提旧缓存 |
| `Run` | `purpose`、`job_id`、实际 Provider／模型／协议／参数、消息、输出、用量、状态、时间 | 每次模型调用均记录；以用途和 Job 关联区分验证与讨论调用 |
| `Analysis` | `segment_id`、文档身份与展示元信息 | 一个 Segment 可有多份独立的完整或专题讲解；当前普通入口不自动选第一份，精确入口可指定文档／修订 |
| `AnalysisRevision` | `analysis_id`、`parent_revision_id?`、`origin`、`run_id?`、`source_md`、`normalizer_version`、`warnings` | 一经生成不可变；`source_md` 为文本真相，来源可追溯 |
| `Section` | `revision_id`、`uid`、`handle`、`kind`、`display_no`、`title`、行号、`raw` | 由规范化器派生，可从原 Markdown 重算 |
| `Occurrence`（未来） | `segment_id`、`revision_id`、`section_uids`、原文 `surface`／`spans`、`anchors`／`anchor_keys`、`gloss`、类型／标签／状态、创建来源 | 尚未建表；学习点引用具体 Revision／Section，生产字段契约待落实 |
| `ChatThread` | `segment_id`、选定模型、权限模式、`active_job_id`、`revision` | 各线程历史独立，空闲时可切换模型和权限；资料与写入目标由操作表达 |
| `ChatMessage` | `thread_id`、`job_id`、顺序、角色、状态、正文 | 消息归属线程和 Job，模型调用通过 Job 关联 |
| `Job` | `kind`、`status`、`input_snapshot`、`model_snapshot`、`execution_state`、`execution_token`、错误及时间 | 当前chat_jobs保存后台任务状态，一个Job可关联多个Run |

Occurrence整理行为见[PRD F5](PRD.md#f5-学习条目创建与整理)。存储契约保留pending／learning／reference及独立的软删除编码（待定），不得用dismissed混合忽略与删除。出处引用具体不可变修订，整理或再次调用不能迁移历史引用。创建来源、引用约束及删除保留策略仍须在实现前落实。

预留、不建表的实体：`ReviewItem`、`KnowledgeCluster`、`Lexeme`。`materials` 保存公共材料身份，`epub_materials` 承载原始字节与不可变编译包，`reading_positions` 保存 EPUB 全书阅读位置，资源与逻辑章节在版本包内表达，不为每个逻辑层单建表。发布、删除与恢复约束分别见[导入发布](#导入发布与状态反馈)、[材料删除](#材料删除与来源清理)与[阅读位置](#阅读位置写入与章末恢复)；初次导入切片的设计及验收证据见[历史设计与验证](handovers/archived/epub-reading/ACCEPTANCE.md#切片-1-导入与基础阅读)与[EPUB 阶段入口](handovers/epub-reading/README.md)。

#### EPUB 身份与原文坐标

EPUB 已确定的不变式：原始素材字节不可变，材料归属 Source；处理版本保存规则、实际产物与摘要，版本内资源保留原始 spine 身份。引用绑定具体版本、资源、Unicode 码点半开范围及原文快照；正文全局 NFC，ruby 的 `rt`／`rp` 不参与偏移，布局与分词不影响身份。DOM 使用 UTF-16，适配器必须转换并核对正文，不能逐节点规范化后直接相加；不能校验的引用明确失败。材料文本投影与第 4.3 节 Analysis 规范化器分别执行各自契约，不改变后者的可复原保证。具体隔离试验、范围限制和证据见 [EPUB 阶段入口](handovers/epub-reading/README.md)；持久化、删除及权限不由试验自动定案。

目录解析与章节构建复用每资源叶子索引；少量实际请求的 NFC 边界按需计算并缓存，多边界时再建立来源索引。跨叶组合或重排序导致的无效章节边界继续拒绝。阅读章是版本内资源范围的呈现组织：优先采用书内目录标题与入口、按 spine 顺序连续呈现图文，不改变资源局部引用身份。阅读位置保存逻辑章和资源内锚点，百分比派生展示；布局变化允许近似恢复，精确引用仍须严格校验。原书 ruby 优先于分词生成注音，自动注音属于可重建显示层，不改核心正文。样书调查与早期分章设计保留在上述阶段文档，作为历史证据。

#### 导入发布与状态反馈

`POST /api/sources/{source_id}/materials` 接受 `application/epub+zip` 原始请求体，流式读入内存，上限 32 MiB；类型不符返回 415，超限返回 413，无效／不支持的 EPUB 返回 422。编译、压缩及完整分词生成移出事件循环，不占写事务。短写事务重新核对 Source 存活、按 Source、`material_type=book` 与源字节 SHA-256 对活跃材料判重，将原始字节、压缩编译包、材料身份和首个分词资产原子发布；未提交的失败／取消由事务回滚，响应丢失后同字节重导可核实已有活跃材料。并发重复只发布一个活跃对象，响应的 `reused` 表达实际复用事实；同 Source 同字节保留活跃材料的用户编辑信息，跨 Source 保留独立材料与版本身份，不按标题／文件名判重。删除后显式重导创建新的 material_id 和 version_id，不恢复旧位置、展示信息或历史出处；迟到的旧材料操作仍受删除门禁约束。

前端提交后关闭导入弹窗，以当前标签页内存保存文件、来源与请求状态，站内导航不取消该请求；网格占位不是正式 Material。后端仍通过同步 HTTP 请求完成编译与完整分词并原子发布，不新增持久导入任务或 API／schema。成功后刷新目录与来源计数，当前筛选或页码未包含结果时保留临时可点击入口；失败允许同文件重试或移除提示。刷新或关闭页面后不承诺恢复该内存状态；响应丢失后的同字节重导沿用后端复用规则。

素材库、来源素材与来源概览共用导入任务投影。实际呈现的正式书卡 ID 用于隐藏重复入口；目录成功刷新且停止获取后，才消费相应成功记录。来源素材页只消费当前书籍分页实际展示的记录，概览只消费素材摘要中实际展示的记录。筛选之外的成功导入保留临时入口；材料及来源删除的失效清理独立于该消费资格。

#### EPUB 编译与存储格式

原 EPUB 与编译包均存 `epub_materials` 的 SQLite BLOB，避免文件和数据库的双提交；备份须遵循 WAL 一致性规则。编译不解包到磁盘，不读取远程资源或开放任意包成员路径；拒绝路径穿越、重复成员、加密／DRM 及不支持的固定版式。归档上限为 5000 项、总展开 128 MiB、单成员 16 MiB、展开比例 200，编译产物上限 64 MiB；构建时计入标题、属性、警告及 JSON 转义和结构，超限及时终止；安全预算失败不能降为可选资源警告。受支持的固定图片 spine 页仅保留图像并给出不恢复固定几何的警告。作者 HTML 经白名单清洗，脚本及活动节点不进入呈现包；CSS 仅展开包内 import，深度上限 8、展开预算 4 MiB。每个 part 使用无脚本同源 sandbox iframe，CSP 禁止脚本、连接和外部资源，仅允许受控 data 图片／字体与内联样式。

编译器先检查全部 ZIP 成员元数据及 DRM 声明，再读取成员；归档只打开一次、每个成员只读取一次。私有 `_Publication` 保存已校验文件、包文档、类型化资源、临时完整资源 HTML 与全书输出预算，供清洗及目录组章共享。完整资源 HTML 仅在编译期间用于目录解析和分片，不进入最终产物；清洗构建预算及完整资源与章节同时存在时的保守工作预算继续保留，最终 JSON 预算只计实际产物。

最终逻辑契约为 `epub-reading-v2`：`CompiledResource` 保留正文、正文摘要、样式、html/body 属性、资源身份与元数据，不含 `html`；`ChapterPart` 保留章节 HTML、资源／spine 身份、码点范围与定位叶子信息。正文、样式、章节 HTML 与定位语义保持原样，产物摘要按新模型及规则重新计算。章节切分会补齐祖先标签，不能通过直接拼接片段恢复原样完整资源 HTML；托管原 EPUB 继续保留。逻辑模型拒绝额外字段，旧资源 `html` 即使为空也会拒绝。

编译包的物理编码由 `epub_storage.encode/decode` 集中维护，只采用 `FJEPUB` 和版本字节 `2` 标识的图片池格式。其 zlib JSON 保存资源元数据和正文、空章节 HTML 骨架、章节片段及共享图片池，不含 `resource_html`；无图书籍使用空池，小图书籍也采用同一格式。章节片段中的相同图片 data URI 按原字符串共享，严格整数引用与普通文本片段分开，解码后完整还原章节原字符串，不转码图片、不改正文和位置。编码只进行一次 zlib 压缩。

存储 envelope 解压上限为 128 MiB，为片段结构开销留出有界空间；逻辑 JSON 编码与还原仍各限 64 MiB。解码检查格式版本、整条压缩流、章／part 数量、空骨架及引用类型／范围，先检查骨架逻辑大小，再累计全书 JSON 转义后的片段字节数，重复图片引用在拼接 HTML 前逐次计入预算。v1 图片池包、旧裸 zlib 包、无版本 JSON、未知版本及含冗余 `resource_html` 的 envelope 均拒绝，不设转换或回退。阅读、出处、翻译、片段和统计共用该 interface；章节 HTTP 响应本就不含完整资源 HTML，本次不改变该响应结构，注音资产沿用原格式。开发库重建与历史数据边界见[升级与备份](UPGRADING.md#epub-存储格式与开发库重建)，收益与验证范围见[存储验收](handovers/archived/STORAGE_HISTORY.md#epub-编译产物和物理格式)。

#### 时间轴文本存储底座

视频制卡分别固定字幕和媒体身份：先按字幕版本、Cue、原文摘要及码点范围固定取材，再等绑定偏好写入后固定文件修订、同步偏移和音轨。字幕仍可在未绑定时独立使用；切片既不改写字幕，也不创建 Segment。临时附件的生命周期见 [Anki 单向导出接口](#anki-单向导出接口)。

V1 将 ASS／SRT 主、副字幕编译为视频素材。`timed_text_storage.py` 读取单条 zlib 压缩 UTF-8 JSON，解压预算 64 MiB；结构包含 `contract=timed-text-v1`、非空 `primary_cues` 和可选 `secondary_cues`。Cue 保存 `cue_id`、`start_ms`、`end_ms`、NFC `text`，ID 在各轨内唯一，区间须落在 `duration_ms` 内。产物摘要基于解压后的 JSON 字节，原始输入摘要基于 `raw_bundle`。新原始信封按轨顺序封装格式与确切字节，路径、文件名、分轨选择与视频绑定均不参与输入身份。备份验证新信封结构，同时接受通过摘要校验的 V0-A 旧样本。

`POST /api/videos/subtitle-preview` 返回分轨建议、警告、计数与样例，并与导入共用完整编译 JSON 的大小校验；超预算时保留预览诊断并禁止导入。SRT 的物理换行与 `<br>` 使用相同的双语分行规则，正文中的时间范围不作为损坏时间码处理。导入在写事务外构建字幕及首代 Sudachi 资产，再于同一短事务内发布身份、托管字幕、分词资产和本机视频绑定。已解绑、路径失联的素材仍可读取托管字幕。

视频目录通过同一条列表查询读取绑定探测的容器时长、最近保存的播放位置，以及编译字幕的有效轨数。导入时写入轨数，旧素材在迁移时从校验通过的字幕包回填。目录读取无需解包字幕。

视频片段与翻译以 `timed_text_v1` 标识目标：材料、字幕版本、有序主轨 Cue ID、各 Cue 内的码点半开区间、原文快照与摘要。跨 Cue 原文用换行拼接并做 NFC 规范化。定位时重新核验全部范围，由主字幕派生时间区间；播放同步偏移和媒体绑定不参与目标身份。

媒体工具在工作线程中有界探测本机文件；容器时长与流摘要随绑定保存，独立于字幕时间轴。绑定使用文件长度及首尾各最多 64 KiB 计算抽样指纹；采样及媒体处理前后核对文件身份、大小和修改时间，读取期间发生替换或改写时拒绝发布。重绑与解绑保留素材版本并使自动封面缓存失效。自定义封面优先，其次按需从绑定视频提取静态 JPEG；提取后重新核对文件及绑定身份。视频提取失败显示占位并保留重试，旧的空封面缓存也允许重新提取；成功缓存仍复用。

原生备份先按 revision 区分 `0004`／`0005` 的原表结构与 `0006` 后的模态子表，再分别核验 EPUB 或时间轴文本。媒体绑定路径随数据库保存；路径指向的外部视频文件与播放缓存不打包，路径失联不影响字幕资产的备份恢复。实际兼容边界见[升级与备份](UPGRADING.md#当前迁移基线)。

#### 视频播放与代理缓存

V2-A 提供后端播放契约，浏览器播放器由 V2-B 接入。`GET /api/videos/{material_id}/player` 只读素材、来源、字幕、注音代次、绑定和播放状态，不写使用状态，也不访问原视频文件。`GET .../readings` 按素材版本及代次读取，在线程中核验全部 Cue 资源后复核可见性；资源 ID 就是主字幕的 `cue_id`。

`POST .../playback-plan` 接受 `capabilities` 的 `mp4`／`webm`／`mkv` 三组 `video` 档位与 `audio` 编码列表。纯决策 module 跳过封面附件，选择首个真实视频流；音轨优先使用有效偏好，其次首个默认音轨或首个音轨。H.264／HEVC 未知位深按高位深判断；已知超过 10 位的流进入转码，不匹配 10-bit 直出或复制档位。容器、视频和默认音轨均获浏览器支持时直接输出原文件，完全不调用 FFmpeg；MKV 的 MIME 固定为 `video/x-matroska`。切换非默认音轨或能力不符时生成 MP4：视频可复制则 `remux_aac`，否则 `transcode_h264_aac`；自动代理要求浏览器声明支持实际输出的视频编码和有声视频所需的 AAC；显式 `force_transcode` 可尝试 H.264 8-bit／AAC 基础档位。代理只映射所选视频及音轨，HEVC 复制加 `hvc1`，无音轨时保持静音。H.264 转码将奇数宽高向上补齐到偶数，保持原画面。工具和编码器缺失分别返回纯字幕诊断。旧探测记录在线程中懒更新，写回不改变字幕版本和同步偏好。

`VideoPlaybackRuntime` 在 lifespan 内管理单并发 FFmpeg 作业、同缓存键去重、进度、取消和租约。缓存键包含素材、原文件指纹、视频流、音频流和代理档位；文件写入私有临时 MP4，完成后重新核验原文件身份及指纹，原子发布。FFmpeg 使用受限本地输入格式和协议、参数数组及独立进程树，标准错误丢弃以避免双管道阻塞；解析进度输出，无进展或超过总时限即回收整个进程树。探测接收请求断开信号，入队前再次检查；断开的请求不会创建新的全片作业，也不取消其他请求已受理的共享作业。作业 GET／DELETE 校验素材归属；取消和停服等待回收及临时文件清理。

缓存保存在数据库旁的 `<数据库文件名>.media-cache`，默认上限 2 GiB，可通过 `[media].proxy_cache_max_bytes` 配置。该目录不属于数据库配套文件，也不进入备份。备份目标不得与该目录重叠；初始化只接受新目录、空目录或含合法缓存条目的旧目录，拒绝备份包、学习库和仅含无关文件的占用目录。导入和重绑拒绝选择本库缓存目录内的文件作为原视频，避免缓存淘汰影响已登记原文件。启动恢复合法缓存并清理残留临时文件；LRU 只回收无租约且空闲保留期已结束的条目。新发布、命中缓存或读取已完成作业时续期 30 秒，每次最后一个流租约释放后再次续期，覆盖首次打开及连续 HEAD／Range 的交接。容量超限时由定时维护在空闲保留期结束后淘汰，不依赖下一次请求；租约和保留期内允许暂时超限。已失效条目在最后一个租约释放后清理。文件占用等删除失败按条目间隔 1 秒、最多尝试 3 次，其他 Range 活动不提前消耗重试；显式重新准备可重新尝试清理。素材／来源删除及解绑、指纹变化后的清理均发生在事务提交后；仍在输出的代理等租约释放后再删除。

`GET/HEAD .../stream` 只接受素材 ID、由已绑定路径／指纹／音轨派生的流令牌（`stream_token`）、模式和受限摘要缓存键。微调 `sync_offset_ms` 仅递增绑定 CAS 修订号，不改变流令牌，因此不会中断正在进行的分段缓冲与跳转；换绑、移动路径或切换音轨使旧流令牌返回 409，解绑返回 404。原文件用非阻塞方式打开并在同一描述符上核验普通文件与抽样指纹；缓存先取得租约，打开后核对身份。输出前再核验素材和绑定，分块读取支持单段闭区间、开尾和后缀 Range，返回 200／206／416，包含 `Accept-Ranges`、`no-store` 和 `nosniff`；响应结束或断开均释放描述符和租约。

单句试听使用当前视频流。播放器记录第一次试听前的位置与播放状态，用加上同步偏移并裁剪到媒体时长的字幕起止时间播放，期间暂挂单句循环，临时进度不进入位置写入队列。手动跳转或位置冲突时废弃返回位置，离开页面或替换视频流前恢复原位置并暂停。

绑定偏好 PATCH 与播放位置 PUT 使用独立 CAS，防止迟到的自动保存覆盖重绑后的偏好或较新的播放位置。两类写入发生冲突时均返回 409。播放位置冲突后，播放器重读已保存的位置、倍速与字幕偏好，对齐时间轴并暂停。位置的字幕版本不符返回 422。同指纹重绑保留同步偏移和合法音轨。绑定 revision 是单调递增整数；解绑事务将最后修订号转存到 `media_binding_revisions`，重绑从该值继续递增并移除转存行，重复解绑保留该记录。该机制跨重启及系统时钟回拨保持有效，不改变元数据 revision。上述状态更新均不改变 `material.version_id`。

#### 材料删除与来源清理

`GET /api/materials/{material_id}/delete-impact` 按精确材料出处统计关联活跃 Segment、讲解、讨论、消息与活动任务，同时返回翻译的隐藏／保留数量。`delete_learning_content` 默认为 false，选择 true 时计算删除这些片段后仍可从其他活跃片段访问的译文快照。预览数量只供确认时参考，删除事务重新按材料身份确定实际范围。

`DELETE /api/materials/{material_id}` 默认返回 204，保留学习积累。可选 query `delete_learning_content=true` 在同一短写事务内，按 `SegmentMaterialProvenance.material_id` 及 Source 关系选择活跃片段，复用 Segment 软删除规则处理讲解、讨论及 Run，撤销活动 Job 的执行令牌，再清理书籍资源。接受讨论与删除共用 dispatch lock，提交成功后才尽力取消进程内执行。任一步骤失败全部回滚。选中该模式时返回 200，正文包含 `material_id` 与 `deleted_segment_ids`，其中包括该材料下此前已软删除的片段，使响应丢失后的重试仍能清理相同缓存。

两种模式均核对所属 Source 存活，设置 Material.deleted_at，保留 id、source_id、title、源字节摘要、版本身份及创建／删除时间等出处依据。删除对应 `epub_materials`／`timed_text_materials` 内容行，以及 `media_file_bindings`、`media_binding_revisions` 和 `media_playback_positions` 行，仅已删除材料允许缺少内容。外部媒体路径只作为绑定数据清理，绝不删除路径指向的用户文件。删除该材料的全书／章节位置、使用状态、自动／自定义封面、分词当前指针与全部分词代次，先删指针后删代次。书签及备注仍保留并随材料隐藏。重复删除可补齐清理，已删材料的明确身份也允许继续清理关联片段，无须读取已删除的编译包。不存在或所属 Source 已删除返回 404。普通删除保留片段任务，其他材料、其片段及无材料出处的手动片段均保留。

前端以材料身份和所选模式区分影响查询，校验响应目标。删除成功后按回执中的片段 ID 批量取消在途读取，清理片段、讲解、讨论和任务缓存，再刷新来源聚合、目录与阅读标记。新状态不被迟到结果恢复，其他片段继续沿用自己的缓存。

`DELETE /api/sources/{source_id}` 在同一写事务中对该来源全部材料执行上述托管与派生数据清理，包括已软删材料的遗留资源；设置尚未删除材料的 `deleted_at`，保留已有删除时间。材料身份、版本身份、历史出处、书签及备注保留，Source→Segment／Analysis／讨论／Run 的既有软删除范围不变。独立翻译任务在同一事务中撤销，已有译文结果及采用记录保留并受来源可见性约束；仅提交成功后才尽力取消进程内调用。任一清理失败均回滚来源、材料、学习内容与任务状态，不能留下已删除但资源未清理的部分结果。不自动追溯清理此前已删除的来源，材料对话的删除影响留待其切片。

存储回收沿用 SQLite 的空页复用：删除内容行和派生行后，释放的页可供后续写入使用，数据库文件不保证立即缩小。材料或来源删除均不执行全库 VACUUM，避免一次删除引入全库重建、额外磁盘需求及锁竞争；本轮不改变 auto_vacuum 设置。本轮不提供 VACUUM 或其他空间维护入口。依据见 [SQLite auto_vacuum](https://www.sqlite.org/pragma.html#pragma_auto_vacuum) 与 [VACUUM](https://www.sqlite.org/lang_vacuum.html)。

材料读取、派生查询、封面及写入均核对 Material 与 Source 存活，耗时生成发布和统计缓存返回前再次核验，删除后返回 404。材料列表、目录总数、来源材料数和 Source 删除影响中的素材数量只计活跃材料，清理范围仍覆盖该来源的全部材料。前端成功删除后取消并清除旧材料查询，刷新目录和来源计数，迟到结果不回填可读正文。未来外置资源须另建可恢复发布协议，不改变既有内容保留语义。

#### 阅读位置写入与章末恢复

阅读位置通过 `PUT /api/materials/{material_id}/reading-position` 使用材料级 `expected_revision` 条件写入，陈旧请求返回 409；版本、章节、part、资源及文字／图片范围不符返回 422，不可见材料返回 404。文字 offset 为资源局部码点，图片以 `image_id` 和 0–1 的局部比例恢复；spine 出现身份由 part 核验，不将图库 ordinal 当作位置身份。字号默认 20、范围 12–40，行距默认 1.8、范围 1–3，排版默认 `horizontal-tb`，另支持 `vertical-rl`，随位置保存。阅读恢复允许在同版本、同章尽力回到附近并明确降级；精确引用仍须严格核对范围与快照。布局和图片尺寸稳定前隔离中间滚动，避免恢复过程覆盖已有位置。

章节记忆由 `chapter_reading_positions` 保存；初始基线直接创建该表，早期从全书位置回填章节记忆的迁移事实见[历史验收](handovers/archived/epub-reading/ACCEPTANCE.md#每章停留位置)。位置 PUT 沿用材料级 CAS，同一事务更新全书最后位置和当前章；GET 材料按章序返回 `chapter_positions`，查询无写入副作用。

位置 JSON 中的 `at_chapter_end` 表示实际内容末端已进入当前稳定视口的可读区域，旧记录缺字段时默认为 false，无须数据库迁移。前端在全部 part 就绪、重排恢复完成后测量并缓存各 frame 非空白正文与图片的末端；排除零尺寸及 `visibility:hidden/collapse` 内容，并取文字／图片与祖先 `overflow:hidden/clip` 裁剪范围的可见交集；忽略作者／阅读器尾部留白和空白 part。滚动采样沿阅读轴比较全章内容末端和 `readingViewport` 的底边／左边（容差 1 CSS px），不要求到达物理滚动极限。一屏完整呈现的短章视为已到章末。锚点优先取包含阅读起始边缘的非空 frame；直接进入超长空白尾部时，从已滚过的非空 frame 获取可恢复锚点。

GET、PUT 与前端即时显示采用相同进度口径：章末标志为 true 时 `progress=1`，包括纯图片章；否则按有序 part 的正文码点跨度派生，比例上限为 0.99。文字锚点使用当前 part 内偏移；图片锚点使用该图前 locator 正文拼接、整体 NFC 后的码点数，图片内部的 `image_progress` 仍只用于恢复。前端从已验证的正文投影派生图片偏移，后端从不可变 part HTML 派生，无须修改编译包或图片锚点字段。正文跨度保留规范空白；未到末尾且章内没有非空白正文时返回 null。比例不表达累计已读，章末状态不改变材料阅读三态。

章末标志与原文字／图片锚点经同一 CAS 写入全书及当前章记录，回看时可清除。首次打开或新导航代次恢复有效的章末记录时，先核验并恢复原锚点，再补足让末端内容进入可读区域所需的滚动距离，不跳到无内容的尾部留白。`ReaderLayout` 在稳定呈现成功后消费该导航意图，失败或资源未就绪时保留。同章字号、方向、窗口及资源重排继续恢复原锚点，再采样当前章末状态。DOM 恢复适配先清零非阅读轴，再测量和恢复目标；方向切换期间旧页边标记暂存的滚动范围不能保留上一方向的偏移。

前端位置队列在同一材料 revision 下串行写入，只合并同章待写值；更新待写章时将其移至末尾，兼顾各章记忆与全书最后位置的时间顺序。成功呈现位置与等待恢复的目标分别维护，切章或卸载不保存尚未呈现的目标。缓存同时合并全书位置和对应章记录，章节恢复沿用当前阅读设置。

无记录章在当前代次资源就绪后将阅读容器归零，再采样实际锚点，保留开头插图；该意图在呈现后清除或由新导航替换。首图前空白按横竖排方向归入首图位置，前置非空白正文阻止此回退。

底部相邻切章与目录共用 `ReaderNavigation` 的章节顺序、记忆位置选择及目标校验，沿用返回点和串行位置保存链路。工具栏切章保留面板，目录来源只关闭左侧；返回入口沿用原关闭行为。导航 module 管理请求与呈现期间的切章锁，只有对应 surface 稳定呈现才正常解锁，旧章重排不能结束正在请求的切章；取消、失败和替代导航释放对应锁。位置保存错误独立于呈现错误，不阻断仍可阅读章节的相邻导航；执行与测试安排见[阅读布局与导航协调](#阅读布局与导航协调)。

### 3.1.1 目录与材料使用状态

材料使用状态以 material_id 关联，保存可空 last_opened_at、not_started／in_progress／completed 及独立 revision，不变更 Material 版本或 ReadingPosition revision。`GET /api/materials/{material_id}/usage` 无记录时返回未开始、revision=0、打开时间为空，不创建记录。`POST .../opened` 仅在新进入成功呈现目标章后执行，更新真实打开时间，未开始转进行中，已完成保持完成；`PUT .../usage` 只改用户指定状态，保留位置与打开时间。GET、预取、refetch、换章和设置变化不记新打开。

两类状态写入均在短事务内核对 `expected_revision`；opened 的 `action_id` 为 1–100 字符，以 `last_action_id` 对最近一次动作有限去重，同动作重试先于版本检查返回真实当前状态，其余陈旧请求返回 409。客户端冲突后读取真实状态，不循环盲重试；状态失败不破坏位置队列，缓存更新不重挂载阅读器。

目录由服务端先完整筛选、排序再分页，返回 items、真实 total 和分页参数；page 默认 1，page_size 默认 50、范围 1–100，非法参数返回 422。`q` 默认空，按普通文字匹配并转义 LIKE 通配符；标题比较使用 SQLite BINARY 码点序，不承诺自然卷序或拼音序。同值按 ID 升序排列，最近打开的空值在两个方向均置后。

| GET 路径（省略 `/api`） | 筛选与搜索范围 | 排序白名单与默认值 |
|---|---|---|
| `/materials` | type 接受 book 或 video，默认 book，SQL 按实际 material_type 筛选；可选 source_id、status；q 匹配材料／Source 标题 | title／created_at／last_opened_at；默认 title 升序 |
| `/catalog/sources` | q 匹配 Source 标题 | title／created_at／updated_at；默认 title 升序 |
| `/sources/{source_id}/catalog/segments` | q 匹配原文／自由文本出处 | created_at／updated_at；默认 created_at 降序 |
| `/sources/{source_id}/catalog/analyses` | q 匹配讲解标题／摘录 | title／created_at／updated_at；默认 title 升序 |

Source 目录提供材料、未删除片段与讲解的真实计数，概览仅取有界预览。讲解聚合仅关联未删除 Segment，携带所属片段、确切当前修订和最多 160 码点原文短摘，避免前端 N+1；书籍目录平铺 usage 字段。旧列表接口保留原响应形状。查询、封面和写入检查完整 Source 可见性链，不可见来源或材料返回 404。

片段目录使用 `SegmentCatalogItem`，在原片段字段外增加 `provenance_summary`（`title/chapter_title/chapter_percent/status` 及兼容文案 `display`）。服务按页批量读取材料，在线程内复用出处校验与章内位置规则，每本材料每页只解码一次；校验后重新检查来源、片段可见性与材料完整产物身份。章内位置直接返回可空整数百分比（0–99），前端不解析显示文案。只有有效出处返回章名和位置，失效时保留可核实书名与状态；字段不持久化，旧片段接口不变。概览和完整列表使用同一前端元信息组件。

列表与详情共用 `SegmentDeleteDialog`，沿用 Segment 删除及影响接口，展示初次读取的范围与数量，确认删除该对象的全部级联内容，提交前不重查计数。成功后取消相关在途读取、清理目标片段及其讲解／讨论缓存，刷新来源计数、目录和对应材料阅读标记；活动列表先移除已删除对象，保留筛选与分页并等待刷新。删除语义沿用既有软删除，不增加恢复入口。

封面规则版本 `2` 优先采用有效的 EPUB3 cover-image／EPUB2 meta name=cover 声明，再按 spine 中 XHTML `img`／SVG `image` 的包内引用、manifest 图像顺序回退首张可用静态 PNG／JPEG；重复候选只尝试一次，不依赖 ZIP 物理排列。引用必须属于 manifest，SVG image 仅提供静态图片引用。坏候选继续，全局归档安全失败整体拒绝，不请求远程图片。图片限制为 4 MiB、1600 万像素；APNG、GIF、WebP、SVG 不作为有效封面候选，无可用候选时使用占位。标准库校验 PNG 结构／CRC 和 JPEG marker、有效帧／扫描组件及非空熵数据，要求 EOI，允许 EOI 后最多 1024 字节；这不是完整像素解码，浏览器加载失败仍占位。

`GET /api/materials/{material_id}/details` 从不可变编译包读取原书标题与章节数，并返回当前展示信息，不记录阅读打开或触发注音准备。`PATCH .../metadata` 使用独立 `metadata_revision`（初值 0）与非负整数 `expected_revision` 条件写入，书名去两端空白并 NFC 后须为 1–300 字符；`cover_action` 为 keep／replace／reset，默认 keep，仅 replace 要求且允许图片。图片须为严格 base64 的静态 PNG／JPEG，解码后不超过 4 MiB、1600 万像素，格式与大小错误返回 422。

每次合法保存均在短写事务内原子更新书名、自定义封面和信息修订，陈旧提交返回 409，不可见材料返回 404。`material_custom_covers` 保存用户覆盖，封面读取优先覆盖，reset 只清除覆盖并回到自动提取／占位规则；自动缓存升级不覆盖用户图片。目录与详情封面 URL 包含信息修订，避免沿用旧图片或失败状态。编辑保留 source_id、原始字节、摘要、材料与版本身份、编译包、位置、使用状态、历史注音代次及 Source 标题；同字节重导保留用户信息。移动入口暂未开放，独立删除沿用第 3.1 节的事务与清理契约；交互见[素材库与来源空间](INFORMATION_ARCHITECTURE.md#素材库与来源空间)。

首次封面读取在线程中提取并缓存成功／失败，资源 URL 带 `?v=2&revision=<metadata_revision>`；服务端按自身规则判断缓存版本，客户端不能切换提取规则。旧成功／失败缓存均懒重建，仅已确认的当前规则失败使目录 URL 为空；发布缓存前重验 Source 存活及缓存版本，并保持自定义覆盖优先。缓存保存候选来源 declared／spine／manifest、去重的跳过原因，全部失败保留 no_images、资源／路径／格式、unsafe_archive 或 invalid_package 诊断。封面无可用内容返回 404，响应使用 no-store 与 nosniff。前端失败状态绑定材料及具体 URL，URL 更新或用户重试可重新加载。缓存保持原始字节、编译包和版本不变，目录不逐书解压；回退与旧缓存恢复证据见[素材库验收](handovers/archived/library-a1/ACCEPTANCE.md)。

`material_usage` 与 `material_covers` 分别保存使用状态与封面缓存，缓存含规则版本和诊断。早期使用状态回填与缓存升级事实见[历史验收](handovers/archived/frontend-refresh/ACCEPTANCE.md)。Query key 包含全部条件；导入、状态、Source 和 Analysis 变更刷新受影响目录及计数，旧请求不污染新条件，失效页码回有效页。DTO 由 [OpenAPI](../backend/openapi.json)生成，业务位于 services，本节维护长期查询与写入约束。

书籍信息保存先结束读事务，在写锁外解码不可变编译包、取得原书标题与章节数；进入写事务后重验来源和材料可见性、来源／原书／产物摘要／版本身份及信息修订。响应在同一事务提交前构造，完整解码不占用 SQLite 写锁。

### 3.1.2 阅读器 R1.1 呈现与只读派生查询

阅读会话的挂载与保留共用 `navigation/reader-session-route` 分类，均使用 Router 的 `matchRoutes` 语义；合法的片段尾斜杠路径也保留原阅读会话。

前端 `materials/ReaderSessionHost.tsx` 从真实 location 识别当前材料，保留最近一个阅读会话，并在片段页暂停该会话。纯 `navigation/retained-session` 策略负责身份替换、恢复代次和暂离十分钟的租期，过期检查同时覆盖定时淘汰和直接返回。打开其他材料替换旧实例，离开适用路由释放。缓存只存在当前标签页内存，不持久化书籍正文，也不增加依赖。

宿主将稳定的 `{ materialId, location }` entry 显式传给 `MaterialReaderSession`；`MaterialOpening` 消费入口 location，Reader 接收已校验的 `returnTo`。`MaterialReader` 仅为独立路由挂载保留薄适配，导航由真实 Data Router 处理，宿主不构造嵌套 `Routes` 或冻结 Router context。`navigation/view-activity.tsx` 提供 `ViewActivityProvider` 与 `useViewActivity`，统一传递 active／activation 生命周期；接入视图据此停止隐藏期间的输入、布局及查询副作用，最终卸载仍执行资源清理。保留状态不替代 TanStack Query 的服务端数据缓存。

Reader 暂停时保留 iframe 与正文投影，停用输入、重排与位置采样，完成离开前稳定锚点的串行写入。恢复协调先等待写入队列，再读取材料与片段出处并核验注音代次；同身份复用现有 DOM，版本、代次或外部位置修订变化时安全重建，失效不展示旧正文。返回刷新当前学习标记、译文及相关资料，有 `segment` 参数时通过既有精确校验与导航定位原文，不通过更改 React key 重建整页。真正淘汰才清理 frames 与监听；读取失败和重试保留目标。

阅读页入场由现有 `presented` 稳定呈现信号触发，正文视口和 iframe 不做动画位移，保留定位及浮卡坐标。进入阅读器使用普通导航，不捕获加载页快照或延长数据加载；保留会话再次显示时，租期与恢复核验不变。动画及加载提示参数见[阅读外观与工具显隐](INFORMATION_ARCHITECTURE.md#阅读外观与工具显隐)。

原文搜索与图库按不可变编译包派生，不新增领域实体、持久索引或数据库表，不改变原字节、正文、版本及产物摘要。DTO 见 [OpenAPI](../backend/openapi.json)；浏览器兼容与历史成本观测见[阅读器验收](handovers/archived/reader-r1/ACCEPTANCE.md)和[历史 API 记录](handovers/archived/reader-r1/ACCEPTANCE.md#本机只读查询成本记录)。服务层在线程中执行解压、扫描、HTML 解析与图片解码；当前无派生缓存，每次非空原文搜索／图库请求仍解析有界全书包。每个请求核验 Material、所属 Source 和必填 version_id；缺失／不可见返回 404、查询版本不符返回 409、参数错误返回 422，不改变位置写入的版本／范围错误 422 契约。

`GET /api/materials/{material_id}/search` 的 q 默认空、输入至多 160 码点，服务去两端空白并 NFC；空白查询返回空页且不解压扫描。原文搜索接受重复查询参数 `chapter_ids`，省略时查询全章，重复值去重，未知章返回 422；空集合由前端停止请求并显示空态，不用省略参数表达。搜索与 `GET .../illustrations` 共用 offset 默认 0 且非负、limit 默认 40 且范围 1–100。搜索按章节／part／spine 顺序扫描资源局部正文，排除 rt／rp 与 UI 标题；重复和重叠字面命中均保留。同资源同 spine 的连续 part 可衔接，不跨章、资源或 spine 出现拼接；命中归 start 所在 part，保留资源码点半开范围与前后各至多 40 码点摘录，不能把 start 当作摘录偏移或 UTF-16 索引。分页只保留请求页并统计完整范围，不构造全量命中数组。

`GET /api/materials/{material_id}/record-search` 独立查询可变资料，不把资料拼入编译正文扫描。必填 `version_id` 和 `kind=segment|translation|bookmark`，`q` 默认空、至多 160 码点并去首尾空白／NFC，章节与分页参数沿用原文搜索规则。空关键词返回该类可见资料。片段范围为确切关联本书的原文、当前译文和备注；阅读译文先按确切出处选最新成功且未删除结果，再匹配译文；书签匹配备注和原文摘要。归属和删除门禁按持久身份核验，不从 Source 名或自由文本出处推断。

响应返回材料、版本、规范化查询、类型、真实 `total`、分页和 `items`。各项保留对象身份、可用章名、至多 160 码点的命中附近 `snippet`、原文摘要及可用定位／精确出处；类型对应的片段、译文或书签身份供既有预览读取。按章、part、资源码点排列，同位置按身份稳定排序。历史出处失配不隐藏仍可见资料，定位值可空；限定部分章节时排除无法确认归章的项。响应不增加命中字段信息，前端不提供字段筛选或命中标签，仅高亮实际展示的 snippet。全部视图分别请求四类两条预览与总数，单类视图每页 40 条；原文总数计处数，资料计对象条数。

搜索状态由当前材料的 Reader 会话持有，查询键包含材料、版本、关键词、规范章节集合、类型和分页，迟到响应不能覆盖新条件。原文与可变资料保持各自查询和读取路径，记录创建、更新或删除后使相关资料查询失效。搜索不创建领域实体、持久索引或 Run，不写最近打开或阅读位置；明确前往才进入既有精确定位链路。资料搜索不改变模型读取权限。页面与恢复规则见[本书搜索](INFORMATION_ARCHITECTURE.md#本书搜索)。

`GET .../illustrations/locate` 按 version、chapter、part 和 image_id 一次扫描得到精确出现项及总数；版本或材料失效仍分别返回 409 或 404。图库按已清洗 part HTML 顺序保留每个有效图片出现项，包括重复图与纯图片章。ordinal 为版本内从零开始的清单序号，不能跨版本引用；导航仍核对 chapter／part／resource／image_id。清单保留原始 alt、不虚构宽高、不携带全图 base64；`GET .../illustrations/{ordinal}/content` 仅按需读取包内带 data-epub-image 的 PNG／JPEG／GIF／WebP，不接受任意路径、ZIP 成员或远程 URL，不提供 SVG。编码与字节受 64 MiB 编译预算约束；编码超限返回 413，解码、MIME 签名或字节校验失败返回 422，出现项不存在返回 404。签名核对不保证浏览器完整解码成功。响应 MIME 与识别类型一致，带 nosniff 和 private, no-store；封面的 4 MiB 专用预算不套用正文图片。GET 均不写 Run、usage 或 reading_positions。

Reader 使用独立外壳与专属 token，保留每 part 的无脚本同源 sandbox iframe 和正文投影。父应用绑定并注销有效 frame 事件；跨 frame 指针坐标转换到阅读视口。左右工具面板分别持有状态，工具切换递增导航票据，旧定位不能覆盖新意图；窄屏被覆盖的一侧暂时退出交互与可访问树。面板开关、焦点、工具显隐与布局由[阅读外观与工具显隐](INFORMATION_ARCHITECTURE.md#阅读外观与工具显隐)维护。主题／ruby 原地呈现；几何设置沿用稳定锚点、有效代次恢复与串行 revision 写队列。搜索高亮使用 DOM Range 与 CSS Highlight，不改定位叶子；重复 spine 按实际出现位置核验，跨 part 范围按其资源局部映射处理。

图片查看器由正文与图库共用，保存入口来源与当前图片出现项；交互及返回规则见[图库与图片查看器](INFORMATION_ARCHITECTURE.md#图库与图片查看器)。图库定位按当前 ordinal 读取对应有界页。复制通过浏览器剪贴板写入图片表示，下载从可信正文源或受控 content URL 读取原图并保留 MIME 与文件格式；这些操作不改编译包或位置。正文点击直接使用从不可变章节 HTML 绑定的可信图片源显示，后台定位完成后启用序号、切图和图库定位；定位失败保留当前图片并允许重试。frame 有效性和原始节点映射隔离扩展注入及后续 DOM 属性改写。跨 iframe Escape 统一转发至查看器关闭层级；选图、翻页、关闭或材料切换均隔离迟到的初始定位与图片操作结果。

浏览器阅读缓存由 `reader-resource-cache.ts` 按 QueryClient 共用一个预算，默认估算保留量 64 MiB、512 项。章节、注音、搜索、图库、章记录和翻译查询直接在原 QueryCache 计费和淘汰，不另存一份数据；图片 Blob、完整 data URI key、可信源关联和出现项接入同一 LRU。查询 key、结果及错误均计费，无成功结果的失败条目也受限；字符串按 UTF-16 长度、对象和容器按保守估算计费。查询 observer（含暂停会话）、在途查询及可见图片的 Blob lease 属于工作集；超额时先驱逐全部冷项，工作集本身可超过限额。此预算不代表浏览器 RSS 上限，不包含正文 DOM、解码像素与在途临时对象，也不清理数据库中的原书、注音资产或学习内容。

图片缓存仍由 Reader 会话拥有，显示对象 URL 时借用 Blob、撤销 URL 时释放借用；会话结束释放各项计费并取消在途请求。同图并发请求共享，取消一个等待者不取消其他等待者；正文源与核验后的图库 URL 可复用原字节，同图多次出现仍保留各自位置。返回保留会话先核验材料可见性与版本。翻译会话仅弱引用取文所需章节，用户草稿独立保留；最近 32 处显式译文选择只保存规范目标和结果 ID，结果缓存淘汰后仍可按 ID 读取。

行内译文展开与收回共享准备和启动阶段：必要几何建立后，新动画先停在零进度，下一次 rendering update 按各文档时间轴统一开始；取消会同时撤销待启动回调。行内布局变更复用已采样锚点，并只在像素补偿后采样一次；正文末端测量仍完整执行，同轮复用作者样式和裁剪几何。原文 DOM、跨 part 出处校验和章尾恢复保持原契约。

TanStack Query key 包含材料／版本／查询／分页，输入法组合期间不发中间查询；新输入立即隔离旧结果，约 200ms 后请求。面板卸载和材料切换取消可取消请求，迟到响应仅归属原查询缓存，不重新打开面板。图库仅显示当前有界页，正文图点击按确切章节／part／image_id 解析当前版本内的图片出现项；查看器与图库使用相同身份及受控内容接口。浏览不写正文位置，明确前往才进入共享原点及正常保存链路。新增 UI 偏好经枚举／范围校验后保存在浏览器，不混入严格位置 DTO。跨书键 `folio-reader-ui-v1` 保存 theme（system／white／black，默认 system）、focus（默认 true）及工具栏不透明度；旧 soft 主题映射 white。逐材料版本键 `folio-reader-book-ui-v1:<编码 material_id>:<编码 version_id>` 保存 font（mincho／gothic，默认 mincho）、ruby（show／on-demand／hide，默认 show）、rubyScope（original／all，默认 original）与 width（有限数值 560–1040，默认 760）。损坏值逐字段回默认，Storage 不可用或写失败时内存继续可读，不承诺跨设备同步。

`toolbarOpacity` 为跨书浏览器偏好，范围 0–100，默认 80；有效新值优先，缺失或无效时将有效旧 `toolbarTransparency` 按 `100 − 旧值` 迁移，两者均无效时回默认。Reader 通过 CSS 变量设置背景 alpha，标题栏与工具栏共用随主题变化的背景色及 backdrop blur；文字和图标不使用整体 opacity。该偏好只更新外壳呈现，不触发正文重排或位置写入。

`viewport.ts` 的 `readingViewport` 按[阅读外观](INFORMATION_ARCHITECTURE.md#阅读外观与工具显隐)的实际留白返回无遮挡阅读边缘与尺寸，供锚点采样／恢复、图片尺寸和翻页步长共用；布局恢复仍按物理 client size 判断稳定。竖排容器使用零 padding，以容器边界限定可读区域。位置仍保存正文码点或图片锚点，留白不进入定位正文与章内比例。

横排阅读容器通过 `scrollbar-gutter: stable` 保持滚动条槽宽度，使 iframe 临时缩到 1px 测高时与最终呈现使用相同正文宽度，避免占宽滚动条出现后重新换行并裁掉章末。短章沿用相同宽度；竖排不预留此侧边槽。

`scroll.ts` 计算正文外留白的滚轮转发与竖排轴映射，按行高或阅读视口归一化 line／page 单位；其他正文手势沿用原生滚动。父页面以非被动监听只接管外壳／正文容器自身事件，iframe 单独绑定并核验原始节点边界，不接管工具面板。记录主动输入后再阻止已转发事件的默认动作。平滑只用于键盘主动滚动，逐次读取减少动态效果偏好；滚轮转发与位置恢复保持即时，未给容器设置全局 CSS 平滑。

### 3.1.3 全量注音与分词资产

#### 后端阅读视图与缓存

位置保存、单章注音和单图内容读取共用进程内 `services/reader_views.py`。编译视图按 Material、Source、原书摘要、版本、产物摘要及格式契约标识；注音视图再绑定确切 generation、资产摘要和配置。当前代次每次重新解析，显式历史代次仍可读取。完整编译树只在 module 内部使用，已验证 token 转为紧凑不可变 tuple；章节返回新建模型和列表，图片返回不可变 bytes。图片出现项索引仅在首次图片请求时建立，保持原有顺序与重复出现项。

每个调用独立检查来源／材料可见性，慢计算结束后使用新数据库快照复查；缓存命中也不绕过检查。位置验证与进度计算在写锁外完成，保存事务仅重新核验不可变身份、可见性及位置 revision，不读取编译 BLOB。共享计算使用自己的短 session，在取得计算名额后读取大字段，不捕获请求 session。搜索、图库列表、正文打开与其他资料读取沿用各自路径。

阅读视图缓存的默认上限为 128 MiB Python 保留对象图、8 个条目、8 个在途缓存键、2 项并发计算和 32 个完整请求。LRU 按对象、容器和字符串计费，共享引用在条目内去重、跨条目保守重复计费；这些上限不代表整个进程的 RSS 上限。超出保留预算的结果可完成当前请求但不驻留，计算失败不缓存，超额排队返回 503。同键合并加载，调用方取消不取消共享加载；排队中的独占投影可撤回，已进入线程的工作保留名额直到结束。应用关闭先拒绝新请求、等待已有工作收尾，再释放缓存和数据库。

#### 分词生成

`nlp/tokenization.py` 使用 SudachiPy、core 词典和 A 粒度，按标点／换行起始分块并对长输入设 UTF-8 字节预算，一个完整生成操作复用分词器。generate 接收 `nlp/contracts.py` 的有序 TextResource，不依赖 EPUB 或 API DTO。分块与结果位置严格核对资源原文；输出保存表层、资源码点范围、整词读音、词典形、规范形、六项词性及未登录词标记。兼容字符改写可能产生零宽 token，其元数据保留，显示层跳过。Sentence 不作为持久内容实体。

#### 即时查词与词典管理

即时查词复用上述资源码点及词元。前端只提交有界文本窗口，窗口内 token、点击位置、明确选区和响应范围统一按码点计。词卡以当前日文片段为新的窗口。后端从包含落点的字符范围和词元召回表记、读音与还原形，按实际覆盖长度及同范围的词形、读音、词性证据排序。同一词典版本内有效 sequence 聚合为卡片，保留不同释义；无有效 sequence 的记录保留独立身份。展示层再按原文起止码点分页，页与页内词条均沿用返回顺序。接口与索引实现在 [dictionary API](../backend/src/app/api/dictionary.py) 和[词典服务](../backend/src/app/services/dictionary_store.py)。

查词响应的 `analyses` 独立于 `matches`，按原文码点范围保存表层、可靠读音、成分与实际活用接续；词典命中页与基础页复用同一分析结构。无词典或未命中时，从有效词元和实际后接活用链提供基础范围；明确选区始终保留所选范围，缺失或在请求文字内部分截取的词元不继承完整词元的读音和原形。现有 UI 选区入口只提交选中文字，因此按独立文本分析，不推断选区外的词界或语境。分析复用本次候选使用的 A 词元，完整对齐的 EPUB 提示继续免于重复分词；普通窗口复用进程内有界分析缓存。此能力不改全书分词、注音和统计的粒度。

查词请求的 `auto_expand` 与 `assisted_ranking` 均默认为 `true`。前端始终提交冻结的 `expected_dictionary_id`，字符串须匹配当前词典，显式 `null` 须匹配无词典状态；省略字段保留使用当前词典的接口语义。词典切换与删除仍清理词卡并隔离迟到请求。关闭前者时，点击候选须从请求 `position` 开始，该限制在选取 sequence 最佳命中及结果截断前应用；明确选区仍要求起止完全相等。关闭后者只移除词典形、读音和词性排序证据，保留覆盖长度优先和词典原始顺序；候选生成、本地分词、基本词形还原及 sequence 聚合继续运行。前端将两项配置与当前词典、原始输入一起冻结进查询及缓存键；查词方式及两项偏好由独立的浏览器存储维护，首次读取迁移旧阅读界面中的查词字段；同页保活的阅读器与片段页订阅同一快照，并响应跨标签变更。查词方式变化仍清理词卡与高亮；两项查询选项变化时使旧请求失效，以新选项刷新当前根查询，保留根卡身份及位置并移除子卡，没有根卡时不发请求。刷新与新建查询共用词典身份和响应校验，刷新不关闭菜单或激活卡片，不改写原文、分词资产或学习数据库。

前端 [dictionary 模块](../frontend/src/dictionary/Dictionary.tsx)共用词典查询、请求身份、词卡栈及设置，不依赖阅读器领域类型。调用方提交文字窗口、屏幕锚点、真实悬浮来源及可选高亮回调；阅读器 adapter 另将“此处记录”转换成回调，保留 EPUB 的资源投影与阅读手势。片段页和词卡共用 DOM 文字手势；完整资料的只读 dialog 注册内部挂载点，词卡与选区入口随宿主进入模态层，挂载点切换时清理旧状态。文本替换、内容切换或隐藏宿主时清理临时状态，已关闭查询的迟到结果不得恢复词卡。原位刷新只撤下匹配高亮，不使当前来源回调失效；关闭或换源才释放来源身份。真实悬浮标记从正文及卡内手势入口传递，决定新卡的焦点与入场动效，不以触发模式偏好推断实际手势。通用 DOM 窗口按块与换行限定范围，跨行内格式拼接后按 NFC 码点查词，结果再映射回原 DOM 范围；片段无需先生成分词资产。

阅读器选区查词独立于自动触发方式。首次手动查询复用 `LookupLevel` 显示等待状态，经 TanStack Query 按需取得词典身份后继续精确选区查询；词卡存在时继续观察词典状态。状态准备与正式查询共用当前请求票据和选项快照，关闭、改选、离开或切换设置均使迟到结果失效，不增加持久状态或模型调用。

`dictionary_inflection.py` 为正常词典形还原候选保留其实际消费的原文成分、词典形、六形和音便，说明随胜出的候选写入查词响应，不从同音词或补齐释义的 sequence 成员借用。相邻助动词的接续用于校正同形的一段词干；规范表记仅在原形与命中表记的本地分析均非未登录词、读音相同且活用类型一致时承接说明；五段可能形逆推、其他派生、意志推量形及融合形不直接套用六形。窗口右缘省略终止／连体标签，纯字面命中和未活用的基本形不附说明。该响应字段不写学习库；前端接口继续从 OpenAPI 生成。

每份词典 ZIP 按内容摘要标识。安装先建成索引，再在本机词典目录的短事务中发布文件、登记安装项及当前选择。首次安装自动选用，其余安装与切换分开。删除在同一目录事务内移除安装项并更新当前选择；当前词典仍有替代项时，必须显式提交有效替代身份。可移动的索引先移到唯一暂存路径，目录提交前失败则恢复，提交后清理文件。Windows 等环境中索引仍被读取时，保留原文件并先提交目录删除；当前进程的读者结束或后续词典变更时，在目录写锁内重新核对引用后回收，保护并发重新导入的同身份文件。清理失败的无引用文件不再出现在词典列表中；未知身份的损坏旧索引继续保留。空目录一经初始化便为权威状态，不因旧单词典索引残留重新登记。已有单词典索引原位识别，目录路径见[升级与备份](UPGRADING.md#数据与凭据)。查询只在打开索引连接期间持有目录读事务，随后用只读快照完成查词，已打开的连接不受删除影响。阅读器按词典身份缓存结果，当前身份变化时清空旧词卡并拒绝迟到结果；安全的词典正文树保留文字、结构与日中语言标记，由前端按允许的元素渲染。结构化节点可携带经校验的颜色、字号、间距、边框及对齐属性，尺寸与嵌套缩进有界。旧版 v2 索引保留了原始释义，读取时可以恢复这些样式；新导入索引直接读取相应版本的呈现树。导入时读取 ZIP 根目录的 `styles.css`，把匹配正文节点的允许声明归入同一棵呈现树；选择器只在本词典的结构化正文中匹配。包规则可按标签、`data-sc-*`、语言和父子／后代关系选择节点，支持颜色、字号、字重、内外边距、边框及对齐。样式表最多 128 KiB，最多采用 256 个受支持的选择器；不支持的伪元素、媒体查询和资源加载规则跳过。查词浮窗与制卡参考栏共用该树，浏览器沿用阅读纸面的深浅配色。旧索引继续可读，显式重导同一份含样式表的 ZIP 可更新呈现。查询不写学习数据库。

#### 注音代次发布与呈现

出处身份约束见[EPUB 身份与原文坐标](#epub-身份与原文坐标)。

`material_readings_generations` 与 `material_readings_current` 保存分词资产。每个不可变代次保存材料／版本、配置、结果摘要、token 数与压缩 JSON；当前表保存材料到代次的指针。配置包含分析器、词典、模式、分句／分块及结果格式版本，资源结果包含正文摘要。新书完整生成后才将材料与资产同事务发布；已有材料经显式 POST 准备或重建。生成在工作线程中完成，不持有写事务，不产生 Run。

`services/readings.py` 在发布事务内重验 Source 可见性和材料版本，以观察到的当前代次阻止迟到生成覆盖新结果，按完整结果与配置摘要复用相同代次。失败保留旧资产与指针。GET 按章节／part 过滤资源 token，可指定 `generation_id` 读取本阅读会话的确切代次；代次必须属于所请求材料与版本。普通准备复用当前结果，词典升级不在打开时静默重算；后端保留显式重建 API，阅读设置不提供重建入口，当前会话固定使用准备时返回的代次。

前端准备成功才挂载 Reader，查询键包含材料、版本、章节和代次。`ruby.ts` 一次构建规范正文码点到原 DOM UTF-16 边界的映射，保守装饰单个 Text 内的可用汉字读音；与原书 ruby 完整范围有交集、跨格式／part 或无法核验的候选跳过。词首、词尾连续假名与读音对应且剥离后仍有读音时，从注音范围去除；不匹配的边缘保留，读音被耗尽时回退整词，词内假名不拆分。`rubyLabel` 返回相对 token 的码点起点，装饰范围与整词核验范围分别映射到原 DOM UTF-16 边界；裁剪不能绕过原书 ruby、跨节点或原文失配检查。包装后重新建立 Text 投影，排除 rt／rp；复制只保留正文，搜索高亮按正文 Text 分段，不把读音纳入范围。

原书／全量与展示／按需／隐藏分别保存为逐材料版本偏好，旧淡化值迁为展示。设置变化保留 section、iframe 身份及 srcDoc，`useLayoutEffect` 原地更新排版、投影与几何并在绘制前恢复锚点；自动 ruby 首次装饰后保留，原书范围通过局部 CSS 折回普通正文几何。新增节点显式登记到阅读器事件边界，不把扩展后插节点一并放行。显示方式用透明度保持几何；按需支持悬浮、轻点、选区和正文 R 键。

全量数据未成功时先保留现有偏好与正文，请求完成后才应用。`preference-submission.ts` 的 `ReaderPreferenceSubmission` 集中资源等待、意图失效、有效提交、几何变化分类与存储结果；页面在 layout effect 绑定最新章节与 QueryClient／显示适配，卸载时使旧请求失效。新的偏好意图、章节切换与恢复默认都隔离旧成功和旧失败；再次挂载不会恢复旧请求的提交资格。独立布局修订确保每次恢复失效都有对应布局提交，重复恢复默认不会卡住位置保存；ResizeObserver 依实际正文就绪条件绑定，覆盖正文先到、注音后到的挂载路径。章节导航仍建立新 surface，按代次隔离旧任务。

#### 阅读布局与导航协调

纯显示方式、主题与原书范围下迟到的读音数据只更新呈现，不触发 iframe 尺寸探测。`reader-presentation.ts` 的 `ReaderPresentation` 集中已接受目标到稳定正文的协调：章节、设置、DOM 代次及布局修订进入同一快照，换章与精确重试统一替换 surface，同章导航和重复设置通过布局修订请求恢复。它组合 `ReaderLayout`、`ReaderFrames`、阅读检测和位置队列；页面提供尺寸、锚点捕获和 DOM 定位 adapter，不再排列 Frames 更新、测量、资源就绪与恢复回执的调用顺序。

`ReaderLayout` 继续负责稳定锚点、延迟保存、布局票据、几何判定与资源就绪集合。几何提交仍在 `useLayoutEffect` 内同步执行，协调器拒绝旧快照与错章正文；需要布局时先收尾旧行内动画，再进入恢复、更新排版并由 Frames 测量尺寸和正文末端。纯配色跳过动画收尾和几何测量，行内译文的普通 `reflow` 保留独立动画与像素补偿。新 surface 即使几何参数相同也使旧采样许可失效；首次字体与图片全部就绪后才恢复，重复或过期就绪通知不重测。DOM 恢复及票据校验完成后才开放采样，避免临时尺寸被保存为阅读位置。

`reader-navigation.ts` 的 `ReaderNavigation` 集中目录、搜索、图库、相邻章和返回的导航意图、目标校验、章节记忆选择、临时原点及切章锁。页面绑定当前设置、章节读取和 DOM 呈现 adapter，读取同一状态快照；每次导航只调用一次章节加载入口，继续沿用现有 QueryClient 与缓存键。校验通过的结果携带此次加载的 Chapter 与选定 part；章节身份、版本及目标范围必须一致，页面直接使用这些对象，不再查缓存或回退到旧章的同索引 part。请求身份和已接受的 surface 身份分别管理：新章取回前旧章仍可正常呈现和保存，旧完成不能解除新请求锁；工具切换使旧请求失效，正常导航只关闭发起侧。不可用状态解除忙碌锁并继续禁用相邻操作，保留原呈现回调供重试。卸载使旧请求与完成永久失效，重新绑定取得新资格；相同快照不重复通知页面。

`MaterialReader.tsx` 保留文字／图片定位、出处校验、非阅读轴清零、章末补偿和界面反馈。DOM adapter 返回定位结果，`ReaderPresentation` 在布局完成后执行当前导航回执，再更新高亮、标记及阅读进度；普通重排不重复消费回执。导航 module 继续核对 surface、目标内容身份和原点修订，只有实际返回定位成功才消费原点，失败保留并提示重试。文字矩形在增加正文留白前检查原始几何，零尺寸或非有限矩形不冒充定位成功。

正文暂离取消延迟保存并使旧导航回执失效，只保存已成功呈现的位置；保留待呈现目标、尚未消费的物理章首意图、iframe 和资源就绪集合。恢复后重提布局并绑定新回执，期间到达的当前资源仍可用于恢复。主动离页保存旧稳定位置时，不能覆盖尚未呈现的新目标。真正卸载延迟到下一任务释放 Frames；StrictMode 的 effect 重放或重新激活会取消释放，避免清空仍保留的 Document。协调 interface 的测试与浏览器证据见[呈现协调验收](handovers/archived/READER_STATE_HISTORY.md#reader-呈现协调)，原导航深化与注音兼容限制分别见[导航验收](handovers/archived/READER_STATE_HISTORY.md#阅读跳转与临时原点)和[全量注音验收](handovers/archived/full-ruby/ACCEPTANCE.md)。

`return-origin.ts` 的 `JumpReadingSession` 管理连续查阅与继续阅读的边界，阈值集中在 `JUMP_READING_POLICY`。页面将正文 wheel／阅读键／触摸移动及滚动条操作关联到稳定视口采样，横竖排统一为正向阅读轴；每次输入仅允许后续 800ms 内的位移计入，净前进至少一视口且首末移动跨越 5 秒后确认继续阅读。移动间隔超过两分钟重建候选，页面失焦／隐藏、工具开关及几何恢复丢弃未确认信号与旧几何基准。确认不清空原返回点，下一次通过目标校验的导航才替换为当时的稳定位置并重置检测；失败请求保留信号。返回定位成功后消费原点，失败保留原点供重试。

### 3.1.4 文本分析与统计契约

`services/material_content.py` 集中公共 `MaterialIdentity` 与内容装载。轻量 `require_material` 只查公共身份和来源可见性；`load_material_content` 按完整身份核验后显式装载模态内容，按模态返回 EPUB 或时间轴字幕快照。目录、usage、翻译可见性与删除门禁不读取 EPUB BLOB；旧列表的 warnings 通过批量小字段查询保留 HTTP 兼容。出处核验仍显式读取内容快照并在发布时复核，不因拆表削弱保护。

章节片段、章节译文和记录检索共用 `EpubContent`，解码前结束读事务，随后在线程中解码和校验；返回前用同一新读事务核对来源、材料完整身份、编译包字节和候选可见性。警告字段不参与内容快照等价。

`services/material_text.py` 的 `MaterialText` seam 提供 `text_resources()` 和 `navigation_targets(TextSpan)`。EPUB adapter 保留资源顺序、重复 spine 和同章连续 part 的范围核验；导航目标按 kind 区分，旧词汇 HTTP 响应在序列化处收窄为 EPUB 投影。注音、统计与词汇计算只依赖文本资源接口，字幕 adapter 以主轨 Cue ID 标识每条文本资源，校验摘要与码点范围后返回 `timed_text_v1` 导航目标及起止毫秒；副轨保留在字幕包中。注音发布前复核完整材料身份，统计与词汇在短会话外解包和计算，返回前继续核验可见性及确切代次。

B1 已建立 `nlp/contracts.py` 的词法契约、`nlp/assets.py` 的完整资产解码与 `services/epub_readings.py` 的格式适配。解码预算按输入正文规模集中计算，检查压缩流完整性、资源顺序／身份／摘要、原文范围和六项词性，保留合法零跨度。旧阅读 DTO 以原类名重导出，API wire format 未变；完整资产解码无需 chapter。B2 的纯计算位于 `nlp/statistics.py`，资源读取位于 `services/statistics.py`，API 包装在 `statistics_schemas.py`。

2026-10-20 在 S0 确认，按 B1／B2 实施；交付状态见[实施基线](handovers/MVP_IMPLEMENTATION_BASELINE.md)。词法分析接收有序文本资源，每项仅含 `resource_id`、NFC `text` 与 `text_sha256`，不依赖 EPUB 呈现类型。EPUB adapter 负责转换；原始资源顺序与重复 spine 条目、token 字段、配置和资产摘要语义保持兼容。内部词法契约与阅读 API DTO 分开，完整资产解码独立于 chapter；生产章节投影由 `ReaderViews.chapter_readings` 提供；旧投影仅随冻结测量基线维护。现有构建／发布与代次门禁继续生效。

统计纯函数消费正文资源和确切代次的完整词法结果。规则 v1 按 resource_id 去重，同 ID 要求正文摘要和分析结果一致；不同 ID 即使文本相同也分别计入。过滤零跨度、空白表层及词性首项为 `空白`／`記号`／`補助記号` 的记录，保留助词、助动词、数字和 OOV；词典形缺失、空白或 `*` 时回退 surface，不用表层读音作归并键，不修改原资产。令有效词次为 N、词种为 V、频次为 1 的词种为 H，单次词种比例为 H/V；空分母返回 null。

覆盖率按频次降序、同频词典形稳定排序，前 k 种的累计词次除以 N；80%／90%／95% 取完整序列上的最小 k。曲线最多 512 点，保留起点、终点及三个阈值点；空序列没有曲线。字符数按定位正文的 Unicode 码点计，含空白与标点；汉字按 Unicode 名称前缀 `CJK UNIFIED IDEOGRAPH-`／`CJK COMPATIBILITY IDEOGRAPH-` 计，记录 Unicode 数据版本，计算不同汉字数与单次汉字数。这里不做 NFKC，也不计入々、〇或兼容符号展开后的汉字。

GET `/api/materials/{material_id}/statistics` 接受明确的 version_id 和可选 generation_id。返回正文统计、可空词法统计、范围／规则版本和确切代次；无当前代次时正文统计可用，不隐式准备分词。显式代次必须属于材料与版本，缺失为 404；材料版本冲突为 409。正文缓存依赖版本、正文摘要、范围和字符规则；词法缓存另依赖代次及词法规则。标题、封面、usage、阅读位置不参与键。

统计按需在线程中计算，解压／扫描不阻塞事件循环、不占写事务或聊天 Job 名额。缓存和并发均有集中上限，相同键合并计算，重启可重建；不新增数据库表。缓存读取和耗时计算返回前检查 Source／Material 可见性，响应始终保留实际输入身份，代次切换不得混合两批结果。统计错误或等待不阻断详情与阅读，GET 不写 Run、usage 或位置。前端经独立 TanStack Query 读取汇总，用现有 SVG 展示，不下载全书 token。

`StatisticsRuntime` 由每次应用 lifespan 创建，保存冻结结果的 JSON bytes，LRU 默认上限 128 条／8 MiB，计算并发 2、在途含等待任务最多 16；超大单结果返回但不缓存，失败不缓存。请求取消不取消同键共享计算；关闭时排空实际线程再释放数据库。每次读取及完成后使用新短会话核验可见性，缓存不能绕过 Source 删除。缺省代次在请求开始固定，途中切换仍返回原代次身份，下次读取采用新指针。

前端 `catalog/BookStatistics.tsx` 在详情信息后独立加载；查询键包含材料、版本和可选代次，与目录／元信息查询分离。`catalog/statistics-query.ts` 集中详情及词汇页的当前代次观察：页面可见时每 30 秒轮询，重新进入和窗口回焦时更新；准备成功且代次改变后使已有当前统计查询失效。显式代次不轮询，不提供常驻刷新按钮，错误状态可重试。普通信息编辑不使统计失效。加载、失败、无代次与零词次分别显示，错误不继续展示缓存中的旧正文；说明区呈现实际分词配置和规则版本。基础统计证据见[B2 验收](handovers/archived/text-study/ACCEPTANCE.md#b2-文本统计与书籍详情)，自动更新与词汇的本轮检查见[词汇验收](handovers/archived/reading-practice/ACCEPTANCE.md#材料词汇与自动统计)。

材料词汇的纯计算位于 `nlp/vocabulary.py`，格式适配与读取位于 `services/vocabulary.py`，响应包装在 `vocabulary_schemas.py`。词汇与统计共用 `nlp/statistics.py` 的 `counted_tokens`，统一验证资源、正文范围、六项词性以及有效 token 的过滤和词典形回退。先按一级词性过滤 token，再归并；搜索在完整归并组的词典形、表层与读音中做子串匹配，比较时使用 NFKC 并将片假名转换为平假名，支持假名与宽度差异，不处理罗马音。查询回显仍为 NFC，原文、资产与归并键保持原值；命中后保留筛选后的完整频次。

GET `/api/materials/{material_id}/vocabulary` 必填 `version_id`，可指定 `generation_id`，接受 `q`、`pos`、`sort=frequency_desc|frequency_asc`、`offset` 和 `limit`（默认 40，上限 100）。返回确切输入身份、配置、规则版本、`scope=unique_resources`、`status=ready|unavailable`、查询条件、总词种数、分页与 `available_pos`。词性选项来自该代次全部有效词次。每行返回 `word`、`frequency`、多读音／表层／六项词性及 OOV 词次数；样本排序后分别最多 8／8／16 项，`variants_truncated` 标明截断，搜索仍覆盖完整分布。无当前代次返回 `unavailable`，已分析但无命中为 `ready` 且空页；显式代次缺失或不属于材料版本为 404，材料版本冲突为 409。

GET `/api/materials/{material_id}/vocabulary/occurrences` 必填 `version_id`、`generation_id` 和归并键 `word`，可指定同一 `pos` 与分页。返回完整出现总数及分页 token 的资源摘要、码点范围、原文和前后各最多 40 码点的上下文；同一资源只计一次，与词表频次一致。`presentation_policy=first_navigable_spine` 表示选择首个能在同章连续 part 内完整呈现该 token 的位置。跨章或无合法呈现时保留 token，但章节／part／spine 字段为 null。出现查询绑定确切代次，不随当前指针切换混入新结果。

词汇扫描和 EPUB 位置适配在工作线程执行，分页 JSON 复用同一个 `StatisticsRuntime`，键包含不可变输入身份、词汇规则与查询／分页条件；不新建全书 token 常驻缓存。`services/statistics.py` 提供共用的输入解析、资源加载与返回前复核，缓存命中和耗时计算均重新核验材料、来源及资产身份。两类 GET 不准备分词、不创建学习内容或 Run，也不写 usage／阅读位置。

前端词汇与出现查询键包含版本、明确代次和完整查询条件，响应再次核对材料身份，出现查询另核对归并键和词性。`materials/vocabulary-navigation.ts` 创建临时 URL 精确目标；阅读入口验证材料版本、章／spine／part、资源正文摘要、范围及原文快照，复用现有定位投影与临时高亮。该目标不产生永久词条或 Occurrence，页面状态与返回路径见[材料词汇页](INFORMATION_ARCHITECTURE.md#材料词汇页)。

### 3.1.5 位置书签

`material_bookmarks` 绑定 Material 与不可变版本，保存 `PositionAnchor`、章名、摘要、备注、创建请求与独立 revision。书中排序使用章序、part 序、资源码点、同点图片顺序及图片局部进度，ID 为最后稳定排序键。阅读停留和排版保存不更新书签；跳转通过现有 `ReaderNavigation`，采用当前设置，不将书签创建时设置恢复到正文。

`ReaderViews` 在已校验编译视图上验证文本或图片位置，派生排序、摘要与章内进度；计算在写锁外执行，写入短事务重新核验材料身份与可见性。`bookmark_positions.py` 集中摘要及附近判定规则：新摘要总预算 120 个 Unicode 码点，同章可跨相邻 part，围绕当前位置优先选择句末或换行边界，长句再使用逗号，必要时硬截断并标示省略；整理空白，不包含 ruby 或应用附加文字。无附近文字的图片可取原图 alt，仍受总预算约束。既有摘要保持原值，章内进度从当前不可变材料及书签锚点派生，不增加存储字段。

接口以 `/api/materials/{material_id}/bookmarks` 为前缀：GET 按 `version_id`、`offset`、`limit` 分页（默认 40、最多 100）；POST 接收冻结的 `request_id`、`position` 及默认 false 的 `allow_nearby`；`/{bookmark_id}` 提供 GET、PATCH 备注及 DELETE。书签响应包含可空的 `chapter_progress`，沿用现有原文进度规则，不将章内比例当作全书比例。

创建先按材料与 UUID 核对幂等，同请求不同位置拒绝，已删除请求不能重建。新请求在写事务内检查附近活跃书签：同版本、章节、part、资源及位置种类，文字相距不超过 24 码点且中间没有句末或换行；图片为相同图片且局部进度差不超过 0.05。附近检查返回最近的已有书签，以 `{kind: "nearby", bookmark: ...}` 区分成功创建，不写入、不合并或修改已有记录。`allow_nearby=true` 显式继续创建，保留首次位置及请求 UUID；重试先处理已经成功的同请求记录，避免再次提示或重复创建。附近判断不使用摘要文本、排版设置或显示百分比。

备注 NFC 规范化、最多 5000 码点，PATCH 和 DELETE 携带 `expected_revision`，陈旧请求返回 409。成功添加和编辑不产生 Run、Segment 或阅读位置写入。

书签独立删除设置 `deleted_at`。所有读取和修改检查材料与 Source 可见性；材料删除保留行及备注，不在重新导入时换绑。`0003_material_bookmarks` 从现有复制配置迁移继续增量建表，原有数据与配置保持。前端经生成 DTO 和 TanStack Query 访问，列表分页与备注草稿按材料版本及书签身份隔离。

### 3.2 关系

下图为已实现实体关系。Occurrence 未来关联 Segment 和具体 AnalysisRevision／Section，契约见上表与第 4.4–4.5 节。

```mermaid
erDiagram
  Source ||--o{ Segment : contains
  Source ||--o{ Material : contains
  Material ||--o| EpubMaterial : epub_content
  Material ||--o| TimedTextMaterial : timed_text
  Material ||--o| MediaFileBinding : binds
  Material ||--o| MediaPlaybackPosition : playback
  Material ||--o| ReadingPosition : resumes
  Material ||--o{ ChapterReadingPosition : remembers
  Material ||--o{ MaterialBookmark : bookmarks
  Material ||--o| MaterialUsage : tracks
  Material ||--o| MaterialCover : caches
  Segment ||--o{ Analysis : has
  Analysis ||--o{ AnalysisRevision : versions
  AnalysisRevision ||--o{ Section : derives
  Segment ||--o{ ChatThread : has
  ChatThread ||--o{ ChatMessage : contains
```

### 3.3 三个版本号

以下为版本追溯规则；prompt与normalizer版本已记录到当前调用／产物，extraction_schema_version留待提取实现：

- `prompt_version`：每个 prompt 模板文件头部声明，渲染时写入 Run。
- `normalizer_version`：规范化器的规则一旦变化就递增。**格式契约 prompt 与规范化器是一对**，修改其中一方时必须检查另一方。
- `extraction_schema_version`：提取 schema 或 anchor 规则 `[TBD-03]` 变化时递增。

### 3.4 2B 问答历史基线

[后台问答历史设计](handovers/archived/DISCUSSION_HISTORY.md#后台问答与持久历史)保留受理、停止、恢复的取舍及验证结论；原始字段与 API 快照可从 Git 历史取回。现行输入与历史规则见[上下文管理器](#41-上下文管理器servicescontextpy)，受理事务、幂等及 Run 可见性见[Job 与 Worker](#46-job-与-workerjobs)，工具循环及预算见第 3.5 节。

### 3.5 2C Analysis 与工具执行实现

`analysis_models.py`、`analysis_schemas.py`、`services/analyses.py`和`services/normalizer.py`实现持久Analysis、不可变Revision和派生Section，相关表纳入当前初始基线。Analysis.current_revision_id指向最新版本，编辑以基础修订校验并创建新版本；未修改块保留uid和原文。创建／编辑的操作身份与payload共同保证幂等，不能跨Segment重用操作身份。

`jobs/agent.py`执行统一的主对话工具循环。Job.execution_state持久保存实际协议历史、预算、成果和具体待审方案，一个Job可关联多个Run；Run结束、成果保存和Job完成分别判断。当前审核决定由 `decision_request` 保存，执行时优先读取该请求；仅缺少此键的旧状态从原扁平字段读取。`decision_requests` 保留历史决定收据，供原样重放核实。`waiting_review`仍占用线程活动任务身份，批准或拒绝须绑定方案版本；拒绝可附加指令，批准不把附加指令悄悄写进已展示方案。重启中断执行中的任务，待审核方案可重新打开；已保存的成果始终保留。

工具审核需持久记录所属线程、目标及基础版本、具体拟执行操作、用户决定／附加指令与执行结果。当前Analysis工具把具体方案、决定与执行事实保存在Job.execution_state中，状态包含waiting_review；Occurrence及复杂组合方案仍待设计。待审核方案与正式 AnalysisRevision／Occurrence 分开，批准后仍可能执行失败，二者不能混为一条成功记录。

执行预算由 `jobs/agent.py` 维护：最多 8 次模型调用，单次调用上限 180 秒，累计计时上限 600 秒，输出上限 200000 字符。上下文上限与测量集中在 `services/context.py`：当前 `messages` 和冻结的 `tools` 按同一 JSON 结构序列化，以不转义 Unicode 的字符数计量，上限为 200000；不按协议适配后的传输格式或 token 数计量。首次受理、每次派发及 `save_analysis` 提交前的后续请求预检共用该规则。首次超限返回 422 `context_limit`，不创建 Job、消息或 Run，不固定片段原文，也不改变线程状态。

累计值通过 `execution_state.model_seconds` 持久保存各次 `_invoke` 的实际耗时（包含其内部授权核对／入口等待），不是整个 Job 的墙钟时长；人工审核等待和外部工具处理不计入。下一次调用时限取 180 秒与剩余累计时间的较小值。各次调用共享计数和全局并发名额，不在审核恢复时重置预算。停止撤销执行标识，后续调用和保存均再核对持久状态；已进入的模型调用仅尽力取消，不能保证远端不再计费。

消息历史默认保留正向 `after_ordinal` 分页；`direction=backward` 配合可选 `before_ordinal` 从最近消息向前读取，页内始终按 ordinal 升序。助手消息附带 `job_summary`，仅包含成果引用、错误与失败重试输入；页查询投影所需 JSON 字段，不载入完整调用历史。前端首屏取最近50条，再由用户按需加载更早消息。

公开接口包括片段Analysis列表、指定Analysis／Revision读取、删除影响与用户删除，以及Job的具体审核决定。AI生成与Section写入经Job执行及工具审核；用户人工创建与全文修订使用第5节的业务接口，不启动Job或工具审核。实际字段以生成的OpenAPI和版本化工具模板为准；Occurrence尚未实现，见[2C验收记录](handovers/archived/DISCUSSION_HISTORY.md#首版-analysis-和成果工具)。

## 4. 模块设计

### 4.1 上下文管理器（`services/context.py`）

职责：`services/context.py`组装主对话接受快照与历史，`jobs/agent.py`按实际调用追加模型协议项与工具结果。资料范围遵循[PRD 4.5](PRD.md#45-讨论共享资料与成果保存)和[F7](PRD.md#f7-片段讨论与成果整理)：读取工具校验当前Segment归属，不搜索其他线程聊天历史；跨线程只共享本Segment持久成果。内容与执行状态依据持久记录，实际使用的出处留痕，不默认载入全部资料。当前已实现Analysis读取，Occurrence读取仍是目标约束。

输入采用当前 Source／Segment、学习背景、适用预设、本轮问题及本线程成功的完整协议历史。失败／中断残文保留展示，不自动拼入后续请求；其中已保存成果按下文恢复规则处理。

主对话通过[`app/prompting.py`](../backend/src/app/prompting.py)组装有序、带版本的上下文事件。`ContextPlugin.emit(facts)`在冻结的事实快照上返回一个或多个`ContextEvent`；事件具有插件内稳定key、版本、完整文本及system／context流。通用组装器只处理身份、顺序、版本和文本摘要，不认识学习背景字段。内置[`context_plugins.py`](../backend/src/app/services/context_plugins.py)以有序元组配置基础规则、来源、片段、学习背景和讲解预设；各自模板维护具体字段与表达，画像重构不要求修改差量算法。不提供外部插件发现或异步生命周期。

首轮按system流、context流、当前问题的顺序注入；system流使用system消息，context流使用user资料消息。后续原样保留完整协议历史，仅追加变化模块的完整当前值，再追加问题；不重复未变化的材料和偏好，也不作字段级patch。模块版本或文本变化只替换该模块；流内成员增删、换序时追加该流的完整快照，明确撤销未列出的旧模块。空字段、取消预设和空流均有清空语义，空模块正文显示明确的清空标记。基础规则变化同样在末尾追加system更新，不改写历史前缀。事件用途与替代规则由[`context/events_v1.j2`](../backend/prompts/context/events_v1.j2)表达；`[应用自动注入消息]`及中文方括号标识来源、用途和内容边界，实际消息角色仍由协议字段确定。

差量基线`context_state`随`Job.input_snapshot`保存，只取实际接续协议历史的同一成功Job；失败／中断任务不推进基线。未知或损坏基线、旧历史重建及协议转换重新提供完整当前状态。快照版本为4，当前组合版本为`v8+tools_v5+context_v1+user_v4`；`user_v4.j2`只包含用户消息正文。插件、工具与实际消息在受理时冻结，worker和工具循环不重新求值。旧Job／Run及用户预设不随升级改写；未更新背景与偏好持续适用，对话任务按用户当前意图承接或切换。文档组织预设按当前任务采用。

片段模块提供目标原文、前后文、参考译文、听写、材料派生出处与用户填写的出处说明，个人管理备注不注入。材料出处复用`material_provenance.resolve`的可读display与状态，正常时含材料名称、章节及可派生的章内位置；删除或失效时保留可用名称并明确状态，不沿用未核实的章节位置。因解析器会释放读取事务，[`context_provenance.py`](../backend/src/app/services/context_provenance.py)在聊天受理写锁外准备结果，受理事务内复核片段、持久出处及材料依据，变化则拒绝新任务；已有请求优先幂等重放。快照仅保留display、status、material_id及version_id，模型正文只接收可读出处和状态。材料改名或删除无需改变Segment.revision，也会在后续请求中触发片段模块更新；原受理消息和持久出处不改写。

普通`JobCreate`、`JobResponse`与`RetryInput`仅保留`question`，不再提供独立`additional_instructions`。正文以NFC码点计，最多20002，容纳旧两个10000码点字段及合并空行。旧快照、请求与模型消息不迁移；读取旧任务或恢复失败重试时，以双换行连接原问题和旧补充原文；同键幂等比较也采用该投影，保留原请求记录。已受理旧普通任务继续执行冻结消息。审核`JobDecision.additional_instructions`及工具反馈独立保留，不并入新一轮问题。

`save_analysis(source_md, title?)`要求Agent完整提供非空、自足的Markdown正文，最大持久正文长度为500000字符；可选标题去除首尾空白并做NFC规范化后为1–200字符，省略时从正文取名。工具只进行本地校验和保存，不调用模型、补写正文或打开内部写作分支；成功返回status、title、analysis_id和revision_id。创建沿用原文保护、归属、操作身份与不可变修订规则，Run出处指向实际产生该保存工具调用的普通chat Run；重复同一call保留首次出处。总标题不随Section编辑改写。

用户重命名使用 `PATCH /api/analyses/{analysis_id}`，仅提交新 `title`，返回当前 `AnalysisListItem`。短写事务核验讲解及父级可见性，仅更新名称与更新时间；同名请求幂等返回，多次改名按实际写事务顺序生效。名称不属于修订，重命名不改 Markdown、Revision、Section、引用或 Run，不需要数据库迁移；当前和历史详情均读取讲解现名称。前端只合并缓存中的名称与更新时间，再刷新详情、列表、来源聚合和本章记录，保留所读修订及正文。

「创建 AI 讲解」通过`GET /api/chat/explanation-prompt`读取版本化的`explanation_request_v1.j2`。前端以每个快捷token冻结问题与模型，幂等创建新的普通线程并提交一次普通Job，不复用已有线程，不创建专用生成任务；问题明确请求创建并保存一份独立讲解；Agent填写完整Markdown并调用save_analysis，成功后在对话报告结果，无须重复全文。每个token的创建与提交独立完成，不依赖当时显示哪个线程。响应不确定时核实原请求，不重新发起模型调用。

普通解释直接保留在主对话；用户明确要求保存或整理成独立资料时，Agent在`save_analysis`参数中写完整正文，工具本地保存并返回真实成果身份，随后主循环可回复保存成功。正文不要求在聊天可见回复中重复，但完整参数保留在实际协议历史中。列表、确切版本读取与Section编辑沿用同一主循环和现有审核；不提供消息引用式保存或额外模型写作流程。写入授权与调用时机由系统规则表达，工具说明描述能力、输入和结果；权限、归属、停止和实际写入由运行时校验，不增加关键词式意图判定。

保持相同前缀以争取Provider缓存命中，实际命中通过usage的cached／hit／miss字段观察，缺失值保持未知。所有模型请求使用同一工具清单及`tool_choice=auto`，不再为写作切换none。保存前还须检查当前协议消息、工具定义和实际保存结果能否容纳下一次请求；超出200000字符上下文预算时不提交讲解，也不截断成功历史。普通保存成功后的收尾失败仍按真实成果反馈，不把已保存误报为未保存。

同协议历史保留实际reasoning与工具字段。旧版本或协议切换时，无法合法重放的原生消息作为按原顺序保留的历史资料追加，不伪造私有推理或用摘要替代内容。已保存但收尾失败的成果在下一轮以持久事实恢复。渲染后的messages、工具定义和模板版本写入快照及Run；长期依据为[主对话system](../backend/prompts/chat/system_v8.j2)、[本轮输入模板](../backend/prompts/chat/user_v4.j2)、[工具定义](../backend/prompts/chat/tools_v5.json)、[快捷问题](../backend/prompts/chat/explanation_request_v1.j2)及[上下文实现](../backend/src/app/services/context.py)。历史转换与成果恢复另使用`chat/history_material_v1.j2`、`recovered_artifacts_v1.j2`；临时聚合审阅快照不是生产依据。

旧任务执行以已保存的实际messages、tools或prompt为准，不从旧模板文件重新渲染。旧模板保留用于源码与阶段记录对照，`translation/v1.txt` 和 `translation/system_v2.txt` 还由兼容性测试读取以构造旧任务快照；历史引用及保留用途见[旧模板核对记录](handovers/archived/DISCUSSION_HISTORY.md#旧模板引用与保留核对)。历史记录中的旧文本仍可随冻结历史回放，文件是否参与当前加载与历史文本是否保留分别判断。

**持久讲解格式契约**（占位，`[TBD-07]`）：

- 可选的前置总述（preamble），建议包含整句翻译和结构概览；
- 每个学习对象用一个二级标题（`## `），标题简洁地点明对象；
- 学习对象内部可用三级标题（`### `）组织，不使用一级标题；
- 不要求 JSON，不规定学习对象的内部写法。

### 4.2 LLM 层（`llm/`）

当前生效提示词的主体统一使用中文，协议字段、工具名、版本标识和原文示例保留原有表达。暂不引入提示词多语言机制，后续根据实际语言需求或效果比较另行设计国际化方案。

- **统一接入配置**：Provider、模型和用途默认值通过设置 UI 经服务层维护。`config.py`读取应用运行TOML，模型接入配置由`services/settings.py`维护SQLite来源；服务层按 PRD F1 解析用途默认值、对话线程选择及单次覆盖。片段保存时预选模型的要求仍按 [PRD F1](PRD.md#f1-设置)待收口。
- **配置快照**：任务被接受时确定 Provider 配置身份、base_url、模型 ID、有效协议与参数，保存非敏感的实际请求配置。worker 执行时不得重新读取最新默认值来改变目标。凭据已采用独立文件及内部引用，更新产生新引用，删除检查包含活动Job（含待审核），不能把密钥复制进 Run 或普通配置响应。
- **协议适配**：基于 `openai.AsyncOpenAI` 分别适配 Chat Completions 与 Responses 的文本请求、响应及流式事件。上层业务使用统一文本与原生工具调用接口，不承担协议字段映射；覆盖两种协议普通／流式的工具结果、reasoning回放和缓存用量，结构化提取仍待Occurrence切片。
- **结构化提取输出（未来）**：对已支持的 Provider／模型／协议组合优先采用原生结构化输出；明确采用兼容方式时，在 prompt 中给出 schema 并校验、重试。记录实际使用方式；鉴权、网络等错误不自动触发换协议或换模型，兼容输出同样不得绕过业务校验。
- **模型发现与验证**：列表获取与用户手动模型登记并存；缓存列表并记录刷新结果。列表、文本调用与输出能力分别验证，不能把模型出现于列表当作完整能力声明。验证能力属于具体配置组合，不只属于模型名称。验证 Run 固定非敏感配置和凭据引用，每次只调用一次、60 秒超时，共用全局并发上限 2；非流式响应脱敏留存，流式保存脱敏聚合正文与终止元数据，不记录可能重组出密钥的逐包碎片。页面只观察持久记录，重启不自动重放。
- **本地对话历史**：首轮文本问答在本地保存完整消息与来源，允许后续回复改选模型；Provider 远端会话标识不是唯一历史依据。协议内部状态的处理留在适配层。
- **Run 记录**：每次模型调用前创建 Run，结束时写入输出、用量和状态；用户触发的模型调用验证同样记录。配置失效明确报告，不悄悄采用其他默认值。
- **有限执行预算**：底层临时故障重试、结构化输出修复和 Agent 继续尝试需受协调后的有限预算约束，不能各自重新获得一套预算而无界叠加。当前Analysis工具循环由`jobs/agent.py`遵循第3.5节预算。未来提取修复须复用协调预算；所有实际模型调用继续记录Run。
- **开发缓存（未来预留，当前没有dev_cache配置项或本地缓存实现）**：缓存身份包含 Provider 配置身份与端点、协议、模型、实际参数、消息和输出契约等非敏感请求内容，避免不同接入方式共享错误结果；缓存到 `data/llm_cache/`。未来测试录制与回放可复用同一套机制（见第 8 节），不将凭据内容写入缓存。
- **流式观察**：模型验证轮询持久Run，问答／Analysis轮询Job的持久状态和聚合正文，不新增SSE。后续SSE须为每个订阅者独立分发并支持从持久记录补读，不能用单个消费队列让不同页面分走事件。离开与重连不重复发起生成，执行与恢复见第 4.6 节。

配置与凭据更新规则：每次接入配置或模型参数变更提升版本，旧能力验证失效；运行结果仅在版本仍一致时更新能力状态。停用Provider阻止新验证，不改已接受快照；存在未完成验证时拒绝删除，否则逻辑删除并保留Run。凭据不回显，旧引用暂保留；物理清理策略留待后续设计。

模型登记以 `(provider_id, model_id)` 唯一索引约束；重复登记返回 409。单独删除模型只移除登记，拒绝存在 queued/running 验证的删除；历史 Run 保留原内部身份与快照，默认值保留旧 ID 并显示失效，重新登记获得新身份。配置修改、模型登记／删除、接受验证及验证终态更新使用 SQLite 短写事务串行核对与写入；发现请求不持有写锁，返回时检查 Provider 修订，过期结果不覆盖新配置。接入配置变化清除旧发现状态，普通刷新失败仍保留当前配置的缓存。数据库拒绝重复登记，不自动合并或删除记录。

### 4.3 规范化器（`services/normalizer.py`）

签名：`normalize(source: str) -> NormalizedDoc`，是纯函数。

规则：

1. 用 markdown-it-py（CommonMark）解析，只关注 `heading_open` 中的 `h2` 和 `h3`，利用 token 的 `map` 字段取得行号范围（ATX 和 Setext 两种标题写法都能正确处理；代码块中的 `##` 不会被当作标题）。
2. 按**行**切分：第一个 h2 之前的所有行构成 `preamble`（可以为空）；从每个 h2 所在行到下一个 h2 之前的行构成一个学习对象（LO）。
3. h3 只作为 LO 内部的子索引（记录标题和行号），不单独切块。
4. 编号：LO 的 `display_no` 依次为 `LO-1..n`，preamble 为 `P`。每个块有 `uid`（ULID）和 `handle`（`s_` 加 uid 的 4 至 6 位后缀，在同一文档内保证唯一），供 LLM 引用。
5. 修订时由持久化服务依据明确编辑操作保持未变动块的`uid`和`handle`，**不做内容相似度匹配**。
6. 警告（只记录，不阻断）：没有 h2、出现 h1、LO 正文为空、LO 标题重复。

首次持久身份由`services/analyses.py`分配；纯函数内部不生成随机ULID。持久化层在新修订中显式延续未修改块身份。行切分只识别CommonMark的CRLF／CR／LF，保留原始文本，不将Unicode段落分隔符误作Markdown换行。

**不变式**（必须有性质测试覆盖）：

- R1 可复原：`"".join(b.raw for b in blocks) == source`，逐字符相等（包括末尾换行）。
- R2 幂等：对同一输入多次规范化，得到的切分结果（行号范围、标题）相同。
- R3 不改写：规范化器不修改任何文本。

### 4.4 可选批量提取（未来模块，`services/extraction.py`尚不存在）

产品范围与再次整理行为见[PRD F5](PRD.md#f5-学习条目创建与整理)。未来批量提取以明确选定的AnalysisRevision为讲解依据，目标原文仅用于定位核对，不读取独立讨论补充或自行补讲。

输出契约带 `extraction_schema_version`，包含受控的 `kind`（`grammar`／`lexis`／`expression`／`other`）、受控 `tags`（见 GLOSSARY 第 4.1 节）、原文 `surface`、`anchors`、语境 `gloss` 与 `section_refs`。`surface` 必须定位到目标原文，`section_refs` 必须属于所选修订；系统补充 Segment、Source、具体 Revision／Section 和提取 Run 的出处。字符偏移以 Python `str` 码点计，anchor 比较使用 NFKC。具体的不连续定位、重复文字消歧及按类型制定的 anchor 规则 `[TBD-03]` 尚待设计。

未来写入层将Agent创建限制为pending；每项必须可独立识别、校验并完整保存，失败项只存诊断，不形成无效Occurrence，整体不可解析时不猜测部分成功。校验通过不证明教学正确或覆盖完整。内容与出处修改须作为同一方案保存，不能按相同anchor或位置自动合并，不能迁移历史引用；不强制建立用户管理的提取批次，但每次操作及来源须可追溯。

校验错误回传具体问题，恢复核实与幂等见第4.5节，预算见第4.2节。旧的固定“最多重试两次”不能作为与Agent循环叠加的独立策略。候选保存与继续执行协议仍见`[TBD-16]`；用户整理及部分失败行为由[PRD F5](PRD.md#f5-学习条目创建与整理)、[F8](PRD.md#f8-状态与诊断)维护。

### 4.5 讨论与成果保存（Analysis已实现，Occurrence待设计）

讨论行为及目标判定见[PRD F7](PRD.md#f7-片段讨论与成果整理)。执行层要求实际操作带明确对象身份与基础版本，不能用标题或聊天指代替代定位，提示词不能替代权限／数据校验。候选必须引用实际保存的Revision／Section，待审方案不能充当正式出处。修订保持不可变；显式身份映射可延续uid，全量替换无映射则分配新uid。生成内部机制集中在第4.1节。

#### 已实现Analysis工具与Section写操作契约

当前提供Analysis显式保存、列表／确切版本读取和按块编辑；候选查询、创建一个或多个pending、修改pending仍为首轮目标，尚未实现。Analysis 删除业务接口不注册为首轮 Agent 工具；候选手动创建入口暂缓，状态操作保留给用户界面。

当前Section写操作显式传入目标信息；实际工具名称和字段见[tools_v5.json](../backend/prompts/chat/tools_v5.json)：

```text
update_analysis_section(analysis_id, base_revision_id, sid, title?, body?)
insert_analysis_sections(analysis_id, base_revision_id, after_sid?, sections[])
delete_analysis_section(analysis_id, base_revision_id, sid)
update_analysis_preamble(analysis_id, base_revision_id, body)
```

- `analysis_id` 表达目标文档，`base_revision_id` 表达本次依据的不可变快照，`sid` 表达该快照中的稳定块身份；不能以展示编号或未限定文档的短 handle 跨文档定位。当前sid使用读取返回的uid，section_ids也使用uid；展示handle不能替代uid。
- 读取返回可直接用于写操作的文档、修订和块标识。写入检查 Analysis 属于当前 Segment、修订属于该 Analysis、目标块／插入锚点属于该修订，并检查基础修订仍是当前可写版本。标识不一致或版本已变化时反馈冲突，不隐式切换文档或猜测目标。
- `update_analysis_section` 省略字段保持原值，改名与正文改写均针对同一块；整体替换指单个 Section 的内容替换。普通块仍需满足一个二级标题对应一个块的格式约束，块身份通过显式编辑映射保留。
- `insert_analysis_sections` 插入的每个普通块有独立新身份，`after_sid`省略表示插在正文开头、Preamble之后；当前工具schema未声明JSON null，不能把省略和null混为一谈。`delete_analysis_section` 仅在新修订中移除目标块。
- Preamble 可更新或清空正文，不强制普通标题；不能把它误当普通 Section 改名或物理移除。当前由`update_analysis_preamble`单独表达。
- 审核绑定这些目标信息与具体变更。成功应用返回新的 Revision 及块标识；连续后续修改应基于实际返回的新修订，不能反复提交最初的基线。每次成功应用的文档变更形成新修订，当前逐操作应用与审核，复杂组合提交仍待设计，不按聊天回合隐式覆盖全部历史。

编辑规则集中在 `services/analyses.py`：审核与保存共用目标归属／基础版本读取和纯 Markdown 变换，统一 NFC、标题空白、二级标题边界、插入锚点、行终止与块身份映射。审核中的原内容和拟保存内容来自该变换；Job 负责权限、等待审核及执行授权。实际保存仍在写事务中重新核对目标、当前基础版本和操作身份，再生成不可变 Revision，不使用审核预览缓存代替执行校验。

以上为当前基本工具；保存通过`save_analysis(source_md, title?)`直接落库，列表／读取通过`list_analyses`和`read_analysis`完成。不预设所有高频组合工具；后续Shortcut tool应复用相同归属、校验、审批和修订规则。

#### 工具审核与执行边界

用户权限模式、操作分类及同意／拒绝附加指令的行为由[PRD F9](PRD.md#f9-agent-工具权限与审核)维护，删除范围见[F2](PRD.md#f2-source-与片段)。执行层保留以下机制：

- 线程空闲检查控制模式切换；模式与实际操作决定留痕。按工具实际效果核对权限，混合效果不能借免审创建跳过修改审核；Full access不扩大工具集合。整份Analysis删除不注册为Agent工具，Section删除仍形成新修订。复杂组合展示／恢复保留`[TBD-17]`未决。
- 审核方案持久绑定明确对象、基础版本与已展示内容；决定只应用该方案，附加指令不改写已批准payload；同意并附带要求时先保存该方案，成功后再继续后续要求，失败明确反馈。应用前重新检查版本；陈旧方案不能覆盖新内容，需重新准备。审核模式重新提交方案，Full access重新核对但不增加审批；操作身份与payload幂等防止重复应用。
- 未来候选写入限制创建pending、只修改当前pending且不改变整理状态。写入前同时核对存在性、内容及整理状态；检查与写入不得留下竞争窗口，旧方案不能把已收录／仅参考／删除的目标退回pending。两种模式均执行原文定位、引用归属、不可变修订和删除范围校验。
- 审核等待、决定与实际执行结果分别记录；拒绝／权限不允许不触发技术重试，审批通过不代表写入成功。依赖操作只有实际成功保存后才可继续。

#### 保存核实与失败恢复

产品反馈与修复行为由[PRD F8](PRD.md#f8-状态与诊断)维护。执行层依据持久结果区分已保存、未保存及待核实，返回成功身份与具体错误；当前Analysis通过artifacts、工具结果及Job错误反馈，候选逐项schema仍待设计。

- 无效字段、定位或引用不落库；目标内容／状态改变先重新读取。写入不确定先核实本地实际成果，不盲目重复创建。
- 完整独立保存的成果是恢复边界；失败修改保留旧内容，后续失败／中断／预算耗尽不回滚已保存成果。只修复未成功部分，未保存创建仍走创建，已保存对象走修改及其审核，不重建成功项。
- 操作身份／payload支持Analysis保存核实和去重，已保存但收尾失败的成果在后续轮恢复为持久事实。候选继续执行、核实与去重须在实现前落实。预算耗尽停止自动修复，持久保存成功记录及剩余问题；预算由执行层协调，不能只写在prompt中。

### 4.6 Job 与 Worker（`jobs/`）

聊天、翻译和模型验证由 `jobs/supervision.py` 统一监护进程内任务。扫描异常按 250ms 起步、上限 5 秒的指数退避继续调度，唤醒信号不跳过错误退避；扫描成功后重置间隔。执行意外退出时，各业务在短事务中收尾仍活动的任务及 Run，聊天同时释放线程，保留已保存成果与待审核方案。收尾写入失败只重试本地补偿，不再次执行原任务或模型调用；同一身份在补偿结束前保持占用。用户取消补偿时清除活动故障状态，历史故障计数仍保留。关闭应用取消并等待调度、执行及补偿任务后再释放数据库。

`GET /api/health` 返回总状态 `ok`／`degraded`，并分别给出聊天、翻译、验证的 `healthy`／`retrying`／`stopped`／`disabled` 状态、活动任务数、故障次数、最近异常类型和时间。启用的 worker 停止或正在补偿／重试时，总状态为 `degraded`；恢复后保留历史诊断并回到 `ok`。日志和健康响应不包含异常正文、堆栈、凭据或学习原文。健康接口继续返回 HTTP 200，调用方须读取响应状态。

- 当前Job使用queued／running／waiting_review／stopping／succeeded／failed／interrupted状态；lifespan先取得同一数据库的单进程排他锁，再恢复中断状态并启动调度。调度按持久queued任务领取，问答／Analysis与模型验证共用并发上限2；工具循环使用第3.5节统一预算。实际实现见[`jobs/runtime.py`](../backend/src/app/jobs/runtime.py)与[`jobs/agent.py`](../backend/src/app/jobs/agent.py)。
- 调用入口和停止／来源／片段删除的提交共用短进程互斥，并在进入适配器前核对持久状态；互斥不覆盖网络等待。每次进度／终态写入检查execution_token、活动Job身份与对象未删除；停止先持久撤销token，再取消执行，收尾后释放线程。多个Run及已保存成果分别留存，助手消息、Job终态与线程释放由收尾事务维护。
- 问答沿用 Job 的 `active_step` 上报活动。每次模型调用重新进入等待；收到可见正文才标记接收中，流式协议识别到讲解保存工具名时可标记撰写中。只在模型完整返回工具调用后进入工具处理阶段；成果身份以保存事务的 `artifacts` 为准。
- 聊天领取和工具续跑共用 Run 构造，以冻结的 Job 配置生成本次记录，并把 Run ID 传给进度、收尾、协议消息和工具保存。重复保存保留首次修订的 Run 出处，审核应用继续引用生成方案的 Run。
- 流式进度在单次调用内聚合，持久写入间隔至少250ms，结束或异常立即刷新已有脱敏正文；每次写入仍核对持久授权，停止或删除后的缓冲与迟到回调不能落库。
- 所有新Job.kind均为`chat_reply`，覆盖普通讨论、快捷讲解与显式保存。旧`generate_analysis`记录保留读取，未完成旧任务被中断并释放线程，不再启动旧writer；旧工具调用返回不支持，不隐式恢复分支。可选提取仍为预留。离开页面不取消普通任务。
- ChatThread归属Segment，ChatMessage归属线程和Job。创建线程不锁原文；接受问答在同一短写事务内保存不可变输入／模型快照、用户消息、助手占位及Job，并首次设置text_locked_at。数据库唯一活动Job约束和active_job_id阻止同线程运行／待审时接收新轮；审核决定走既有Job，不建立消息队列。独立线程按全局资源调度，用户草稿与等待行为见[PRD 6.6](PRD.md#66-异步操作与离开页面)。
- 受理以线程内request_id幂等，原样重放返回原身份，异payload或并发新轮冲突；Segment.revision和Thread.revision拒绝陈旧提交。片段编辑、来源／片段删除参与同一事务保护边界。
- Job随受理事务创建，聊天Run在实际调用前创建，以chat用途保留，不进入verification用途的模型验证历史／能力汇总。Run详情检查完整来源可见性，删除学习内容后不能借此重见原文。
- 停止语义见[PRD 6.6](PRD.md#66-异步操作与离开页面)。执行层持久记录停止意图、撤销token并取消未执行方案；后续调用／修复／保存再核对授权，提交竞争依据实际持久结果反馈，收尾完成才释放线程。迟到结果不能恢复旧任务或方案；Analysis并发保护已落实，候选写入仍待其切片。
- 当前重启将残留queued／running／stopping任务及关联未完成消息、Run统一标为interrupted并释放线程；waiting_review不在中断集合内，保留具体方案与线程活动身份供用户继续决定，不自动重放；已终态历史不改。模型验证Run同样按中断语义处理。重复后台实例拿不到进程锁时须直接退出，不运行恢复逻辑。
- Run调用结束、工具保存成功和Job完成分别判断，查询依据持久成果返回成功项与未完成原因；恢复及预算复用第3.5／4.5节机制，不因任务终态抹去成果。产品反馈见[PRD F8](PRD.md#f8-状态与诊断)。
- 审核等待与模型执行中分开表达。持久保存待审核方案及依赖关系，离开页面或后台重启都不替用户决定或自动执行；返回后可继续处理。依赖写入的后续动作等待其实际成功，Analysis已实现方案版本绑定、重复决定幂等和待审恢复，待审不占用模型并发名额；复杂组合依赖和候选恢复仍待设计。

### 4.7 知识库查询（未来模块，`services/library.py`尚不存在）

- 列表：按 `kind`、`status`、`source_id` 筛选；文本搜索匹配 `surface`、`anchors` 和 `gloss`（MVP 用 `LIKE`，P1 改用 FTS5）。
- 分组：`group_by=anchor` 时按 `anchor_keys` 展开后分组；一条 Occurrence 有多个 anchor 时出现在多个组中 `[TBD-08]`。
- 查询排除已删除记录；整理行为见[PRD F5](PRD.md#f5-学习条目创建与整理)，阅读与筛选范围见[F6](PRD.md#f6-知识库)。积累库默认展示哪些未删除状态仍待PRD收口。

### 4.8 阅读翻译与设备朗读

设备朗读由前端共享控制器管理目标快照与偏好，播放器及声音浮层供 Reader 和 Segment 复用。片段页由 `segments/SegmentReadingTools.tsx` 协调可见正文中的选区操作与词卡，`SegmentSelectionToolbar.tsx` 捕获文本并负责片段浮层定位，动作呈现复用 Reader 同样使用的 `selection/SelectionActions.tsx`；选区捕获不读取查词就绪状态，查询长度限制只应用于查词动作。资料弹窗与页面复用同一朗读控制器，播放条随可操作的阅读表面切换。暂停／继续调用设备适配器并复用当前 utterance；取消、换目标、重播及离页递增代次隔离迟到事件。浏览器取消可能保留全局暂停状态，适配器取消后及新 utterance 入队后检查并恢复，避免重播挂起；偏好只用于下次新播放，恢复当前 utterance 不重新解析。纯逻辑和假设备测试覆盖该状态协调，实际设备表现以实测为准。

产品行为由 [PRD 4.8](PRD.md#48-阅读翻译与设备朗读)维护。translation_settings、translation_tasks、translation_results、translation_adoptions 四表由初始基线直接建立，不改变 Provider、模型或 Segment 身份。空库与重复升级检查覆盖 ORM 一致性；现行迁移链见第 3 节，历史增量迁移的记录见对应阶段验收。

`services/translations.py` 提供独立任务生命周期，不借用 chat_jobs 或虚构线程。目标复用精确材料出处值，受理时 prepare／写事务 recheck 并固定原文、实际语境、方案修订、Provider／模型配置、模板及凭据内部引用。请求身份全局唯一，同键异文或路径材料身份不同返回冲突／无效请求。历史按材料分页，可用规范出处摘要筛选；成功结果引用不可变任务输入，正文不原地修改。

翻译使用 [translation-v3 系统模板](../backend/prompts/translation/system_v3.txt)。user 消息以 JSON 提供目标语言、`source_context`、`reference_context` 和待译原文 `target`。来源名称、材料标题和前后文用于理解语境，发送的材料标题最多取前 300 个 Unicode 码点。受理时固定实际 system／user messages，执行时原样写入 Run 并传入两种协议的 adapter。旧任务继续使用已保存的 messages 或单条 prompt，历史结果不随模板升级改写。

专用 worker 同时执行一项翻译，真实调用仍占全局模型并发限制。Run 以 translation 用途、task.run_id 关联，job_id 留空；调用经过 llm，每任务最多一次，无 SDK 自动重试。成功结果与任务终态原子提交；适配器已返回的截断、拒绝或空输出仍在 Run 保存脱敏输出、用量及原始响应，任务保持失败且不创建成功结果。停止、材料或 Source 删除在写事务中撤销 token，尽力取消进程内调用，迟到输出不得发布。重启未完成任务标 interrupted，不自动重放。材料删除保留可见 Segment 采用过的结果；结果、任务、Run 详情同样检查来源及可见关系，不能借直接 ID 绕过门禁。

`DELETE /api/materials/{material_id}/translations/{identity_sha256}` 在同一写事务为该处全部已受理任务设置 `reader_deleted_at`，撤销活动 token，提交后取消进程内执行。历史及章节候选的读取、耗时校验后复核均排除移除任务；相同删除可重试，旧 request_id 不恢复记录，新 request_id 的明确翻译可重新生成。Result、Adoption 和 Run 保留，只有已采用到活跃片段的旧结果仍可读取，并返回 `reader_deleted`；新采用在准备和写事务复核时拒绝已移除结果，成功请求核实先返回原收据。译文详情、任务和历史读取只取材料元数据，不加载整书编译包。

阅读器仅提供按确切出处整组清除翻译，不保留单版删除接口。

前端移除与生成命令共用目标会话门禁：删除期间阻止新操作并消费旧自动意图，已发出且未核实的 POST 必须先核实；未发送预检通过代次失效。成功后取消在途读取，清理已删任务及结果的观察事实并重取该目标历史分页，移除标记和入口选择。共享会话保留本次阅读内已删结果 ID，使隐藏宿主清理旧选择和临时译文快照；已采用快照保留移除标识。尚未提交的片段草稿遇到确切移除事实时解除译文关联并保留文字，读取失败仅提供显式解除动作；冻结原请求继续按原 UUID 核实。

`SegmentCreate.translation_result_id` 可用于带精确材料出处的新建；手动片段禁止传入该字段。服务验证成功结果、可见性及确切目标，在同一事务创建 Segment、原选区出处和 `TranslationAdoption` 收据，采用快照保存实际译文和片段语境，不复制翻译历史语境。请求体及 UUID 在首次提交时冻结，重试先核实原请求。此次复用既有 ORM 和表，无新迁移。

匹配保留材料／版本、EPUB resource／spine 出现或字幕 Cue ID 及摘要，仅裁掉完整目标两端的 Unicode `White_Space` 后核对坐标与原文。视频先核验当前会话最近选择的结果 ID；该版本已删除或不匹配时，按材料翻页，不按确切出处摘要限组。任务按受理时间倒序，不按结果完成时间排序；查完后按结果创建时间及 ID 取最新匹配。失败、取消或整页无结果均不是分页终点。读取失败保留重试入口；成功通知和整组删除均重置材料候选分页。

副字幕只初始化草稿文字。首次带入成功结果同时写入文字与结果 ID，随后编辑只改文字；先编辑则关闭自动预填。首次提交冻结 UUID、当前译文、出处及可选的 `translation_result_id`；没有关联时省略该字段。选用已有片段不写译文或采用记录。

不再提供独立 adopt 写接口；新采用由上述 Segment 创建路径负责。Adoption 表、历史收据、采用快照和结果去向读取继续保留。普通 Segment 编辑只提交相对打开时快照实际改动的字段，并携带 expected_revision；服务端对显式版本条件执行核验，译文及语境字段始终要求版本条件，未提交字段保留当前值。Source／Segment 可见性优先，材料删除后的成功核实不恢复材料；结果详情与历史返回去重的活跃 adopted_segment_ids。

`GET/PUT /api/settings/translation` 维护一个有独立身份及 revision 的 LLM 翻译配置；`POST/GET /api/materials/{material_id}/translations` 受理与分页读取；任务有 GET 及 stop，结果仅提供 GET，整组移除按材料与确切出处执行，Segment 有 translation-results 只读入口。`GET /api/materials/{material_id}/delete-impact` 返回未保留结果、保留结果和活动任务数量。准确请求字段由 OpenAPI 和生成客户端维护。

运行配置 `TranslationLimits` 集中保存目标／语境预算、时限、队列上限与无模型输出配置时的 fallback，示例见 `config/app.example.toml`。这些是待实测候选，服务端校验实际输入，不静默裁剪；输出不完整不发布成功。模型配置的明确输出上限优先。Provider／模型删除的活动翻译检查在同一短写事务中执行，历史结果不依赖接入继续存活。

前端 `translation/` 通过生成类型和 TanStack Query 读取持久状态。Reader 持有 `session.ts` 中按确切目标索引的翻译会话，`session-react.ts` 适配查询、缓存和 React 订阅；浮卡与本章记录读取同一份不可变草稿快照，编辑、清空、预算调整及显式重新摘录经会话命令执行。首次设置读取不覆盖用户已编辑的语境或预算，后续设置刷新不重写既有草稿。会话拥有固定请求、提交阶段及受理任务关联；每个入口独立保存历史分页、所选任务与结果。浏览历史不能清除共享受理任务或改变另一入口的显式选择。

选区明确翻译意图在确切目标首页新鲜查询成功、没有成功结果、活动任务或后续页且语境就绪后受理一次；旧空缓存不能作为新调用依据。读取到已有结果、活动任务或更多历史，或用户主动翻页后，自动意图即消费。所有新提交共用会话门禁，在发 POST 前复查操作身份、Reader 绑定和活动任务；自动提交同时复查意图。响应不确定时只核实冻结的请求体及 UUID，核实不依赖后续设置、历史或当前浏览结果读取成功。客户端固定请求体，实际模型配置仍在后端受理时固定。翻译面板始终绑定确切选区或记录目标，不再提供材料级“最近翻译”视图及其按旧任务语境重做分支；明确重新翻译使用当前目标草稿并建立新请求。

选区卡片与嵌入式详情共用翻译会话的提交、核实与停止操作。发起重译或默认跟随另一入口的新任务时，保留该宿主此前已读的成功结果，任务仍按原 task_id 跟随；完整新结果读取成功后替换展示。显式历史选择停止使用该回退并递增视图选择代次，迟到响应沿用现有选择保护。“上一版”使用当前历史页的相邻成功结果，并保存确切返回 ID；“返回新版”回到该 ID，不把分页首项当作全局最新结果，也不改共享会话或持久结果。任务活动或新结果仍在读取时禁用快捷版本切换，完整历史列表继续允许显式回看。

关闭或卸载呈现入口不清草稿、消费记录或未核实请求。Reader 解绑使旧代次尚未发送的操作失效，已发送请求继续核实并更新 Query；StrictMode 重绑不清会话状态，也不恢复旧操作资格。迟到受理只更新原目标，发起入口仍绑定该目标且没有改变查看选择时才切换展示。全页刷新后持久任务与结果可恢复，未提交草稿不承诺持久化。Reader 翻译详情通过独立的去向组件打开既有关联片段，阅读器和视频译文结果与直接划选共用片段保存草稿。结果入口同时传入原选区和显示中的版本，核对出处后同步初始化译文及结果 ID，沿用删除解绑与新建事务。旧采用表单及其仅供该表单使用的内存 session 已退役；保留已保存收据和结果去向查询，独立 adopt 接口退出。

`translation/placement.ts` 按屏幕锚点、入口类型、横竖排、视口和播放条占用区域计算卡片位置；正文沿点击行列定位，页边使用按钮实际矩形与所在侧边决定展开方向，底部按钮位于导航预留区仍可向上展开。内容尺寸变化后重新定位，短屏使用实际剩余高度。Reader 在正文滚动或重排时清理屏幕锚点，保留固定翻译目标并让卡片停靠；原文折叠通过实际溢出检测决定是否显示展开入口。

GET `/api/materials/{material_id}/chapters/{chapter_id}/translations` 按 version_id 读取本章成功译文，以规范出处 identity_sha256 归并、选择 created_at／id 最新有效结果并保留 result_count，按 chapter part 和范围坐标排序。游标绑定材料、版本、章节及最后位置，单页最多 100 项；unavailable_count 是本章不可定位目标总数，各页重复，前端取最大值。首次查询按材料版本和章节出处缩小候选，损坏 JSON 安全跳过；离开事务后逐项校验正文、parts、出处摘要和原文。复核在显式只读事务中检查材料身份及 Source 可见性，再按首次取得的结果 ID 分批读取成功结果，全部批次共用同一 SQLite 快照；捕获后释放事务，再归并排序。保留其间出处被改坏的失效计数，并隐藏已删除或状态变化的结果。每页重复校验本章成功历史，候选 SQL 仍扫描材料成功历史，不建立新表、JSON 索引或跨请求校验缓存。

Reader 的章节翻译 query 完成全部分页后发布标记；阅读页独立观察翻译活动，卡片关闭或换选区不卸载任务观察。recent 中未再出现的已知活动任务按 task_id 单独查询到终态，新成功结果使章 query 失效；受理响应未确定时也只刷新状态查询。`ChapterRecords` 复用 `StudyPreview` 和嵌入式 `TranslationPanel`，选择译文时明确传入 result_id，回看不消费自动翻译意图。

`speech/` 通过小 interface 包装 SpeechSynthesis，设备声音选择及语速只保存本机。控制器用播放代次隔离迟到事件；首次失败也保留目标和可见错误，播放条在停止或结束后保持同一布局并切换重播动作。原生 popover 复用声音表单，完整错误在浮层内查看；Reader 颜色沿用阅读器主题。Reader／Segment 的生命周期清理调用 dismiss，停止并清空目标但保留偏好；关闭翻译卡不卸载页面播放控制。声音列表通过 voiceschanged 更新，未提供日语声线或所选声线消失时明确反馈；不生成 Run 或音频文件。

## 5. 当前API与未来草图

### 资料写入与材料出处契约

人工资料写入已按 A2 建立生产入口；材料出处与阅读往返已按 C1／C2 接入。约定如下：

#### 带上下文复制与偏好保存

阅读选区的带上下文复制由前端 `context-copy.ts` 组合：`buildContextCopy` 使用 `prefillContext` 校验材料版本、资源范围与快照，再生成带目标／语境标签的文本。`context_copy_settings` 单例通过 GET／PUT `/api/settings/context-copy` 读取及保存，预算为 0–100000 严格整数，附出处为严格布尔值。GET 无记录时返回默认值和 revision=0，不写库；PUT 在短事务内保存完整有效配置，按写入顺序后写生效并递增响应 revision；请求不携带 expected_revision，保留数据库列用于缓存排序。旧 `folio-reader-context-copy-v1` 不再读取或写入，也不导入。

Reader 通过 TanStack Query 预读已保存配置，读取失败不阻止正文呈现。原始输入与已保存缓存分开，空值不作零值提交；复用串行自动保存队列，开关立即提交、数字失焦时整组有效才提交。回执只完成已提交输入，不清除后续编辑；失败保留输入并允许重试。缓存合并保留较新 revision，取消陈旧读取，避免迟到响应回退配置。复制输入不注册离开保护；在途保存属于阅读会话，站内离开后仍完成缓存更新。复制使用已保存配置在用户手势内同步组装文本并调用剪贴板，不先等待网络；未成功读取时提示重试。`ReaderContextCopy.tsx` 按选区身份、章节呈现代次和请求序号隔离复制回执，失败保留本次文本供手动复制。复制不写学习内容或调用模型，不改变现有片段分享格式，默认值由 [PRD「带上下文复制」](PRD.md#带上下文复制)维护。

#### 人工讲解保存与原文固定

- 人工创建／全文修订通过独立用例保存，不创建聊天任务；客户端携带 request_id、预期 NFC 原文摘要及基础修订。记录 revision 不能充当原文版本。服务端限制来源为人工／导入／人工修订且 run_id 为空；沿用 Markdown 规范化，不要求二级标题。
- 人工写入在同一短事务内校验祖先可见性、原文依据、基础修订及幂等操作，原子固定原文并保存成果。成功重放先于陈旧版本判断，同键不同内容冲突。新请求无变化时返回 no_changes，不产生修订或成功凭据。AI 仍保留任务授权及审核，并复用内容约束。
- 原文固定触发包括首次 AI 受理、首次讲解保存和首次精确出处创建；失败人工保存不固定，删除成果不解锁。新库由对应业务写入建立保护，历史开发回填不再参与初始迁移。全文无显式块映射时新分配 Section 身份，旧修订及引用保留。

#### 精确出处与相邻语境

- C1 中，Segment 可选材料出处与 Material 属于同一活跃 Source，保存版本及有序局部范围、exact 和独立的 spine 出现定位。首版限制同章连续目标；验证后合并同资源／同出现的相邻范围，身份比较不包含 prefix／suffix 或章节。按范围拼接后整体 NFC 生成 Segment 原文，出处与片段创建及原文固定原子完成并可幂等核实。
- C2 预装语境沿用 Segment 的可编辑前后文字段，不纳入目标范围或出处身份；用户可修改、清空，输入快照继续记录任务受理时的实际内容。前端在不可变章节正文、part 范围及 spine 出现位置上验证目标并建立原句界，再整理两侧副本；不依赖 iframe 显示文字或分词代次，不调用模型。副本按 Unicode White_Space 整理边缘及纯空白行，CRLF 转 LF，内部最多保留一个空行，保留句内空格与非空白字符；合并整理后的整体 NFC 码点数参与近端优先的双预算，只有切开有内容的句／残部才标截断。精确坐标、exact、摘要、已存内容及历史输入不变。预算纯逻辑与注音技术分块分别维护，默认值和用户行为集中见 [PRD「相邻语境预装」](PRD.md#相邻语境预装)；学习偏好通过独立的 `segment_context_settings` 单例、GET／PUT `/api/settings/segment-context` 保存；PUT 携带 expected_revision，冲突为 409，保留草稿。五项配置独立于模型参数，预算为 0–100000 的严格整数，默认值由 PRD 维护。
- 资料读取及定位解析执行严格版本、范围和快照校验；不以阅读恢复容错替代精确引用，不按同文静默换绑。解析不依赖分词，实际阅读仍经过现有准备门禁。公开字段见[生成的 OpenAPI](../backend/openapi.json)，固定验证场景见[样例矩阵](handovers/text-study/TEST_MATRIX.md)，历史设计与实施依据见[主题摘要](handovers/archived/text-study/ACCEPTANCE.md#切片依赖与范围)。

C1 出处契约版本为 `1`，组装规则为 `concat-nfc-v1`；最多 64 段、100000 码点快照，识别用 prefix／suffix 各 64 码点，候选最多 20 条。POST 创建带 UUID request_id，响应丢失以完整原请求核实；同键异文 409。GET 出处返回 resolved、none、material_deleted、version_unavailable、snapshot_mismatch 或 invalid_reference；历史目标仍由可见 Segment 保留。校验在写锁外进行，短事务内复查祖先、材料及完整不可变产物身份后提交。

`SegmentProvenanceResponse.title` 与 `chapter_title` 分别提供可靠的当前材料名和校验后的章名，供片段出处栏独立呈现；名称不参与定位身份。出处验证与章位置计算共用一次线程内解码，完成后继续复核来源、片段和材料内容。只有全部出处验证成功才返回章名，失效时保留可核实的材料名。兼容字段 `SegmentProvenanceResponse.display` 由出处解析服务集中派生，不持久化；全部出处验证成功后使用当前材料名、章名及“章内约 N%”。逻辑章按 part 顺序连接资源正文片段，重复 spine 每次计入，整体 NFC 后以 Unicode 码点为分母；分子为第一段起点前正文的整体 NFC 码点数，取 `floor(100 * prefix / total)`，有效非空目标为 0–99%。跨 part 目标仅取第一段起点；空章或起点切开跨 part NFC 组合边界时省略百分比。布局和当前阅读位置不参与。材料已删、版本不可用或快照失配时只保留可靠材料名与原状态；无可靠名称则 display 为 null。source_ref 独立保留。

#### 片段标记与选区命中

阅读器片段标记通过 GET `/materials/{material_id}/chapters/{chapter_id}/segments` 按版本读取；按 Segment ID 游标每页扫描最多 100 条，响应包含有效条目、next_cursor 与 unavailable_count。无本章匹配条目的空页仍可有后续游标；前端扫描到末页才开放标记和完整本章列表。服务逐项验证出处并复查材料、来源及片段可见性，不受创建草稿的 20 条候选上限影响。翻译标记使用第 4.8 节的章节翻译接口，两类读取均不新增标记实体或迁移。

`StudyMark` 分别携带 segment_id 或 translation_id（确切出处摘要），命中及页边聚合分别返回 segmentIds／translationIds。翻译虚线在绘制前按同一正文节点区间扣除片段实线范围，完整原文命中范围仍保留，ruby 不参与扣除或命中。记录面板按材料、版本、spine 出现和半开范围计算相连重叠分组，不以相同文字、紧邻端点或屏幕位置合并身份。显示偏好沿用现存存储键并统一控制两类记录。

`ReaderFrames` 内的 `ReaderStudy` 负责原生选择、基字细线、完整范围强调、页边几何及点击命中。标记按 locator 文本节点拆 Range，排除 rt／rp，不包装正文或改变行盒；横排使用 CSS Highlight 下划线，竖排按同一组基字矩形在 iframe 内绘制固定 SVG 旁线，避开日语竖排的原生装饰丢失。SVG 合并同列相接线段、遵循祖先裁剪，不响应指针或参与排版；重排时重绘，关闭标记或切回横排时移除。搜索保留独立 Highlight。pointerup 在排除拖动、长按、选区、修饰键、控件及扩展节点后，以 caret 邻接字符的实际 Range rect 核验可见命中，返回记录身份与被点击行／列的可见屏幕锚点；完整目标仍用于强调。消费后的事件阻止工具栏延迟切换；按需注音在事件分发完成后检查消费结果，避免同次触屏操作打开两种内容。页边只占真实留白，44px 命中区域配小符号／数字。入口绝对定位在正文滚动容器内，使用片段首处原文的内容坐标；完整章节按固定锚点分组，滚动由浏览器同步带动，不重新测量或按可见行切换锚点。横排通过左右留白、竖排通过底部留白容纳入口，`readingViewport` 扣除留白后保留正文尺寸。排版变化时重测；点击时读取页边按钮的实际屏幕矩形，携带 `anchorPlacement` 区分正文、左／右／底部页边，同一入口再次点击关闭预览。`StudyPreview` 复用 Segment、Analysis 列表及确切修订读取和 Query 缓存；按选定身份校验响应，分页列表保持既有缓存形状。紧凑浮卡与展开侧栏共用组件，展开阅读使用右侧 `study` 面板状态；紧凑讲解显示“讲解预览”，根据实际溢出决定底部渐隐，侧栏显示完整讲解。Markdown 标题及各块均保留，不挂载 Workbench。

`focus` 与 `ReaderStudy` 在手势开始时保存原生选区端点和文字，完成普通轻点后只清理既有选区，期间形成的新选区、拖动与长按继续交给浏览器。`clearStudySelection()` 返回是否清除选区，Reader 将清选区与收起紧凑预览接为同一背景动作；消费点击后不再切换工具栏。

#### 记录预览与段尾译文

`ReaderRecordPresentation` 拥有选区工具条、记录命中、停驻位置、行间请求及预览身份，通过选择、命中、关闭、面板切换、刷新和删除等动作统一协调。原生选区与固定列表、停驻或展开预览可以共存；关闭工具条不自动删除原生选区。同步更新自身快照后才调用 frame 清理，旧预览的强调回调与旧行间请求不能影响新目标。页面保留 Query、DOM 布局和面板 adapter，材料／版本隔离沿用外层 Reader 身份；保存及翻译草稿继续由原有会话管理。

搜索预览携带命中类型及目标身份：首次打开片段核对 `segment_id`，译文核对出处摘要与 `result_id`，只等待对应章记录完成读取。两类章记录分别保留已核验的快照，另一类首次或恢复读取未完成、失败时不阻断目标；普通后台重读保留详情状态与选择，续读新增分页时仍等待完整核验，旧详情保持挂载并暂隐。打开后片段按 ID、译文按出处摘要维持身份，同出处重译继续由现有翻译会话切换版本；本类成功复核后目标已消失才关闭，重叠的其他记录不能替代搜索目标。导航票据继续隔离迟到结果，普通标记与固定本章列表沿用组合记录规则。

`inlineTranslationAtHit` 仅将横排正文的无片段、单一翻译目标路由到段尾展示，页边、竖排、混合及歧义目标沿用记录浮窗。Reader 用 TanStack Query 读取确切 result_id，交由记录呈现 module 校验当前请求和结果身份，再通过 `ReaderFrames.setInlineTranslation` 展示完整译文，查询失败回到原有详情反馈；迟到结果不能恢复已关闭或换章的目标。`InlineTranslation` 只在验证过的完整段落或独立换行叶之后插入自身节点，不移动原文节点，不增加 locator；插入边界及作者祖先存在 transform、独立 scale／rotate、perspective 或非原比例 zoom 时返回浮卡，避免把屏幕尺寸重复写入 CSS 排版。原段正底边距在显示层移到译文后，保留原段 style。插入和移除各由 Reader 包裹一次布局重测及 canonical 原文屏幕像素补偿。生成节点按自身登记识别，译文选区不能生成原文出处，纯译文复制与 canonical 原文复制分别处理。

`ReaderFlowMotion` 将译文真实高度、上下 padding、透明度及所在 iframe 的真实高度统一为 260ms。展开先做一次完整目标测量，再由浏览器将译文从当前高度增至目标；收起同时将高度、padding 和透明度减至零，完成后只移除空盒。后文和后续 iframe 随真实排版空间自然移动。各文档按本轮已流逝时间校准动画，避免 iframe timeline 原点差异；反向时恢复 CSS transition 的完整时长，避免浏览器自动缩短淡入淡出。相同目标的无变化更新不重启动画。

页边入口在 React 提交新坐标后按节点身份加入同一进度；中断和跨目标切换遗留的视觉位移用 FLIP 续接，避免叠加真实尺寸变化。iframe 底层尺寸保存本轮最终值，原生高度动画从中断前的实际值开始；关闭目标扣除完整目标高度，不能用中途高度推断最终尺寸。动画帧不调用整章重排、标记刷新或进度保存；原生阅读输入、选区及设置重排先完成当前动画，再采样稳定位置。恢复自然高度时同步更新完整尺寸，避免窗口换行后使用旧值；同一目标反向展开复用节点，替换、切章和销毁释放动画及完成监听。减少动态效果模式直接使用最终布局。

段尾译文插入／移除使用 `preserveStudyPreviewDuringLayout` 同步事务：标记重测保留用户刚打开的页边浮窗，并暂时移除视觉效果读取 canonical 原文位置完成像素补偿。恢复产生的同一滚动事件按最终偏移消费一次，真实滚轮／触摸、不同偏移及背景点击仍按原规则关闭临时浮窗。

`ChapterRecords` 统一拥有记录浮窗的标题、定位及展开／收起；`StudyPreview` 只提供嵌入内容及其查询、选择与焦点行为。`ChapterRecords` 通过受控 `manualPosition` 保存本章临时浮窗位置，标题栏 pointer capture 与键盘移动共用位置约束。只有超过拖动阈值或明确键盘移动才停驻；坐标按真实可用视口及实际显示高度约束，内容和窗口变化后重新计算。Reader 保留停驻目标，切标记沿用坐标，关闭及切章重置；窄屏与展开侧栏禁用拖动，不写入浏览器偏好或数据库。

未手动停驻时，卡外普通轻点、原文选区和滚动收起临时浮卡；固定本章列表和展开侧栏保留目标，草稿沿用保护。侧栏内滚动不改变原书位置，展开使尚未完成的旧导航意图失效；“返回预览”仅切回紧凑呈现，保留当前目标、类型标签、所选片段／讲解与受控 `manualPosition`；叉号关闭清空预览及手动位置，保留原文位置。重排重算页边入口并恢复仍有效的当前强调；切章、旧 frame 销毁、查询失败或删除清除失效数据，旧 frame 的重复销毁不清除新 frame 的命中缓存。全局显示偏好保存在 `folio-reader-ui-v1` 的 `marks.studySegmentUnderlines`／`marks.studySegmentMargins`，两项独立默认 true。读取新项优先采用有效值，缺省分别从旧 `marks.studySegments` 回退；通过 storage 事件跨标签页同步。两项都关闭时本章列表仍可用；不可见的被动标记不接收点击，列表当前强调的可见范围仍可命中。

### 已实现接口

所有接口以 `/api` 为前缀。以下列出主要路由，方法与完整请求／响应见生成 OpenAPI 和[`前端类型`](../frontend/src/api/schema.d.ts)；实现位于[`api/`](../backend/src/app/api/)。

```text
/sources/{source_id}/materials
/materials, /materials/{material_id}
/materials/{material_id}/details, /materials/{material_id}/metadata
/materials/{material_id}/statistics
/materials/{material_id}/vocabulary, /materials/{material_id}/vocabulary/occurrences
/materials/{material_id}/chapters/{chapter_id}
/materials/{material_id}/chapters/{chapter_id}/segments
/materials/{material_id}/reading-position
/materials/{material_id}/readings, /materials/{material_id}/readings/prepare
/materials/{material_id}/search, /materials/{material_id}/illustrations
/materials/{material_id}/illustrations/locate
/materials/{material_id}/illustrations/{ordinal}/content
/materials/{material_id}/usage, /materials/{material_id}/opened
/materials/{material_id}/cover, /catalog/sources
/sources/{source_id}/catalog/segments, /sources/{source_id}/catalog/analyses
/settings, /settings/profile, /settings/styles, /settings/defaults
/settings/segment-context
/providers, /providers/{provider_id}/refresh-models, /providers/{provider_id}/models
/provider-models/{model_id}, /provider-models/{model_id}/verifications
/sources, /sources/{source_id}, /sources/{source_id}/segments, /segments/{segment_id}
/sources/{source_id}/segments/material-provenance/matches
/segments/{segment_id}/material-provenance, /segments/{segment_id}/material-provenance/select
/segments/{segment_id}/analyses, /analyses/{analysis_id}, /analyses/{analysis_id}/delete-impact
/analyses/{analysis_id}/revisions
/segments/{segment_id}/threads, /threads/{thread_id}, /threads/{thread_id}/messages
/threads/{thread_id}/jobs, /threads/{thread_id}/jobs/by-request/{request_id}
/jobs/{job_id}, /jobs/{job_id}/stop, /jobs/{job_id}/decision
/runs, /runs/{run_id}
```

指定历史讲解通过`GET /analyses/{analysis_id}?revision_id=...`读取；当前没有独立`/revisions/{id}`路由。人工创建与全文修订分别使用 `POST /segments/{segment_id}/analyses` 和 `POST /analyses/{analysis_id}/revisions`，不要求 Provider、线程或 Run。AI 生成／保存和 Section 编辑继续走 Job 执行及工具审核；整份Analysis删除提供影响预览及用户DELETE接口。线程权限与新对话默认模式、具体审核决定、停止及保存核实接口已实现。普通读取不返回密钥，公开业务接口不等于全部注册为Agent工具。

人工请求统一携带 UUID `request_id`、`expected_text_sha256`、`source_md`，修订另带 `base_revision_id`；新建界面统一提交 `manual`（用户保存），不要求声明原创；全文修改仍记录 `manual_edit`。API 的 `import` 值及既有修订保留兼容，不改写历史来源；创建可带标题。Segment 响应的摘要按 NFC 原文 UTF-8 计算，不存独立正文版本。服务为请求添加操作类型前缀，使用既有 Analysis／Revision 操作凭据；同事务先检查存活和已完成同请求，再检查新写入的正文摘要与基础修订，最后固定原文并保存。成功和重放均返回 200，客户端打开返回的 `revision_id`；重放时 `current_revision_id` 可以已经更新。

`stale_text`、`stale_revision`、`idempotency_conflict` 返回 409，目标不可见返回 404 `not_found`，新请求无正文变化返回 422 `no_changes`；格式校验继续使用既有安全 422 响应。人工编辑不保留新旧块身份映射，旧 Revision／Section 不改写。响应不确定时重复提交冻结的同一请求即可核实，不新增任务或查询协议。

Occurrence创建／整理与积累库、可选提取及SSE事件接口仍是未来资源方向；尚无`/occurrences`或`/runs/{id}/events`路由。其字段、组合操作和恢复机制须在对应切片确定，不从本节草图推定交付。

### Anki 单向导出接口

| 操作 | 接口及其副作用 |
|---|---|
| 离线设置 | `/api/settings/anki/connection` 读取／保存服务地址和私有密钥。GET 仅返回地址、是否配置密钥及设置 revision。更改地址时不会把旧密钥带往新目标。`/api/settings/anki/configurations` 支持个人配置的列表、创建、读取、更新和删除。允许暂不选卡组或笔记类型。 |
| 可复用的配置 | `GET /api/anki/builtins` 离线返回内置类型及其模板、CSS 和独立的导出配置。个人配置按字段 ID 保存有序定义、取值来源及可空映射，不接受草稿值或附件。已选的外部目标绑定连接地址和 Anki profile。 |
| 连接和选择目标 | `POST /api/anki/probe` 可测试尚未保存的连接设置，检查活动集合和基本文字导出能力。`GET /api/anki/catalog` 返回当前普通卡组、笔记类型和所处集合。`POST /api/anki/note-type-fields` 返回所选类型的字段及卡片模板名。外部 ID 在公开接口中使用十进制字符串。 |
| 核对与发送 | `POST /api/anki/builtin-check` 按类型身份、版本及字段／模板判定是否存在且兼容。`POST /api/anki/export` 接收预期地址、profile、选定目标、字段映射及本次值。缺少内置类型时返回 `installation_required`，调用方经用户确认后显式设置 `install_builtin`。同名异构不覆盖。Anki 判定重复时返回 `duplicate`，只有显式 `allow_duplicate` 才允许本次重复。 |

内置类型用 ID 和版本共同解析。「词义回忆」系统预设指向 `Folio-J 词汇 v2`，分别映射 `Meaning`、`SentenceMeaning` 和选填的 `PartOfSpeech`。个人配置引用的 v1 仍按原字段与模板发送。

发送前校验实际目标、有效映射、必填值与已映射附件。正文按普通文本转义。视频制卡固定主字幕范围、材料版本和读音代次，按字幕 ID 与正文摘要核对读音，再按码点换算到换行拼接后的整句坐标。只有与取材原文一致的例句使用这些读音。内置类型的 `Sentence` 可附带相对于原句的码点区间和读音，服务端校验顺序与边界后生成 ruby 标记。词汇 v2 和例句 v1 的 `Sentence` 另可携带 `sentence_focus`，以半开码点区间及对应文字共同验证目标，再生成供背面配色的片段标记。例句是首字段时，读音写入标记属性，保留 Anki 按例句正文判重的行为。附件接收文件名及 base64 数据，支持 MP3、PNG、JPEG、MP4，单件 11 MiB，每次合计 24 MiB，JSON 请求体上限 40 MiB。媒体写入使用内容摘要命名，并采用 Anki 返回的文件名。导出回执以 `status` 判断结果，必要时附失败阶段、已上传文件和可能的媒体残留。笔记写入结果不明返回 `unknown`。已经确认创建但未取得卡片详情时保留 Note ID，`card_ids` 可为 null。应用不自动重发写入，草稿、媒体和回执都不写入业务库。

**视频切片**。`POST /api/videos/{material_id}/anki-media/audio`、`…/frame`、`…/clip` 只接受登记的素材身份，不接受文件路径。路由先校验本机访问，再按流限制 UTF-8 JSON 正文至 16 KiB。三者均须提交 `expected_binding_revision`；音频和短视频传 `start_ms`、`end_ms`，可指定 `audio_stream_index`，截图传 `timestamp_ms`。成功返回 200、非空且不超过 11 MiB 的 `audio/mpeg`、`image/jpeg` 或 `video/mp4`，禁止缓存。`X-Video-Binding-Revision` 标明绑定版本；`X-Media-Start-Ms`／`X-Media-End-Ms` 标明有效区间，截图以 `X-Media-Timestamp-Ms` 返回实际截帧时刻。切片业务错误返回顶层 `{code, detail}`；绑定已变时返回 409 `binding_revision_conflict`，客户端不得把旧结果当作新绑定的附件。

首段短读事务核对素材与绑定版本，读取文件身份和工具配置；事务外在 `stable_video_file` 保护下核验原文件指纹，按需探测并调用 FFmpeg，不使用播放代理。返回前第二段短读事务再核对绑定版本、路径和指纹。每个服务进程最多同时处理两件切片，另有两个等待名额，满额即返回 `media_extract_busy`。断连取消工作：先回收进程树、清理临时目录，再释放名额。生成操作不调用 Anki，不向业务库保存附件或草稿。

MP3 最长 60 秒，单声道 96 kbps，无音频帧时拒绝生成。短视频按截取区间对齐音轨，缺失部分补静音。换画面时可用播放流快速预览，停稳后从原文件截取 JPEG，显示实际截帧时刻，确认后直接使用这份附件。JPEG 宽度不超过 1280 px；短 MP4 最长 30 秒，画面不超过 1280 × 720，H.264、yuv420p、最高 30 fps，有音轨时配 AAC。两种画面均按显示比例缩小而不放大，输出方形像素、偶数尺寸。切片不复制容器、流或章节元数据；JPEG 另移除帧级 ICC 配置。发送时仍按所有映射附件合计 24 MiB 校验。

后端只对明确的操作调用 AnkiConnect，先探测 v1，识别旧协议后可使用 legacy v6。v1 写入携带集合 session，v6 在写入前重查活动 profile 与目标身份。v6 的核对与写入是两个外部操作，不能提供原子会话保证。EPUB 取材读取本章记录，视频按主字幕选区匹配已保存片段；两者均按确切出处读取各版译文。公开请求与响应见[生成的 OpenAPI](../backend/openapi.json)，内置资源见[随包的模板和配置](../backend/src/app/anki_builtin_types.json)。

## 6. 前端结构

写入成功后发布查询缓存时，通过取消在途查询或既有版本合并规则，阻止先前读取的迟到响应覆盖已确认结果。Source 编辑在发布保存响应前等待该来源的确切查询取消，再完成关闭或导航。相关回归应组合真实查询与写入入口，让旧请求在保存成功后仍返回，并检查缓存和页面保留保存结果。

`analysis/AnalysisPanel.tsx`承担持久讲解读取与删除，由片段页组合；「创建 AI 讲解」进入普通讨论，不再挂载专用生成观察器。`chat/lifecycle.ts` 的激活规则让纯回看不挂载 Workbench；显式展开、未显式收起的线程直达或「创建 AI 讲解」才启动。URL 中 `chat=0` 优先于 thread；启动后在当前 Segment 页面内保活。A2 人工编辑沿用此边界。C2 的 `reader-frames.ts` 集中 iframe 装载、事件、资源就绪与销毁，`reader-selection.ts` 捕获原生选区并校验全部范围；学习界面只取得稳定引用与章数据。原有 ReaderLayout、位置队列和导航协调继续控制成功呈现及保存时机。

阅读器定位记录原文时，按记录绑定的材料、版本和章核对全部出处范围的资源、spine、摘要与原文快照，从首个范围定位并临时高亮完整出处。记录定位与书内搜索使用同一临时定位高亮生命周期，精确目标稳定呈现约 2.5 秒后进入 260ms 淡出。`NavigationHighlightLifetime` 驱动每帧背景透明度与前景色恢复，完成后清理目标和 CSS Highlight 注册；不依赖伪元素的普通 CSS transition。正文输入提前淡出，新导航、切章或离页立即清理；减少动态效果时跳过淡出。ReaderFrames 保留当前透明度用于重排，旧定时器和动画按代次隔离；重排不续期、不变亮、不复活已清理目标，永久学习／翻译标记不受影响。

C2 将“保存为学习片段”的目标快照、语境预装和草稿编辑协调集中在保存流程中。首次结果按字段编辑状态合并，清空视作修改；更换目标、取消或离页使旧结果失效。默认配置变化不覆盖当前草稿，重新取文须由用户明确发起，并保留已改内容供选择替换；重开或选用已有片段不触发资料覆盖。语境取文失败保留可保存的目标，精确出处校验失败仍阻止创建。详见[C2 设计与验证](handovers/archived/text-study/ACCEPTANCE.md#c2-阅读选区与资料往返)。

片段页采用独立滚动区域，普通入口默认阅读、讨论按需展开；原文与讲解同时参照，讲解列表不自动选择第一份文档。讲解、确切修订和讨论目标通过查询参数定位，指定对象须核对当前Segment归属。返回来处与查看所属Source分开。具体导航与当前/未来边界见[定位与返回](INFORMATION_ARCHITECTURE.md#定位与返回)。

应用外观由 `theme/preference.ts` 的控制器维护，`theme/browser.ts` 适配 Storage、`matchMedia`、跨标签页 `storage` 事件及 React 订阅；`main.tsx` 在挂载前启动。`folio-appearance-v1` 保存原始字符串 light／dark／system，缺失或无效值归 system；读写失败时使用当前内存选择并反馈保存状态。跟随系统实时解析为 light／dark，根元素 `data-theme` 与浏览器 theme-color 同步更新。`index.html` 在加载应用前按相同规则应用初始模式，减少首屏颜色闪变。外观页不依赖服务端设置读取。

公共 `Shell` 的导航、背景与操作色消耗 `theme/tokens.css` 的语义变量，`styles.css` 保留公共外壳及兼容别名，页面 CSS 负责内容组合。颜色通过 `light-dark()` 与当前作用域的 `color-scheme` 解析；浅色细节沿用原值，重复颜色按区域语义收拢。Reader 的独立主题变量与局部 `color-scheme` 保持隔离，具体使用规则见[设计系统](DESIGN_SYSTEM.md)。

公共原生控件继承应用颜色模式；Reader 的确认框、错误提示、选中状态和讲解预览继承阅读纸面。Reader 配色值集中在 `materials/reader-opening.css`，由 `reader-r1.css` 复用，`reader-palette.ts` 从阅读外壳读取配色变量并显式桥接到独立 iframe 文档。EPUB iframe 在作者样式前声明主题级联层，以高优先级颜色规则控制纸面、正文、文字填充和阴影，图片与 SVG 保留原始配色。

`ReaderFrames.presentation()` 原地更新 iframe 配色及搜索高亮前景色，纯配色不重新绑定 ruby 事件；注音模式变化才清理并重建对应呈现监听。字体、注音范围等几何设置继续经过 `ReaderLayout` 的重测与锚点恢复，不将配色更新混入位置写入。

收起讨论与返回讨论列表不卸载当前挂载的ThreadPanel，不等同于停止任务；保留本页草稿、待核实提交与审核补充要求。Segment按身份切换时重新挂载以隔离局部状态，同一Segment的查询参数变化不重新挂载。生成与审核继续使用已有Job／Run和确切成果引用，不新增后台协议或自动模型调用。视觉验收覆盖长原文与讲解对照、桌面独立滚动、窄屏和返回路径。

`settings/SettingsNavigation.tsx` 统一生成与传递已校验的阅读器／片段返回链，设置分类和服务入口共用；返回提示的关闭状态仅属于当前设置往返，跨分类保留，离开设置后释放。`settingsPageReturn` 取得直接来处，`settingsReadingReturn` 沿有界父链识别关联原书；书名复用材料查询缓存。`ReaderSessionHost` 沿用十分钟保活与返回复核。`SegmentSessionHost` 复用 `advanceRetainedSession`，仅在当前片段的明确设置往返范围内保留一个实例，租期取空表示按路径退出释放，避免配置期间因超时丢失讨论草稿；不写入 Storage。片段入口显式传入冻结的身份与 URL，`ViewActivity` 控制暂停，后台回调不能导航设置页；返回重新读取片段，失败时隐藏旧正文并保留挂载及输入供重试。暂停停止原朗读与布局采样，尚未发起的自动讲解意图转为显式继续。`MaterialReader` 保留同章已发布记录用于维持详情身份，暂停与恢复刷新期间不据临时空记录关闭浮卡；刷新失败保留目标并显示重试，成功后才协调失效记录。`TranslationSession.leaveForSettings()` 消费尚未执行的自动意图，保留草稿与已受理请求。

`settings/ModelSetupDialog.tsx` 在原页复用 `ProviderSettings` 与设置草稿保护，服务／模型变更通过既有 Query 更新刷新讨论选择列表，不另建接入表单或跨页草稿存储。Workbench 的配置显隐与按请求身份标记的显式继续状态阻止缺模型讲解在配置恢复后自动提交；已经受理的任务继续沿既有协调器执行。

`chat/discussion.ts` 集中讨论受理、按同一 `request_id` 核实、Job 版本合并与终态刷新／成果通知。直接受理和核实受理进入同一处理函数，以函数式更新只清除尚未改写的提交草稿；轮询、停止和审核返回的 Job 共用版本合并规则。页面保留本地草稿、显示状态和 URL 导航适配，阅读保护绑定首次提交时的确切讲解／Revision，不因响应丢失后的重试覆盖该快照。终态通知在当前讨论实例内按 Job 身份去重，不新增状态库、队列或刷新恢复契约。

缓存合并保留较新的 Job；相同或较旧版本的重复观察不再写入缓存，避免共享查询订阅形成更新循环。所有讨论成果由协调器在终态通知页面；快捷提问本身不产生持久讲解，后续显式保存沿用同一成果通知和阅读位置判断。轮询可能先于受理核实发现成果，此时也按 Job 的 `request_id` 查找首次提交快照。

`catalog/state.ts` 解析来源视图与排序偏好，切换页签时清理内容查询，保留独立的来源栏条件。素材页对书籍和视频分别请求分页。显式 URL 排序优先于本地偏好，旧窗口链接通过 replace 归一为分组素材页，筛选、排序和对应类型的页码随来源保留。

目录搜索共用 `catalog/SearchInput.tsx` 和 `catalog/search-draft.ts`：前者同步呈现本地草稿，后者管理组合状态、最终文本提交及去重，外部查询或路由变化重置草稿。组合结束读取输入框完整值，避免把组合事件的局部 `data` 当作查询。当前目录路由不依赖 Router loader，`useCatalogState` 对包含 `q` 的参数写入启用 `flushSync`，让 URL 回显在下一次输入前完成；应用与浏览器回归使用 `react-router/dom` 的 `RouterProvider` 提供同步更新实现。

页面、路由、返回路径及 URL 状态由[阅读与导航](INFORMATION_ARCHITECTURE.md)维护，实际路由注册见[`App.tsx`](../frontend/src/App.tsx)。Occurrence 积累库与材料对话入口仍待各自切片；诊断入口按 PRD F8 确定。

当前前端按页面及 `catalog`／`materials`／`chat`／`analysis`／`settings` 模块组织。API 类型在 `api/schema.d.ts` 生成，各模块 `api.ts` 封装调用，TanStack Query 维护查询与 mutation；讨论推进见 `chat/discussion.ts`，阅读位置队列见 `materials/persistence.ts`。后台状态由轮询读取。

默认素材库同步加载，阅读与片段会话宿主、来源、书籍详情与设置页面通过模块顶层 `React.lazy` 按路由加载，公共依赖和样式由 Vite 自动拆分。

材料会话宿主通过轻量 `MaterialOpening` 等待位置写入并重新读取材料，按类型加载视频工作区或 EPUB 模块。EPUB 模块负责出处、词汇定位、注音和会话复用；通用入口在核验失败或类型改变时先废弃旧 EPUB 会话，再卸载正文。开启态与纸面变量使用轻量样式，视频入口不加载 EPUB 呈现实现。独立 `MaterialReader` 路由适配供组件回归和历史测量使用。

`video/usePlaybackPreparation.ts` 集中播放计划、作业轮询、取消和进入／返回复核，用同一工作身份隔离迟到结果，并向页面提供单一准备状态。重新准备、重绑、会话暂离或换次激活使旧身份失效；返回等待绑定偏好写入后重新核验，取消与完成竞争保持暂停。播放器继续负责位置和绑定 CAS 队列、DOM 恢复及用户续播意图，准备状态不另行持久化。

`ReaderSessionHost` 在阅读、片段及带关联原书返回链的设置路径保持稳定；`SegmentSessionHost` 在片段及以该片段为直接来处的设置路径保持稳定，各自使用独立的 `PageBoundary`。挂载判定沿用 Router 的 `matchRoutes`，设置只保留身份相符的实例；真实 DataRouter 注册页面路由，宿主显式传递冻结的身份与入口 URL。其他页面的错误边界按 pathname 重置，查询参数变化保留组件身份。等待时显示加载状态，代码加载失败提供重新加载入口；现有导航、位置与草稿规则由各页面继续维护。构建和冷加载比较见[路由加载验收](handovers/archived/READER_PERFORMANCE_HISTORY.md#路由按需加载)。

## 7. 当前仓库目录

`resources.py` 区分只读资源根与安装目录：源码下均为仓库根，PyInstaller 下资源来自 bundle，安装配置与相对数据路径基于可执行文件所在目录。prompt、前端产物、迁移脚本和发行版本从资源根读取，用户配置和数据仍沿用既有规则。

源码版与实验目录包通过 `launcher.py` 提供启动、迁移、数据路径、备份和恢复命令。仓库与源码发行包的 `just migrate` 共用该迁移入口，取得与后台服务及备份一致的数据库排他锁后执行 Alembic，正在使用的库拒绝迁移。启动在进程内运行 Uvicorn，服务就绪后打开系统浏览器；迁移完成释放锁，再由应用 lifespan 接管。迁移接收锁前已校验的确切数据库路径，避免空库旁新建的锁文件被重新解析配置时误判为残留数据。正常停止等待既有后台资源关闭。构建和验收见[开发指南](DEVELOPMENT.md#实验目录包)。

生产启动由 `StartupApplication` 绑定一次本机服务，`services/startup.py` 集中管理首次选择、失败恢复及主应用资源。学习库不可用时只运行独立启动页；完成位置检查、迁移和真实主应用 lifespan 后，在同一地址委派学习请求；首次选择或重新选择的位置在主应用实际启动成功后尝试保存，保存失败仅记录 warning，提示下次可能需要重选，本次仍可使用。迁移或主应用启动失败时关闭本轮已取得的资源、保留原位置记录，恢复页仍可访问。监听就绪后在后台检查库位置，`/_startup/state` 可在检查、迁移、初始化和保存位置期间返回当前阶段、目标与用时。位置检查、迁移及获取应用文件锁时，事件循环仍能响应状态查询。选库和重试共享排他执行；已有操作在运行时拒绝重复提交。错误记录阶段、路径、异常链类型及可用的系统错误码，未知异常正文不进入页面或启动日志。源码 `scripts/run.py start` 委派同一入口，`just start` 不再预先执行迁移；开发模式保留原热重载启动器。

数据库配置按环境变量、本次明确选择、记住的位置、程序配置、旧用户配置、程序目录旧库、旧用户目录库及平台默认库依次解析。Windows 以 `%LOCALAPPDATA%/Folio-J` 为应用目录，位置记录为 `data-location.json`，默认数据库为 `Data/app.db`；缺少绝对本地应用目录时使用 `~/AppData/Local` 作为根。Windows 新记录缺失时原位读取旧 JSON。POSIX 继续使用 `~/.config/folio-j/data-location.json` 与 `~/Folio-J-Data/app.db`；绝对 `XDG_CONFIG_HOME` 在各平台单独指定记录根。位置记录原子替换，损坏、不可读或已记住的库失联时进入恢复页。旧用户配置不可读且用户明确选了其他目录时，使用程序配置或默认设置并提示。

显式新建在排他锁内再次检查目标及配套文件。普通单链接进程锁可继续使用；数据库日志、凭据、词典等孤立配套文件须先核实。首次迁移在同目录的独立暂存位置完成，成功后才发布到尚未占用的数据库文件名。迁移回滚后可重新选择同一目录。打开已有库时按已提交的 SQLite 表与迁移版本核验身份。存在含数据帧的 WAL 时，在临时副本上连同 WAL 读取，核对复制前后文件状态，原目录不因检查而生成配套文件。已有库在迁移和主应用接管时用 SQLite 的 `mode=rw` 打开，防止原文件被移走后重新创建空文件。

启动页在 `backend/static/startup/`，无需学习库或前端应用就能显示。启动页和主应用的 HTML 入口都禁止缓存，重启后由同一地址重新判断应展示恢复页还是学习界面。选择／重试请求校验本次启动 nonce、同源 Origin 和本机 Host，防止其他网站向本机提交目录变更。正常应用的 `/api/settings/data-location` 从已启动应用状态读取实际路径，不重新解析可能已被修改的配置。OpenAPI 导出合并正常应用与独立启动路由，生成客户端仍是前端接口类型来源。

Windows CLI 将标准文本输出流设为 UTF-8，管道与文件重定向沿用同一编码；Uvicorn 日志固定使用纯文本，避免传统控制台原样显示 ANSI 颜色控制码。其他平台沿用 Uvicorn 的颜色自动判断。Uvicorn 运行期间临时将 `SIGBREAK` 的原始处理器设为 Python 中断处理器，使清理后的信号重发进入正常退出分支，结束后恢复原处理器。正常停服仅在服务已成功启动时返回 `0`。源码开发模式仍独立管理子进程与停止请求。

冻结入口仅在非零退出且 stdin、stdout 均为交互终端时等待回车；参数失败和意外异常也保留诊断，正常退出与管道调用不等待。配置／数据库访问错误指出实际受阻路径，不能从拒绝访问直接推断为 ACL 故障。

```text
.
├── AGENTS.md / justfile
├── config/app.example.toml      # 运行配置；模型配置在SQLite
├── docs/                       # 长期规范与handovers
├── backend/
│   ├── pyproject.toml / uv.lock
│   ├── alembic/
│   ├── prompts/
│   │   ├── model_verification_v1.j2 / default_explanation_style_v1.j2
│   │   ├── chat/                # system、user、工具定义和历史／成果模板
│   │   └── analysis/            # 旧writer模板，仅保留历史来源
│   ├── src/app/
│   │   ├── main.py / config.py / db.py / ids.py
│   │   ├── models.py / schemas.py
│   │   ├── settings_models.py / settings_schemas.py
│   │   ├── chat_models.py / chat_schemas.py
│   │   ├── analysis_models.py / analysis_schemas.py
│   │   ├── material_models.py / material_schemas.py / epub_schemas.py
│   │   ├── catalog_schemas.py
│   │   ├── api/                 # health、sources、settings、chat、analyses、materials、catalog
│   │   ├── services/            # 下列为 Python 模块（.py）
│   │   │   ├── health / sources / settings / context / chat / analyses / normalizer
│   │   │   └── epub / materials / material_usage / catalog / covers / reader_queries
│   │   ├── llm/adapters.py       # 两种协议与文本／工具调用适配
│   │   └── jobs/                # runtime与agent
│   └── tests/                   # 离线API、服务、迁移、适配器与运行边界测试
├── frontend/src/
│   ├── api/                     # 生成类型与客户端
│   ├── App.tsx / SourcePages.tsx / SegmentPage.tsx
│   ├── Shared.tsx / Forms.tsx / navigation.ts / content.ts / styles.css
│   ├── catalog/                # 素材库、Source 视图与目录状态
│   ├── materials/              # 阅读器、工具面板、定位与位置保存
│   └── analysis/ / chat/ / settings/
└── data/                       # gitignore：默认app.db与独立凭据目录
```

`nlp/` 已由全量注音切片建立。`services/extraction.py`、`services/library.py`、`prompts/extraction/`、测试`corpus/`／`cassettes/`与`data/llm_cache/`尚未建立；上文相关规格保留为未来规则，不表示当前存在这些模块。

## 8. 测试策略

当前`just test`运行后端pytest与前端Node.js纯逻辑测试；`just test-browser`通过隔离 Chrome 执行真实组件与布局回归，并纳入`just check`。浏览器测试使用本地 Vite 与模拟 API，不启动模型或访问用户数据库；缺少 Chrome 时明确失败，可用`CHROME_BIN`指定可执行文件。整改方法及验证边界见[测试质量验收](handovers/archived/ENGINEERING_HISTORY.md#测试质量与维护)。现有覆盖见[`backend/tests/`](../backend/tests/)；下列Occurrence／提取规则是未来实现的验收要求，不能作为当前通过证据。

- **规范化器**：单元测试加 hypothesis 性质测试（R1、R2、R3），并覆盖边界用例：没有 h2、代码块中的 `#`、Setext 标题、结尾没有换行、CRLF 换行。
- **提取校验（未来）**：纯函数测试，覆盖 surface 定位、不连续片段、非法 handle 等情况。
- **再次整理与部分失败（候选部分为未来）**：覆盖已有条目与状态保留、pending 内容及出处修改、旧引用不漂移；部分创建成功保留、无效项不入库、整体不可解析不冒充部分成功、零新增正常完成、已保存讲解不随候选失败回滚。验证错误反馈与实际保存结果一致，写入不确定时先核实、修复不重建成功项、预算耗尽保留成果且不无界重试。
- **多文档与运行边界**：覆盖 Analysis／Revision／Section 错配和陈旧基线拒绝、三种块编辑产生修订及旧引用保留、用户删除 Analysis 保留线程；验证 Agent 不能跨 Segment 或读取其他线程历史，同线程运行／待审不能重复接收新轮或切换模式、待审不占住其他线程，以及停止取消未执行方案、保留实际已保存成果并阻断后续写入。
- **工具审核（候选部分为未来）**：覆盖审核模式分类与 Full access、具体方案同意／拒绝、附加指令不改变已批准内容、离开／重启后待审核可找回、旧版本不覆盖新版本、重复决定不重复写入，以及审批通过后写入失败。验证两种模式均只能创建 pending、修改 pending 后仍保持状态，且审核期间已被用户收录／设为参考／删除的候选不能继续修改。使用离线数据与模拟调用验证，不调用真实模型。
- **LLM相关流程**：**测试中禁止发起真实网络请求。** 当前由`conftest.py`自动禁用socket连接，使用假适配器、内存流及`httpx.MockTransport`验证真实协议字段和运行状态。尚无`RECORD=1`录制／回放入口；未来需要真实LLM响应时由人类录制并保存至`tests/cassettes/`，默认测试只回放，缺录制应失败，不在测试中绕过网络禁令。
- **回归语料（未来）**：`tests/corpus/` 中放 5 到 10 条代表性片段（包括口语缩略、不连续语法、长句），用于检查提取结果的校验通过率。
- **API**：当前使用`httpx.AsyncClient`与`ASGITransport`，配合临时SQLite数据库及应用lifespan；覆盖接受幂等、并发／停止／删除、审核恢复及空库迁移与 schema 一致性。
- **前端**：TypeScript类型检查加Node.js测试，覆盖导航、确切成果链接、恢复显示、审核及布局状态；讨论测试使用真实QueryClient和假API，覆盖受理／核实的组合推进、条件清草稿、版本合并、终态通知和重复观察的缓存事件。自动浏览器用例挂载真实素材库和学习片段表单，检查卡宽控制、窄容器布局，以及双侧清空在迟到预填后仍保存为空并保留出处。收起／返回列表及实际阅读等其余交互继续按阶段进行浏览器验证，证据见[阅读导航记录](handovers/archived/READER_STATE_HISTORY.md#片段阅读和资料往返)和[架构重构验收](handovers/archived/DISCUSSION_HISTORY.md#编辑一致性和讨论状态)。离线验收不证明真实模型教学质量或第三方工具兼容性。

## 9. 演进预留

| 方向 | 预留点 |
|---|---|
| 知识点软聚类与 IR | 保留 anchor 检索信息；将来依据实例归属需求设计聚类和用户判断，不在写入时预设同一性 |
| lexeme 挂载 | 全量注音已保存版本化 token 派生结果，位置与原文版本独立稳定；跨出现位置的 lexeme 归并仍未实现。现行派生数据契约见[全量注音与分词资产](#313-全量注音与分词资产)，设计理由见[EPUB 历史材料方案](handovers/archived/epub-reading/MATERIAL_BASELINE.md#8-分词与派生数据的后续接入) |
| 主动学习与 SRS | 从具体练习方式确定内容与调度契约；Occurrence 可提供原文和讲解依据，不直接等于卡片，`learning` 不自动启动排期 |
| 素材与多模态 | EPUB 与视频主字幕支持划选、翻译、创建 Segment 与精确出处往返；视频另支持本机媒体绑定与播放。消息引用按后续切片接入。`source_ref` 保留自由文本出处 |
| 听写诊断 | 保留用户提供的听写，后续按需求讨论与原文对齐及学习反馈，不自动更新用户画像 |
| 后端重写 | 业务规则集中在服务层和纯函数中，API 契约由 OpenAPI 固定 |
