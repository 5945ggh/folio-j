# V0-B：本机目录与媒体工具验收

日期：2026-11-29。实施基于本地 `main`（`3b50ae7f`），工作分支为 `codex/video-v0b-local-tools-and-browser`，实现和配套验收保留在本地分支；未推送远端。当前交付状态见 [实施基线](../MVP_IMPLEMENTATION_BASELINE.md)，后续切片见 [视频计划](PLAN.md)。

## 交付范围

- 无数据库依赖的本机目录查询，启动页与主应用共用元信息服务；启动页可浏览并选择数据目录或数据库文件，保留粘贴、恢复与重试。
- `0007_media_tool_settings` 单例设置、CAS 保存、PATH 自动发现、FFprobe 同目录推断、版本与动态编码器诊断。
- 通用 React 目录／文件选择弹窗和「设置 → 媒体工具」，沿用草稿保护与阅读返回链。
- 不新增运行依赖、字幕解析、视频入口、播放或 Anki 媒体切片；未触及 TBD。

## 主要文件与接口

| 范围 | 文件 | 核心接口 |
| --- | --- | --- |
| 目录查询与本机访问 | [local_fs.py](../../../backend/src/app/services/local_fs.py)、[local_access.py](../../../backend/src/app/api/local_access.py)、[目录路由](../../../backend/src/app/api/local_fs.py) | `GET /api/local-fs/list`；path、mode、extensions、include_hidden；返回路径、根目录、有序元信息与 truncated |
| 启动选库 | [startup.py](../../../backend/src/app/startup.py)、[静态页面](../../../backend/static/startup/index.html) | `POST /_startup/fs/list`，附加 Origin 与启动 token 校验 |
| 工具与持久化 | [media_tools.py](../../../backend/src/app/services/media_tools.py)、[工具路由](../../../backend/src/app/api/media_tools.py)、[0007](../../../backend/alembic/versions/0007_media_tool_settings.py) | `GET/PUT /api/settings/media-tools`，`POST /api/settings/media-tools/probe` |
| 前端 | 当时的通用弹窗 `LocalFilePickerDialog.tsx`（后续替换见[原生选择验收](NATIVE_PICKER_ACCEPTANCE.md)）、[媒体设置](../../../frontend/src/settings/MediaToolsSettings.tsx)、[设置入口](../../../frontend/src/settings/SettingsPage.tsx) | 生成 OpenAPI 类型、TanStack Query、最近目录记忆与现有草稿保护 |

配套修改：

- 后端数据契约位于 `local_fs_schemas.py`、`media_tools_schemas.py`、`media_tools_models.py`，在 `alembic/env.py` 注册迁移模型；`main.py` 注册两类路由，`platform_io.py` 共用 Windows 本机盘符检查。
- `launcher.py`、`scripts/run.py`、`scripts/windows_reload.py` 关闭代理头改写；`backend/openapi.json` 和 `frontend/src/api/schema.d.ts` 由 `just gen-api` 生成。
- 前端新增 `local-file-picker.css`、`media-tools-api.ts`、`media-tools-settings.css`；`SettingsForms.tsx` 暴露现有草稿基线，供冲突时只保留实际编辑字段。
- 后端回归涉及 `test_local_fs.py`、`test_media_tools.py`、`test_startup.py`、`test_launcher.py`、`test_migrations.py`、`test_backup.py`；浏览器回归新增 `media-tools.tsx`，扩展 `startup-page.ts`，由 `browser-tests/main.tsx` 与 `scripts/test-browser.mjs` 接入。
- 文档同步 PRD、架构、阅读与导航、技术选型、使用与升级指南、实施基线、阶段入口和视频计划。

## 安全与失败边界

目录查询只读取元信息，不提供任意文件内容读取或下载。阻塞磁盘操作进入工作线程；坏链接、权限拒绝、不存在、空字节与非普通文件有受控反馈。目录优先、名称排序，返回上限为 2000 项；扩展名白名单在截断前应用，目录保留用于下钻。`.sqlite*` 使用受限的扩展名前缀匹配。

目录和工具路由校验回环 ASGI peer、本机 Host、Origin 与浏览器请求来源；不信任转发头。官方生产和开发启动禁用 Uvicorn proxy headers；ASGI 测试显式指定回环 client。启动页继续使用 nonce CSP、Origin 与 `x-folio-startup-token`，无外部依赖。

工具执行只采用固定参数模板与参数数组，禁止 shell；工作线程中的 Popen 有总超时、无输出超时、输出上限和取消回收。Windows 自动发现排除隐式当前目录与批处理文件。用户自定义路径会执行其选择的本机程序，应选择可信工具；能力标记仅代表探测到所需工具与编码器，不代表已完成实际媒体转码验收。

## 自动化检查

| 命令 | 最终结果 |
| --- | --- |
| `just gen-api` | 通过，OpenAPI 与生成 TypeScript 契约同步 |
| `just lint` | Ruff、格式、Pyright、Biome、TypeScript 与原型语法检查全部通过 |
| `just test` | 后端 1768 passed、4 skipped；前端 870 passed |
| `just build` | TypeScript 与 Vite 生产构建通过 |
| `just check-docs` | 151 份文档、1417 个公共本地链接通过；135 项私有历史证据未核验 |
| `git diff --check` | 通过 |

首轮 `just test` 在受限沙箱中有 7 项因禁止绑定回环端口失败（1755 passed、3 skipped），最终在允许本机端口的环境完整重跑通过；测试仍禁止真实外部网络与模型调用。

补充定向命令：

```sh
BROWSER_TEST_SUITE=startup-page pnpm --dir frontend test:browser
BROWSER_TEST_SUITE=media-tools pnpm --dir frontend test:browser
BROWSER_TEST_SUITE=settings-return pnpm --dir frontend test:browser
uv run --offline --project backend pyright --project backend --pythonplatform Windows backend/src/app/services/media_tools.py backend/src/app/media_tools_schemas.py backend/src/app/platform_io.py backend/tests/test_media_tools.py
```

三个浏览器组分别通过 2、2、4 个场景；Windows 目标类型检查通过，运行平台仍为 macOS。

## 浏览器观察

在 macOS 的内置 Chromium 浏览器访问真实 `127.0.0.1:8027` 服务，使用 `/tmp/folio-v0b-acceptance` 内的临时数据库、位置记录和受控工具程序；未修改日常学习库。

- 启动页：从已填路径打开弹窗，返回上级、进入子目录，选中 `app.db` 或当前目录后回填输入框；Escape 关闭并将焦点恢复到浏览入口。确认打开临时数据库后进入素材库，视频页签仍禁用。
- 媒体设置：通过本机弹窗选择 FFmpeg，关闭后焦点回到入口；临时检测显示工具版本、同目录 FFprobe、六个受控编码器和四项能力。未保存切换分类触发既有草稿保护，继续编辑保留输入；保存后刷新仍保留路径。
- 缺失 FFprobe 临时路径显示“未找到”，MKV 与视频能力降级；恢复两项自动查找并保存后路径清空。
- 用户截图指出能力区标题与操作贴近、卡片内边距不足。修正后配置操作与能力区相隔 28px，检测按钮随能力标题呈现，能力项内边距 16px，编码器分隔线内缩；保存成功提示 2.5 秒消失。真实页面及 1280px 浅色、320px 深色回归均复验，窄屏能力区两列、长路径不撑出页面。
- 恢复自动模式后，真实 PATH 探测读到 `/opt/homebrew/bin` 的 FFmpeg／FFprobe 9.0.2 和 190 个编码器，四项能力均可用；展开编码器列表正常，页面控制台无 error。该观察只验证版本与编码器检测，未执行实际媒体转码。

## 未验证范围

Windows 实机（含 Uvicorn reload、原生 `.exe` 与实际盘符权限）、Linux 实机、Safari／Firefox、实体触屏尚未执行。自动化使用受控 stub／mock，不依赖机器是否安装 FFmpeg；真实视频、音频转码与切片属于后续切片。阅读返回链的四个既有 Chromium 场景已通过；真实阅读材料返回链由这些设置回归承接，未在用户日常材料上进行本轮手工操作。

## 审查修复验收

2026-11-29，针对 `88bfc47a` 审查发现的三项 Medium 缺陷，修复保留在同一分支工作区，未提交或推送。

- 工具命令拥有独立进程树，结束时清理包装程序启动的派生进程。POSIX 退出观察不提前回收组长，避免清理前释放其 PID；Windows 挂起创建、分配 Job 后恢复，复用开发启动器的 Job 定义。
- 保存冲突关联失败提交的 revision；手动撤回修改、采用最新草稿基线后，可以再次编辑和保存，未解决的冲突继续阻止覆盖。
- 已保存配置通过无请求体的探测入口读取快照并核对 `expected_revision`，跨系统恢复的旧路径返回逐工具诊断。临时草稿继续使用当前平台路径校验；探测版本不符时前端重新读取配置，不混用不同配置的结果。

浏览器回归扩展现有媒体工具场景，覆盖冲突撤回后再保存、已保存配置版本变化与跨系统路径诊断，继续承接迟到结果隔离和保存后离开。后端扩展已有探测用例核对版本不匹配时不启动工具，并以恢复后的配置行验证旧平台路径不被当作新草稿拒绝；进程树回归通过真实派生进程释放文件锁确认回收。

在 macOS 内置 Chromium 中打开真实 `127.0.0.1:8028` 服务，使用独立临时数据库：Windows 工具路径显示“无法执行”及逐项原因；两页分别编辑配置后触发真实 409，手动撤回本页修改会采用另一页的最新路径，再次编辑保存成功。验证后已停止临时服务，未访问日常学习库。

最终验证：

| 检查 | 结果 |
| --- | --- |
| `just gen-api` | 通过，探测版本参数与 409 响应同步到生成客户端 |
| `just lint` | 全部通过 |
| `just test` | 后端 1772 passed、4 skipped；前端 870 passed |
| 媒体工具与启动器定向测试 | 35 passed、3 Windows 专属用例 skipped；包含真实派生进程的超时、取消与包装器先退出 |
| 媒体工具浏览器回归 | 1280px 浅色、320px 深色共 2 个场景通过 |
| `just build` | 通过 |
| Darwin／Linux／Windows 目标 Pyright | 相关进程实现与测试通过；运行平台为 macOS |
| `just check-docs`、`git diff --check` | 公共文档路径与补丁格式通过；135 项私有历史证据未核验 |

默认沙箱拒绝回环端口和进程组信号，进程回归与完整测试在允许这些本机操作的环境运行。macOS 对仅含已退出组长的组可能返回 EPERM；实现仅在回收组长后用无信号查询确认组已消失时接受该结果。发现此差异后中止过一次未完成的全量测试，表中记录修正后的完整重跑结果。

Windows 与 Linux 原生进程树行为仍待对应平台运行；跨系统恢复回归验证的是配置与诊断边界，不表示完成跨机备份包操作或媒体转码。
