# CASP - Crypto Asset Service Platform

受监管的数字资产交易平台，RFQ-only / Order Transmission 商业模式。

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 启动本地基础设施（PostgreSQL, Redis, Kafka, MinIO, Grafana）
pnpm docker:dev

# 3. 复制环境变量
cp .env.example .env
# 编辑 .env，填写必要的配置

# 4. 运行数据库迁移
pnpm db:migrate

# 5. 启动所有服务（开发模式）
pnpm dev
```

## 项目结构

```
casp/
├── packages/
│   ├── shared/          # 共享枚举、类型、DTO、Kafka Topics
│   ├── database/        # 数据库迁移脚本（SQL）
│   └── common/          # 公共 NestJS 模块
├── services/            # 16个后端微服务（M5-M20）
│   ├── config-service/  # M20 - 第一个开发，所有服务依赖
│   ├── iam-service/     # M5
│   ├── ledger-service/  # M10 - 核心
│   └── ...
├── apps/                # 前端应用
│   ├── web-portal/      # M1 - React/Next.js
│   ├── admin-console/   # M3
│   └── trader-console/  # M4
├── docker/              # 本地开发 Docker Compose
├── database/            # SQL Schema 文件（60张表）
└── .github/workflows/   # CI/CD
```

## 服务端口约定

| 服务 | 端口 |
|---|---|
| API Gateway | 3000 |
| IAM Service (M5) | 3005 |
| KYC Service (M6) | 3006 |
| Address Service (M7) | 3007 |
| Onchain Monitor (M8) | 3008 |
| Transfer Service (M9) | 3009 |
| Ledger Service (M10) | 3010 |
| Risk Service (M11) | 3011 |
| RFQ Service (M12) | 3012 |
| Authorization Service (M13) | 3013 |
| OMS Service (M14) | 3014 |
| Execution Service (M15) | 3015 |
| Recon Service (M16) | 3016 |
| Audit Service (M17) | 3017 |
| Notification Service (M18) | 3018 |
| Monitoring Service (M19) | 3019 |
| Config Service (M20) | 3020 |

## 本地开发工具 UI

| 工具 | URL |
|---|---|
| Kafka UI | http://localhost:8080 |
| Grafana | http://localhost:3030 (admin/admin) |
| MinIO Console | http://localhost:9001 |
| Mailhog (邮件测试) | http://localhost:8025 |
| Prometheus | http://localhost:9090 |

## 技术栈

- **后端**: NestJS (TypeScript)
- **移动端**: React Native
- **数据库**: PostgreSQL 15+（阿里云 RDS）
- **缓存**: Redis（阿里云 Tair）
- **消息队列**: Apache Kafka（阿里云 MSE）
- **Custody**: Fireblocks
- **KYC**: Sumsub
- **部署**: 阿里云 ACK (Kubernetes)

## 开发规范

- 所有余额变更必须经过 Ledger Service，不可绕过
- 所有交易必须经过完整控制链：RFQ → Quote → Auth → OMS → Execution
- `ledger_entries` 和 `audit_events` 表物理不可变（数据库 Rule 保护）
- 高风险配置变更需要 `approvalRef`
- 内部员工账号必须启用 MFA + IP 白名单
