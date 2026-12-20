---
name: asset-correlation
description: 资产关联：域名↔IP↔C 段↔证书↔服务的图谱化 何时使用：信息收集阶段性收口，需要形成资产关系视图时
metadata:
  role: recon
---

> **落库工具**：所有 `redteam_*` 操作经 MCP server 的 `redteam_call` 工具调用，例：
> `redteam_call({ name: "redteam_asset_add", args: { ... } })`。操作名与参数用 `redteam_schema` 查（不带 name 列出全部，带 name 返回 inputSchema）。
> 开工先调 `redteam_call({ name: "redteam_engagement_open", args: { target: "..." } })` 开一个靶标，之后每个操作都在 `args.engagement` 传靶标名或 id。

## 关联规则
- 域名解析 → `resolves` 边（domain → asset）
- C 段归属 → `contains` 边（segment → asset）
- 端口开放 → `exposes` 边（asset → port）
- 证书 SAN 共享 → `shares_cert` 边

## 落库要求
通过 redteam_asset_link 写入 edge 表；重复关系幂等。
