# 泛微 OA 群机器人接口修复说明

环境：`http://192.168.2.241`（E10 私有化部署）
整理日期：2026-12-07

---

## 一、问题现象

开放平台应用已勾选「机器人发送消息」「发送消息（工作消息）」接口，但调用报
`errcode 100010 应用没有权限访问该接口`，或返回 `from,cid,uid can't be null`。

## 二、根因

E10 数据库 `open_api_info` 表中，这几个接口的 `api_path` 登记值与 IM 服务真实路由不一致：

| 接口 | 表中登记值（错误） | IM 服务真实路由（正确） |
|---|---|---|
| 机器人发送消息 | `/api/openapi/sapi/em/msg/toim/robot/sendMsg` | `/api/em/msg/toim/robot/sendMsg` |
| 发送消息（工作消息） | `/api/em/msg/imAbility/conversation/sendMsg` | `/api/em/msg/imAbility/conversation/send` |

开放平台网关按 `api_path` 做**精确白名单匹配**：

- 请求路径与登记值一致 → 放行，转发给 IM 服务
- IM 服务没有这条路由 → Spring 404，或路由错配导致参数绑定失败（`from,cid,uid can't be null`）
- 请求路径与登记值不一致 → 网关直接 `100010`

所以「无权限」和「参数绑不上」是同一个根因的两种表现。

以上修法来自泛微官方文档：

- 《机器人对接第三方推送消息到IM》常见问题第 1 条
  https://im.weaver.com.cn/web/#/46/7860
- 《发送消息接口文档》末尾「开放平台应用选择了工作消息-发送消息接口仍无权限问题」
  https://im.weaver.com.cn/web/#/44/6637

## 三、修复步骤（需运维/泛微在 E10 数据库执行）

### 步骤 1：执行 SQL

```sql
-- 修正「机器人发送消息」接口路径
update open_api_info
set api_path = '/api/em/msg/toim/robot/sendMsg'
where api_path = '/api/openapi/sapi/em/msg/toim/robot/sendMsg';

-- 修正「发送消息（工作消息）」接口路径
update open_api_info
set api_path = '/api/em/msg/imAbility/conversation/send'
where api_path = '/api/em/msg/imAbility/conversation/sendMsg';
```

### 步骤 2：开放平台应用重新挂载接口

对每个用到这些接口的应用（appKey `f29549787b423433265f5c63ced9ed80`、
`bfecc84f8673716951bcdc84977eba36`）：

1. 进入应用管理 → 接口列表
2. **取消勾选**该接口 → 保存
3. **重新勾选**该接口 → 保存

（官方文档强调必须走「去掉 → 保存 → 添加 → 保存」，否则权限缓存不刷新。）

### 步骤 3（可选）：补充「发送群聊消息」接口

如果应用接口列表里**选不到**「发送群聊消息」，说明 `open_api_info` 表里没有这条记录，
需要先插入（ID 需自行替换为未占用的值）：

```sql
INSERT INTO open_api_info (
  ID, api_status, CREATE_TIME, UPDATE_TIME,
  API_NAME, API_PATH, api_version, API_TYPE, API_TYPE_NAME,
  classification_id, delete_type, creator, tenant_key, service_name, data_id
) VALUES (
  <替换为未占用的ID>,
  '1', now(), now(),
  '发送群聊消息',
  '/api/em/msg/toim/send/sendGroupMsg',
  'V1', 'emmsg', '工作消息',
  1128368151559192577, 0, -1, 'all_teams',
  'weaver-em-msg-service', 'weaver-open-gateway.properties'
);
```

插入后同样回到应用接口列表勾选 → 保存。

## 四、修复后的调用方式

### 开放平台地址

```
http://192.168.2.241:20600/papi/openapi
```

完整路径 = 开放平台地址 + `api_path`

### 认证（两步 OAuth2，已实测可用）

```bash
# 1. 换 code（corpid 必须小写）
curl -X POST 'http://192.168.2.241:20600/papi/openapi/oauth2/authorize' \
  -d 'corpid=52966bce2614a345c925fd1c1885709b' \
  -d 'response_type=code' -d 'state=test'

# 2. 换 access_token（不支持 client_credentials）
curl -X POST 'http://192.168.2.241:20600/papi/openapi/oauth2/access_token' \
  -d 'app_key=<APP_KEY>' -d 'app_secret=<APP_SECRET>' \
  -d 'grant_type=authorization_code' -d 'code=<CODE>'
```

`expires_in = 7200`（2 小时），`refreshToken` 有效期 24 小时。

### 方式 A：机器人身份发群消息（推荐）

```
POST http://192.168.2.241:10600/papi/openapi/api/em/msg/toim/robot/sendMsg?access_token=<TOKEN>
Content-Type: application/json

{
  "robotToken": "RenJaCNvI5o27IT_r5yLYgQXH0BeVXA_SmErIZcmxvI=",
  "txt": "消息内容"
}
```

机器人 webhook 专用 token：
`RenJaCNvI5o27IT_r5yLYsDtN8TSz1QP_cN3tCv8gaU=`
（开启签名校验时需附带 `timestamp` + `sign`，密钥 `ETfc301c6ab5cfd4ea15a38464151fb801`）

### 方式 B：发送群聊消息（可 @ 人、可引用回复）

```
POST http://192.168.2.241:10600/papi/openapi/api/em/msg/toim/send/sendGroupMsg?access_token=<TOKEN>
Content-Type: application/json

{
  "robotToken": "RenJaCNvI5o27IT_r5yLYgQXH0BeVXA_SmErIZcmxvI=",
  "groupId": "1783932761900000001",
  "txt": "消息内容",
  "rMsgId": "被回复消息ID（可选）",
  "atUsers": [{ "uid": "...", "cid": "..." }]
}
```

### 方式 C：会话发送（不区分单聊/群聊，普通文本）

```
POST http://192.168.2.241:10600/papi/openapi/api/em/msg/imAbility/conversation/send?access_token=<TOKEN>
Content-Type: application/json

{
  "employeeId": "1268626841441894415",
  "cid": "10002",
  "tenantKey": "t8sjbjsg8a",
  "groups": ["1783932761900000001"],
  "msgContent": "消息内容",
  "targetType": "2",
  "type": "1"
}
```

- `targetType`：`1` 单聊，`2` 群聊
- `type`：`1` 文本，`2` 图片，`8` 事项
- `groups`：`targetType=2` 时必填，填群 ID
- `users`：`targetType=1` 时必填

### 已验证可用的接口（无需修复）

消息中心发送消息，当前**已经打通**：

```
POST http://192.168.2.241:10600/papi/openapi/api/mc/msg/sendMsg?access_token=<TOKEN>
Content-Type: application/json

{
  "text": "消息内容",
  "title": "消息标题",
  "sender": { "tenantKey": "t8sjbjsg8a", "employeeId": 1268626841441894415, "name": "sysadmin" },
  "eventId": 8,
  "moduleId": 111,
  "recivers": [{ "employeeId": "1268626841441894415", "tenantKey": "t8sjbjsg8a" }],
  "entity": { "id": "业务ID", "name": "事项名称" },
  "channels": [1],
  "outMessage": false,
  "todo": false
}
```

注意：该接口**只能发给个人**（`recivers` 是人员列表），不能发到群。
应用 `bfecc84f8673716951bcdc84977eba36` 有此接口权限。

## 五、当前已打通的部分（不依赖上述修复）

机器人「外部回调」接收群消息 → 本地大模型，已全链路验证可用。

- 回调地址：`http://192.168.2.19:17173/callback`
- 请求方式：`POST`，`Content-Type: application/json`
- 校验：请求头 `secret` 明文比对（不是签名）
- OA 对同一条消息会**并发推送两次**（间隔 7~12ms），`dbgRequestId` 每次不同，
  去重需用 `会话ID + 触发人 + 触发内容` 组合 + 时间窗

回调请求体示例（参数名由机器人「入参设置」决定）：

```json
{
  "触发内容": "@产品Agent  你好",
  "触发人": "1268626841441894415",
  "触发群组": "1783932761900000001",
  "消息来源": 1,
  "对话人": "1268626841441894415",
  "@人员列表": ["1796378010700005235"],
  "消息内容": "{\"dt\":[{\"txt\":{\"v\":\":@1796378010700005235;  你好\"}}],\"scid\":\"1268626837188870150\",...}",
  "robotToken": "RenJaCNvI5o27IT_r5yLYgQXH0BeVXA_SmErIZcmxvI=",
  "robotCid": 10002,
  "robotUid": 1796378010700005235,
  "robotName": "产品Agent",
  "dbgRequestId": "6df45676-...",
  "ext": ""
}
```

`消息内容` 是嵌套 JSON，其中 `scid` 为会话 ID。

## 六、参考文档

| 文档 | 地址 |
|---|---|
| 开放平台调用 IM 接口 | https://im.weaver.com.cn/web/#/46/7826 |
| 机器人对接第三方推送消息到 IM | https://im.weaver.com.cn/web/#/46/7860 |
| 发送单聊/群聊消息 | https://im.weaver.com.cn/web/#/46/7863 |
| 发送消息接口文档 | https://im.weaver.com.cn/web/#/44/6637 |
| 机器人回调功能 | https://im.weaver.com.cn/web/#/46/7248 |
| 群创建机器人推送消息 | https://im.weaver.com.cn/web/#/46/7102 |

文档站是 ShowDoc，可通过 API 拉取原文：
`https://im.weaver.com.cn/server/index.php?s=/api/page/info&page_id=<PAGE_ID>`

---

## 七、进阶：解锁「原生气泡引用（rMsgId）+ Markdown 渲染（txtAsMK）」

当前使用的 `/api/em/msg/toim/robot/sendMsg` 仅支持纯文本（`type: 0`）和 `atUser`，不支持原生引用消息也不支持 Markdown 渲染。

泛微官方文档 7863（发送单聊/群聊消息）提供的 **`/api/em/msg/toim/send/sendGroupMsg`** 同时原生支持：
- **`rMsgId`**：原生气泡引用回复（直接引用群里某条消息）
- **`txtAsMK: 1`**：原生 Markdown 渲染（250801 基线起支持，当前私有化版本 `10.0.2026.0201.01` 已覆盖）
- **`robotToken`**：以机器人身份发言
- **`atUsers`**：原生 `@` 指定人员

### 1. 运维在 `ecology10` 库补录接口（参考官方文档 7826）

先检查是否已存在，避免重复插入：

```sql
SELECT ID, API_NAME, API_PATH, classification_id
FROM ecology10.open_api_info
WHERE API_PATH IN (
  '/api/em/msg/toim/send/sendGroupMsg',
  '/api/em/msg/toim/msg/getUserMsg'
);
```

若查不到，则参考表内已有 `emmsg` 记录的 `classification_id` / `service_name` 补录（ID 请替换为未占用的雪花 ID）：

```sql
-- 1) 发送群聊消息（支持 rMsgId 原生引用 + txtAsMK:1 Markdown + robotToken）
INSERT INTO ecology10.open_api_info (
  ID, api_status, CREATE_TIME, UPDATE_TIME,
  API_NAME, API_PATH, api_version,
  API_TYPE, API_TYPE_NAME, classification_id,
  delete_type, creator, tenant_key, service_name, data_id
) VALUES (
  1211003481465634901, '1', NOW(), NOW(),
  '发送群聊消息(IM)', '/api/em/msg/toim/send/sendGroupMsg', 'V1',
  'emmsg', '工作消息', 1128368151559192577,
  0, -1, 'all_teams', 'weaver-em-msg-service', 'weaver-open-gateway.properties'
);

-- 2) 可选：拉取群消息（用于普通 @ 回调未带 msgId 时反查触发消息的 ID 以实现原生引用）
INSERT INTO ecology10.open_api_info (
  ID, api_status, CREATE_TIME, UPDATE_TIME,
  API_NAME, API_PATH, api_version,
  API_TYPE, API_TYPE_NAME, classification_id,
  delete_type, creator, tenant_key, service_name, data_id
) VALUES (
  1211003481465634902, '1', NOW(), NOW(),
  '拉取群聊消息(IM)', '/api/em/msg/toim/msg/getUserMsg', 'V1',
  'emmsg', '工作消息', 1128368151559192577,
  0, -1, 'all_teams', 'weaver-em-msg-service', 'weaver-open-gateway.properties'
);
```

### 2. 应用管理重新勾选授权

执行 SQL 后，进入 **后台 → 开放平台 → 应用管理**，找到对应应用，**勾选新增的「发送群聊消息(IM)」（及可选的「拉取群聊消息(IM)」）→ 保存**，刷新网关白名单缓存即可调用。

### 3. 调用格式（`sendGroupMsg`）

```http
POST http://192.168.2.241:10600/papi/openapi/api/em/msg/toim/send/sendGroupMsg?access_token=<TOKEN>
Content-Type: application/json

{
  "robotToken": "<来源群 robotToken>",
  "groupId": "1796724001900000001",
  "rMsgId": "1796815700500073219",
  "txt": "**已处理完毕**",
  "txtAsMK": 1,
  "atUsers": [{ "cid": "1268626837188870150", "uid": "1268626841441894415" }]
}
```
