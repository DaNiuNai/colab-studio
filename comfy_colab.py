#!/usr/bin/env python3
"""Local Colab launcher. Only the generated notebook payload runs on the VM."""

import argparse
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUN = HERE / ".runtime"
PROFILES = {
    "none": ("仅打开界面",),
    "image": ("Z-Image-Turbo",),
    "5b": ("Wan 2.2 5B",),
    "14b": ("Wan 2.2 14B",),
    "image+5b": ("Z-Image-Turbo", "Wan 2.2 5B"),
    "image+14b": ("Z-Image-Turbo", "Wan 2.2 14B"),
}
GPUS = ("L4", "G4", "A100", "T4", "CPU")
CELL_IDS = ("comfy-02", "comfy-04", "comfy-06")
CELL_SHA = "785cb408725609c7290a9b1288df19164720b178d91e578ab83a9c0ecd537472"
STOP_CODE = """
from pathlib import Path
from subprocess import TimeoutExpired
from google.colab import drive
if 'server' in globals() and server.poll() is None:
    server.terminate()
    try:
        server.wait(timeout=12)
    except TimeoutExpired:
        server.kill()
        server.wait(timeout=5)
if Path('/content/drive/MyDrive').is_dir():
    drive.flush_and_unmount(timeout_ms=120000)
print('云端已完成同步。')
"""
cancelled = False


class Stopped(Exception):
    pass


def compose(profile, gpu):
    """Reuse the three reviewed setup cells, never any user prompts or notebook outputs."""
    nb_path = HERE / "ComfyUI-Colab.ipynb"
    if not nb_path.is_file():
        nb_path = HERE.parent / nb_path.name
    doc = json.loads(nb_path.read_text(encoding="utf-8"))
    cells = {c.get("id"): "".join(c["source"]) for c in doc["cells"] if c["cell_type"] == "code"}
    selected = [cells.get(key, "") for key in CELL_IDS]
    if hashlib.sha256("\n".join(selected).encode()).hexdigest() != CELL_SHA:
        raise RuntimeError("配套笔记本的部署代码与此版本不匹配。请使用原版 ComfyUI-Colab.ipynb。")
    setup, models, launch = selected
    # The CLI performs the interactive mount before executing this noninteractive script.
    setup = setup.replace(
        '    drive.mount("/content/drive")',
        """    if not (BASE / "drive" / "MyDrive").is_dir():
        raise RuntimeError("Drive 挂载失败，已停止，未下载权重。")""",
    )
    setup = setup.replace(
        "if cpu_runtime:",
        f"""if cpu_runtime != {gpu == "CPU"}:
    raise RuntimeError("实际 GPU 状态和申请类型不符，已停止。")
if cpu_runtime:""",
        1,
    )
    if profile == "none":
        # Send no weight URLs, fetch routines or model manifests in the default mode.
        core, optional = models.split("# BEGIN OPTIONAL MODEL SETUP")
        models = core + optional.split("# END OPTIONAL MODEL SETUP")[1]
    models = models.replace("    drive.flush_and_unmount()", "    pass  # 结束会话前由启动器统一同步")
    models = models.replace("切换 GPU 后从第 1 步重新运行。", "完成后请再次启动并选择 GPU。")
    models = models.replace('print(preset, "准备完毕。请运行第 3 步。")', 'print(preset, "已准备好。")')
    parts = [setup]
    for mode in PROFILES[profile]:
        parts.append(models.replace('preset = "仅打开界面"', f'preset = "{mode}"', 1))
    if gpu != "CPU" or profile == "none":
        launch = launch.replace("show_canvas = True", "show_canvas = False")
        parts.append(launch)
    parts.append('print("COMFY_SETUP_OK", flush=True)')
    code = "\n\n".join(parts) + "\n"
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
    if args.model == "none":
        print("仅启动 ComfyUI，不预下载模型。想先浏览模板，请选 5（CPU）。")
    else:
        print("已指定模型，将下载或恢复对应权重。")
    if not args.gpu:
        args.gpu = choose(
            "选择运行时",
            GPUS,
            [
                "L4     图片及短视频",
                "G4     大显存视频",
                "A100   图片与视频",
                "T4     小尺寸试跑",
                "CPU    浏览画布和模板，不申请 GPU" if args.model == "none" else "CPU    只缓存模型到 Drive",
            ],
        )
    print(f"\n{' + '.join(PROFILES[args.model])}  /  {args.gpu}")
    print("项目位置为 我的云端硬盘 / Comfy-Colab，挂载授权会覆盖整个 Drive。")
    if not args.dry_run:
        print("连接期间可能消耗计算单元，下载、安装和空闲时间也计入。")
        if not args.yes and input("回车开始，输入任意内容取消 › ").strip():
            raise Stopped


def session():
    path = RUN / "session"
    try:
        name = path.read_text().strip()
    except FileNotFoundError:
        return None
    if not re.fullmatch(r"comfy-[0-9a-f]{16}", name):
        raise RuntimeError("会话记录异常，已拒绝操作。请用 colab sessions 核对现有实例。")
    return name


@contextlib.contextmanager
def lock():
    RUN.mkdir(exist_ok=True, mode=0o700)
    with (RUN / "owner.lock").open("a") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True


def interrupt(*_):
    global cancelled
    cancelled = True


def on_hangup(*_):
    # A closed Terminal cannot display release messages. Keep cleanup operational.
    interrupt()
    with open(os.devnull, "r+b", buffering=0) as sink:
        for stream in (0, 1, 2):
            os.dup2(sink.fileno(), stream)


def checkpoint(name):
    if cancelled or (RUN / (name + ".stop")).exists():
        raise Stopped


def terminate(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=6)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def run_step(name, *cmd):
    """Keep drive consent interactive and allow the second launcher to cancel startup."""
    checkpoint(name)
    with subprocess.Popen(cmd) as child:
        try:
            while child.poll() is None:
                checkpoint(name)
                time.sleep(0.35)
        finally:
            terminate(child)
    if child.returncode:
        raise RuntimeError(f"{cmd[0]} {cmd[1]} 执行失败，请查看上方提示。")
    checkpoint(name)


def check_balance():
    usage = subprocess.run(["colab", "usage"], stdout=subprocess.PIPE, text=True, check=True, timeout=180)
    print(usage.stdout.strip())
    result = re.search(r"Current balance:\s*([0-9,.]+)", usage.stdout, re.IGNORECASE)
    if not result or float(result.group(1).replace(",", "")) <= 0:
        raise RuntimeError("未确认有可用的 Colab 计算单元。未申请实例，请运行 colab usage 核对。")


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
    checkpoint(name)
    print("正在建立本机到 Colab 的连接…")
    with subprocess.Popen(ssh_args(name, port), cwd=folder) as tunnel:
        try:
            deadline = time.monotonic() + 90
            while not healthy(port):
                checkpoint(name)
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
                checkpoint(name)
                if tunnel.poll() is not None:
                    raise RuntimeError("SSH 连接中断。")
                time.sleep(0.5)
        finally:
            terminate(tunnel)


def release(name, sync):
    """Best-effort Drive flush, followed by a targeted stop even if sync fails."""
    if session() != name:
        raise RuntimeError("会话记录已发生变化，未执行停止。")
    if sync:
        print("正在关闭 ComfyUI 并等待云盘同步…", flush=True)
        try:
            subprocess.run(
                ["colab", "exec", "-s", name, "--timeout", "160"],
                input=STOP_CODE,
                text=True,
                timeout=180,
                check=True,
            )
        except (OSError, subprocess.SubprocessError):
            print("未能确认云盘同步完成，请稍后核对云盘中的成品。", file=sys.stderr)
    print("正在释放", name, flush=True)
    try:
        stopped = subprocess.run(
            ["colab", "stop", "-s", name],
            check=False,
            capture_output=True,
            text=True,
            timeout=90,
            stdin=subprocess.DEVNULL,
        )
        report = stopped.stdout + stopped.stderr
        if stopped.returncode and f"Session '{name}' not found." not in report:
            print(report.strip(), file=sys.stderr)
            raise RuntimeError("停止命令未成功。")
        if stopped.returncode:
            print("Colab 未找到这一会话。若上一步发生网络错误，请用 colab sessions 核对。")
        else:
            print("已释放本次会话。")
    except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
        raise RuntimeError(f"未确认已释放，可能仍在计费！请重试「停止」或执行 colab stop -s {name}") from exc
    (RUN / "session").unlink()
    (RUN / (name + ".stop")).unlink(missing_ok=True)


def stop():
    with lock() as owned:
        name = session()
        if not name:
            print("没有本启动器记录的会话。")
            return
        if owned:
            # Recover a session whose launcher was killed or whose stop previously failed.
            release(name, True)
            return
        (RUN / (name + ".stop")).touch()
    print(f"已通知启动器停止 {name}，请等待云盘同步和实例释放。")
    deadline = time.monotonic() + 320
    while session() == name:
        with lock() as owned:
            if owned and session() == name:
                release(name, True)
                return
        if time.monotonic() > deadline:
            raise RuntimeError(f"等待超时，仍需确认 {name} 是否已释放。请运行 colab sessions 检查。")
        time.sleep(0.5)
    print("本次会话已结束。")


def start(args):
    options(args)
    code = compose(args.model, args.gpu)
    open_ui = args.model == "none" or args.gpu != "CPU"
    needed = ["colab"] + (["ssh", "ssh-keygen"] if open_ui else [])
    missing = [cmd for cmd in needed if not shutil.which(cmd)]
    if missing:
        raise RuntimeError("当前 PATH 找不到 " + ", ".join(missing))
    if args.dry_run:
        print("离线检查通过。没有运行 Colab 命令、连接云盘或申请实例。")
        return

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, interrupt)
    signal.signal(signal.SIGHUP, on_hangup)
    with lock() as owned:
        if not owned:
            raise RuntimeError("启动器已经在运行。请返回原窗口，或双击「停止」。")
        if session():
            raise RuntimeError("上次的会话尚未确认释放。请先双击「停止」，避免重复计费。")
        check_balance()
        name = "comfy-" + uuid.uuid4().hex[:16]
        with tempfile.TemporaryDirectory(dir=RUN, prefix="work-") as work:
            folder = Path(work)
            payload = folder / "deploy.py"
            payload.write_text(code, encoding="utf-8")
            new = ["colab", "new", "-s", name]
            if args.gpu != "CPU":
                new += ["--gpu", args.gpu]
            if open_ui:
                port = free_port()
                subprocess.run(
                    ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", "./vm_key"], cwd=folder, check=True
                )
            checkpoint(name)
            (RUN / "pending").write_text(name)
            (RUN / "pending").replace(RUN / "session")
            mounted = False
            try:
                print(f"正在创建 {name}。结束时请双击「停止」或在本窗口按 Ctrl+C。")
                # Finish the assignment transaction before responding to a stop signal.
                subprocess.run(new, check=True, timeout=240, start_new_session=True)
                checkpoint(name)
                print("当前账号的总消耗速率如下，可能包含其他实例。")
                try:
                    subprocess.run(["colab", "usage"], check=True, timeout=20)
                except subprocess.SubprocessError:
                    print("暂时读不到速率，可另开终端执行 colab usage。")
                checkpoint(name)
                print("请按照浏览器提示，使用同一 Google 账号完成云盘授权。")
                run_step(name, "colab", "drivemount", "-s", name)
                mounted = True
                print("正在准备云端环境，请保留此窗口。")
                run_step(name, "colab", "exec", "-s", name, "--timeout", "1800", "-f", str(payload))
                if open_ui:
                    serve(name, folder, port, not args.no_browser)
            finally:
                release(name, mounted)


def main():
    parser = argparse.ArgumentParser(description="在 Colab 上启动或停止 ComfyUI")
    actions = parser.add_subparsers(dest="action", required=True)
    launch = actions.add_parser("start", help="启动，未指定的选项会在终端中询问")
    launch.add_argument(
        "--model", choices=PROFILES, default="none", help="默认只打开画布；显式指定模型才准备权重"
    )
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
            stop()
        elif args.action == "status":
            name = session()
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
