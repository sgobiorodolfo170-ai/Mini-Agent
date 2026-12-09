# Agent 协作约定

## 构建与打包：每次先清理旧残留

本项目的生成目录：

- `out/`：electron-vite 构建输出；
- `dist-app/`：electron-builder 打包输出（安装包、`*.blockmap`、`latest.yml`、`win-unpacked/` 等）。

硬性规则：

1. 每次执行构建（`electron-vite build`）前，必须删除 `out/`；
2. 每次执行打包（`electron-builder`）前，必须删除 `dist-app/`，不得复用上一次的安装包、`latest.yml`、`*.blockmap` 或 `win-unpacked/`；
3. 禁止手工保留或拼接过期的 `latest.yml`。自动更新要求 `latest.yml` 中的 `url/path` 与本次 GitHub Release 资产名完全一致，残留会导致下载 404 或版本判断错乱；
4. 只清理生成目录，禁止删除 `build/`（图标与打包资源）、`assets/`、`native/`、源码、数据库或用户数据；
5. 清理脚本只允许操作白名单目录 `out`、`dist-app`，不要绕过脚本直接 `rm -rf` 项目目录；
6. 构建/打包前先退出正在运行的 Mini Agent（尤其是 `dist-app/win-unpacked/` 里的进程），Windows 文件占用会导致清理或覆盖失败。

标准命令：

```bash
npm run clean          # 同时清理 out/ 与 dist-app/
npm run clean:out      # 只清理构建输出 out/
npm run clean:dist     # 只清理打包输出 dist-app/
npm run build          # 已内置 clean:out
npm run dist           # 已内置 clean（out + dist-app）
npm run dist:publish   # 已内置 clean，并发布 GitHub Release
```

如果确实需要保留上一次的安装包，先把它复制到项目目录之外，再执行清理；不要把它留在 `dist-app/` 里参与下一次打包。

构建/打包完成后自检：

- `out/` 只包含本次构建产物；
- `dist-app/` 只包含本次生成的安装包、blockmap、`latest.yml`、`builder-debug.yml` 与 `win-unpacked/`；
- `dist-app/latest.yml` 的 `url/path` 与本次 `.exe` 文件名完全一致；
- `dist-app/win-unpacked/resources/app-update.yml` 存在，且 `provider`、`owner`、`repo` 正确。

## 其他

- 本文件是 agent 的入口约定；新增构建、打包、发布规则时同步更新。
- 发布流程与自动更新细节见 [docs/自动更新.md](docs/自动更新.md)。
- `docs/项目概览看板.html` 由 `scripts/update-dashboard.mjs` 生成（`npm run dashboard`）：提交、docs 文档或待办变化后重跑同步；看板中的静态内容（架构、决策、风险、路线等）在该脚本 CURATED 常量区维护。
