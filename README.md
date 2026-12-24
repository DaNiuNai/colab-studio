# Colab Studio

使用 Electron、React 和 TypeScript 管理 Google Colab 上的 ComfyUI。桌面端用系统浏览器打开画布，提供实例管理、模型下载队列、运行日志和偏好设置。

![工作台（模拟数据）](docs/workbench.png)

## 开始使用

[使用说明](使用说明.md) 包含首次登录、模型下载和恢复方法。桌面应用需要已安装的 Google Colab CLI、OpenSSH 客户端和 ssh-keygen。官方 CLI 自身的运行环境由其安装工具管理。应用本地业务全部使用 TypeScript，只有 cloud 目录中的 Python 代码在 Colab 虚拟机执行。

## 开发

使用 Node.js 24 和 pnpm 12。首次安装会下载 Electron 运行时。启动开发窗口后会尝试查询 Colab 用量，不会自动申请实例。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

| 命令 | 用途 |
|---|---|
| `pnpm lint` | 检查源码与测试 |
| `pnpm test` | 运行不连接 Colab 的核心测试 |
| `pnpm build` | 检查主进程、预加载和渲染进程类型，构建到 out |
| `pnpm test:ui` | 构建后运行 Electron 交互测试，使用独立的工作区测试目录和模拟 CLI |
| `pnpm start` | 启动已构建的界面 |
| `pnpm build:icons` | 从 SVG 标识重新生成三种平台图标 |
| `pnpm build:mac` | 在 macOS 构建 DMG |
| `pnpm build:win` | 在 Windows 构建 NSIS 安装包 |
| `pnpm build:linux` | 在 Linux 构建 AppImage 和 tar.gz |

构建产物放在 dist。要公开分发，请在目标系统上测试并配置签名与公证。项目不包含证书或发布密钥。

## 代码结构

- `src/main` 管理子进程、SSH 隧道、实例生命周期、下载、Civitai 请求、文件存储和加密。
- `src/preload` 只向界面暴露允许的操作，界面不直接调用系统命令。
- `src/renderer` 包含四个中文页面，使用 React、Tailwind CSS、Radix Dialog 和 Lucide。
- `src/shared` 定义跨进程数据类型。
- `cloud` 包含打包到应用资源目录的远端脚本。运行参数由主进程注入。
- `tests` 包含 TypeScript 核心测试和使用 Playwright 驱动的 Electron 窗口测试。

应用用户数据与开发工作区分离。详见[数据位置](使用说明.md#数据位置)。
