# Alexlikevibe npm scope

状态：已接受。取代 [ADR-0008](0008-nightboats-npm-scope.md)。

持有 `@nightboats` scope 的 `nightboats` npm 账号被限制发布，阻塞了 `@nightboats/sig` 的发布（发到 0.1.1 为止）。scope 整体迁到 owner 的 `alexlikevibe` npm 身份：公开包变为 `@alexlikevibe/sig`，工作台包变为 `@alexlikevibe/protocol` / `@alexlikevibe/steward` / `@alexlikevibe/preview-machine`，而 GitHub 仓库 URL 与部署标识按 ADR-0008 保持不变。已发布的 `@nightboats/sig` 版本留在 registry 的死 scope 下；没有外部用户（按 ADR-0009），所以改名无需桥接版本——下一个 `v*` 标签以新名发布。历史记录（ADR-0002、ADR-0008、ADR-0009、connector-pi 设计笔记）保留旧 scope 名，遵循 ADR-0002 定下的约定。
