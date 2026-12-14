# ADR-0001: SQLite 作为主库并由本地 Worker 独占读写

- **状态**：已采纳
- **日期**：2026-12-01

## 背景

系统为单机自用/小团队部署，每天处理几十至几百条 `CandidateItem` 与若干 `Job`，需要一个零运维、支持断点续传和全局店铺去重的持久化存储。单进程持有数据库写权限，避免不同进程竞争任务和设备调度。

## 决策

1. 业务主库采用单一 SQLite 文件（`data/shangjia.db`）。
2. 数据库文件由本地 Node.js/TypeScript Worker 进程内的 `TaskStore` 模块**独占打开与读写**，建连时强制开启 `PRAGMA journal_mode = WAL;` 与 `PRAGMA busy_timeout = 5000;`。
3. Worker 在进程内派发任务和提交阶段状态。看板直接读取当前状态和证据。见 [现行模块接口](../project-architecture.md)。

## 取舍与后果

- Worker 集中管理业务数据，单机部署无需额外维护数据库服务。
- 多机 Worker 部署需要重新评估存储方案。
