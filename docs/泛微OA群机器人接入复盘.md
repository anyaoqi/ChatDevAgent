# 泛微 OA 群机器人接入本地大模型 —— 复盘总结

环境：泛微 E10 私有化部署 `192.168.2.241`，本地机器 `192.168.2.19`
周期：2026-12-07
最终状态：**全链路打通**（群消息 → 本地大模型 → 回推群）

---

## 一、最终架构

```
群成员 @产品Agent
   ↓ OA POST（请求头 secret 明文校验）
http://192.168.2.19:17173/callback   ← 本地中转服务 weaver-ai-bot.js
   ↓ 去重 + 提取问题
本地 Magpie 大模型 http://127.0.0.1:3425/v1
   ↓ 生成回答
签名回推 → POST 192.168.2.241:10600/papi/openapi/api/em/msg/toim/robot/sendMsg
   ↓
群消息
```

## 二、最终可用配置

| 项 | 值 |
|---|---|
| 服务文件 | `D:\Project\ai-native-dev\weaver-ai-bot.js` |
| 回调地址 | `http://192.168.2.19:17173/callback` |
| 回调 secret | `wv_cb_8f3a2d9c7e1b4f60a5d2`（请求头 `secret`，明文） |
| OAuth2 地址 | `http://192.168.2.241:20600/papi/openapi/oauth2/...` |
| 业务接口地址 | `http://192.168.2.241:10600/papi/openapi/api/...` |
| corpId | `52966bce2614a345c925fd1c1885709b` |
| appKey / appSecret | `f29549787b423433265f5c63ced9ed80` / `9d13186ab707c000181fa9d754b98c1e` |
| 机器人 webhook token | `RenJaCNvI5o27IT_r5yLYsDtN8TSz1QP_cN3tCv8gaU=` |
| 机器人签名密钥 | `ET288bf4f4683851ddabf93e2376397ed0` |
| 机器人 uid | `1796378010700005235` |
| 大模型 | Magpie `http://127.0.0.1:3425/v1`，密钥 `magpie` |
| 事件订阅 | 仅「群组中@机器人事件」 |

## 三、最终可用接口

### 1. 获取 access_token（两步 OAuth2）

```bash
# 换 code（corpid 必须小写）
POST http://192.168.2.241:20600/papi/openapi/oauth2/authorize
corpid=xxx&response_type=code&state=xxx

# 换 token（不支持 client_credentials）
POST http://192.168.2.241:20600/papi/openapi/oauth2/access_token
app_key=xxx&app_secret=xxx&grant_type=authorization_code&code=xxx
```

`expires_in = 7200`，`refreshToken` 有效期 24 小时。

### 2. 机器人回推群消息

```
POST http://192.168.2.241:10600/papi/openapi/api/em/msg/toim/robot/sendMsg
     ?access_token=<TOKEN>&sign=<SIGN>&timestamp=<毫秒>
Content-Type: application/json

{
  "user": { "uid": "1268626841441894415", "tenantKey": "t8sjbjsg8a" },
  "token": "RenJaCNvI5o27IT_r5yLYsDtN8TSz1QP_cN3tCv8gaU=",
  "type": 0,
  "txt": "消息内容",
  "atUser": [{ "cid": "...", "uid": "..." }]
}
```

签名算法（**官方文档未写明的关键点**）：

```
sign = urlEncode( base64url( HMAC-SHA256( key=密钥, msg=timestamp + "\n" + 密钥 ) ) )
```

base64 必须用 **URL-Safe 变体**：`+` → `-`，`/` → `_`。用标准 base64 会一直报 `1613`。

### 3. 消息中心推送（发给个人，备用通道）

```
POST http://192.168.2.241:10600/papi/openapi/api/mc/msg/sendMsg?access_token=<TOKEN>

{
  "text": "...", "title": "...",
  "sender": { "tenantKey": "t8sjbjsg8a", "employeeId": 1268626841441894415, "name": "sysadmin" },
  "eventId": 8, "moduleId": 111,
  "recivers": [{ "employeeId": "1268626841441894415", "tenantKey": "t8sjbjsg8a" }],
  "entity": { "id": "业务ID", "name": "事项名称" },
  "channels": [1], "outMessage": false, "todo": false
}
```

只能发给个人，不能发群。应用 `bfecc84f8673716951bcdc84977eba36` 有此权限。

---

## 四、问题与解决方案

### 问题 1：token 接口路径找不到

**现象**：按惯例试 `/api/openapi/getAccessToken`、`/sapi/openapi/...` 全部 302/405。

**解决**：正确路径是 `/papi/openapi/oauth2/authorize` + `/papi/openapi/oauth2/access_token`。靠探测「哪些路径返回 `200008 access_token没传`」定位到 `/papi/openapi` 前缀。

**经验**：泛微私有化的开放平台网关前缀是 `/papi/openapi`，不是 `/api/openapi` 也不是 `/sapi`。

### 问题 2：`corpid` 大小写敏感

**现象**：`corpId=xxx` 报 `100003 corpId不能为空`。

**解决**：必须小写 `corpid`。

### 问题 3：不支持 `grant_type=client_credentials`

**现象**：报 `200003 code不能为空`。

**解决**：只能走 authorize → code → access_token 两步。

### 问题 4：业务接口端口搞错（浪费最多时间）

**现象**：所有业务接口在 20600 上都返回 `100010 应用没有权限访问该接口`。

**根因**：OAuth2 在 **20600**，业务接口在 **10600**。token 跨端口通用。

**解决**：业务接口改打 10600。

**经验**：`100010` 不一定是真的没权限，先确认端口对不对。

### 问题 5：`100010` 是一刀切，无法区分「没权限」和「路径错」

**现象**：用**完全不存在的路径** `/papi/openapi/zzz/yyy` + 有效 token，也返回 `100010`。

**根因**：网关按应用授权的 `api_path` 做**精确白名单匹配**，未命中一律 100010。

**教训**：**在 10600 上猜路径毫无意义**——猜错和没权限返回同一个码。必须从应用管理拿到真实的 `api_path`。

### 问题 6：404 和 100010 的区别（我一度表述混乱）

**现象**：`/papi/openapi/api/openapi/sapi/.../robot/sendMsg` 返回 Spring 404，其他变体返回 100010。

**正确理解**：
- `100010` = 网关拒绝（路径不在白名单）
- `404 Not Found` = 网关放行了，但后端服务没这条路由

**教训**：这两个码含义完全不同，不能混为一谈。404 反而说明「路径在白名单里」，是后端的问题。

### 问题 7：根因 —— 数据库里接口路径登记错误

**现象**：应用已勾选「机器人发送消息」，但调用就是不通。

**根因**：`ecology10.open_api_info` 表的 `api_path` 登记值与 IM 服务真实路由不符：

| 接口 | 登记值（错误） | 真实路由（正确） |
|---|---|---|
| 机器人发送消息 | `/api/openapi/sapi/em/msg/toim/robot/sendMsg` | `/api/em/msg/toim/robot/sendMsg` |
| 发送消息（工作消息） | `/api/em/msg/imAbility/conversation/sendMsg` | `/api/em/msg/imAbility/conversation/send` |

**解决**：官方文档《机器人对接第三方推送消息到IM》常见问题第 1 条直接给了修法：

```sql
update open_api_info
set api_path = '/api/em/msg/toim/robot/sendMsg'
where api_path = '/api/openapi/sapi/em/msg/toim/robot/sendMsg';

update open_api_info
set api_path = '/api/em/msg/imAbility/conversation/send'
where api_path = '/api/em/msg/imAbility/conversation/sendMsg';
```

**关键**：这个坑是**泛微的已知问题**，官方文档里有标准答案。遇到类似「已授权但报无权限」应该第一时间去翻官方文档的「常见问题」章节。

### 问题 8：SQL 在错误的库执行

**现象**：运维执行完 SQL，测试结果完全没变。

**根因**：文档写「在 eteams 库中执行」，但这台机器上表实际在 **ecology10 库**。

**解决**：改到 `ecology10` 库执行，并用 SELECT 确认当前值。

**教训**：文档说的库名不一定对。执行前先 `SELECT ... WHERE api_path LIKE '%...%'` 确认能查到行，执行后看影响行数。

### 问题 9：改完数据库还要重新挂载接口

**现象**：数据库已改对（SELECT 确认），但网关行为没变。

**解决**：官方文档强调必须在应用管理里走 **取消勾选该接口 → 保存 → 重新勾选 → 保存**，否则网关权限缓存不刷新。

**教训**：数据库改动 + 应用层重新授权，两步缺一不可。

### 问题 10：机器人接口报文格式和文档示例不一样

**现象**：用 `{robotToken, txt}` 报 `104 参数异常`。

**正确格式**（文档 6573）：

```json
{
  "user": { "uid": "...", "tenantKey": "..." },
  "token": "<webhook 地址那个 token>",
  "type": 0,
  "txt": "..."
}
```

**三个坑**：
- 字段名是 `token`，不是 `robotToken`（用错报 104）
- `token` 值用 **webhook 地址**那个（`RenJaCNvI5o27IT_r5yLYsDtN8TSz1QP_cN3tCv8gaU=`），不是回调里的 `robotToken`（`RenJaCNvI5o27IT_r5yLYgQXH0BeVXA_SmErIZcmxvI=`）——这两个是**不同的值**
- `user: {uid, tenantKey}` 必填

**诊断技巧**：用错误 token 值能区分错误类型——
- 空 token → `104 参数异常`
- 乱填 token → `1606 不存在机器人订阅关系`
- 正确 token → `1613 安全校验失败`（说明前面全对，只差签名）

### 问题 11：签名算法 —— base64 要用 URL-Safe

**现象**：按文档 7251 的算法试了 30+ 种组合（3 个密钥 × 6 种 key/msg 组合 × 多种编码），全部 `1613`。

**突破点**：发现 base64 必须用 **URL-Safe 变体**（`+`→`-`，`/`→`_`）。

```
sign = urlEncode( base64url( HMAC-SHA256( key=密钥, msg=timestamp + "\n" + 密钥 ) ) )
```

**同时摸清的校验规则**：
- 参数名必须是 `timestamp`（`timeStamp`/`ts`/`time` 报 `uri need timestamp param`）
- 必须是**毫秒**（秒会报 `uri param timestamp can't exceed 10 minutes`）
- 有效期 10 分钟

**教训**：文档没写明 base64 变体时，两种都要试。`1613` 是个笼统的「安全校验失败」，不区分签名错还是其他校验没过。

### 问题 12：IP 白名单对开放平台调用无效

**现象**：白名单填 `192.168.2.19`（我的机器），仍然 `1613`。

**根因**：请求经 10600 的 open-gateway 转发，IM 服务看到的客户端 IP 是**网关的 IP**，不是我的。

**替代方案**：
- 自定义关键词（要求消息内容包含关键词）
- 关键词填 6 个 `*`（文档说可跳过校验）
- 签名校验（最终采用）

### 问题 13：OA 对同一条消息并发推送两次

**现象**：每条群消息收到 2 个请求，间隔 7~12 毫秒，内容完全一样，只有 `dbgRequestId` 不同。

**解决**：`dbgRequestId` 每次不同不能当去重键，用 `会话ID + 触发人 + 触发内容` 组合 + 30 秒时间窗。

### 问题 14：机器人自问自答死循环（生产事故）

**现象**：勾了「群聊消息事件」（群内所有新消息都触发），机器人推回群的消息又触发回调，无限循环刷屏。

**解决**（两道防护）：
1. 忽略 `触发人 === 机器人 uid` 的消息
2. 事件订阅只勾「群组中@机器人事件」，取消「群聊消息事件」

**教训**：接入前必须先想清楚**回推的消息会不会再次触发回调**。先在本地用回放验证，再上真机。

### 问题 15：其他细节

| 问题 | 说明 |
|---|---|
| `access_token` 参数名 | 必须下划线。文档 7826 写的 `accessToken`（驼峰）会报 `200008 access_token没传` |
| `Content-Type: application/json` | 在 20600 的机器人接口上会触发网关 500（`server: wvs`），业务接口正常 |
| 文档站是 ShowDoc | 可用 API 拉原文：`https://im.weaver.com.cn/server/index.php?s=/api/page/info&page_id=<ID>`，目录用 `item_id=46` |
| 机器人 webhook 地址 vs robotToken | 两个不同的值，用途不同 |

---

## 五、排查方法论

### 1. 先分层定位，别急着猜

```
网络可达性 → 端口 → 网关权限(100010) → 路由(404) → 参数校验(104) → 业务校验(1613/1606)
```

每层的错误码不同，用**故意传错值**来区分：

| 传错什么 | 返回 | 说明 |
|---|---|---|
| 乱填 token | `1606 不存在机器人订阅关系` | token 校验层正常 |
| 空 token | `104 参数异常` | 参数校验层正常 |
| 正确 token | `1613 安全校验失败` | 前面的全对，只差签名 |

### 2. 官方文档的「常见问题」章节是宝藏

泛微把已知坑（数据库路径错、接口选不到）都写在文档底部。遇到「已授权但报无权限」这类问题，**直接翻文档最底部**。

### 3. ShowDoc API 可以直接拉全文

```
https://im.weaver.com.cn/server/index.php?s=/api/page/info&page_id=7860
https://im.weaver.com.cn/server/index.php?s=/api/item/info&item_id=46
```

比在浏览器里翻 SPA 页面快得多。

### 4. 私有化部署和云端文档不一致

文档示例用 `https://api.yunteams.cn/sapi/...`（云端），私有化是 `/papi/openapi/api/...`。**路径规范、端口、库名都可能不一样**，一切以实际环境探测为准。

---

## 六、遗留问题与注意事项

| 项 | 说明 |
|---|---|
| 会话接口未修 | `/api/em/msg/imAbility/conversation/send` 的 SQL 已执行，但未验证。它支持 `groups:[群ID]` + `targetType:2` 直接推群，可作机器人接口的备选 |
| 「发送群聊消息」接口 | 应用里可能选不到，需按文档 7826 用 INSERT 补录到 `open_api_info` |
| 刷屏消息 | 自问自答那几条还在群里，无删除接口，需手动清理 |
| 服务是前台进程 | 需手动启动，机器重启后要重新拉起 |
| 签名密钥 | `ET288bf4f4683851ddabf93e2376397ed0`，写在代码默认值里，生产环境建议改用环境变量 |
| 回答长度 | 提示词限制 300 字以内，未做硬性截断 |

---

## 七、参考文档

| 文档 | 地址 |
|---|---|
| 机器人对接第三方推送消息到 IM（含 SQL 修法） | https://im.weaver.com.cn/web/#/46/7860 |
| 发送消息接口文档（含 SQL 修法） | https://im.weaver.com.cn/web/#/44/6637 |
| 开放平台调用 IM 接口（含 INSERT 补录） | https://im.weaver.com.cn/web/#/46/7826 |
| 发送单聊/群聊消息 | https://im.weaver.com.cn/web/#/46/7863 |
| 机器人 webhook 接口调用 | https://im.weaver.com.cn/web/#/44/6573 |
| 机器人安全校验（签名算法） | https://im.weaver.com.cn/web/#/46/7251 |
| 机器人回调功能 | https://im.weaver.com.cn/web/#/46/7248 |
| 群创建机器人推送消息 | https://im.weaver.com.cn/web/#/46/7102 |

---

## 八、交付物

| 文件 | 说明 |
|---|---|
| `weaver-ai-bot.js` | 完整服务：回调接收 + 去重 + 调模型 + 签名回推 |
| `weaver-mc-sendmsg.ps1` | 消息中心推送测试脚本（发给个人） |
| `weaver-robot-test.ps1` | 机器人接口测试脚本 |
| `泛微OA群机器人接口修复说明.md` | 给运维的 SQL 修复说明 |
