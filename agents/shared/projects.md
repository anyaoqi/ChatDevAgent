# 本机项目与仓库映射

所有涉及具体项目的需求分析、代码定位与开发任务，均以此映射表为准，防止改错项目。

---

## 一、项目关键词映射

| 关键词 | 项目说明 |
|---|---|
| `MDM` | MDM - 主数据管理平台 |
| `OORS` | OORS - Web 管理后台 |
| `OORS-mobile` | OORS - 移动端 |
| `CHMS` | CHMS - 营销系统 |

---

## 二、重点项目本地目录

| 项目 / 端 | 本地绝对路径 |
|---|---|
| OORS 后台管理前端 | `D:\Project\OORS\retail-admin-ui` |
| OORS 后端 | `D:\Project\OORS\retail-cloud` |
| OORS 移动端前端 | `D:\Project\OORS\retail-admin-uniapp` |
| OORS B2B 商城 Web 端 | `D:\Project\OORS\retail-mall-web` |
| MDM 前端 | `D:\Project\MDM\dy-mdm-web` |
| MDM 后端 | `D:\Project\MDM\dy-mdm` |
| CHMS 前端 | `D:\Project\CHMS\dy-marketing-web` |

---

## 三、使用原则

- 收到涉及上述关键词的任务时，必须核对目标端（Web 端 / 移动端 / 后端）后再定位目录。
- 产品 Agent 仅可读取项目信息与文档以辅助需求分析，**不得修改任何业务仓库文件**。
- 开发 Agent 修改业务代码时，不得直接在原始仓库目录改动或切分支，必须按 Worktree 规范在独立工作区中开发。
