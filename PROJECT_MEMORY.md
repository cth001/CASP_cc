# CASP 项目记忆文件
> **用途**：每次会话开始时，先读取此文件，了解项目全貌、当前进度和待办事项。
> **最后更新**：2026-04-07
> **研发规划文档**：`CASP_研发规划_RnD_Development_Plan.docx`

---

## 一、项目概述

**CASP**（Crypto Asset Service Platform）是一个受监管的数字资产交易平台。

| 属性 | 说明 |
|---|---|
| 商业模式 | RFQ-only / Order Transmission（非自营交易） |
| 目标用户 | 个人客户 + 机构客户（admin/operator/approver 三角色模型） |
| 监管要求 | KYC/KYB via Sumsub，审计记录保留 ≥ 5 年，RBAC 细粒度权限 |
| 核心原则 | Channel 层仅展示，不写 Ledger；Ledger 是资产所有权唯一真实来源 |
| MVP 排除项 | 法币通道、订单簿交易、杠杆/衍生品、客户 API、手动 Ledger 调整执行 |

---

## 二、架构分层（4层）

```
┌─────────────────────────────────────────────────────────────────┐
│  Layer 1: Channel Layer（展示层，不写 Ledger/Chain）              │
│  M1 Web Portal · M2 Mobile App · M3 Admin Console · M4 Trader  │
├─────────────────────────────────────────────────────────────────┤
│  Layer 2: Core Service Domain（核心业务逻辑）                     │
│  M5 IAM · M6 KYC · M7 Address · M8 Onchain · M9 Transfer        │
│  M10 Ledger · M11 Risk · M12 RFQ · M13 Auth · M14 OMS · M15 Exec│
├─────────────────────────────────────────────────────────────────┤
│  Layer 3: Control & Governance（监控合规）                        │
│  M16 Reconciliation · M17 Audit · M18 Notification              │
├─────────────────────────────────────────────────────────────────┤
│  Layer 4: Infrastructure（基础设施）                              │
│  M19 Monitoring/SIEM · M20 Config/Feature Flag                  │
└─────────────────────────────────────────────────────────────────┘
```

**核心控制链**（严格顺序，不可跳过）：
```
RFQ Request → Quote（TTL 60s）→ Risk Pre-check → Authorization（PIN）
→ Ledger Freeze → OMS Order → Execution Router → LP执行 → Ledger Settlement
```

**资金存入链**：
```
Onchain Monitor检测 → Transfer Service记录 → Ledger pending_deposit
→ 确认数达到阈值 → Ledger available
```

**提现链**：
```
客户请求 → Risk Engine → Ledger pending_withdrawal → Custody广播
→ Onchain Monitor → Ledger 最终扣减
```

---

## 三、20个模块速查

### Layer 1: Channel Layer
| ID | 模块 | 核心职责 | 关键约束 |
|---|---|---|---|
| M1 | Client Web Portal | 客户注册/登录/KYC/RFQ交易/存提款 | 仅调用API，不直接操作Ledger |
| M2 | Mobile App | iOS/Android，功能与Web Portal对等 | 设备绑定、生物识别、推送通知 |
| M3 | Admin Console | 内部Ops/Risk/Finance/Audit操作台 | 6大功能域，角色权限隔离 |
| M4 | Trader Console | 交易员RFQ队列管理、手动定价、AI协作 | 不能绕过OMS直接执行 |

### Layer 2: Core Service Domain
| ID | 模块 | 核心职责 | 关键设计点 |
|---|---|---|---|
| M5 | IAM | 统一身份与访问控制 | RBAC多维权限，MFA强制，机构三角色模型 |
| M6 | KYC/Suitability | KYC/KYB流程编排 | Sumsub集成，内部状态机 |
| M7 | Address Manager | 存款地址生成/分配/生命周期 | 每客户/链/资产独立地址，废弃地址处理 |
| M8 | Onchain Monitor | 链上交易监控，确认数跟踪 | 多链支持，终局性检测 |
| M9 | Transfer Service | 存提款业务对象编排，状态机枢纽 | 存款9态，提现10态，异常处理 |
| M10 | Balance & Ledger | **资产所有权唯一真实来源** | available/frozen/pending_deposit/pending_withdrawal/pending_onchain |
| M11 | Risk & Limit Engine | 统一风控决策（4个控制点） | ALLOW/DENY/ON_HOLD/REVIEW_REQUIRED/LIMIT_EXCEEDED |
| M12 | RFQ & Quote | RFQ接收，Quote生成（TTL/手续费） | Quote状态机7态，定价快照不可变 |
| M13 | Trade Authorization | 独立授权控制（PIN验证） | 每个Quote只能有一条有效授权路径 |
| M14 | OMS | 订单生命周期管理 | 订单状态机12态，严格链路执行 |
| M15 | Execution Router | LP路由与执行 | MVP单LP，超时/失败自动切换，部分成交处理 |

### Layer 3: Control & Governance
| ID | 模块 | 核心职责 | 关键约束 |
|---|---|---|---|
| M16 | Reconciliation | 多来源对账（链/Transfer/Ledger/执行/钱包） | 8类差异，破案生命周期，MVP不能直接执行调整 |
| M17 | Audit & Reporting | 审计证据汇聚、报告生成、导出控制 | 5类审计，保留≥5年，Ops不能导出 |
| M18 | Notification | 多渠道通知（邮件/推送/App内/SMS/Webhook） | 英语+菲律宾语，敏感内容脱敏，机构角色路由 |

### Layer 4: Infrastructure
| ID | 模块 | 核心职责 | 关键设计点 |
|---|---|---|---|
| M19 | Monitoring/SIEM | 系统/安全/业务异常监控，告警 | 4级严重度，HIGH/CRITICAL自动创建事件 |
| M20 | Config/Feature Flag | 集中配置管理，功能开关，系统模式 | 版本控制+回滚，4种系统模式，高风险变更需审批 |

---

## 四、研发阶段计划

| 阶段 | 时间 | 核心交付 | 状态 |
|---|---|---|---|
| Phase 0 | W1-6 | IAM、Config Layer、CI/CD、Dev环境 | ⬜ 未开始 |
| Phase 1 | W7-18 | Ledger、Risk、RFQ/OMS/Execution、Address/Transfer | ⬜ 未开始 |
| Phase 2 | W15-22 | Admin Console、Reconciliation、Audit、KYC集成 | ⬜ 未开始 |
| Phase 3 | W19-26 | Web Portal、Mobile App、Trader Console、Notification | ⬜ 未开始 |
| Phase 4 | W27-32 | Monitoring全量、安全审计、UAT、上线 | ⬜ 未开始 |

**总工期**：约 32 周（8个月）

---

## 五、关键技术决策（已确认 ✅）

| 决策点 | 选型 | 状态 | 理由/备注 |
|---|---|---|---|
| 后端框架 | **NestJS**（TypeScript）| ✅ 已确认 | 快速迭代，强类型，生态丰富；后期性能瓶颈服务可用Go重写 |
| 移动端 | **React Native** | ✅ 已确认 | 与Web共享TS代码和组件逻辑，招聘更容易 |
| 云服务商 | **阿里云 / 私有部署** | ✅ 已确认 | 注意使用阿里云对应服务替代AWS服务（见下方映射表） |
| Custody | **Fireblocks** | ✅ 已确认 | MPC钱包，API完善，合规报告齐全，支持菲律宾监管场景 |
| 主数据库 | **PostgreSQL 15+**（阿里云RDS）| ✅ 已确认 | ACID事务，行级安全，JSONB；使用阿里云RDS托管 |
| 缓存 | **Redis Cluster**（阿里云Tair/Redis）| ✅ 已确认 | 会话、限速、配置缓存、Feature Flag |
| 消息队列 | **Apache Kafka**（阿里云MSE Kafka）| ✅ 已确认 | 事件溯源，审计事件流，跨服务异步通信 |
| KYC Provider | **Sumsub** | ✅ 已确认 | PRD明确指定 |
| 前端 | **React 18 + TypeScript** | ✅ 已确认 | Web Portal / Admin Console / Trader Console 共用组件库 |
| 容器编排 | **Kubernetes**（阿里云ACK）| ✅ 已确认 | 阿里云容器服务ACK，多可用区部署 |
| 密钥管理 | **阿里云KMS**（+ Vault可选）| ✅ 已确认 | API密钥、数据库凭证；优先用阿里云原生KMS |
| 监控 | **Prometheus + Grafana + 阿里云SLS** | ✅ 已确认 | 指标用Prometheus/Grafana，日志用阿里云日志服务SLS |
| CDN / 对象存储 | **阿里云OSS + CDN** | ✅ 已确认 | 静态资源、KYC文件存储、报告存储 |

### 阿里云服务映射表

| AWS 服务 | 阿里云对应服务 | 用途 |
|---|---|---|
| RDS PostgreSQL | 阿里云RDS for PostgreSQL | 主数据库 |
| ElastiCache Redis | 阿里云Tair / Redis企业版 | 缓存 |
| MSK (Kafka) | 阿里云MSE Kafka | 消息队列 |
| EKS | 阿里云ACK（容器服务）| Kubernetes |
| KMS | 阿里云KMS | 密钥管理 |
| CloudWatch / ELK | 阿里云SLS（日志服务）+ ARMS | 监控/日志 |
| S3 | 阿里云OSS | 对象存储 |
| CloudTrail | 阿里云ActionTrail | 操作审计 |
| WAF | 阿里云WAF | Web防火墙 |
| SES | 阿里云邮件推送（DirectMail）| 邮件通知 |

---

## 六、PRD文档清单

所有PRD文件位于 `/uploads/` 目录，已全部读取分析完毕。

| 文件 | 状态 |
|---|---|
| PRD_模块_1：Client_Web_Portal.pdf | ✅ 已分析 |
| PRD_模块_2：Mobile_App.pdf | ✅ 已分析 |
| PRD_模块_3：Admin_Console.pdf | ✅ 已分析 |
| PRD_模块_4：Internal_Trader__Agent_Console.pdf | ✅ 已分析 |
| PRD_模块_5：IAM__Identity__Access_Management.pdf | ✅ 已分析 |
| PRD_模块_6：KYC__Suitability_Orchestrator.pdf | ✅ 已分析 |
| PRD_模块_7：Address_Manager.pdf | ✅ 已分析 |
| PRD_模块_8：Onchain_Monitor.pdf | ✅ 已分析 |
| PRD_模块_9：Transfer_Service.pdf | ✅ 已分析 |
| PRD_模块_10：Balance__Ledger_Service.pdf | ✅ 已分析 |
| PRD_模块_11：Risk__Limit_Engine.pdf | ✅ 已分析 |
| PRD_模块_12：RFQ__Quote_Service.pdf | ✅ 已分析 |
| PRD_模块_13：Trade_Authorization_Service.pdf | ✅ 已分析 |
| PRD_模块_14：OMS__Order_Management_Service.pdf | ✅ 已分析 |
| PRD_模块_15：Execution_Router__LP_Adapter.pdf | ✅ 已分析 |
| PRD_模块_16：Reconciliation_Engine.pdf | ✅ 已分析 |
| PRD_模块_17：Audit__Reporting_Service.pdf | ✅ 已分析 |
| PRD_模块_18：Notification_Service.pdf | ✅ 已分析 |
| PRD_模块_19：Monitoring__Alerting__SIEM.pdf | ✅ 已分析 |
| PRD_模块_20：Configuration__Feature_Flag__System_Control_Layer.pdf | ✅ 已分析 |

---

## 七、当前会话记录

| 日期 | 主要工作 |
|---|---|
| 2026-04-07 | 读取全部20个PRD模块，生成研发规划文档（CASP_研发规划_RnD_Development_Plan.docx），建立项目记忆文件，确认技术选型 |

---

## 八、下一步待办

1. ~~**确认技术选型**~~ ✅ 已完成（2026-04-07）
2. **Phase 0 启动** — 搭建 monorepo 项目骨架、CI/CD、数据库迁移框架
3. **M20 Config Layer 开发** — 最优先，所有其他模块依赖它
4. **M5 IAM 开发** — Config Layer 完成后立即启动
5. **数据库 Schema 设计** — Ledger 表结构是关键，需要专项评审（建议下一步做）

> 参考文件：`IMPLEMENTATION_STATUS.md`（实现进度追踪）
