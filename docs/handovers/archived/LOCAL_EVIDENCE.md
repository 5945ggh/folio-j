# 本机证据入口

2026-10-24，从 `temp/` 迁移了 67 份验收证据至 Git 忽略的 `data/acceptance-evidence/`。原路径、迁移路径、字节数与 SHA-256 可见本机 `data/acceptance-evidence/manifest.json`。目录包含原书截图、日志和样本，保留私有权限。后续证据按批次放在同一目录。

`just check-docs` 检查公共本地路径。持有本机资产时可用 `just check-private-evidence` 另核私有路径。历史原记录可从 Git 提交 `c586da95` 查看，对应 `temp/` 路径仅记录当时环境。[开发指南](../../DEVELOPMENT.md#文档与检查基准)

可选的只读回归样书仍在 `temp/安達としまむら8.epub`，另一本为 `data/acceptance-evidence/samples/安達としまむら.epub`。样书与其他本机资产均按原安排保留。
