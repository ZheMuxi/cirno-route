# Pi 榜单评分与选模

本文介绍 `/baka learn off` 恢复的原榜单模式。当前默认的[本地在线学习](online-learning.md)不自动查榜或联网补查。`/baka learn hybrid` 只参考已有快照。各模式均可手动管理榜单。

Pi 使用本地 Gemma 4 E4B 判断任务所需的能力和硬性要求，随后用本地快照计算十分制能力分。首次升级在仓库根目录运行 `uv sync --frozen`，在 Pi 执行 `/reload`。Parquet 读取依赖只在同步进程中加载。

| Pi 命令 | 作用 |
| --- | --- |
| `/baka models` | 查看各榜版本、原始记录数、上次检查时间、失败原因、本地价格覆盖和本会话最近一次评分的匹配统计 |
| `/baka models capabilities` | 查看每个型号的能力状态和证据来源，不发起模型请求 |
| `/baka models refresh` | 立即检查 Arena Text、Arena WebDev 和 Epoch AI |
| `/baka models import livebench 文件路径` | 导入 LiveBench 2.0 官方快照。其他两个来源名为 `superclue`、`decathlon` |
| `/baka models prices` | 单独刷新官方 API 参考价格 |
| `/classify 任务` | 查看各候选的分项、原始成绩、来源和价格推荐 |
| `/bakarouter` | 对下一条及后续普通输入实际选模 |
| `/superbakarouter` | 用同一评分接口为统筹和各个工作包选模 |

## 数据来自哪里

- **Arena** 使用 Hugging Face 官方数据集里的 `text/latest` 和 `webdev/latest`。每次同步先锁定同一个仓库提交，再读取完整的 Parquet 分片。记录保留原始标签、子榜、发布日期、票数与 rating。WebDev 区分总体、React、HTML 和从图像实现网页。[Arena 官方数据集](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset)
- **Epoch AI** 读取官方 ZIP 中的七项原始 `mean_score`，包括 MATH Level 5、OTIS Mock AIME、FrontierMath Tiers 1–3 v2、GPQA Diamond、SWE-bench Verified、MirrorCode 和 SimpleQA Verified。记录保留具体模型版本、推理档位、运行 ID、时间和可用的日志链接。数据版本取 ZIP 内容的 SHA-256 前缀。[Epoch AI 官方数据包](https://epoch.ai/data/benchmark_data.zip)
- **LiveBench 2.0、SuperCLUE、AI 十项全能** 在首次成功导入后参与选模。官方总榜和任务分项都可导入。来源链接和原始评测归属随成绩一起保存。同步、导入和补查均排除 Artificial Analysis 及其转载。[LiveBench](https://livebench.ai/) · [SuperCLUE](https://www.superclueai.com/) · [AI 十项全能](https://octathlon.wendystars.com/decathlon/categories/)

启动时在后台检查距今满 24 小时的自动来源。有有效快照时，分类直接读取本地数据。首次完全没有快照时，当前分类会等待已经启动的首次同步。各来源独立校验并在 SQLite 事务中替换，保留最近两份有效数据。一次下载或导入失败，会记录失败原因并继续使用可读的上一份。数据保存在仓库的 `.runtime/leaderboards/`。

## 硬性能力如何判断

每个模型分别记录工具调用 `tools`、联网 `web`、视觉输入 `vision`、结构化输出 `structured_output` 和长上下文 `long_context`。每项只有三个状态。

| 状态 | 任务要求这项能力时的处理 |
| --- | --- |
| 支持 `supported` | 继续检查当前接口、工具和权限是否允许执行 |
| 不支持 `unsupported` | 淘汰该候选，不再尝试用补查、高分或低价覆盖 |
| 未知 `unknown` | 对所需缺项定向补查，仍无可靠依据就不放行。与任务无关的未知项不影响选择 |

同一项按 **当前接口实测 → API 服务商官方文档 → 模型厂商官方文档 → DeepSeek Search** 依次取证。接口记录绑定服务商、完整型号、API 协议和服务地址。相同优先级的文档有冲突时，明确的不支持优先。内置[文档快照](../config/model-capabilities.json)包含核对日期和来源链接，随扩展更新。榜单刷新不会改写这份快照。

Pi 在调用中记录真实工具调用和明确指出功能不受支持的 400 或 422 接口错误。自动记录只在当前进程生效，不保存请求、回答或密钥。限流、超时、参数错误和模型自述都不能证明某项能力。已单独验证的结果可写入 `config/pi-classifier.json` 的 `leaderboards.models`，再执行 `/reload`。以下仅演示一条配置，填写时使用已实测的具体接口和结果。

```json
{
  "demo/model-a": {
    "api_verified": {
      "api": "openai-completions",
      "base_url": "https://api.example.org/v1",
      "hard": { "tools": "supported", "vision": "unsupported", "web": "unknown" }
    }
  }
}
```

`/baka models capabilities` 展示模型资料和最近补查结果。`/classify 任务` 还会展示本轮必需项和执行限制。例如模型资料写明支持联网，Pi 仍要有已启用的联网工具和可用的工具调用能力。若接口已配置原生联网，可在同一型号的配置顶层写入匹配的 `api`、`base_url` 和 `native_web: true`，仍需联网能力证据。Super 工作角色不能使用其未获授权的工具或输入。任务指定上下文长度时，还要核对当前接口的具体窗口上限。

补查逐项校验型号、原文与出处。例如“支持工具调用，但不支持联网”只否定联网，“尚未确认支持图片输入”保留未知。单项超时、格式错误或缺少依据时保留其他有效分项，继续评估其余候选。普通路由、习惯和偏好命中、Super 统筹与派发都受硬性条件约束。

## 如何匹配榜单

评分规则 `task-percentiles-v2` 沿用已有分项的参照版本和补查缓存。已运行的 Pi 执行 `/reload` 即可加载新规则，无需重新下载已有快照。

1. 先按 API 型号或有证据的别名确定版本。允许名称的大小写、空格和分隔符差异，包括 Claude Haiku、Sonnet、Opus 的单数字主次版本写法，如 `5-5` 与 `5.5`。日期、产品后缀、预览版、量化和特殊运行标记保留。榜单共用时，各接口的硬性能力、健康状态和价格依然独立。
2. 普通模式和 Super 统筹使用 Pi 会话档位。切换模型时考虑目标模型的设置、支持的档位和 API 映射。工作模型未指定推理档时标为默认。默认、未知、关闭推理、不可调分别记录。这里描述 Pi 发给适配器的设置，服务商最终使用的推理预算仍可能不同。
3. 优先使用同型号、同档位、同评测口径的本地实测或经核实的补查成绩。缺少精确成绩时，保留原有补查流程。每个型号有直接成绩时只用这些成绩计算，条件参考不会填高实测覆盖率。
4. 没有直接成绩时，先找同一任务分项的其他推理档位。按照已知档位顺序选最近档，距离相同取较低档。请求使用默认值时优先保留榜单未注明档位的成绩，否则在已测档位中取中间档，偶数个取中间偏低档。均标注为**条件参考**，不根据最高分挑选档位。未披露档位不等于关闭推理。
5. 精确任务分项不可用时，只允许预先列出的相关任务回退。例如 React 或 HTML 可参考同档位 WebDev 总榜，创意写作可参考同档位 Text 总榜。图片转网页不能用普通网页成绩替代。不同评测环境冲突且不能区分时保留未知。

`/classify` 可查看请求档位、实际参照的榜单标签和缺项原因。`/baka models` 的有分比例按「直接实测（含部分实测）＋条件参考」除以通过硬性筛选的候选数计算。统计仅保留本会话最近一次评分的汇总，不保存输入原文。资料推定和未知分开计数。有分比例反映证据覆盖范围，无法用它衡量任务完成率。

## 十分制怎样计算

1. Gemma 给出主能力、可选次能力和硬性要求。程序先筛除不符合文件保护、Pi 可用范围或硬性要求的候选，再比较任务得分。
2. 程序为任务选取分项。例如 React 组件选 WebDev React，常规计算选 Epoch MATH Level 5，复杂数学可参考 FrontierMath 或 OTIS。通用写作与指令遵循分别使用对应的 Arena Text 子榜。具体发行版、量化版、推理档位和特殊运行环境分别匹配。
3. 每个分项使用固定的参考模型及档位。把同口径的参照原始成绩排序，最低和最高分别映射到 0 和 10，中间参考点等距，同值取平均名次，候选在相邻点间线性插值。例如参照成绩为 1000、1100、1200、1300 时，1150 对应 **5.0/10**。超出两端的分数截在 0 或 10。Arena 图片转网页默认口径缺少 GLM-5.1 时，可使用[固定六模型备用组](../src/cirno_route/benchmark_panels.py) `image-panel-v1`，与主组共用三个参照。主组完整时优先使用主组。不同组的相对分数不宜直接用于跨版本趋势比较。无完整参照或参照成绩全部相同时保留未知。
4. 同一评测只贡献一次。重复的 Epoch 运行取最近一次，有冲突且没有记录可区分的 Arena 标签保留未知。同维度的独立分项等权。单能力占 100%，双能力按 70% 和 30% 加权，最后保留一位小数。
5. 部分分项未知时，展示已测部分的平均分、缺失分项和加权覆盖率。例如数学证明选中两个分项、只有一项有成绩，数学覆盖率为 50%，只补查另一项。任务分在有数据的权重上归一化。满足硬性条件后，普通与 Super 路由将同一任务的直接实测与跨档位参考一起比较，先选覆盖最完整的一组，再比较分数和价格。只有相关任务参考的候选排在下一层，最后才使用资料推定。仅有厂商功能说明时能力分保持未知。

**同等条件下的轮换**　同任务的覆盖率、分数和比较价格相同时，直接实测优先。Super 工作模型在其余条件相同时优先分配给负载更低的模型。仍然打平时，每个会话随机确定初始顺序，以后优先选择最久没有在平局中被选到的候选。普通路由、Super 统筹与工作模型分别轮换。轮换状态只保存在本次会话内，`/classify` 可以预览下一次推荐，不推进轮换。已有的手动选择和习惯、个人偏好命中仍按各自规则执行。

三档价格偏好在可比候选中生效。「希望便宜」在距最高分 2.0 分以内选已知低价。「均衡」只在差距不超过 0.5 分且能节省超过三分之二时让价差改变选择。「接受昂贵」优先任务能力，同分时选已知价格较高的模型。缺价只影响价格比较。习惯推荐在切换前也会复核本轮榜单、能力和价格；相同输入在同一进程可复用 Gemma 的任务标签。

## 何时会用 DeepSeek Search

| 查榜情况 | 处理 |
| --- | --- |
| 硬性要求均已证实，所需能力均有可比成绩，相关榜读取正常 | 直接本地计算 |
| 任务所需硬性能力缺少依据 | 只查未知项，不能用笼统的“长上下文”证明具体窗口长度 |
| 型号已出现，但当前所需分项、档位或参照不齐 | 只查这次需要的缺项 |
| 所有启用的榜都读成功且无此具体型号 | 按具体型号查公开评测和厂商资料 |
| 有相关榜读取失败 | 记录失败来源并查询受影响的型号或分项，保留已有实测 |

补查复用项目的 DeepSeek Search 和研究模型配置。外发内容限于公开型号、能力标签和评测口径。程序核验结果出处、原文、型号、数值和可比口径。已存在的同次实测优先。文件正文、用户原文、Pi 会话和价格都不会进入能力查询。同一型号、档位及缺项的并发请求会合并。有效结果、无结果及临时错误分别按能力研究的有效期、未知结果有效期、故障重试间隔缓存。

## 导入官方快照

把官方快照的 CSV 或 JSON 表和一个说明文件放在同一目录。下面以 LiveBench 的总榜和编程两列为例。将日期、环境、单位和列名改为官方表的真实值。导入其他来源时，把来源名、链接和分项替换成相应榜单的值。

```json
{
  "source": "livebench",
  "version": "官方发布批次",
  "source_url": "https://livebench.ai/",
  "table": {
    "file": "table.csv",
    "model_column": "Model",
    "columns": {"overall": "Overall", "coding": "Coding"},
    "environment": "官方快照注明的评测环境",
    "unit": "percent"
  }
}
```

执行 `/baka models import livebench ./说明.json`。相对路径从当前 Pi 工作目录解析。JSON 表支持用 `rows_path` 指向记录数组，例如 `["data","rows"]`。如原表分别记录档位或环境，可指定 `effort_column`、`environment_column`。分数越低越好时设置 `"direction":"lower"`。也可在说明文件直接提供 `rows` 数组，每条包含 `section, model, score, unit, metric, environment` 和可选的 `effort`。

导入分项使用固定参照组。官方表与内置参照不重合时，可在说明文件提供 `reference_groups`，例如 `{"math":{"version":"math-panel-v1","models":["确切型号 A","确切型号 B","确切型号 C"]}}`。参照至少三个，同一组版本的成员固定，换成员必须更换组版本。没有完整参照时仍保留原始成绩。

- LiveBench 2.0 的七个任务类别对应 `agentic, reasoning, coding, browser_use, data_analysis, research, design`，总榜用 `overall`。[LiveBench 官方榜单](https://livebench.ai/)
- SuperCLUE 支持中文综合、数学、科学推理、代码生成、任务规划、精确指令遵循和幻觉控制等栏目。对应键包括 `overall, math, science_reasoning, coding, task_planning, instruction_following, hallucination_control`。[SuperCLUE 官方说明](https://www.cluebenchmarks.com/superclue_2025)
- AI 十项全能的数学推理、性能优化、算法对抗、空间推理、几何建模、复杂交互应用、游戏开发、物理模拟、视觉渲染与系统架构，对应 `math, optimization, algorithm_contest, spatial, geometry, webdev, game_ai, physics, rendering, systems`。运行环境可以记录参测智能体及其版本。[官方评测仓库](https://github.com/Wendystar0628/AI-All-Round-Bench)

同一类别还可导入具体子任务，格式为 `类别/子任务`，例如 `coding/debugging`。当任务选中更细的成绩时，上一级类别与同源总分会跳过，避免重复计分。

网关别名可在 `config/pi-classifier.json` 的 `leaderboards.models` 中按完整 `provider/model` 配置 `canonical`、说明该映射的官方 `source_url`，以及同时列出网关标识和具体型号的逐字引文 `identity_quote`。可指定评测环境 `environment` 或已有官方依据的 `hard` 布尔能力。映射只对该条目生效。

动态别名可加 `valid_until`（UTC 日期，格式为 `YYYY-MM-DD`，含当天）、`alias_api` 和 `alias_base_url`。有效期已过或指定的协议、地址不再匹配时，改用原始 API 型号查榜，停用该别名附带的评测环境。别名不会授权工具、联网或视觉能力。配置示例中的引文与链接需要换成实际依据。

```json
{
  "demo/chat": {
    "canonical": "demo-chat-1.2",
    "source_url": "https://example.org/models",
    "identity_quote": "The alias chat currently resolves to demo-chat-1.2.",
    "valid_until": "2027-01-31",
    "alias_api": "openai-completions",
    "alias_base_url": "https://api.example.org/v1"
  }
}
```
