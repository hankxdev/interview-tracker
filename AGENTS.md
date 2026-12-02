# AGENTS.md

Agent 在本仓库工作的约定。必须遵守，不要违反。

## 硬性规则

- **不要 push**。`git push` 由用户自己执行；agent 只负责 `git commit`。push 后 Cloudflare 会自动部署到生产（`hunting.momane.com`）。
- Commit message 用 Conventional Commits（`feat`/`fix`/`chore`），英文。

## 技术栈

- 后端：`src/worker.js`，原生 Cloudflare Worker（`fetch` + D1 binding），无框架。
- 前端：`public/app.js` 纯 vanilla JS 单文件（约 1900 行），`<script type="module">` 引入，无框架无构建步骤。
- 本地：`dev_server.py`，零依赖 Python `http.server` + SQLite（`.local/dev.db`）。
- 生产：Cloudflare Workers + D1，Cloudflare Access（Zero Trust）认证。

## 常用命令

- 本地起服务：`python dev_server.py`（启动时自动 apply `migrations/*.sql` 建表）
- JS 语法检查：`node --check public/app.js` / `node --check src/worker.js`
- 测试：`python -m unittest tests.test_api`
- 查 D1 迁移状态：`npx wrangler d1 migrations list interview-track-db --remote`

## 关键坑（务必记住）

1. **D1 migration 不会随部署自动执行**。本地 `dev_server.py` 会自动 apply，但生产 D1 必须手动 `npx wrangler d1 migrations apply interview-track-db --remote`。新增 `.sql` 迁移后记得手动 apply，否则生产报 `D1_ERROR: no such table`。
2. **行尾**：`.gitattributes` 已强制 LF（`* text=auto eol=lf`），不要改回 CRLF。
3. **时区**：`todayStr()` 用本地时间构造（`getFullYear`/`getMonth`/`getDate`），不要用 `toISOString().slice(0, 10)`——UTC 在 GMT+8 凌晨 0–8 点会偏成前一天。
4. **`.workbuddy/` 已 gitignore**，是工作数据，不要提交、不要删除。

## 前端约定

- 所有 bottom-sheet 走 `openSheet(html, opts)` 单入口。
- 关闭语义：用户主动关闭走 `requestCloseSheet()`（尊重 `sheetGuard` 脏检查）；程序内保存/删除/导入后强制关闭走 `closeSheet()`。
- `sheetGuard = { confirmOnClose, dirty, dirtySelector }`：
  - `confirmOnClose: true` → 点 backdrop 不关闭，必须显式关。
  - `dirtySelector` 可选，只让匹配的输入框计入"未保存"。detail sheet 只 `#detailNotes` 算 dirty，因为步骤/状态/面试日期编辑都是即时落库的。
- 列表渲染：`renderJobsGrid` 把 closed（`rejected`/`ghosted`/`withdrawn`）单独分组放底部；默认排序按 `applied_at` 降序。
- 日期输入框聚焦且为空时自动填今天（`sheetPanelEl` 的 `focusin` 委托）。

## 数据流

- cloud 模式：前端 `store` 通过 `/api/*` 读写 D1，`refresh()` 用服务器返回覆盖 localStorage 缓存。
- **数据以 D1 为准，localStorage 只是缓存**。服务器返回空列表会清空本地缓存——之前出过"migration 后数据被清空"的事故。
