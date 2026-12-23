#!/usr/bin/env python3
"""Launch ComfyUI from macOS and run the deployment functions on Colab."""

import argparse
import http.client
import inspect
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import webbrowser
from pathlib import Path

from colab_runtime import ColabRuntime, Stopped, terminate

HERE = Path(__file__).resolve().parent
runtime = ColabRuntime(HERE / ".runtime", "comfy-", "双击「停止」")
GPUS = ("L4", "G4", "A100", "T4", "CPU")


def start_on_colab(gpu):
    """Run on the new VM after the CLI has mounted Drive."""
    import shutil
    import subprocess
    import sys
    import uuid
    from datetime import datetime, timezone
    from pathlib import Path

    import torch

    base = Path("/content")
    drive = base / "drive" / "MyDrive"
    if not drive.is_dir():
        raise RuntimeError("Drive 挂载失败，请检查授权后重试。")
    cpu = not torch.cuda.is_available()
    if cpu != (gpu == "CPU"):
        raise RuntimeError("实际 GPU 状态和申请类型不符，已停止。")
    if cpu:
        print("当前使用 CPU，可直接预览画布。")
    else:
        device = torch.cuda.get_device_properties(0)
        vram = device.total_memory / 2**30
        free = shutil.disk_usage(base).free / 2**30
        print(f"{device.name}   显存 {vram:.1f} GiB   临时盘可用 {free:.1f} GiB")
        print(f"PyTorch {torch.__version__}   CUDA {torch.version.cuda}")
        print("CUDA 运算检查", torch.ones(1, device="cuda").sum().item())
        torch.cuda.empty_cache()
        if vram < 20:
            print("建议先试小尺寸图片或短视频。内存紧张时可换 L4、A100 或 G4。")

    home = drive / "Comfy-Colab"
    if home.is_symlink():
        raise RuntimeError("项目目录不能是符号链接。")

    def project_dir(*parts):
        folder = home.joinpath(*parts)
        if not folder.resolve().is_relative_to(home.resolve()):
            raise ValueError("目录必须位于 Comfy-Colab 内。")
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    session = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:6]
    inbox = project_dir("input")
    results = project_dir("output", session)
    work = project_dir("user")
    models = project_dir("models")
    for kind in (
        "checkpoints",
        "diffusion_models",
        "text_encoders",
        "vae",
        "loras",
        "controlnet",
        "clip_vision",
        "upscale_models",
    ):
        project_dir("models", kind)
    print("模型目录", models)
    print("本次输出", results)

    root = base / "ComfyUI-colab-049"
    if not root.exists():
        subprocess.run(
            [
                "git",
                "clone",
                "--depth",
                "1",
                "--branch",
                "v0.49.0",
                "https://github.com/Comfy-Org/ComfyUI.git",
                str(root),
            ],
            check=True,
        )
    requirements = root / "requirements.txt"
    if not requirements.is_file():
        raise RuntimeError("源码目录不完整。请换新运行时后重试。")
    stamp = root / ".colab-deps-installed"
    if not stamp.exists():
        print("在 Colab 虚拟机安装 ComfyUI 依赖，沿用预装的 GPU 版 PyTorch。", flush=True)
        subprocess.run(
            [
                sys.executable,
                "-m",
                "pip",
                "install",
                "-q",
                "--disable-pip-version-check",
                "-r",
                str(requirements),
            ],
            check=True,
        )
        stamp.touch()

    args = [
        sys.executable,
        "-u",
        "main.py",
        "--listen",
        "127.0.0.1",
        "--port",
        "8188",
        "--disable-all-custom-nodes",
        "--disable-partner-nodes",
        "--disable-auto-launch",
        "--input-directory",
        str(inbox),
        "--output-directory",
        str(results),
        "--user-directory",
        str(work),
        "--database-url",
        "sqlite:////content/comfy-session.db",
    ]
    if cpu:
        args.append("--cpu")
    args.extend(["--models-directory", str(models)])
    log_path = base / "comfy-colab.log"
    with log_path.open("w") as log:
        server = subprocess.Popen(args, cwd=root, stdout=log, stderr=subprocess.STDOUT)
    return server, log_path


def wait_on_colab(server, log_path):
    """Check the backend inside the VM before opening the Mac SSH tunnel."""
    import time

    import requests

    for _ in range(120):
        if server.poll() is not None:
            raise RuntimeError("启动失败，日志末尾如下\n" + log_path.read_text(errors="replace")[-2200:])
        try:
            if requests.get("http://127.0.0.1:8188/system_stats", timeout=3).ok:
                print("ComfyUI 已就绪。", flush=True)
                return
        except requests.RequestException:
            pass
        time.sleep(1)
    raise RuntimeError("启动超时，请检查日志。\n" + log_path.read_text(errors="replace")[-2200:])


def compose(gpu):
    # Keep server in the kernel's global scope so the stop command can terminate it before Drive sync.
    code = "\n".join(
        [
            inspect.getsource(start_on_colab),
            inspect.getsource(wait_on_colab),
            f"server, log_path = start_on_colab({gpu!r})",
            "wait_on_colab(server, log_path)",
            'print("COMFY_SETUP_OK", flush=True)',
        ]
    )
    compile(code, "deploy.py", "exec")
    return code


def choose(title, values, labels):
    print("\n" + title)
    for i, label in enumerate(labels, 1):
        print(f"  {i}  {label}")
    while True:
        choice = input("输入序号，按 q 退出 › ").strip().lower()
        if choice in ("", "q"):
            raise Stopped
        if choice in map(str, range(1, len(values) + 1)):
            return values[int(choice) - 1]


def options(args):
    print("\nComfyUI  ·  Google Colab")
    print("启动器不下载模型。想先浏览模板，请选 5（CPU）。")
    if not args.gpu:
        args.gpu = choose(
            "选择运行时",
            GPUS,
            [
                "L4     图片及短视频",
                "G4     大显存视频",
                "A100   图片与视频",
                "T4     小尺寸试跑",
                "CPU    浏览画布和模板，不申请 GPU",
            ],
        )
    print(f"\n运行时  {args.gpu}")
    print("项目位置为 我的云端硬盘 / Comfy-Colab，挂载授权会覆盖整个 Drive。")
    if not args.dry_run:
        print("连接期间可能消耗计算单元，下载、安装和空闲时间也计入。")
        if not args.yes and input("回车开始，输入任意内容取消 › ").strip():
            raise Stopped


def free_port():
    with socket.socket() as sock:
        try:
            sock.bind(("127.0.0.1", 8188))
        except OSError:
            sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def ssh_args(name, port):
    # Use a transient, per-session key. Never consult ~/.ssh/config or a personal identity.
    return [
        "ssh",
        "-F",
        "none",
        "-N",
        "-T",
        "-i",
        "./vm_key",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "IdentityAgent=none",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=50",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "UserKnownHostsFile=./known_hosts",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        f"ProxyCommand=colab ssh --proxy-mode -s {name} -i ./vm_key",
        "-L",
        f"127.0.0.1:{port}:127.0.0.1:8188",
        "root@colab-runtime",
    ]


def healthy(port):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", "/system_stats")
        response = conn.getresponse()
        return response.status == 200 and "devices" in json.loads(response.read())
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def serve(name, folder, port, browser):
    subprocess.run(["colab", "status", "-s", name], check=True, timeout=60)
    runtime.checkpoint(name)
    print("正在建立本机到 Colab 的连接…")
    with subprocess.Popen(ssh_args(name, port), cwd=folder) as tunnel:
        try:
            deadline = time.monotonic() + 90
            while not healthy(port):
                runtime.checkpoint(name)
                if tunnel.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("本机未能连通云端 ComfyUI。请检查上面的 SSH 输出。")
                time.sleep(0.5)
            url = f"http://127.0.0.1:{port}/"
            print(f"\n已就绪  {url}\n请保留此窗口。结束时双击「停止」或按 Ctrl+C。")
            print("关闭网页不会自动停止计费。请先保存工作流。")
            if browser:
                try:
                    webbrowser.open(url)
                except (OSError, webbrowser.Error):
                    print("请手动打开上方地址。")
            while True:
                runtime.checkpoint(name)
                if tunnel.poll() is not None:
                    raise RuntimeError("SSH 连接中断。")
                time.sleep(0.5)
        finally:
            terminate(tunnel)


def start(args):
    options(args)
    code = compose(args.gpu)
    needed = ["colab", "ssh", "ssh-keygen"]
    missing = [cmd for cmd in needed if not shutil.which(cmd)]
    if missing:
        raise RuntimeError("当前 PATH 找不到 " + ", ".join(missing))
    if args.dry_run:
        print("离线检查通过。没有运行 Colab 命令、连接云盘或申请实例。")
        return

    runtime.directory.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=runtime.directory, prefix="ssh-") as work:
        port = free_port()
        subprocess.run(
            ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "./vm_key"], cwd=work, check=True
        )
        with runtime.create(args.gpu) as name:
            print("正在准备云端环境，请保留此窗口。")
            runtime.execute(name, code)
            serve(name, work, port, not args.no_browser)


def main():
    parser = argparse.ArgumentParser(description="在 Colab 上启动或停止 ComfyUI")
    actions = parser.add_subparsers(dest="action", required=True)
    launch = actions.add_parser("start", help="启动，未指定的选项会在终端中询问")
    launch.add_argument("--gpu", type=str.upper, choices=GPUS)
    launch.add_argument("--no-browser", action="store_true", help="只打印本地链接")
    launch.add_argument("--dry-run", action="store_true", help="仅离线检查依赖和部署代码")
    launch.add_argument("--yes", action="store_true", help="跳过开始前的回车确认")
    actions.add_parser("stop", help="同步云盘并停止本启动器的实例")
    actions.add_parser("status", help="查看本启动器的实例和当前额度")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.action == "stop":
            runtime.stop()
        elif args.action == "status":
            name = runtime.session()
            if name:
                subprocess.run(["colab", "status", "-s", name], check=True)
            else:
                print("没有本启动器记录的会话。")
            subprocess.run(["colab", "usage"], check=True)
        else:
            start(args)
    except (Stopped, EOFError, KeyboardInterrupt):
        print("已结束。")
    except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
        print(f"操作未完成。{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
