---
name: passive-recon
description: 被动信息收集：不接触目标主机，仅使用公开数据源 何时使用：需要在不暴露自身的情况下收集目标资产情报时
metadata:
  role: recon
---

> **落库工具**：所有 `redteam_*` 操作经 MCP server 的 `redteam_call` 工具调用，例：
> `redteam_call({ name: "redteam_asset_add", args: { ... } })`。操作名与参数用 `redteam_schema` 查（不带 name 列出全部，带 name 返回 inputSchema）。
> 开工先调 `redteam_call({ name: "redteam_engagement_open", args: { target: "..." } })` 开一个靶标，之后每个操作都在 `args.engagement` 传靶标名或 id。

## 数据源
- 证书透明日志（crt.sh）：`curl -s "https://crt.sh/?q=%25.<domain>&output=json" | jq -r '.[].name_value' | sort -u`
- DNS 记录：`dig +short <domain> A/AAAA/MX/TXT/NS`
- whois：注册人、网段、ASN
- 搜索引擎与代码托管平台：泄露的子域、密钥、内部地址
- 公开端口测绘数据（Shodan/Censys/FOFA 等，需授权 API）

## 落库要求
每条发现调用 redteam_asset_upsert，provenance 固定为 `passive`，tool 记录具体数据源。


