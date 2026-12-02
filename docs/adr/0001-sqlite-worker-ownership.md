# ADR-0001: SQLite 作为主库并由本地 Worker 独占读写

- **状态**：已采纳
- **日期**：2026-12-01

## 背景

系统为单机自用/小团队部署，每天处理几十至几百条 `CandidateItem` 与若干 `Job`，需要一个零运维、支持断点续传和全局店铺去重的持久化存储。n8n 默认无官方内置 SQLite 节点，若 n8n 容器与本地 Midscene Worker 同时直连同一 `.db` 文件，跨进程写入极易触发 `SQLITE_BUSY (database is locked)`。

## 决策

1. 业务主库采用单一 SQLite 文件（`data/shangjia.db`），与 n8n 自带运行库隔离。
2. 数据库文件由本地 Node.js/TypeScript Worker 进程内的 `TaskStore` 模块**独占打开与读写**，建连时强制开启 `PRAGMA journal_mode = WAL;` 与 `PRAGMA busy_timeout = 5000;`。
3. Worker 通过内部 HTTP 接受任务操作。飞书网关独立存储收件箱和卡片绑定，并通过通用任务接口与 Worker 交互，n8n 只访问飞书网关。见 [现行模块接口](../project-architecture.md)。

## 取舍与后果

- **收益**：零数据库运维成本；单文件易于备份迁移；彻底消除跨进程 SQLite 文件锁冲突；`TaskStore` 成为清晰的可测接缝，便于离线单元测试。
- **代价**：Worker 需多维护 4–5 个内部 CRUD 路由；若未来横向扩展到多机 [n8n Queue Mode](https://docs.n8n.io/deploy/host-n8n/configure-n8n/scaling/enable-queue-mode) 与多机 Worker，再将 `TaskStore` 内部实现切换为 PostgreSQL，外部契约不变。
