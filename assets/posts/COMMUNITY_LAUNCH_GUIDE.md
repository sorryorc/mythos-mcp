# 社区点火发布指南 · Community Launch Guide

> 目标：本周内完成全渠道发布，驱动首批 GitHub star + Discussion 互动。

---

## 0. 资产清单

| 资产 | 路径 | 状态 |
|------|------|------|
| Dev.to 英文长文 | `assets/posts/devto_en.md` | 就绪 |
| 掘金中文长文 | `assets/posts/juejin_zh.md` | 就绪 |
| Before/After 封面图 | `assets/promo/twitter_card_before_after.jpg` | 就绪 |
| 微信封面图 | `assets/promo/wechat_cover.jpg` | 就绪 |
| 小红书卡片 | `assets/promo/xiaohongshu_card.jpg` | 就绪 |
| GitHub Discussion 模板 | `.github/DISCUSSION_TEMPLATE/` | 已推送 |
| Welcome Discussion | https://github.com/sorryorc/mythos-mcp/discussions/1 | 已发布 |

---

## 1. Dev.to 发布（英文，面向国际开发者）

### 步骤

1. 登录 https://dev.to
2. 点击右上角 **Create Post**
3. 将 `assets/posts/devto_en.md` 的全部内容粘贴到编辑器
4. **上传封面图**：点击封面图区域，上传 `assets/promo/twitter_card_before_after.jpg`
   - 注意：frontmatter 中的 `cover_image: ./assets/promo/...` 是本地路径，Dev.to 不支持，必须手动上传
5. 确认 tags 为 `mcp, ai, opensource, codex`
6. 设置 `published: true`（或先点 **Preview** 确认渲染无误，再发布）
7. 发布后复制文章 URL，用于后续交叉引用

### 可选：通过 API 自动发布

```powershell
# 需要先设置 DEV_API_KEY 环境变量
# 获取方式：dev.to -> Settings -> Extensions -> DEV Community API Keys
$body = Get-Content 'assets/posts/devto_en.md' -Raw
$article = @{ article = @{ body_markdown = $body } } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Uri "https://dev.to/api/articles" -Method Post `
    -Headers @{ "api-key" = $env:DEV_API_KEY; "Content-Type" = "application/json" } `
    -Body $article
```

---

## 2. 掘金发布（中文，面向国内开发者）

### 步骤

1. 登录 https://juejin.cn
2. 点击右上角 **写文章**（创作者中心）
3. 将 `assets/posts/juejin_zh.md` 的内容粘贴到编辑器
    - Markdown 模式粘贴，掘金支持标准 Markdown
4. **上传封面图**：在编辑器顶部点击封面区域，上传 `assets/promo/wechat_cover.jpg`
5. 填写摘要（取文章第一段即可）
6. 选择标签：`人工智能`、`开源`、`前端工程`（或 `后端`）
7. 选择专栏：如有 "AI 工程" 相关专栏可加入
8. 先 **保存草稿**，预览确认无误后点 **发布**

### 注意

- 掘金不支持 frontmatter，粘贴时去掉文件开头到第一个 `---` 之间的 YAML 块
- 文中 `![封面](./assets/promo/wechat_cover.jpg)` 改为手动上传后的 URL

---

## 3. GitHub Discussion 运营

### 已完成

- Discussions 已启用
- 3 个模板已推送：`feedback.yml`、`false-positive.yml`、`feature-request.yml`
- Welcome 公告已发布：https://github.com/sorryorc/mythos-mcp/discussions/1

### 后续运营动作

1. **置顶 Welcome Discussion**：在 Discussions 页面右键置顶
2. **回复每一条 Discussion**：24 小时内响应，建立信任
3. **在 Ideas 分类开一个 Roadmap 帖**：
   - 标题：`Roadmap: what's next for Mythos MCP`
   - 内容列出：Hosted Judge 原型、Tier 1 provider 扩展、更多 MCP 客户端适配
4. **在 Show and tell 分类开一个"集成案例"帖**：
   - 标题：`How are you using Mythos MCP? Share your setup`
   - 邀请用户分享 Codex / Claude Code / Cursor 配置

---

## 4. Discord 服务器搭建

### 步骤

1. 创建 Discord 服务器：https://discord.com -> + -> Create My Own
2. 服务器名称：`Mythos MCP`
3. 创建频道结构：

```
TEXT CHANNELS
├── welcome        (规则、邀请链接、角色说明)
├── announcements  (版本发布、重大更新)
├── general        (日常交流)
├── show-and-tell  (集成案例、使用截图)
├── help           (安装/配置问题)
└── dev            (贡献者讨论、roadmap)

VOICE CHANNELS
└── General        (语音交流)
```

4. 开启社区功能：Server Settings -> Enable Community
5. 生成永久邀请链接：频道 -> Invite People -> Edit invite link -> Set expiry to Never

### 邀请文案

```
🔮 Mythos MCP — 给 AI 写代码加一道独立验证关

刚开源了一个 MCP 服务端：Mythos Reasoning MCP。
它不依赖 LLM，不联网，纯本地确定性检查模型输出：
- 原子事实分解 + 验证
- 矛盾检测（否定/情态/数值/版本）
- 校准（Brier + ECE）
- 语义熵
- 出处绑定
- 可选 Tier 1 远程语义判官

19 个工具，1 个服务，零网络默认路径。
最后给出门禁决策：ready / revise / gather / block。

GitHub: https://github.com/sorryorc/mythos-mcp
Discussion: https://github.com/sorryorc/mythos-mcp/discussions/1
Discord: [你的邀请链接]
```

---

## 5. 社交媒体短帖

### Twitter / X（英文）

```
🚀 Just open-sourced Mythos Reasoning MCP — a deterministic verification gate for Codex / Claude Code.

19 tools. Zero LLM. Zero network by default.

It checks the model's output against evidence, contradictions, calibration & provenance — because a model's self-assessment is exactly what shouldn't be trusted blindly.

github.com/sorryorc/mythos-mcp
```

### 小红书（中文）

```
标题：给 AI 写代码加一道独立验证关 | 开源 MCP 工具

正文：
AI 写代码很自信，但自信不等于对。

刚开源了一个 MCP 服务端 Mythos Reasoning MCP：
✅ 19 个验证工具
✅ 零 LLM、零网络（默认路径）
✅ 原子事实分解 + 矛盾检测 + 校准 + 语义熵
✅ 最后给出明确门禁：ready / revise / gather / block

不替代你审阅，但让需要审阅什么变得明确。

GitHub 搜 sorryorc/mythos-mcp
MIT 协议，欢迎 star + 反馈

#AI编程 #开源 #MCP #ClaudeCode #Codex #代码质量
```

### 微信朋友圈

```
开源了一个 MCP 服务端：Mythos Reasoning MCP。

它做的事很简单：在 AI 给出答案之后、交付之前，加一道独立的确定性验证关。

19 个工具，零 LLM、零网络，检查证据缺口、前后矛盾、过度自信。
不替你判断真假，但把问题摆到台面上。

github.com/sorryorc/mythos-mcp
MIT，欢迎反馈。
```

---

## 6. 发布时间线

| 顺序 | 渠道 | 预计耗时 | 负责人 |
|------|------|----------|--------|
| 1 | GitHub Discussion 模板 + Welcome | 10 min | 已完成 |
| 2 | Dev.to 英文长文 | 15 min | 需用户操作 |
| 3 | 掘金中文长文 | 15 min | 需用户操作 |
| 4 | Twitter / X 短帖 | 5 min | 需用户操作 |
| 5 | 小红书短帖 | 10 min | 需用户操作 |
| 6 | 微信朋友圈 | 5 min | 需用户操作 |
| 7 | Discord 服务器搭建 | 20 min | 需用户操作 |
| 8 | 回复 Discussion + 社交互动 | 持续 | 需用户操作 |

---

## 7. 效果指标（1 周后检查）

- GitHub stars 数量
- Discussion 帖子数 + 回复数
- Dev.to 文章 views + reactions
- 掘金文章阅读量 + 点赞
- Discord 加入人数

> 重点指标：**有人提交 False Positive 报告** = 门禁调优最有价值信号。
