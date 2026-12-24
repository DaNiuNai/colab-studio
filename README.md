# Colab Studio

跨平台桌面应用，用于在 Google Colab 上启动、重启和停止 ComfyUI、查看计算单元用量，并将模型下载到 Google Drive。可选启用 ComfyUI Manager，将自定义节点保存在云盘并自动恢复依赖。

## 本地运行

需要 Node.js 24、pnpm 12、OpenSSH 和已登录的 [Google Colab CLI](https://github.com/googlecolab/google-colab-cli)。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

详见[使用说明](使用说明.md)。

## 测试

`pnpm test` 运行主进程测试，`pnpm build` 后可用 `pnpm test:ui` 运行 Electron 交互测试。云端脚本的模拟测试需要 Python 3.11 以上和 `packaging`，在项目根目录运行 `python -m unittest discover -s tests -p test_cloud.py`。这些测试不会申请 Colab 实例。
