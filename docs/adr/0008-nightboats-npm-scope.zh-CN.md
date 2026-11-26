# Nightboat npm scope

状态：已被 [ADR-0012](0012-alexlikevibe-npm-scope.md) 取代——`nightboats` npm 账号失去发布权后，scope 现为 `@alexlikevibe`。

connector 首次 npm 发布之前，npm 账号与组织以 `nightboats` 身份创建，而非复用 GitHub 源码托管命名空间 `iefnaf`。因此公开包是 `@nightboats/sig`，而 GitHub 仓库 URL 与部署标识保持不变。选择 npm 自有的 scope 避免了「`iefnaf` 拥有该 npm 组织」的暗示，并使包发布独立于源码恰好在哪托管。
