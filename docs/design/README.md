# 设计背景与早期方案

本目录保存项目早期方案、设计推导和仍有参考价值的实现想法，用于理解当前决策的来源。

这些文档不是当前代码或稳定协议的真源，其中的示例目录、类名、实现步骤和路线图可能已经被后续重构替代。阅读顺序建议：

1. [平台总览](../overview.md)：当前定位、总体架构和文档导航；
2. [功能状态](../feature-status.md)：当前已实现、部分实现和待实现事实；
3. [协议索引](../protocols/README.md)：当前稳定边界和代码真源；
4. [pi 集成映射](../integrations/pi.md)：pi 1.10.0 的当前实现关系；
5. [核心机制](../concepts/conversation-scope.md)与[操作指南](../guides/cli-one-shot.md)：当前实现的解释和使用方式；
6. 本目录：历史背景、方案推导和设计参考。

## 文档

| 文档 | 定位 |
|------|------|
| [01-architecture.md](./01-architecture.md) | 多用户隔离、存储和早期整体架构方案 |
| [02-config.md](./02-config.md) | 全局/用户配置、凭据组合和热重载方案 |
| [03-platform.md](./03-platform.md) | 渠道接入、飞书适配和命令交互方案 |
| [04-pi-one-shot-mode.md](./04-pi-one-shot-mode.md) | pi 一次性、Print、JSON、RPC 模式的早期调研；其中当前产品描述不作为规范 |
| [05-complete-user-home-sandbox.md](./05-complete-user-home-sandbox.md) | 完整 User Home 执行环境的未来边界与当前过渡限制 |
| [06-linux-os-user-isolation.md](./06-linux-os-user-isolation.md) | Linux 系统用户隔离模式（每用户 UID Worker + 全局 Key 代理 + `0700` 家目录）架构与实施蓝图 |

只有已经被替代、仅用于追溯决策的方案才进入本目录；当前有效的机制说明放在 `docs/concepts/`，操作说明放在 `docs/guides/`。当这里的描述与当前协议、功能矩阵或代码冲突时，以 `docs/protocols/`、`docs/feature-status.md` 和代码为准。
