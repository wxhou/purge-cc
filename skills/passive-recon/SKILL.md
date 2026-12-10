---
name: passive-recon
description: 被动信息收集：不接触目标主机，仅使用公开数据源 何时使用：需要在不暴露自身的情况下收集目标资产情报时
metadata:
  role: recon
---

> **落库工具**：所有 `redteam_*` 工具由 MCP server 提供，在 Claude Code 中的完整工具名是
> `mcp__plugin_purge-cc_purge-cc-redteam__redteam_*`（例：`mcp__plugin_purge-cc_purge-cc-redteam__redteam_asset_add`）。
> 开工先调 `redteam_engagement_open` 开一个靶标，之后每个工具都用 `engagement` 传靶标名或 id。

## 数据源
- 证书透明日志（crt.sh）：`curl -s "https://crt.sh/?q=%25.<domain>&output=json" | jq -r '.[].name_value' | sort -u`
- DNS 记录：`dig +short <domain> A/AAAA/MX/TXT/NS`
- whois：注册人、网段、ASN
- 搜索引擎与代码托管平台：泄露的子域、密钥、内部地址
- 公开端口测绘数据（Shodan/Censys/FOFA 等，需授权 API）

## 落库要求
每条发现调用 redteam_asset_upsert，provenance 固定为 `passive`，tool 记录具体数据源。


