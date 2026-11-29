# V1 双语字幕导入与视频素材管理验收

2026-11-29，在本地 `main`（`0f37de2f`）上创建 `codex/video-v1-subtitles-and-import`。本切片沿用 V0-A 的模态表、活跃唯一索引及删除事务，无数据库迁移。产品行为见 [PRD](../../PRD.md)，存储与备份见[架构](../../ARCHITECTURE.md#时间轴文本存储底座)。

## 交付与契约

| 范围 | 入口与结果 |
| --- | --- |
| 字幕编译 | `services/subtitles.py` 用同一套解析、清洗和分轨规则生成预览与导入产物。支持单文件、独立副文件、按 ASS Style 分类及按双语行顺序拆分。两条独立字幕轨均保留各自的时间戳。 |
| 依赖 | `pysubs2==1.8.0` 提供 ASS 语法解析与字幕时间码工具。安装包元数据为 MIT、Python ≥3.9、无运行期传递依赖，兼容项目 Python 3.11。台词清洗与分轨由项目维护，保留混合绘图台词与单字短句。锁文件只引入该包。 |
| 编码与预算 | 识别 UTF-8 BOM、UTF-16 LE／BE BOM，使用严格解码。无 BOM 时优先 UTF-8；自动识别为 CP932 时允许预览，导入前显式选择 CP932。每个文件最多 16 MiB、50,000 个事件、每个输入行最多 4,000 个码点。 |
| 不可变字幕资产 | `timed_text_storage.py` 新增写入及原始信封校验。源摘要覆盖按主副顺序封装的格式和原始字节。产物摘要覆盖压缩前的 UTF-8 JSON。原有 Cue 字段及 zlib 编译包仍可读取；主轨 Cue ID 即分词资源 ID，只有字面摘要、码点范围都匹配才返回 `timed_text_v1` 时间目标。 |
| 导入与绑定 | `POST /api/videos/subtitle-preview` 预览不写库，`POST /api/sources/{source_id}/videos` 在写事务外准备字幕、分词及可选媒体信息，在短事务内发布。活跃字幕按来源、模态及源摘要复用。上传使用有界 Base64 JSON；本机路径输入与 `PUT /api/videos/{material_id}/binding` 使用回环校验。 |
| 详情与删除 | 目录按 `type=book` 或 `video` 分页；详情显示字幕与媒体各自的时长、警告、绑定与流摘要。封面优先使用用户图片，其次按需截帧；重绑清除旧自动缓存。共用观看状态、元数据编辑、删除影响与来源级联删除。视频卡及原阅读地址均进入详情。 |

抽样指纹沿用既有 64 字符摘要字段。SHA-256 输入为版本前缀、文件大小和首尾各最多 64 KiB。重新选择同名不同内容的文件可更新绑定，字幕版本及分词代次独立于路径。原视频由用户保存在磁盘上；视频素材随库备份的是字幕、封面、学习资产和绑定信息。

## 自动化检查

定向后端测试覆盖 BOM、CP932、脏时间码、ASS 覆盖块和绘图混排、日语单字、SRT 缺号／重号、NFC、分轨与预算。导入回归通过真实 Sudachi 核对重复主字幕保留两个资源、副轨不进入 tokens，并检查发布中断回滚、并发判重、媒体探测与截帧降级、重绑、自定义封面优先、素材与来源删除后原文件仍可读取。备份测试经 CLI 创建和恢复新库，核对原始信封、编译字幕、分词代次及详情，也保留 V0-A 的历史样本。

| 命令 | 结果 |
| --- | --- |
| `just gen-api` | FastAPI OpenAPI 和 TypeScript 客户端类型同步生成 |
| `just lint` | Ruff 检查与格式、严格 Pyright、Biome、TypeScript 及原型脚本语法检查通过 |
| `just test` | 后端 1,801 项通过、4 项 Windows 专属测试跳过；前端 870 项全部通过 |
| `just check-docs` | 检查 152 份文档与 1,423 个公共本地链接，全部通过；135 项私有历史证据未核验 |
| `git diff --check`、`git diff --cached --check` | 工作树与暂存补丁格式通过 |
| `just build` | TypeScript 与 Vite 生产构建通过 |
| `uv run --project backend pytest backend/tests/test_subtitles.py -q` | 22 项字幕与信封边界回归通过 |
| `uv lock --offline --check`（backend） | 锁文件与 Python 依赖声明一致 |
| `BROWSER_TEST_SUITE=<套件> just test-browser` | 7 个相关套件共 19 个 Chrome 场景通过。包含 catalog-toolbar、catalog-overview、catalog-reuse、material-import、source-directory、source-deletion、route-motion |

独立审查复现了转义花括号误删正文、带空格的绘图参数被当作台词、损坏的 ASS 样式抛出未处理异常等问题。修复后，畸形的嵌套覆盖块也不会激活内部绘图命令并吞掉后续台词。媒体工具设置首次保存时的提前写入，以及解绑后多余的封面请求，也已修复并复验。

## 真实浏览器观察

macOS 上使用本机 Google Chrome、实际 FastAPI、独立临时 SQLite 库与真实本机文件。使用 `FOLIO_J_DATABASE_PATH=<临时路径> just migrate` 建库，在回环地址运行 Uvicorn，由 Playwright 驱动系统 Chrome。通过生产构建页面完成下列操作。

- 从书籍切换到视频，URL 随之更新，漫画与有声书仍为禁用占位。新建来源后，通过目录弹窗选择原创双语 ASS。预览给出日语 2 条、中文 2 条，Staff 默认忽略。将中文 Style 改为忽略后副轨归零，改回副轨后恢复为 2 条。
- 选择同目录同名视频提示并导入。卡片直接打开详情。字幕时间轴为 3,500 ms，FFprobe 报告 MP4 时长 4,000 ms、MPEG-4 视频流 320×180；封面接口返回 988 字节静态 JPEG。
- 将视频重绑至另一文件，核对绑定 revision 从 1 增至 2，素材版本保持一致。随后解绑、重新绑定、将观看状态改为已看完，同时改名并上传 PNG 自定义封面。刷新详情仍读取到新标题、状态和封面。
- 直接访问素材原阅读 URL 会转入详情，带陈旧片段参数也能跳转，浏览器没有发起 EPUB 片段定位或分词准备请求。来源概览、来源素材视图均能找到并打开该视频。删除确认显示“删除素材不会删除本机视频原文件”，确认后库中为空、详情接口返回 404，原绑定与重绑的两个文件均为 3,625 字节，SHA-256 一致。临时库内字幕、绑定、分词代次表全部为空。
- 在 390px 宽的页面上传含单个硬换行的 ASS，切换两种行顺序后主轨样例分别显示「あ」和「中文」。再上传 CP932 日语 SRT 并显式选择编码，添加独立 UTF-8 副字幕，预览各 1 条，导入后从详情删除。该流程无需绑定视频，页面没有横向溢出。

## 验证边界

自动化媒体测试使用受控工具或空 PATH，不依赖系统 FFmpeg／FFprobe。真实媒体检查使用一段合成 MP4；MKV、WebM 实片、多音轨、Windows／Linux 实机、Firefox、Safari 及实体触屏均未在本次实测。V2 播放、V3 字幕学习、V4 Anki 切片、V5 视频统计与检索留待后续切片。本次未触及产品 TBD。
