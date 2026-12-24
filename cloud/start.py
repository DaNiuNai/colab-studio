def start_on_colab(gpu, project, version):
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

    home = drive / project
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
    disk = shutil.disk_usage(base)
    print("STUDIO_DISK", disk.total, disk.free, flush=True)
    print("模型目录", models)
    print("本次输出", results)

    root = base / ("ComfyUI-" + version)
    if not root.exists():
        subprocess.run(
            [
                "git",
                "clone",
                "--depth",
                "1",
                "--branch",
                version,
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
    print("STUDIO_STARTING", flush=True)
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


server, log_path = start_on_colab(**globals()["studio_options"])
wait_on_colab(server, log_path)
print("STUDIO_READY", flush=True)
