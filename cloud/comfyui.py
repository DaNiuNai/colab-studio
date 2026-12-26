def install_packages(*args, cwd=None):
    import subprocess
    import sys

    subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "pip",
            "install",
            "-q",
            "--no-input",
            "--disable-pip-version-check",
            *args,
        ],
        cwd=cwd,
        check=True,
    )


def node_requirements(node):
    """Prefer the node author's pip file. Registry packages may only declare PEP 621 dependencies."""
    requirements = node / "requirements.txt"
    manifest = node / "pyproject.toml"
    if requirements.is_file() and not requirements.is_symlink():
        return ["-r", str(requirements)]
    if manifest.is_file() and not manifest.is_symlink():
        import tomllib

        from packaging.requirements import Requirement

        with manifest.open("rb") as f:
            deps = tomllib.load(f).get("project", {}).get("dependencies", [])
        if not isinstance(deps, list):
            raise ValueError("无效的 Python 依赖列表")
        return [str(Requirement(dep)) for dep in deps]
    return []


def restore_node_deps(nodes):
    import subprocess
    import tempfile
    from importlib import metadata
    from pathlib import Path

    # Keep the active CUDA build even if an extension requests a different torch.
    pinned = []
    for name in ("torch", "torchvision", "torchaudio", "comfyui-manager"):
        try:
            pinned.append(f"{name}=={metadata.version(name)}")
        except metadata.PackageNotFoundError:
            pass
    failed = []
    with tempfile.TemporaryDirectory() as tmp:
        constraints = Path(tmp) / "constraints.txt"
        constraints.write_text("\n".join(pinned), encoding="utf-8")
        for node in sorted(nodes.iterdir()):
            if (
                node.name.startswith(".")
                or node.name.endswith(".disabled")
                or node.name == "__pycache__"
                or node.is_symlink()
                or not node.is_dir()
            ):
                continue
            try:
                deps = node_requirements(node)
                if not deps:
                    continue
                print("正在恢复扩展依赖", node.name, flush=True)
                install_packages("-c", str(constraints), *deps, cwd=node)
            except (
                OSError,
                ImportError,
                ValueError,
                TypeError,
                AttributeError,
                subprocess.CalledProcessError,
            ) as e:
                failed.append(node.name)
                print(
                    f"扩展 {node.name} 依赖恢复失败（{type(e).__name__}），继续启动。", flush=True
                )
    if failed:
        warn_nodes(failed, "依赖恢复失败")


def warn_nodes(failed, reason):
    names = "、".join(failed[:3]) + (" 等" if len(failed) > 3 else "")
    print(f"STUDIO_NODE_WARNING {len(failed)} 个扩展{reason}（{names}）。", flush=True)


def check_node_imports(log_path):
    """A healthy server can still have failed imports. Only forward the affected names."""
    from pathlib import Path

    failed = []
    with log_path.open(errors="replace") as log:
        for line in log:
            if "seconds (IMPORT FAILED): " in line:
                name = Path(line.split("seconds (IMPORT FAILED): ", 1)[1].strip()).name
                print("扩展导入失败", name, flush=True)
                failed.append(name)
    if failed:
        warn_nodes(failed, "导入失败")


def start_on_colab(
    gpu,
    project,
    version,
    restart=False,
    custom_nodes=False,
    manager=True,
    restore_deps=True,
    disable_partner_nodes=True,
    base_dir="/content",
):
    """Start or restart ComfyUI on an already mounted VM."""
    import shutil
    import socket
    import subprocess
    import sys
    import uuid
    from pathlib import Path
    from time import gmtime, strftime

    import torch

    base = Path(base_dir)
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

    project_root = drive / project
    home = project_root / "comfyui"
    if project_root.is_symlink() or home.is_symlink():
        raise RuntimeError("项目目录不能是符号链接。")

    def project_dir(*parts):
        folder = home.joinpath(*parts)
        if not folder.resolve().is_relative_to(home.resolve()):
            raise ValueError("目录必须位于云盘项目内。")
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    session = globals().get("studio_session") if restart else None
    if not session:
        session = strftime("%Y%m%d-%H%M%S", gmtime()) + "-" + uuid.uuid4().hex[:16]
    inbox = project_dir("input")
    results = project_dir("output", session)
    work = project_dir("user")
    models = project_dir("models")
    if custom_nodes:
        if (home / "custom_nodes").is_symlink():
            raise ValueError("自定义节点目录不能是符号链接。")
        nodes = project_dir("custom_nodes")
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
    print("STUDIO_OUTPUT", results.relative_to(project_root).as_posix(), flush=True)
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
    cli_args = root / "comfy" / "cli_args.py"
    if not requirements.is_file() or not cli_args.is_file():
        raise RuntimeError("源码目录不完整。请换新运行时后重试。")
    flags = cli_args.read_text(encoding="utf-8")
    partner_flag = (
        "--disable-partner-nodes" if "--disable-partner-nodes" in flags else "--disable-api-nodes"
    )
    if disable_partner_nodes and partner_flag not in flags:
        raise RuntimeError("该版本不支持禁用 API 节点，请更换 ComfyUI 版本。")
    manager_requirements = root / "manager_requirements.txt"
    if custom_nodes and manager and not manager_requirements.is_file():
        raise RuntimeError("当前 ComfyUI 版本不支持内置 Manager，请关闭 Manager 或更换版本。")
    if restart:
        globals()["stop_server"](globals().get("server"))
        # A lost kernel handle must never cause us to kill or adopt a different server.
        with socket.socket() as probe:
            probe.settimeout(2)
            if probe.connect_ex(("127.0.0.1", 8188)) == 0:
                raise RuntimeError("云端 8188 端口仍被占用，请检查原服务后重试。")
    stamp = root / ".colab-deps-installed"
    if not stamp.exists():
        print("在 Colab 虚拟机安装 ComfyUI 依赖，沿用预装的 GPU 版 PyTorch。", flush=True)
        install_packages("-r", str(requirements))
        stamp.touch()

    args = [
        sys.executable,
        "-u",
        "main.py",
        "--listen",
        "127.0.0.1",
        "--port",
        "8188",
        "--disable-auto-launch",
        "--input-directory",
        str(inbox),
        "--output-directory",
        str(results),
        "--user-directory",
        str(work),
        "--database-url",
        "sqlite:///" + str(base / "comfy-session.db"),
    ]
    if disable_partner_nodes:
        args.append(partner_flag)
        if partner_flag == "--disable-api-nodes":
            print("旧版本使用 --disable-api-nodes，可能同时限制画布联网。", flush=True)
    # Older releases locate models under the base directory. Keep temp cleanup off Drive.
    if custom_nodes or "--models-directory" not in flags:
        args.extend(["--base-directory", str(home), "--temp-directory", str(root)])
    if "--models-directory" in flags:
        args.extend(["--models-directory", str(models)])
    if custom_nodes:
        print("自定义节点目录", nodes, flush=True)
        if manager:
            print("正在准备 ComfyUI Manager。", flush=True)
            install_packages("-r", str(manager_requirements))
            args.append("--enable-manager")
        if restore_deps:
            restore_node_deps(nodes)
    else:
        args.append("--disable-all-custom-nodes")
    if cpu:
        args.append("--cpu")
    print("STUDIO_STARTING", flush=True)
    log_path = base / "comfy-colab.log"
    with log_path.open("w") as log:
        server = subprocess.Popen(args, cwd=root, stdout=log, stderr=subprocess.STDOUT)
    return server, log_path, session


def wait_on_colab(server, log_path, custom_nodes=False):
    """Check the backend inside the VM before opening the SSH tunnel."""
    import time

    import requests

    for _ in range(360 if custom_nodes else 120):
        if server.poll() is not None:
            raise RuntimeError(
                "启动失败，日志末尾如下\n" + log_path.read_text(errors="replace")[-2200:]
            )
        try:
            if requests.get("http://127.0.0.1:8188/system_stats", timeout=3).ok:
                if custom_nodes:
                    check_node_imports(log_path)
                print("ComfyUI 已就绪。", flush=True)
                return
        except requests.RequestException:
            pass
        time.sleep(1)
    raise RuntimeError("启动超时，请检查日志。\n" + log_path.read_text(errors="replace")[-2200:])


server, log_path, studio_session = start_on_colab(**globals()["studio_options"])
wait_on_colab(server, log_path, globals()["studio_options"].get("custom_nodes", False))
print("STUDIO_READY", flush=True)
