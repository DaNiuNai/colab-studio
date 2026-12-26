# Colab Studio

跨平台桌面应用，用于在 Google Colab 上运行 ComfyUI 和 [Ostris AI Toolkit](https://github.com/ostris/ai-toolkit)、查看计算单元用量，并将模型下载到 Google Drive。每个 Drive 项目可以同时运行多台 ComfyUI 和一台 AI Toolkit，数据分别存放在 `comfyui/` 和 `ai-toolkit/` 下。

工作台列出整个账号的活跃实例，支持搜索、筛选和单独停止。外部实例会在退出时保留。启动、创建或停止实例时更新数据，也可手动刷新。意外退出后会核对本机记录，由用户决定如何继续。

## 下载安装包

在 [GitHub Releases](https://github.com/DaNiuNai/colab-studio/releases/latest) 下载对应平台的文件。运行应用仍需 OpenSSH 和已登录的 [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)。

- Windows x64 下载 `.exe`，安装向导中可以选择安装目录。
- macOS 下载 `.dmg`，Apple 芯片选 `arm64`，Intel 选 `x64`。
- Linux x64 下载 `.AppImage` 并赋予执行权限，或下载 `.tar.gz` 解压运行。

Windows 安装包没有代码签名，macOS 应用未经 Apple 公证，系统可能提示无法验证开发者。

## 本地运行

需要 Node.js 24、pnpm 12、OpenSSH 和已登录的 [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

详见[使用说明](使用说明.md)。

## 发布版本

推送 `v0.1.0` 这样的版本标签，或在 [Actions → 发布安装包](https://github.com/DaNiuNai/colab-studio/actions/workflows/release.yml) 中选择分支并填写版本标签。手动运行时会为所选提交创建缺少的标签，已有标签必须指向该提交。带预发布后缀的标签（如 `v0.2.0-beta.1`）会发布为预发布版。

各平台使用标签中的版本号独立打包。首个成功的平台创建 GitHub Release，其他平台完成后向同一版本追加安装包。某个平台排队或失败不会阻塞其他平台发布。

## 测试

`pnpm test` 运行主进程测试，`pnpm build` 后可用 `pnpm test:ui` 运行 Electron 交互测试。云端脚本的模拟测试需要 Python 3.11 以上和 `packaging`，在项目根目录运行 `python -m unittest discover -s tests`。这些测试不会申请 Colab 实例。
