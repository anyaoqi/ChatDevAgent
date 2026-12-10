# 个人 AI 服务器建设方案 V1.0

这次我们按照已经确定的方案二进行设计，不再以传统的 AI 研发工作台为建设目标，而是先实现**每个团队成员拥有一台个人 AI 服务器，服务器上运行多个具有独立职责的 AI 员工**。

整个系统以敏捷系统作为唯一的正式任务数据源，以泛微 Ecology10 OA 作为客户沟通入口，以个人电脑作为 AI 开发执行环境。

第一阶段不开发独立的研发工作台，不增加独立的 Gateway 服务，优先复用现有系统、开源 Bot 框架以及你已经开发的 `adev-cli` 和相关 Skill。

> 本文根据原会话的十九章方案整理。会话导出仅提供部分交互原型的文字。未能取回的图、对话、时间线和清单依照正文与同会话上下文静态复原，文中标注了复原位置和可确认的示例值。[原会话《AI开发流程》](https://chatgpt.com/c/6b114701-c6c8-83e9-aa2c-6d7696443293)

## 一、整体架构

```mermaid
flowchart TD
    OA["泛微 Ecology10 OA<br/>需求沟通 · Bug 反馈 · 业务确认 · 交付通知"]
    Agile["公司服务器 · 敏捷系统<br/>任务、人员、消息路由、共享知识库、交付记录"]
    subgraph Local["个人 AI 服务器 · 负责人电脑"]
        Product["产品 Agent<br/>沟通客户 · 确认需求"]
        Dev["开发 Agent<br/>执行正式任务 · 开发和复核"]
    end
    Human["人工测试与验收"]
    Yunxiao["云效 MR 与生产发布"]
    OA -->|"机器人事件回调"| Agile
    Agile -->|"机器人消息 API"| OA
    Agile -->|"路由群消息、私聊消息和发布事件"| Product
    Product -->|"通过 HTTP API 创建或更新正式任务"| Agile
    Agile -->|"WebSocket 事件通知"| Dev
    Dev -->|"HTTP API 读取任务 · 定时巡检补漏"| Agile
    Dev -->|"提测"| Human
    Human -->|"测试与验收通过，负责人批准"| Yunxiao
    Yunxiao -->|"发布结果回写"| Agile
```

整个系统分为四个部分：

| 系统 | 定位 | 主要职责 |
|--------|--------|--------|
| 泛微 OA | 沟通中心 | 客户沟通、需求讨论、结果反馈 |
| 敏捷系统 | 中央管理中心 | 任务、人员、消息路由、知识库、交付记录 |
| 个人 AI 服务器 | AI 员工运行中心 | 产品 Agent、开发 Agent、未来测试 Agent |
| 云效 | 代码交付中心 | Git 仓库、CI/CD、MR、生产发布 |

**每个人管理自己的 AI 团队，每个任务有唯一的真实负责人，所有正式任务都通过敏捷系统流转。**

## 二、开源 Bot 框架的选型与改造

### 2.1 底层框架

延续之前的讨论，第一候选仍然是 [OpenMausBot](https://github.com/milind-soni/OpenMausBot)。

我重新查看了它目前的公开技术资料，它已经提供 Windows 本地运行、Headless CLI、Webhook、任务事件输出，以及 Claude Code、Codex、OpenCode 等开发工具的接入能力。[^openmausbot]

相关开发资料：

| 文档 | 地址 |
|--------|--------|
| 项目源码 | [GitHub](https://github.com/milind-soni/OpenMausBot) |
| 无界面运行 | [Headless CLI](https://github.com/milind-soni/OpenMausBot/blob/main/docs/headless-cli.md) |
| 自托管部署 | [Self-hosting](https://github.com/milind-soni/OpenMausBot/blob/main/docs/self-hosting.md) |
| 人工审批 | [Approval levels](https://github.com/milind-soni/OpenMausBot/blob/main/docs/approval-levels.md) |
| 许可证 | [Licensing](https://github.com/milind-soni/OpenMausBot/blob/main/LICENSING.md) |

不过，我建议将它作为候选运行底座，而不是直接将我们的业务逻辑全部写进它的源码。

### 2.2 二次开发方式

```mermaid
flowchart TD
    Business["自研业务层"]
    Adapter["Bot Adapter<br/>统一 Bot 调用接口，底层框架可替换"]
    Bot["OpenMausBot<br/>Bot 身份 · 会话管理 · 消息通信 · 记忆 · AI 工具接入"]
    Business --> Adapter --> Bot
```

我们自主开发的部分应该能够独立运行和测试。如果以后出现更好的 GrokBot 类开源框架，只需要替换 Bot Adapter。

OpenMausBot 目前仍属于需要实际验证的选型，其商业授权范围、Windows 后台稳定性、动态工作目录和多 Bot 协作能力都需要做 PoC 测试。不能仅凭 README 就正式确定生产底座。

## 三、敏捷系统改造方案

敏捷系统未来不是人每天操作的传统研发管理平台，而是整个 AI 研发团队的中央管理系统。

### 3.1 现有模块调整

| 模块 | 调整方式 |
|--------|--------|
| 项目管理 | 保留，增加仓库与客户群关联 |
| 版本管理 | 转为技术版本和生产发布记录 |
| 需求管理 | 合并到统一任务中心 |
| 开发任务管理 | 合并到统一任务中心 |
| 缺陷管理 | 合并到统一任务中心，类型为 Bug |
| 线上故障 | 合并到统一任务中心，记录生产故障属性 |
| 周报 | 根据真实任务及交付记录自动生成 |
| 知识库 | 保留，供人和 AI 共同使用 |
| 需求池 | 新增，保存尚未明确的需求 |
| OA 消息中心 | 新增，接收和转发机器人消息 |
| AI 节点管理 | 新增，管理个人 AI 服务器 |
| 客户群管理 | 新增，绑定客户群、项目、负责人 |
| 人工确认中心 | 新增，管理需要人决策的事项 |

原有数据不需要立即迁移或者删除。第一阶段可以通过统一任务接口兼容现有需求和缺陷模块，避免改造敏捷系统时影响当前团队正常开发。

### 3.2 需求池与任务中心的区别

这是两个不同的业务概念。

| 比较项 | 需求池 | 任务中心 |
|--------|--------|--------|
| 保存内容 | 客户反馈、潜在需求、待确认问题 | 已经明确的开发任务 |
| 信息完整度 | 可能不完整 | 达到可开发标准 |
| 处理者 | 产品 Agent | 开发 Agent |
| 是否自动开发 | 否 | 符合条件即可 |
| 是否允许合并 | 可以合并重复需求 | 通过任务关联管理 |

需求刚产生时就绑定真实负责人，但不代表可以立即开始开发。

- **需求尚不明确**：继续沟通或人工介入。
- **需求已经明确**：生成正式任务，等待开发。

### 3.3 统一任务模型

取消计划性版本开发后，正式任务只分为两种类型：

| 类型 | 说明 |
|--------|--------|
| REQUIREMENT | 新功能、功能优化、业务需求 |
| BUG | 测试缺陷、生产故障、已有功能异常 |

建议任务包含以下字段：

| 字段 | 说明 |
|--------|--------|
| taskId | 任务唯一 ID |
| taskCode | 任务编号 |
| type | 需求 / Bug |
| title | 任务标题 |
| description | 详细描述 |
| projectId | 所属项目 |
| ownerId | 唯一真实负责人 |
| testerId | 测试人员 |
| priority | 优先级 |
| source | OA、人工、敏捷系统或其他渠道 |
| acceptanceCriteria | 验收标准 |
| attachments | 截图、文件 |
| relatedMessages | 关联的 OA 聊天记录 |
| relatedTaskId | 关联任务 |
| status | 任务当前状态 |
| revision | 任务内容修订版本 |
| branches | 各仓库关联的 Git 分支 |
| executionId | 当前 AI 执行实例 |
| releaseId | 最终生产发布记录 |

例如：

```json
{
  "taskId": 1024,
  "taskCode": "REQ-1024",
  "type": "REQUIREMENT",
  "title": "订单列表支持客户名称搜索",
  "projectId": 36,
  "ownerId": 12,
  "source": "OA",
  "priority": "NORMAL",
  "status": "READY",
  "acceptanceCriteria": [
    "订单列表新增客户名称搜索条件",
    "支持模糊搜索",
    "仅修改Web管理端"
  ],
  "revision": 1
}
```

这里不再要求关联计划性版本。生产发布成功后，再记录该任务实际进入的软件版本、Commit、部署记录。

### 3.4 任务状态流转

下图依据第七、十一、十二章复原。文中已定义的状态值为 `READY` 和 `DEVELOPING`，其余标签为流程阶段。

```mermaid
flowchart TD
    Ready["待开发 · READY"]
    Dev["开发中 · DEVELOPING"]
    Review["AI 自测与复核"]
    Delivery["负责人确认开发成果"]
    Testing["提交代码、合并 test、部署并测试"]
    Accept["测试通过 · 业务验收"]
    Release["负责人批准 · 云效 MR 与生产发布"]
    Done["线上验证、回写发布记录 · 已完成"]
    Fix["测试打回 · 原任务分支修复"]
    Human["待人工处理"]
    Hold["暂停"]
    Failure["执行失败"]
    Cancel["已取消"]
    Ready --> Dev --> Review --> Delivery --> Testing
    Testing -->|"通过"| Accept --> Release --> Done
    Testing -->|"不通过"| Fix --> Dev
    Dev -->|"关键业务问题"| Human
    Review -->|"达到复核上限仍有阻塞"| Human
    Dev -.-> Hold
    Dev -.-> Failure
    Ready -.-> Cancel
```

特殊状态：待人工处理、暂停、执行失败、已取消、测试打回。

测试不通过时，任务回到开发修复阶段，而不是重新创建一个完整的开发生命周期。

## 四、泛微 Ecology10 OA 接入方案

### 4.1 机器人创建规则

每个真实负责人创建一个对应的产品机器人，加入自己负责的客户群。

| OA 机器人 | 绑定人员 | 负责群聊 |
|--------|--------|--------|
| 产品助手 A | 负责人 A | 客户群 A、客户群 B |
| 产品助手 B | 负责人 B | 客户群 C |
| 产品助手 C | 负责人 C | 客户群 D |

开发 Agent 不需要加入客户群，也不需要单独创建 OA 群机器人。

产品 Agent 同时可以作为负责人的私聊助手，用于通知开发进度、请求人工确认以及反馈任务状态。

### 4.2 OA 消息统一接收

所有 OA 机器人的回调地址都配置到现有敏捷系统服务器。

不直接配置到开发人员的个人电脑，避免电脑离线、IP 变化、没有公网地址等问题。

以下是建议的接口设计，并不是泛微官方已有接口：

```text
POST /api/integrations/oa/callback/{botId}
```

消息处理过程如下。

```mermaid
flowchart LR
    OA["泛微 OA 机器人"] -->|"事件回调"| API["敏捷系统接收接口"]
    API --> DB["保存并路由消息"]
    DB -->|"节点在线 · 异步转发"| Agent["负责人本地产品 Agent"]
    DB -->|"节点离线 · 保留消息"| Backlog["等待节点重新上线"]
    Backlog -->|"按顺序补发"| Agent
```

服务端应先保存消息，再异步转发给产品 Agent，不应该在 OA 回调接口里等待 AI 完成分析。

个人电脑离线时，消息继续保存在服务器中；重新上线后再按顺序处理。

### 4.3 统一消息格式

泛微原始消息不应该直接传给整个 Bot 运行框架，而是先转换为统一格式。

```typescript
interface MessageEvent {
  eventId: string;
  source: "oa" | "system" | "agent";
  botId: string;
  conversationId: string;
  conversationType: "group" | "private";
  senderId: string;
  senderName: string;
  messageType: string;
  content: string;
  attachments: Attachment[];
  mentioned: boolean;
  replyToMessageId?: string;
  timestamp: number;
}
```

以后接入飞书、钉钉或者其他通信平台，也使用同一个消息模型。

### 4.4 OA 消息发送

产品 Agent 不直接持有 OA 机器人的签名密钥，而是调用敏捷系统封装的消息发送接口。

```text
POST /api/integrations/oa/messages/send
```

敏捷系统负责检查：

- 当前 Agent 是否有权代表该机器人发言。
- 目标群是否属于该负责人。
- 是否存在重复发送或消息循环。
- 是否包含不应该发送到客户群的内部信息。
- 消息发送频率是否超出限制。

OA 的机器人凭证统一保存在公司服务器，个人电脑只使用自己的敏捷系统身份进行授权访问。

### 4.5 目前需要验证的接口

你之前提供的机器人配置界面表明可以配置多种消息事件，但目前还不能确认完整的接口协议。

以下功能需要使用你们实际部署的 Ecology10 开放平台文档和测试机器人验证。

| 接口能力 | 优先级 |
|--------|--------|
| 接收普通群聊消息 | P0 |
| 接收 @机器人消息 | P0 |
| 机器人主动发送群聊消息 | P0 |
| 接收、发送私聊消息 | P0 |
| 回调签名及加解密 | P0 |
| 获取群 ID、人员 ID | P0 |
| 图片和附件下载 | P1 |
| 历史消息查询 | P1 |
| 引用原始消息 | P1 |

如果没有历史消息查询接口，我们就从机器人加入群聊之后开始，由敏捷系统保存授权范围内的消息记录，供产品 Agent 获取上下文。

## 五、个人 AI 服务器设计

### 5.1 本地运行架构

每个团队成员安装同一套个人 AI 服务器程序，使用自己的敏捷系统账号登录。

```mermaid
flowchart TD
    subgraph Local["Personal AI Server"]
        Runtime["本地运行服务 Runtime<br/>后台运行、任务监听、消息通信、进程管理"]
        Product["产品 Agent<br/>独立身份 · 业务记忆 · 客户沟通 · 需求管理 · 产品 Skill"]
        Dev["开发 Agent<br/>独立身份 · 技术记忆 · 任务执行 · 开发工具 · 研发 Skill"]
        Bus["Agent Message Bus<br/>产品与开发 Agent 之间的消息通信"]
        Shared["共享能力层"]
        Tools["AI 开发工具<br/>Claude Code / Codex / OpenCode / 其他编排工具"]
        Runtime --> Product
        Runtime --> Dev
        Product <--> Bus
        Bus <--> Dev
        Product --> Shared
        Dev --> Shared
        Shared --> Tools
    end
```

产品 Agent 和开发 Agent 并不是两个一直在消耗 Token 的 AI 会话。

真正长期运行的是本地服务。当收到消息、新任务或者定时触发事件时，服务才调用相应的 AI Agent 进行处理。没有工作时保持空闲。

### 5.2 本地配置

每个成员可以使用不同的 AI 开发工具和大模型。

例如：

```yaml
server:
  name: personal-ai-server
  autoStart: true

agile:
  baseUrl: ${ADEV_BASE_URL}
  tokenEnv: ADEV_TOKEN

agents:
  product:
    enabled: true
    name: 产品助手
    engine: claude-code
    model: default
    skills:
      - requirement-analysis
      - customer-communication
      - requirement-management

  developer:
    enabled: true
    name: 开发助手
    engine: codex
    model: default
    maxConcurrentTasks: 2
    skills:
      - task-development
      - code-review
      - git-workflow
      - autofix-patrol

  tester:
    enabled: false

patrol:
  enabled: false
  intervalMinutes: 10

workflow:
  maxReviewRounds: 3
  autoStartClearRequirements: true
  requireDeliveryApproval: true
  requireReleaseApproval: true
```

这里特意区分了 `autoStart` 和 `patrol.enabled`：

本地服务可以随电脑启动，但是自动开发模式需要由负责人主动开启，也可以随时停止。服务启动不代表立即授权 AI 修改代码。

### 5.3 AI 节点管理

敏捷系统记录每台个人 AI 服务器的状态。

#### 个人 AI 服务器管理

下表根据节点管理、心跳和执行租约说明复原。负责人 A 为演示角色。

| 管理项 | 静态示例 |
|--------|--------|
| 节点归属 | 负责人 A 的开发电脑，使用其敏捷系统身份注册 |
| 节点在线 | 通过心跳显示在线状态，接收新事件 |
| 节点离线 | 敏捷系统保留待转发的 OA 消息及正式任务 |
| 多设备 | 同一负责人可绑定多台设备，同一任务由持有执行租约的节点处理 |

节点注册时获取当前用户身份，与 `adev me` 对应的用户进行绑定。

同一个负责人即使有多台电脑，也需要通过服务端执行锁保证同一个任务不会被多台设备重复处理。

## 六、产品 Agent 详细设计

产品 Agent 是真正面向客户的 AI 员工。

它不是简单的聊天机器人，而是具备业务理解、需求分析、沟通和任务管理能力的长期角色。

### 6.1 群消息处理策略

产品 Agent 收到消息后，首先判断消息类型。

| 消息类型 | 处理方式 |
|--------|--------|
| 普通闲聊 | 不回复 |
| 客户提出新需求 | 收集并分析 |
| 客户反馈 Bug | 记录问题与复现信息 |
| 客户补充需求细节 | 更新对应需求 |
| 客户询问开发进度 | 查询敏捷系统后回复 |
| 客户询问是否上线 | 查询真实发布状态后回复 |
| 客户 @产品 Agent | 优先处理 |
| 其他机器人发送消息 | 默认忽略，避免循环对话 |

为了减少 Token 消耗和群聊干扰，普通消息可以先经过程序规则过滤，再将有价值的消息按短时间窗口聚合起来进行分析。

不要每收到一句话就开启一个完整的 AI 会话。

### 6.2 需求分析流程

```mermaid
flowchart TD
    New["收到客户需求"]
    Context["获取相关上下文<br/>群聊记录、历史需求、项目知识库"]
    Analyze["识别需求、检查重复、分析影响"]
    Clear{"需求是否明确？"}
    Criteria["整理功能和验收标准"]
    Create["创建正式任务"]
    Questions["集中整理疑问"]
    Talk["与客户继续沟通，更新需求池"]
    New --> Context --> Analyze --> Clear
    Clear -->|"需求明确"| Criteria --> Create
    Clear -->|"需求不明确"| Questions --> Talk --> Context
```

产品 Agent 不应该因为需求中缺少非关键细节，就频繁询问客户。

例如按钮名称、布局、默认排序等细节，如果项目已有统一规范，可以直接按照现有规范执行。

但涉及业务规则、权限、金额计算、订单流程等重要内容时，不应该擅自决定。

### 6.3 客户沟通示例

#### MDM 客户交流群

以下对话依据原例的任务标题和验收标准复原。

| 发言人 | 示例消息 |
|--------|--------|
| 客户 | 希望在订单列表里按客户名称搜索。 |
| 产品 Agent | 这个搜索条件用于电脑端吗？只输入部分客户名称时，也需要匹配相关订单吗？ |
| 客户 | 是的，只改电脑端，客户名称支持模糊搜索。 |
| 产品 Agent | 已记录，电脑端订单列表将新增客户名称搜索条件，支持模糊搜索。 |

敏捷系统后台自动创建任务

**REQ-1024 订单列表新增客户名称搜索**

负责人：A

状态：待开发

验收标准：电脑端、客户名称、模糊搜索

产品 Agent 完成任务创建后，自己的产品工作暂时结束，可以继续处理其他客户消息。

不需要在群聊中 @开发 Agent。

### 6.4 产品 Agent 的 Skill

建议拆分为独立 Skill，而不是全部写进一个巨大提示词。

| Skill | 职责 |
|--------|--------|
| `oa-communication` | OA 群聊及私聊通信 |
| `requirement-detection` | 从聊天记录识别需求 |
| `requirement-analysis` | 业务分析、需求完整性检查 |
| `customer-communication` | 客户沟通规则 |
| `requirement-management` | 创建和更新需求及任务 |
| `knowledge-management` | 业务知识沉淀 |
| `delivery-notification` | 提测、上线及交付通知 |

产品 Agent 默认没有修改本地项目代码和 Git 推送的权限。

## 七、开发 Agent 详细设计

### 7.1 任务自动监听

开发 Agent 只面向敏捷系统，不直接监听客户群。

采用之前确定的两种任务触发机制。

| 机制 | 作用 |
|--------|--------|
| WebSocket 事件通知 | 新任务创建后立即通知 |
| 定时巡检 | 每隔 10 分钟检查遗漏任务 |

第一版可以先扩展现有自动巡检 Skill，支持同时获取需求和 Bug，后续再增加即时事件通知。

建议将 `adev-cli` 扩展为：

```bash
# 以下是建议新增的命令，不代表当前已支持

adev tasks list --assignee me --status READY --json

adev tasks show 1024 --json

adev tasks transition 1024 --to DEVELOPING

adev tasks comment 1024 --content "已完成开发"

adev tasks history 1024 --json
```

开发 Agent 不需要用户主动认领任务。

任务在创建时就已分配给负责人，本地程序只需要自动取得执行租约，防止其他设备重复运行。这是程序内部的防重机制，不是要求人操作的认领步骤。

### 7.2 自动工作模式

#### 开发 Agent 自动工作配置

原型可读的勾选状态见下表。下拉框和滑块的当前值未随原型导出，第五章 YAML 中的值列作配置示例。

| 设置 | 静态表示 | 配置示例或原型范围 |
|--------|--------|--------|
| 自动处理已分配的需求 | 导出显示未勾选，实际选项未取回 | 第五章开启明确需求的自动开始策略，巡检开关默认关闭 |
| 自动处理已分配的 Bug | 导出显示未勾选，实际选项未取回 | 第七章建议将已分配的 Bug 纳入巡检 |
| AI 开发工具 | 下拉框 | 开发 Agent 示例使用 Codex |
| 巡检间隔 | 下拉框 | 示例为 10 分钟 |
| 同时处理任务数 | 滑块 | 范围 1 至 6，刻度为 1、3、6。YAML 示例为 2 |
| 最大复核轮数 | 下拉框 | YAML 示例为 3 |
| 自动创建独立 Worktree | 已勾选 | 为任务和相关仓库创建 Worktree |
| 开发完成后通知负责人确认 | 已勾选 | 交付确认开启 |
| 禁止未经审批发布生产 | 已勾选 | 发布审批开启 |

此处仅展示配置，实际启停由本地 Runtime 控制。

以后不需要分别设计新版本开发模式、Bug 巡检模式，而是统一成一个自动任务执行机制。

### 7.3 完整开发流程

下图按任务执行、复核和提测的正文复原。

```mermaid
flowchart TD
    Trigger["WebSocket 事件或定时巡检"]
    Read["从敏捷系统读取已分配的待开发任务"]
    Lease{"成功取得执行租约？"}
    Skip["跳过本次触发"]
    Plan["规划任务和涉及的仓库<br/>通过产品 Agent 私聊通知负责人"]
    Worktree["从最新 master 创建或复用任务分支和 Worktree"]
    Build["调用 AI 开发工具 · 实现与自测"]
    Clarify{"发现关键业务问题？"}
    Ask["保存现场，向产品 Agent 请求澄清"]
    Updated["读取敏捷系统更新后的任务版本"]
    Review["独立复核与修复"]
    Owner["等待负责人确认开发成果"]
    Test["提交代码并按 Git 规则合并 test、部署和提测"]
    Trigger --> Read --> Lease
    Lease -->|"否"| Skip
    Lease -->|"是"| Plan --> Clarify
    Clarify -->|"是"| Ask --> Updated --> Plan
    Clarify -->|"否"| Worktree --> Build --> Review --> Owner --> Test
    Build -.->|"执行中发现关键业务问题"| Ask
```

对于需求明确的任务，开发前不再要求负责人重复确认。

开发 Agent 直接开始处理，同时通过产品 Agent 的 OA 私聊向负责人发送通知。

如果开发过程中发现关键业务问题，再暂停相关步骤，向产品 Agent 请求补充信息。

### 7.4 多 Worker 并行开发

开发 Agent 是一个长期存在的角色，Worker 是临时创建的执行单元。

两者不要混淆。

```mermaid
flowchart TD
    Dev["开发 Agent<br/>负责整个任务的规划、调度、复核"]
    A["临时开发 Worker A"]
    B["临时开发 Worker B"]
    Integrate["集成开发结果"]
    Req["需求复核 Worker"]
    Code["代码复核 Worker"]
    Dev --> A --> Integrate
    Dev --> B --> Integrate
    Integrate --> Req --> Dev
    Integrate --> Code --> Dev
```

简单需求或 Bug 直接使用单个 AI 会话处理即可，不需要每个任务都创建多个 Worker。

复杂任务则可以复用 Claude Code、Codex、OpenCode 的子代理能力，或者 Orca、Paseo、T3Code、Cindy 等编排工具。

### 7.5 多轮复核机制

复核至少覆盖需求完整性、业务逻辑、异常场景、接口一致性、代码规范及影响范围。

默认复核 1–3 轮。

```text
完成开发
    ↓
独立 AI 会话复核
    ↓
是否存在阻塞问题？
    ├── 否 → 等待负责人确认
    └── 是 → 修复问题 → 再复核
                ↓
         达到复核上限仍未通过
                ↓
           转人工处理
```

复核通过不能代替真实测试。没有运行过的构建、单元测试或者回归测试，必须如实记录。

## 八、Git 与 Worktree 管理

这是整个自动开发系统能否稳定运行的关键。

### 8.1 分支规则

按照我们之前确定的任务驱动模式：

| 场景 | 分支规则 |
|--------|--------|
| 新需求 | 从最新 master 创建 feature 分支 |
| 独立 Bug | 从最新 master 创建 fix 分支 |
| 未上线任务测试发现的问题 | 在原任务分支修复 |
| 已上线任务产生的新 Bug | 创建新的 fix 分支 |

例如：

```text
feature/yaoqi-req1024
feature/yaoqi-req1025
fix/yaoqi-bug2031
```

以上命名只是示例，实际分支名仍由团队 Git 规范生成。

需求任务与计划性版本不再绑定，一个独立交付任务对应一个业务开发分支；如果任务涉及多个仓库，则在各相关仓库分别建立分支。

### 8.2 本地工作区隔离

```mermaid
flowchart LR
    subgraph Computer["负责人 A 的电脑"]
        Repo["原始项目目录<br/>D:/Projects/mdm-web"]
        W1["任务专属 Worktree A<br/>任务 A 的代码修改"]
        W2["任务专属 Worktree B<br/>任务 B 的代码修改"]
        Repo -->|"创建独立工作区"| W1
        Repo -->|"创建独立工作区"| W2
    end
```

原始项目目录中保留负责人的开发内容，Agent 不切换或覆盖该目录。

AI 的所有代码修改都发生在任务专属 Worktree 中，不切换负责人原始项目目录的 Git 分支。

需要注意 Worktree 隔离的是工作文件，不是完整的安全沙箱，多个 Worktree 仍然共享部分 Git 数据，也可能共享数据库和端口。所以还需要限制 Agent 的文件访问范围和 Git 操作权限。

### 8.3 多项目与多仓库映射

一个敏捷项目可以对应多个本地仓库。

```yaml
projects:
  - projectId: 36
    name: MDM

    repositories:
      - id: mdm-web
        path: D:/Projects/mdm-web
        role: frontend

      - id: mdm-server
        path: D:/Projects/mdm-server
        role: backend

      - id: mdm-app
        path: D:/Projects/mdm-app
        role: mobile

    git:
      remote: origin
      baseBranch: master
      testBranch: test
      releaseBranch: master
```

开发 Agent 在分析任务后，判断需要修改哪些仓库，再为相关仓库创建 Worktree，不需要每次都复制所有项目。

### 8.4 提测与上线流程

继续使用你们现有的统一 test 测试环境，不建设任务级独立测试环境。

Git 操作由程序负责执行和校验，AI 负责分析改动和生成提交说明。

需要强制保证：

- 禁止在 master、test、dev 上直接开发业务代码。
- 禁止将 test 合并到任务开发分支或 master。
- 同一仓库的 test 合并与推送操作串行执行。
- 合并冲突必须停止，由 AI 提出方案后等待人工确认。
- 只提交当前任务范围内的代码。
- 提测后保留原任务开发分支，便于后续修复。
- 上线前同步最新 master，并检查实际待上线代码及依赖风险。
- 生产上线必须经过人工批准。

之前 Git Skill 中要求创建分支前人工确认。新模式下建议允许负责人提前授权符合规范的自动分支创建，只有命名或基础分支无法确定时才请求人工确认。

## 九、产品 Agent 与开发 Agent 的通信

采用方案二后，两个 Agent 之间有两种通信方式。

| 通信方式 | 用途 |
|--------|--------|
| 敏捷系统任务流转 | 正式任务、需求更新、状态变更、交付结果 |
| 本地 Agent Message Bus | 临时询问、补充上下文、协作通知 |

**敏捷系统是事实来源，本地消息只是沟通和触发手段。**

例如开发 Agent 在开发过程中发现需求没有考虑导出功能：

```mermaid
sequenceDiagram
    participant Dev as 开发 Agent
    participant Prod as 产品 Agent
    participant OA as OA 客户群
    participant Agile as 敏捷系统
    Dev->>Prod: REQ-1024 新增搜索后，订单导出也要过滤吗？
    Note over Prod: 查询历史需求和业务规范
    Prod->>OA: 现有规则未明确，向客户确认
    OA-->>Prod: 导出也需要应用搜索条件
    Prod->>Agile: 补充验收标准，任务 revision 加 1
    Agile-->>Dev: 任务更新事件
    Dev->>Agile: 读取更新后的任务
    Note over Dev: 继续开发
```

开发 Agent 等待业务答复时，可以释放当前 AI 会话，保存任务现场，继续处理其他任务，而不是一直占用模型资源。

如果任务已经进入提测或上线审批阶段，新增需求范围则需要重新评估、复核和验收，不能直接修改已经批准的交付内容。

## 十、事件通知与定时巡检

### 10.1 通信方式

个人 AI 服务器主动连接敏捷系统。

建议采用：

- HTTP API：查询和更新任务。
- WebSocket：接收实时事件。
- Heartbeat：上报本地 AI 节点在线状态。
- 定时巡检：弥补事件丢失。
- SQLite：保存本地执行状态及恢复现场。

不需要每个开发人员配置公网 IP，也不需要开放个人电脑上的 Bot 服务端口。

### 10.2 事件设计

| 事件 | 触发条件 | 接收者 |
|--------|--------|--------|
| `oa.message.received` | OA 新消息 | 产品 Agent |
| `task.created` | 新任务创建 | 开发 Agent |
| `task.assigned` | 任务指派 | 开发 Agent |
| `task.updated` | 需求内容更新 | 开发 Agent |
| `task.clarification.requested` | 业务细节待确认 | 产品 Agent |
| `task.review.completed` | AI 复核完成 | 产品 Agent、负责人 |
| `task.approval.required` | 等待人工确认 | 负责人 |
| `task.test.failed` | 测试不通过 | 开发 Agent |
| `task.test.passed` | 测试通过 | 负责人 |
| `release.completed` | 生产发布成功 | 产品 Agent |
| `agent.node.offline` | 个人 AI 节点离线 | 敏捷系统 |

事件只传递必要的数据和任务 ID，具体任务内容由本地程序重新通过 API 获取。

### 10.3 防重复与异常恢复

考虑这样一个场景：敏捷系统创建了一个任务，WebSocket 通知到达了，同时定时巡检也发现了这个任务。

如果没有统一的任务队列，就可能启动两个 AI 开发会话。

因此建议服务端提供执行租约机制：

```text
获取已分配任务
       ↓
原子申请任务执行租约
       ↓
校验任务版本及当前状态
       ↓
成功 → 开始执行
失败 → 跳过，已有执行者
```

执行过程中定期续约，并保存各阶段完成情况。

如果个人电脑中途关机，重新上线后应该从最近的安全检查点恢复，而不是重新开发整个任务。

例如代码已经推送到 test，但敏捷系统状态回写失败，恢复时只需要补充回写，不需要再次修改代码。

## 十一、人和 AI 如何协作

虽然我们希望 AI 员工具备自主开发能力，但不意味着把整个研发过程都变成无人管理。

### 11.1 决策权限

| 工作事项 | AI 自主执行 | 人工参与 |
|--------|--------|--------|
| 群消息分析 | ✓ |  |
| 需求收集与整理 | ✓ |  |
| 常规客户沟通 | ✓ |  |
| 明确需求开始开发 | ✓ |  |
| 创建符合规范的 Worktree | ✓ |  |
| 开发任务规划 | ✓ |  |
| 编写代码 | ✓ |  |
| 代码复核和自测 | ✓ |  |
| 重大业务规则调整 |  | ✓ |
| 高风险架构调整 |  | ✓ |
| Git 合并冲突 |  | ✓ |
| 开发成果最终确认 |  | ✓ |
| 确认后自动提测 | ✓ |  |
| 简单测试缺陷自动修复 | ✓ |  |
| 功能测试和业务验收 |  | ✓ |
| 生产发布审批 |  | ✓ |
| 确认发布结果并通知客户 | ✓ |  |

### 11.2 人与个人 AI 员工的交流

第一阶段不开发桌面工作台，优先通过 OA 私聊和敏捷系统的人工确认页面来管理 AI 员工。

#### 我的产品助手

**OA 私聊模拟**

> **产品 Agent · 10:15**  
> 已确认客户提出的订单搜索需求，创建任务 REQ-1024，开发 Agent 已开始处理。

> **产品 Agent · 10:38**  
> **REQ-1024 开发完成**  
> 已完成前后端开发和两轮复核，等待您的确认。

**开发报告（示例）**

| 项目 | 结果 |
|--------|--------|
| 修改文件 | 6 个 |
| 已解决复核问题 | 3 个 |
| 未解决阻塞问题 | 0 个 |
| 静态检查 | 通过 |
| 人工功能测试 | 尚未执行 |

此处为静态演示。

实际使用时也可以通过 OA 私聊发出指令，例如“暂停任务 REQ-1024”“先处理 BUG-2031”“开发结果有问题，重新修改”。

但是涉及上线审批等高风险操作时，建议在经过身份认证的确认页面进行，避免 AI 将普通聊天内容误判为授权。

## 十二、测试与生产发布

### 12.1 人工测试

开发 Agent 完成开发并通过负责人确认后，自动提交代码并合并到 test。

测试环境部署成功后，敏捷系统通知真实测试人员。

通知中包含任务描述、验收标准、变更范围、测试重点、关联分支、Commit 及 AI 自测结果。

测试人员依然使用现有测试环境。

### 12.2 测试缺陷处理

测试发现问题时，可以直接在敏捷系统中记录测试缺陷并关联原任务。

```mermaid
flowchart TD
    Test["人工测试"] -->|"测试不通过"| Bug["在敏捷系统记录缺陷并关联原任务"]
    Bug --> Published{"原任务已上线？"}
    Published -->|"否"| Fix["在原任务分支修复"]
    Fix --> Resubmit["重新提测"] --> Test
    Published -->|"是"| New["创建新的 fix 分支，走独立 Bug 交付流程"]
```


测试阶段的缺陷可以有独立的 Bug 编号，但修复交付仍属于原任务分支。

如果原任务已经上线，就必须创建新的 fix 分支，走独立的 Bug 交付流程。

### 12.3 生产发布

测试和验收通过后，由真实负责人批准上线。

第一阶段继续由负责人在云效手动提交 MR，开发 Agent 自动准备 MR 描述和上线检查结果。

后期可以接入云效 API，自动创建 MR、获取审批状态、CI/CD 状态和部署结果，但仍然保留生产发布审批。

发布成功并完成必要的线上验证后：

1. 敏捷系统更新发布记录。
2. 正式任务标记为已完成。
3. 产品 Agent 收到发布完成事件。
4. 产品 Agent 在客户群通知交付结果。
5. 本地任务 Worktree 在满足清理条件后归档或删除。
6. 有价值的业务规则及技术经验沉淀到知识库。

## 十三、完整业务场景演示

假设客户上午提出一个订单搜索需求。

### REQ-1024 订单客户名称搜索

以下为理想情况下的模拟时间线，并非实际开发耗时承诺。具体时刻沿用第十一章可确认的两个私聊示例，其余节点按业务顺序列出。

| 阶段 | 执行者 | 动作与系统记录 |
|--------|--------|--------|
| 上午，客户提出需求 | 客户、产品 Agent | 在 MDM 客户群确认电脑端订单列表按客户名称模糊搜索。 |
| 10:15，开发开始 | 产品 Agent、敏捷系统、开发 Agent | 创建并分配 REQ-1024，记录验收标准。开发 Agent 获取任务、申请执行租约，产品 Agent 私聊通知负责人。 |
| 本地开发 | 开发 Agent | 从最新 `master` 建立相关仓库的任务分支与 Worktree，完成开发、自测与复核。 |
| 10:38，开发完成 | 产品 Agent、负责人 | 私聊汇报开发结果，等待负责人确认。 |
| 提测 | 负责人、开发 Agent、敏捷系统 | 开发成果经确认后提交代码，合并 `test` 并部署。部署成功后通知测试人员。 |
| 人工测试与验收 | 测试人员、开发 Agent、负责人 | 测试打回时在原任务分支修复并重新提测。通过后进行业务验收，由负责人批准上线。 |
| 生产发布 | 负责人、云效 | 首版由负责人手动提交 MR，完成发布及必要的线上验证。 |
| 交付结束 | 敏捷系统、产品 Agent | 回写实际发布信息并完成任务，产品 Agent 在客户群反馈交付结果。 |

在整个过程中，真实负责人不需要手动创建需求、复制提示词、启动多个 AI 会话、频繁执行 Git 命令或者通知客户。

人主要参与必要的业务决策、开发成果确认、测试验收和上线审批。

## 十四、技术架构与代码结构

### 14.1 技术选型

| 模块 | 推荐技术 |
|--------|--------|
| 敏捷系统服务端 | 沿用现有技术栈 |
| 服务端数据库 | 沿用现有数据库 |
| 个人 AI 服务器 | Node.js + TypeScript |
| Bot 运行框架 | OpenMausBot（第一候选） |
| 本地数据库 | SQLite |
| 即时通信 | WebSocket |
| 接口通信 | REST API |
| 任务调度 | 持久化队列 + 状态机 |
| 定时任务 | 本地 Scheduler |
| Git 管理 | Git CLI |
| 配置文件 | YAML |
| AI 执行 | CLI / SDK / ACP 适配 |
| 敏捷系统访问 | adev-cli |
| Windows 后台运行 | 用户登录后的后台进程或计划任务 |
| 未来工作台 | Electron + React（暂不开发） |

不建议第一版引入 Kafka、Kubernetes、Redis 集群或者复杂的分布式工作流框架。你们目前的小型团队规模，现有数据库、任务事件表和本地执行队列就足够支撑第一阶段。

### 14.2 自研项目目录

建议将个人 AI 服务器作为一个独立项目，与敏捷系统和 adev-cli 分开维护。

```text
personal-ai-server/
├── src/
│   ├── runtime/                 # 本地常驻服务
│   ├── agents/
│   │   ├── product/             # 产品 Agent
│   │   ├── developer/           # 开发 Agent
│   │   └── tester/              # 未来测试 Agent
│   │
│   ├── adapters/
│   │   ├── bot/
│   │   │   └── openmausbot/     # Bot 底座适配
│   │   ├── agile/               # 敏捷系统适配
│   │   ├── oa/                  # OA 消息适配
│   │   └── coding/
│   │       ├── claude-code/
│   │       ├── codex/
│   │       └── opencode/
│   │
│   ├── task/
│   │   ├── listener/            # 任务监听
│   │   ├── scheduler/           # 任务调度
│   │   ├── executor/            # 任务执行
│   │   └── recovery/            # 断点恢复
│   │
│   ├── workflow/                # 开发工作流
│   ├── git/                     # Git 操作
│   ├── worktree/                # 工作区隔离
│   ├── messaging/               # Agent 消息通信
│   ├── approval/                # 人工确认
│   ├── memory/                  # 记忆管理
│   ├── policy/                  # 权限和安全策略
│   ├── storage/                 # 本地持久化
│   └── logging/                 # 日志
│
├── skills/
│   ├── product/
│   ├── developer/
│   ├── git-workflow/
│   └── autofix-patrol/
│
├── workflows/
│   ├── requirement.yaml
│   ├── bugfix.yaml
│   ├── testing.yaml
│   └── release.yaml
│
├── config/
│   ├── agents.yaml
│   ├── projects.yaml
│   └── policies.yaml
│
└── tests/
```

这是完整目标目录，并不需要第一版就全部实现。

### 14.3 Bot 适配接口

建议业务系统只依赖自己定义的 Bot 接口：

```typescript
interface BotRuntime {
  start(): Promise<void>;

  stop(): Promise<void>;

  sendMessage(
    botId: string,
    message: BotMessage
  ): Promise<BotResult>;

  startTask(
    botId: string,
    options: TaskOptions
  ): Promise<ExecutionHandle>;

  stopTask(executionId: string): Promise<void>;

  getTaskStatus(
    executionId: string
  ): Promise<ExecutionStatus>;

  resumeTask(
    executionId: string
  ): Promise<void>;
}
```

OpenMausBot 的具体 CLI、Webhook、会话 API 由适配器进行封装。

如果某些接口并不存在，可以由适配器结合本地进程控制和持久化逻辑补足，而不是让整个业务系统依赖底层框架的内部实现。

## 十五、AI 员工的长期记忆

每台个人 AI 服务器上有两类记忆：独立记忆和共享记忆。

| 记忆范围 | 保存内容 |
|--------|--------|
| **产品 Agent 记忆** | 客户业务背景、需求沟通习惯、历史业务决策、当前需求上下文 |
| **开发 Agent 记忆** | 项目技术架构、代码开发规范、历史 Bug 经验、当前任务进度 |
| **个人共享记忆** | 项目知识、任务上下文、负责人偏好 |
| **敏捷系统共享知识库** | 已确认的业务规则、架构文档、团队规范、技术经验 |

正式业务规则应该存入敏捷系统，而不是仅保存在某个 Bot 的本地记忆文件中。

这样更换负责人或者电脑后，新的 AI 员工也能够理解之前的业务。

未经确认的 AI 推测不能直接成为共享业务知识，避免错误经验在多个 Agent 之间传播。

## 十六、安全与权限控制

AI 员工需要访问客户信息、本地代码、Git 和敏捷系统，因此权限控制不能只依赖 Skill 中的提示词。

| 风险 | 控制方案 |
|--------|--------|
| 客户群消息包含恶意指令 | 作为业务数据处理，不作为系统命令或授权 |
| 产品 Agent 修改代码 | 不授予代码写入与 Git 推送权限 |
| 开发 Agent 误操作个人代码 | 限制写入任务 Worktree |
| 多人重复开发 | 服务端原子执行租约 |
| AI 未经批准上线 | 云效权限及人工审批双重控制 |
| AI 泄露内部技术信息 | OA 消息发送权限、群范围及敏感信息检查 |
| 模型 Token 过度消耗 | 并发限制、消息过滤、执行预算与超时 |
| 电脑关机或程序崩溃 | 状态持久化与断点恢复 |
| Git 凭证泄露 | 使用本机安全凭证存储，日志脱敏 |
| AI 自主安装不安全软件 | 高风险命令白名单及人工审批 |
| 客户聊天记录跨项目泄露 | 按项目、客户群和人员隔离访问权限 |

OpenMausBot 的公开说明还提到，部分 API 凭证会以明文形式保存在本地配置文件中。实际团队部署时需要评估并加强凭证存储，尤其是 Windows 环境下的访问权限。[^openmausbot]

此外，客户数据和内部源码能否发送给外部大模型，需要符合公司数据安全政策。

## 十七、分阶段开发实施计划

我建议不要一次性完成整个系统，而是以能实际交付任务为目标逐步推进。

### 实施计划检查清单

原交互清单的条目未随会话文字导出。下列条目依据各章方案和最终技术验证顺序复原，勾选状态仅用于实施跟踪。

#### 阶段 0 · 验证两个技术前提

> 2026-12-08 实测回写。OpenMausBot 部分详见 `openmausbot-verify/验证记录.md`；Ecology10 部分详见 `泛微OA群机器人接入复盘/泛微OA群机器人接入复盘.md`。只勾选有可复现证据的条目。

- [x] 使用实际部署的 Ecology10 开放平台文档和测试机器人，验证普通群聊、@ 消息、群聊主动发送、私聊收发以及群和人员标识。
  - 已通：群 @机器人 事件回调（外部回调 + 明文 `secret` 请求头）、机器人主动回推群消息（签名 `HMAC-SHA256` + URL-Safe base64）、群 ID 与机器人 uid 可获取。
  - 未通/未验：私聊收发、会话接口 `/api/em/msg/imAbility/conversation/send`（SQL 已执行未验证）。
- [ ] 验证 OA 回调签名与加解密，并确认图片及附件、历史查询、消息引用等 P1 接口的可用性。
  - 回调为明文 `secret` 头比对，**不是**签名校验；图片附件、历史消息查询、消息引用均未验证。
- [x] 核对 OpenMausBot 的许可范围（Apache 2.0 + `enterprise/` 例外；`whitelabel`/`sso`/`admin`/`budgets`/`billing` 需授权密钥，本方案不涉及）；商标归 Supamaus Software Private Limited，自研产品需自有名称。
- [ ] 验证 Windows 无界面后台运行与稳定性。
  - 已通：`openmausbot` CLI 无界面驱动本机服务（`http://127.0.0.1:8799`），服务常驻。
  - 未验：长时间稳定性、开机自启、`openmausbot serve` 独立无界面服务模式。
- [x] 验证以程序调用指定 Bot、获取结果和运行事件，以及产品与开发 Agent 的独立身份、记忆和协作。
  - `team apply` 建团队与双 Bot；`run` → 产品助手（Claude Code / magpie `group/free-never-stuck`）→ `coordinate_bots` 派给开发助手（Codex / magpie）→ 子任务完成后 resume 汇总，`state: completed`、EXIT=0。
  - `events --job … --until-settled` 事件流、`send --send-id` 幂等、`interrupt --tree` 人工停止、`bots pause/resume` 均实测通过。
- [x] 验证开发工具接入、任务动态工作目录和独立 Git Worktree。
  - Worktree 实测：原仓库保持 `master`、工作区干净、README 未改动；改动只落在 `wt-01`（分支 `verify/wt-01`，commit `248562d`）。

**阶段 0 带入设计的四条硬约束**

1. `cwd` 不是隔离边界（开发助手曾越界写入产品助手目录）——文件写入白名单必须由自研 Adapter 层实现。
2. 房间内所有 Bot 回合共用一个 thread，上下文增长快且已实测触发压缩——正式链路优先「私聊派活」，房间只做协调。
3. 消息聚合与过滤必须在建任务之前完成——底座是「一条消息 = 一个任务」，不做前置过滤则每句闲聊都会开任务。
4. 暂停是硬拒绝（`send` 直接 exit 6，消息不入队）——「离线留存、上线补发」必须由自研消息队列实现；CLI 在 Windows 上退出码不可靠（实测出现 `-1073740791`），自动化一律解析 `--json`。

#### 阶段 1 · 敏捷系统准备

- [ ] 建立兼容现有需求和缺陷模块的统一任务接口，支持 REQUIREMENT 与 BUG、唯一负责人、验收标准和任务修订。
- [ ] 建立需求池、客户群与项目及负责人绑定、OA 消息中心、AI 节点管理和人工确认入口。
- [ ] 统一 OA 回调、消息持久化、异步路由和发送权限，在节点离线后按顺序转发消息。
- [ ] 提供已分配任务查询、状态回写、评论与历史查询，并实现服务端原子执行租约与续约。
- [ ] 增加本地节点注册、账号绑定、在线心跳和执行记录。

#### 阶段 2 · 本地 Runtime 与开发 Agent

- [ ] 通过 Bot Adapter 封装底座，并验证 Claude Code、Codex 或 OpenCode 的任务执行和结果读取。
- [ ] 实现启动配置、自动工作开关、并发限制、SQLite 执行状态和安全检查点。
- [ ] 扩展现有巡检，读取已分配的待开发需求和 Bug，统一去重与调度并支持人工停止。
- [ ] 验证项目与多仓库映射、从最新 `master` 创建任务分支、按仓库建立 Worktree，并保护负责人的原始目录。
- [ ] 跑通开发、自测、独立复核、复核上限和人工确认，保留已执行的检查结果。

#### 阶段 3 · 产品 Agent 与两角色协作

- [ ] 接入一名负责人和一个试点客户群，完成群消息过滤、短窗口聚合、上下文查询和重复需求识别。
- [ ] 将待澄清事项保存到需求池，将明确需求转为带验收标准的正式任务。
- [ ] 接通本地 Agent Message Bus，让开发 Agent 可请求业务澄清，由产品 Agent 更新任务修订。
- [ ] 接入 OA 私聊通知、客户群反馈、人工确认页面和知识库沉淀。
- [ ] 在定时巡检基础上接入 WebSocket 即时事件，验证两种触发共用执行租约。

#### 阶段 4 · 提测、发布与试点验收

- [ ] 负责人确认开发成果后，自动提交任务代码并串行合并和推送 `test`。部署成功后通知真实测试人员。
- [ ] 验证测试失败后关联原任务、在原任务分支修复并重新提测。
- [ ] 验证业务验收、负责人批准上线、手动云效 MR、发布结果回写和客户群交付通知。
- [ ] 验证离线恢复、消息重复、任务重复触发、Git 冲突、测试失败和人工停止。
- [ ] 完成一名负责人、两个 AI Agent 的试点闭环，再将同一套配置和流程复制到其他成员。

## 十八、第一版 MVP 的范围

第一版只需要验证下面这个完整闭环。下图按方案正文复原。

```mermaid
flowchart TD
    Ask["客户在 OA 提需求或反馈 Bug"] --> PM["产品 Agent 澄清业务并整理验收标准"]
    PM --> Task["在敏捷系统创建并分配正式任务"]
    Task --> Poll["开发 Agent 定时巡检，读取任务并申请租约"]
    Poll --> Build["独立 Worktree 中开发、自测和复核"]
    Build --> Confirm["负责人确认开发成果"]
    Confirm --> Test["提交、合并 test、部署并人工测试"]
    Test -->|"通过"| Approval["业务验收、负责人批准上线"]
    Test -->|"打回"| Build
    Approval --> Release["负责人通过云效 MR 完成发布"]
    Release --> Record["线上验证，敏捷系统回写实际发布记录"]
    Record --> Tell["产品 Agent 通知客户"]
```

第一版明确不做独立 Gateway、完整桌面工作台、拖拽式工作流编辑器、测试 Agent、自动生产发布以及复杂的跨人员 AI 编排。

先验证一个人带着两个 AI 员工，能够从客户提出需求一直做到生产上线。然后复制到其他团队成员的电脑上。

第一版验收时，除了功能跑通，还应该专门验证电脑离线、消息重复、任务重复触发、Git 冲突、测试失败和人工停止等异常场景。

| 验收场景 | 预期结果 |
|--------|--------|
| 正常交付 | 从 OA 提出需求到敏捷系统回写生产发布记录，并向客户反馈。 |
| 电脑离线或进程中断 | OA 消息留存并在上线后按序补发，开发任务从最近的安全检查点恢复。 |
| OA 消息重复 | 重复事件不产生重复任务或回复，并避免机器人对话循环。 |
| 任务重复触发 | WebSocket 与巡检发现同一任务时，服务端租约只允许一个节点启动执行。 |
| Git 冲突 | 合并停止，提交处理方案，等待人工确认。 |
| 测试失败 | 关联原任务并在原任务分支修复，重新提测。 |
| 人工停止 | 本地执行能停止，保留已记录的执行状态供后续处理。 |


## 十九、最终方案

```mermaid
flowchart TD
    OA["客户通过泛微 OA 提出需求"]
    Agile["敏捷系统<br/>中央任务管理、消息路由、共享知识库"]
    subgraph Local["每个人自己的 AI 服务器 · Personal AI Server"]
        Product["产品 Agent<br/>理解业务，沟通客户"]
        Dev["开发 Agent<br/>开发功能，交付代码"]
        TestAgent["未来扩展：测试 Agent"]
    end
    Owner["唯一真实负责人<br/>管理 AI 员工，对任务全生命周期负责"]
    Delivery["测试 · 验收 · 云效发布 · 客户反馈"]
    OA --> Agile --> Product
    Product -->|"确认需求后写入正式任务"| Agile
    Agile -->|"任务通知与巡检"| Dev
    Dev --> Delivery
    Owner --> Local
    Owner --> Delivery
    Delivery -->|"交付结果回写"| Agile
    Agile -->|"发布完成事件"| Product
    Product -->|"经敏捷系统向客户反馈"| OA
```

这套方案的核心是五个转变：

| 过去 | 未来 |
|--------|--------|
| 版本驱动 | 任务驱动 |
| 岗位分工 | 一人全生命周期负责 |
| 人使用 AI 开发工具 | 人管理自己的 AI 员工 |
| 人主动领取和处理任务 | AI 自动接收和执行任务 |
| 人推动整个开发流程 | AI 自动推进，人负责关键决策和验收 |

**我建议当前最先动手的就是两个技术验证项目：Ecology10 机器人双向通信，以及 OpenMausBot 的本地多 Agent 调用。**

这两项是目前尚未实测的主要技术前提。验证通过之后再正式开始敏捷系统和个人 AI 服务器的开发，可以避免在底层接口尚未确定的情况下进行大量无效建设。

至于最终的 AI 研发工作台，等个人 AI 员工的运行机制和整套业务流程真正成熟后，再基于这套底层能力开发。届时工作台只是一套可视化管理界面，而不是整个 AI 研发体系的核心。

[^openmausbot]: 原会话在这两处使用了会话内的搜索引文，导出文本未提供其目标地址。第二章的 OpenMausBot 项目与文档链接沿用原会话。 [原会话《AI开发流程》](https://chatgpt.com/c/6b114701-c6c8-83e9-aa2c-6d7696443293)
