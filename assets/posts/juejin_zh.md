# 给 AI 写代码加一道独立验证关：Mythos Reasoning MCP 开源 0.6

> **一句话：** 现代推理模型自己给自己打分，这件事本身就不该被盲信。**Mythos Reasoning MCP** 是一个独立、确定性的 MCP 服务端，对模型输出做证据校验、矛盾检测、校准、语义熵、出处绑定、可选 Tier 1 语义判官等 19 项检查，最后给出唯一门禁决策：`ready | revise | gather_evidence | formalize | block`。**默认路径零 LLM、零网络。**
>
> **仓库：** `https://github.com/<your-org>/mythos-mcp`

![封面](./assets/promo/wechat_cover.jpg)

---

## 一、问题：自评的答案直接发车

当下主流 agentic 闭环是：

```text
模型 -> 答案 -> 直接交付
            \__ 自评，往往偏乐观
```

推理模型现在很擅长**看起来很自信**。这就是陷阱：模型对自己答案的判断和答案是否真的对，相关性是有限的，尤其当模型被针对某个 grader 训练过的时候。生产环境里典型的失败模式是无声的——一句没有证据的断言用很自信的口气说出来，或者前后两句互相矛盾的话同时存在，悄无声息地被发出去。

我们想要的，是一个**不依赖产出答案那个模型**的检查：

```text
模型 -> 答案 -> 独立验证器 -> ready / revise / gather / block
```

Mythos MCP 就是这道独立验证器，封装成一个 MCP 服务端。

## 二、它到底做了什么

19 个工具、1 个服务、1 条主流程：

```text
plan -> 循环深度（收敛为止）-> 校验 + 校准
     -> 矛盾检测 -> 评论 + 探针 -> 门禁 -> 通过的最终答案
```

值得展开的几点：

- **循环深度（recurrent depth）**：不是简单的固定循环 + 每轮加一点假置信度，而是把推理状态收敛到不动点：`belief_t = belief_{t-1} + lr * (target(state) - belief_{t-1})`，停止条件是收敛 / 震荡 / 停滞，每一条停止原因都是可审计的。
- **原子事实分解**：句子先拆成原子断言再验证，避免一句真话里夹一句假话被整体放过（`factual_precision`）。
- **矛盾检测**：覆盖否定、情态（`always` vs `sometimes`）、数字/版本、断言-证据不一致，结果同时影响深度收敛目标与门禁。
- **校准**：把每个断言的**自述置信度**与**证据推得置信度**比对，给出 Brier 分与 ECE。
- **语义熵**：`mythos_consistency` 对候选答案按语义聚类、报告归一化熵，是比字面重合更强的"瞎编"信号。
- **链式验证（CoVe）**：`mythos_verify_chain` 在写最终答案前先生成独立验证问题。
- **出处绑定**：`mythos_check_provenance` 找出没有可验证指针（`file_line` / `test_id` / `url` / `quote`）的事实性断言。
- **路由**：`mythos_route` 决定哪些断言留在 Tier 0、哪些值得开 Tier 1 判官、哪些得先补证据——并预估判官花费上限。
- **可选 Tier 1 判官**：`mythos_judge` 用全新上下文跑语义判官，可多次采样 + 语义熵稳定性。**默认禁用**，需要显式给 `ANTHROPIC_API_KEY` 或用 `MYTHOS_JUDGE_PROVIDER=mock`。
- **进度真实性审计**：`mythos_audit_progress` 把模型"我做了什么"的话与真实工具调用日志对账，标出"漂浮"的进度断言。

Tier 0 的所有输出都是确定性、可审计、纯本地、无网络。

## 三、为什么这是"验证层"而不是"又一个模型"

四条原则写在前面：

1. **检测特征，不检测语义**。Mythos 检测的是和幻觉相关的**表面特征**——绝对化措辞、裸数值、无来源断言、互相冲突的断言——而不是语义真假。这是刻意选择，因为表面特征便宜、不被 prompt 技巧欺骗。
2. **默认路径零网络**。Tier 0 永远不对外发请求。可选的 Tier 1 判官是显式的单独工具，不是默认行为。这是契约，不是启发式。
3. **不索取私有思维链**。整个 MCP 从不要求宿主模型暴露、复述、转写或抽取其私有推理。`npm run compliance` 会自动扫描工具描述与 prompt 模板，确保这条不被破坏。
4. **可量化**。`npm run eval:gate` 跑带标注的数据集，输出 precision / recall / F1 / claim-level recall 到 `reports/gate_eval.*`。门禁好坏是个数，不是感觉。

## 四、60 秒上手

```bash
git clone https://github.com/<your-org>/mythos-mcp.git
cd mythos-mcp
npm install
npm run build
npm test
```

接入 Codex / Claude Code / 任意 MCP 客户端：

```toml
[mcp_servers.mythos_reasoning]
command = "node"
args = ["<本机绝对路径>/mythos-mcp/dist/index.js"]
cwd    = "<本机绝对路径>/mythos-mcp"
enabled = true
startup_timeout_sec = 20
tool_timeout_sec    = 120
```

然后用 `mythos_optimize` 把任务 + 草稿 + 压缩后的断言/证据塞进去，按返回的决策处理即可。

## 五、什么时候用哪档

| 模式 | 适用场景 |
|---|---|
| `off` | 闲聊、创作、无事实 stake |
| `lite` | 短答案、1–3 个断言 |
| `standard` | 代码、调试、文档、时效信息、架构决策 |
| `deep` | 安全、凭证、支付、不可逆操作、法律/医疗/财务风险 |
| `max` | 最高能力档的敏感任务，且门禁能证明值得这个开销 |

## 六、它**不**做的事

- 不替你查资料、不替你跑测试——证据摘要由你给。
- 不评判"真假"——它把证据缺口、矛盾、过自信摆到台面上。
- 不替代你的人工审阅，但能让需要审阅什么变得明确。

## 七、参考文献

确定性启发式的灵感来自（不是实现）这些工作：

- Geiping et al., *Scaling up Test-Time Compute with Latent Reasoning: A Recurrent Depth Approach* (arXiv:2502.05171, 2025).
- Dhuliawala et al., *Chain-of-Verification Reduces Hallucination in Large Language Models* (arXiv:2309.11495, 2023).
- Farquhar, Kossen, Kuhn & Gal, *Detecting hallucinations in large language models using semantic entropy*, Nature 630 (2024).
- Min et al., *FActScore: Fine-grained Atomic Evaluation of Factual Precision in Long Form Text Generation* (EMNLP 2023).
- Wang et al., *Self-Consistency Improves Chain-of-Thought Reasoning in Language Models* (arXiv:2203.11171, 2022).

---

**License**：MIT。欢迎 PR，详见 `CONTRIBUTING.md`。
**最有价值的反馈**：如果你遇到 Tier 0 给了 `ready`、结果答案实际错的案例，请把 payload 开 issue 给我——这是调门禁阈值最有用的信号。
