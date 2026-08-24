# dsh-tier-router

面向 DeepSeek Harness 的分层模型路由与角色化编排插件。按任务难度选择强档或低成本档，并通过确定性守卫控制高风险操作和子代理权限。

## 功能

- 自动分层路由：计划和复杂决策使用强档，日常实现使用低成本档。
- 会话级控制：支持 `auto`、`strong`、`cheap`、`delegated` 和 `off`，不同会话互不影响。
- 模型回退与思考强度：每档可配置 provider、model、effort 和有序 fallback。
- 角色化编排：提供 `explorer`、`implementer`、`analyst`、`verifier` 四种内建角色。
- 批次管理：支持有界并发、token/超时预算、状态查询、取消和 fallback 诊断。
- 确定性安全：限制角色工具和本地读写范围，阻止高危命令、敏感路径及 scope 逃逸。
- 峰谷调度：按实际 provider、时间窗口和会话覆盖决定等待，支持配置中转 provider。
- WebUI 配置：可视化设置模型档位、回退链、子代理策略、编排预算和峰谷规则。
