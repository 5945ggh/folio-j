# V0-A 多模态底座验收

日期：2026-11-29。实施起点为 `main` 的 `003a849f`，分支为 `codex/video-v0a-multimodal-foundation`（本地合入 `main`，未推送远端）。设计基准见 [PLAN](PLAN.md) 第 2、3.4、4 节。

## 交付范围

- [0006 迁移](../../../backend/alembic/versions/0006_multimodal_materials.py)与 [ORM](../../../backend/src/app/material_models.py)：公共身份表无大 BLOB，`material_type` 为 `String(20)`、非空默认 `book`，限定 `book`／`video`；活跃唯一键包含模态。四张子表承接 EPUB、时间轴文本、本机媒体绑定与播放位置。
- [材料装载](../../../backend/src/app/services/material_content.py)：`MaterialIdentity` 统一不可变身份，`require_material` 只读取公共字段；`load_material_content` 显式加载 EPUB 快照，`load_material_text` 返回文本 adapter。目录将 warnings 作为小字段在同一查询中投影，既不读取 BLOB，也不增加逐行查询。来源、usage 与翻译可见性继续使用轻量身份。
- [MaterialText](../../../backend/src/app/services/material_text.py) 的 interface 为 `text_resources()` 与 `navigation_targets(TextSpan)`。[EPUB adapter](../../../backend/src/app/services/epub_readings.py) 集中资源与连续 part 投影，导航目标只要求 kind，EPUB 坐标由 `EpubNavigationTarget` 表达。注音、统计与词汇核心不再解包 EPUB；旧 HTTP 响应在序列化处提取 EPUB 坐标。
- [备份](../../../backend/src/app/backup.py)按 revision 选择旧表或模态子表校验。[字幕存储读取](../../../backend/src/app/timed_text_storage.py)集中最小 `timed-text-v1` 校验，尚无字幕解析或导入入口。[清理](../../../backend/src/app/services/material_cleanup.py)在调用方事务内删除托管子行和派生资产，保留墓碑与历史出处，不访问或删除外部媒体文件。
- 更新受拆表影响的出处、搜索、章节记录、封面、测试 fixture 和测量脚本。HTTP 目录仍只接受 `book`，OpenAPI 与生成客户端重新生成后没有差异。无前端功能改动、无新依赖、无 prompt 改动，未触及 TBD。

## 回归范围

迁移测试覆盖含真实 EPUB 的 `0005 → 0006 → 0005` 无损往返、空库重建、墓碑恢复旧表示、模态唯一键、约束、全库 `foreign_key_check`、失败回滚及完整降至 base。另以依赖旧列的触发器制造升级中途失败，确认 schema、数据与 revision 一起回滚。

旧 `0004`／`0005` 原生备份仍可校验、恢复并随后升级。新库混合 EPUB 与合成 video、绑定和播放位置的 roundtrip 通过；媒体路径不存在不影响备份，清单不收集外部文件。字幕协议、原始摘要、产物摘要、压缩尾部、结构、时长与同轨重复 ID 损坏均拒绝发布备份。材料／来源删除覆盖两种模态、事务回滚、重试、墓碑和原始外部文件保留。

既有 EPUB 回归覆盖导入重放、元数据并发、出处篡改检测、章节记录与翻译、搜索、注音代次和发布、统计缓存、词汇定位、阅读位置及冷／热 BLOB 读取。新增合成非 EPUB adapter 验证统计和词汇 seam 不要求章节或 spine 字段。目录回归验证实际模态过滤，公共查询不读取内容 BLOB。

## 命令与结果

开发阶段运行的读取、检索和 diff 命令用于核对规范与修改范围；下表记录验证命令。后端命令使用 `UV_CACHE_DIR=.cache/uv uv run --project backend` 或等价的 `backend/.venv/bin/` 可执行文件。

| 命令／检查 | 结果 |
| --- | --- |
| `git fetch origin main`、`git rev-list --left-right --count main...origin/main`、`git switch -c codex/video-v0a-multimodal-foundation main` | 两端差额 `0 0`，在指定分支实施，无 push |
| `pytest backend/tests/test_migrations.py backend/tests/test_reader_measurement.py -q` | 22 项通过：17 项迁移、5 项测量 |
| `pytest backend/tests/test_migrations.py backend/tests/test_database_contract.py -q` | 24 项通过 |
| `pytest backend/tests/test_backup.py backend/tests/test_material_deletion.py backend/tests/test_source_deletion.py -q --tb=short` | 最终 76 项通过 |
| `pytest backend/tests/test_material_readings.py backend/tests/test_material_statistics.py backend/tests/test_material_vocabulary.py backend/tests/test_readings_assets.py -q` | 最终 107 项通过 |
| EPUB 业务定向 pytest（材料、目录、搜索、元数据及并发、出处、章节记录／翻译、聊天出处、记录搜索、学习内容清理、封面、ReaderViews） | 227 项通过 |
| `pytest backend/tests/test_migrations.py backend/tests/test_backup.py backend/tests/test_material_deletion.py backend/tests/test_material_statistics.py backend/tests/test_material_vocabulary.py -q` | String(20) 对齐后 119 项通过 |
| `ruff check --config backend/pyproject.toml backend scripts --fix`、`ruff format --config backend/pyproject.toml backend scripts`、`pyright --project backend` | 开发中逐项修正格式／类型问题，最终结果以完整 lint 为准 |
| `just gen-api` | 通过；生成的 OpenAPI／TypeScript 契约无差异 |
| `just lint` | 通过：Ruff、strict Pyright、Biome、TypeScript 与实验脚本语法检查 |
| `just test` | 后端 1737 passed、3 skipped（平台用例）；前端 870 passed、0 failed |
| `just build` | 通过 |
| `just check-docs`、`git diff --check` | 通过；150 份文档、1399 个公共本地链接存在，135 个既有私有证据未核验 |

测量命令如下，两次仅验证 CLI 与 BLOB 计数。它们并行运行，耗时不作为性能对比证据；未测大书吞吐和峰值内存。

```sh
backend/.venv/bin/python scripts/measure_reader_backend.py --output /tmp/folio-baseline.rcHAPH/result.json --sizes small --repeats 1 --concurrency 2
backend/.venv/bin/python scripts/measure_reader_backend.py --output /tmp/folio-reader-views.NtR0CT/result.json --sizes small --repeats 1 --concurrency 2 --reader-views
```

冻结基线位置保存仍读取两次编译 BLOB，注音／图片每请求一次；生产 ReaderViews 每个冷用例／并发组读取一次，warm_memory 为零次。基线只适配新表连接，不改变原对照查询流程。

首次完整测试在文件系统沙箱中有 7 项本机 socketpair／启动端口用例被权限阻断（其余 1729 项通过、3 项跳过），随后在允许本机 socket 的执行环境重跑。测试的真实网络／模型禁止规则保持启用。

## 浏览器观察

使用 `/tmp/folio-j-v0a-browser/learning.db` 独立数据库，先执行 `FOLIO_J_DATABASE_PATH=/tmp/folio-j-v0a-browser/learning.db just migrate`，再以同一变量启动 `uv run --project backend uvicorn app.main:app --host 127.0.0.1 --port 8017`。通过正常 HTTP 导入入口载入仓库的 `synthetic-reading.epub`，未使用日常数据库或模型服务。

实际浏览器中：素材库显示一本合成书，视频页签仍禁用；打开阅读器可见第一章正文及插图，书籍信息显示阅读中和位置已保存。详情正确显示 2 章、30 词次、24 词种、64 字符；词汇页显示 24 种词，选择「引用」可查看第二章上下文，点击「查看原文」成功回到第二章「引用の文章。」。验收后关闭临时服务。

## 兼容边界与后续工作

- 0006 使用 SQLite 原生 DROP COLUMN，要求 SQLite ≥ 3.35；本机测试为 3.50.4。Windows／Linux 实机升级未复验，完整测试中平台专属用例按环境跳过。
- 降级可无损恢复旧版 EPUB 库。存在任何 video 身份（含墓碑）或媒体状态时，旧 schema 无法表达这些数据，迁移明确拒绝降级；不静默删除视频数据。
- V0-A 的字幕存储只提供读取校验：单条有界 zlib UTF-8 JSON，包含 `contract`、非空 `primary_cues` 与可选 `secondary_cues`；Cue 保存 `cue_id/start_ms/end_ms/text`，ID 按轨唯一，文字 NFC，区间在 duration_ms 内。`product_sha256` 为解压后原 JSON 字节摘要，`source_sha256` 为 raw_bundle 摘要。V1 编码器须与此 module 一起演进，并兼顾已写入数据的兼容性。
- EPUB 备份沿用既有校验语义：核对原字节摘要、存储结构及包内 product_sha256 与公共表一致，不额外重算旧编译器规则下的逻辑摘要。此既有完整性限制未在本次扩展修复。
- 未实现字幕解析、视频导入 API、FFmpeg、本机目录浏览、视频 UI 或磁盘播放缓存；因此无代理缓存可清理。大型真实视频与字幕数据、跨平台实际播放不属于本次验证。
