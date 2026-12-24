# AGENTS.md

## 项目概览

Colab Studio 使用 Electron、React 和 TypeScript 管理 Google Colab 上的 ComfyUI。

## 常用命令

| 命令 | 用途 |
|---|---|
| `pnpm lint` | 检查源码与测试 |
| `pnpm test` | 运行测试 |
| `pnpm build` | 构建 |
| `pnpm test:ui` | 运行 Electron 交互测试 |
| `pnpm start` | 启动已构建的界面 |


## 工作流程

- 只有在用户明确同意后，才允许进行 Git 提交，或执行推送、创建或合并 PR、删除远端分支等修改远端仓库的操作
- 提交消息使用中文 Conventional Commits，格式为 `<type>: <description>` 或 `<type>(<scope>): <description>`
- 提交类型使用 `feat`（新功能）、`fix`（修复）、`refactor`（重构）、`chore`（维护）、`docs`（文档）
- 提交前在仓库根目录运行 `pnpm format`，只暂存本次改动相关的文件