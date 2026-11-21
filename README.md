# Antigravity 会话标题默认中文（agy-zh-title）

一个面向 Google Antigravity 客户端的自动化插件：后台监听本地会话摘要数据库，自动将新生成的纯英文顶层会话标题翻译为自然简洁的简体中文，并在侧栏提供开关与一键恢复功能。

## 功能特性

- **自动识别转换**：通过 `node:sqlite` 只读监听 `conversation_summaries.db`，发现新的纯英文顶层会话标题后，自动翻译并调用 Antigravity 原生 `UpdateConversationAnnotations` RPC（`mergeAnnotations: true`）持久更新标题。
- **尊重手动修改**：每条会话仅自动转换一次并记录历史；若您在面板点击「恢复英文」或手动重命名，插件不会重复覆盖。
- **侧栏控制面板**：在右侧辅助面板 `+` 菜单打开 **中文标题**，可随时暂停/开启自动转换、手动触发全库扫描、或一键将任意历史标题恢复为原英文 / 重新转为中文。
- **零外部依赖**：仅依赖 Node.js 内置模块与客户端自带 `sidecar_sdk`。

## 目录结构

```text
antigravity-zh-title/
├── .gitignore
├── plugin.json
├── README.md
├── assets/
│   └── logo.svg
└── sidecars/
    └── zh_title/
        ├── sidecar.json
        └── main.mjs
```

## 安装方式

将本仓库克隆到 Antigravity 全局插件目录 `~/.gemini/config/plugins/agy-zh-title`：

```bash
git clone https://github.com/pika-66/antigravity-zh-title.git ~/.gemini/config/plugins/agy-zh-title
```

Windows PowerShell：

```powershell
git clone https://github.com/pika-66/antigravity-zh-title.git "$env:USERPROFILE\.gemini\config\plugins\agy-zh-title"
```

安装后重启 Antigravity 客户端（或在 **自定义 → 已安装插件** 中重新启用一次）即可生效。
