# Folio-J

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue)](COPYING.md)
[![Runtime: Local Web](https://img.shields.io/badge/runtime-local%20web-526D82)](#快速开始)
[![macOS: verified](https://img.shields.io/badge/macOS-verified-4C8C69)](#快速开始)
[![Windows 11: experimental](https://img.shields.io/badge/Windows%2011-experimental-orange)](docs/handovers/WINDOWS_ACCEPTANCE.md)

Folio-J 是一个运行在本机的日语沉浸阅读与学习工具。

读一本日文书，遇到生词时，我们可以随时查词；遇到每个词都认识、连起来却读不懂的地方，也许看看翻译就够了，也许还需要找 AI 问得更深入一些。

Folio-J 希望把这些需求集中解决：将即时查词、结合前后文的翻译和 AI 对话放到阅读过程中，并且多走一步——帮你保存值得留下的片段、译文和讲解，在书中留下痕迹，再将这些内容整理起来、便于回看。

![Folio-J 日文 EPUB 阅读界面](docs/assets/reader-overview.webp)

*词卡显示「宮城」的词典释义，右侧的「此处记录」保留了这句话在故事里的解释。*

## 从一本日文书开始

1. **打开书，按习惯读。** 导入 EPUB，横排、竖排都能读，按章节细致记录阅读进度。除原书自带注音外，可以自动补齐振假名、按需查看。
2. **遇到生词，就地查。** 开启即时查词后，点击或按住 Shift 悬停即可查看读音、词性和活用信息；导入喜欢的 Yomitan 第 3 版离线词典后，还可查看释义。词卡里的生词，也能接着往下查。
3. **整句读不懂时，带着前后文看。** 划选原文后点「翻译」，即可获取结合前后文的译文，并在原文留下标记。想听原句，也可以调用设备上的日语语音朗读。
4. **保存想再读的片段。** 保存时自动带入前后文和已有译文，核对后连同书中出处一起留下。打开片段还能继续向 AI 追问。
5. **给片段留一份讲解。** 手写或粘贴 Markdown 讲解，也可以与 AI 对话或直接生成。点开书里的标记或「本章记录」，就能在原文旁查看。
6. **从全书词汇表回看原文。** 按词频或词性浏览全书词汇，也可以用词形、读音筛选查找，点击即可查看它在书中各处的原句。

**无需配置模型，也能开始使用。** 阅读、查词、保存片段和手写讲解均可直接使用。如果习惯用外部 AI，点「复制讲解提示词」就能带走摘录原文、前后文和学习偏好，拿到回答后再粘贴回来保存。

应用内翻译、对话和生成讲解需要接入自己的 OpenAI 兼容模型服务。调用时，原文和本次所需的前后文会发往该服务，费用由服务商决定。操作与配置步骤见[使用指南](docs/USAGE.md)及其中的[模型与服务](docs/USAGE.md#模型设置)。

## 用「来源」整理书与片段

「来源」是整理素材与学习片段的基本单位，可以是一套轻小说系列，也可以是你自定的专题。例如，把同一部作品的几卷放在同一个来源下，读到第三卷时，仍能从「来源目录」轻松找回第一卷留下的片段，每个片段都保留着各自的书名、章节和原文位置。

手头只有一段日文时，也可以不导入书籍，直接在来源下手动添加片段，开始对话或写讲解。

## 快速开始

Folio-J 在本机运行，通过浏览器使用，支持导入普通可重排 EPUB。从[发行页](https://github.com/5945ggh/folio-j/releases)下载源码包，按包内 README 启动；也可以克隆仓库，按下方步骤安装依赖并启动。源码运行已在 macOS 上验证，Windows 11 x64 提供实验性支持，Linux 尚未完成验证。

首次试用可下载发行页中的示例 EPUB，启动后在「素材库」中点击「导入书籍」，选择样书并新建来源即可。已有学习数据的用户，更新前请先阅读[升级与备份](docs/UPGRADING.md)。

启动后会自动打开系统浏览器（默认地址为 [http://127.0.0.1:8010](http://127.0.0.1:8010)）。首次启动时，按页面提示选择数据目录（Windows 默认为 `%LOCALAPPDATA%\Folio-J\Data`，macOS 和 Linux 默认为 `~/Folio-J-Data`）即可进入应用。在终端按 `Ctrl-C` 可停止服务。

### 从源码运行

**环境要求**：**Python 3.11**、**Node.js 24**、`uv` 和 `pnpm 10`，推荐同时安装 `just` 以简化命令。

<details>
<summary>Windows 使用说明</summary>

使用 Windows PowerShell 5.1 或 PowerShell 7，以及 Chrome / Edge 浏览器；推荐 `just 1.58` 或更新版本。下方命令可直接在 PowerShell 中执行，无需安装 Bash。主目录 `~` 对应当前用户目录（如 `C:/Users/你的用户名`）。已知限制与验证范围见 [Windows 实机测试清单](docs/handovers/WINDOWS_ACCEPTANCE.md)。

</details>

克隆仓库后，在仓库根目录依次运行：

```bash
# 1. 安装前后端依赖
just setup

# 2. 构建并启动应用
just start
```

<details>
<summary>未安装 just 时的等价命令</summary>

在仓库根目录依次执行：

```bash
# 1. 安装依赖
uv sync --project backend --locked
pnpm --dir frontend install --frozen-lockfile

# 2. 构建前端并启动服务
pnpm --dir frontend build
uv run --project backend python scripts/run.py start
```

</details>

日常可在「设置 → 数据目录」查看当前数据目录与数据库文件路径；修改端口等高级选项见[应用配置](docs/USAGE.md#应用配置)。

## 项目方向

Folio-J 从 EPUB 阅读起步。同一个「来源」也可以导入视频字幕并绑定本机视频，在素材库中管理。后续希望让积累下来的片段和讲解更好地用于知识点整理与复习，并扩展到漫画、有声书等原版素材。当前可用功能与已知限制见[实施基线](docs/handovers/MVP_IMPLEMENTATION_BASELINE.md)，长期设想见[产品方向](docs/PRODUCT_DIRECTION.md)。

## 文档与反馈

* [使用指南](docs/USAGE.md) · 阅读器操作、词典导入、Anki 制卡、模型与服务设置及讲解管理
* [升级与备份](docs/UPGRADING.md) · 数据备份、版本升级与跨设备迁移
* [开发指南](docs/DEVELOPMENT.md) · 开发环境、热重载与检查命令
* [文档导航](docs/README.md) · 产品规范、系统架构与阶段记录

Folio-J 还在早期开发中。欢迎在 Issues 里聊聊你某次具体的阅读经历：你当时想弄懂什么，在哪一步停了下来，希望怎样继续往下读……
如果遇到故障，欢迎向作者反馈。也欢迎提交 PR，一起修复问题、优化使用体验～

## 许可证

Folio-J 采用 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）**。你可以依照协议使用、修改和再分发，包括商业使用；分发程序或提供修改版网络服务时，应履行相应的源码提供义务。软件不提供担保。

完整条款见 [LICENSE](LICENSE)，授权范围、第三方材料与源码获取说明见 [COPYING.md](COPYING.md)。
