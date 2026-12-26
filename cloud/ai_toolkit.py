"""Ostris AI Toolkit v0.14.8. Executed in the session kernel after server.py."""

import json
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import closing
from pathlib import Path

TOOLKIT_COMMIT = "06b9f3fe6e3544450b5525de241e5fa0cd037927"
# Run the pinned manager in its own interpreter. Its Linux plan otherwise passes
# NATTEN's index to every uv install, even when installing mandatory packages.
# Keep the matching upstream wheel in the manager's optional, import-checked phase.
TOOLKIT_INSTALL = """
import platform
import sys
from manager import detect, env, spec

hardware = detect.detect()
plan = spec.build_spec(hardware, allow_cpu=sys.argv[1] == "CPU")
if spec.NATTEN_FIND_LINKS in plan.find_links:
    plan.find_links.remove(spec.NATTEN_FIND_LINKS)
    for i, pin in enumerate(plan.optional_packages):
        if pin.startswith("natten=="):
            version = pin.removeprefix("natten==").replace("+", "%2B")
            abi = "cp" + plan.python_version.replace(".", "")
            plan.optional_packages[i] = (
                f"https://github.com/SHI-Labs/NATTEN/releases/download/v{spec.NATTEN_VERSION}/"
                f"natten-{version}-{abi}-{abi}-linux_{platform.machine()}.whl"
            )
env.sync(plan, hardware)
"""

# Only copy job history. Settings can contain HF_TOKEN and live PIDs belong to one VM.
JOB_FIELDS = (
    "id",
    "name",
    "gpu_ids",
    "job_config",
    "created_at",
    "updated_at",
    "status",
    "step",
    "total_steps",
    "info",
    "queue_position",
    "job_type",
    "job_ref",
)


class ToolkitWorkspace:
    def __init__(self, base, project, instance):
        drive = base / "drive" / "MyDrive"
        if not drive.is_dir():
            raise RuntimeError("Drive 挂载失败，请检查授权后重试。")
        if not project or project.startswith(".") or "/" in project or "\\" in project:
            raise ValueError("云盘项目目录无效。")
        home = drive / project
        self.folder = home / "ai-toolkit"
        state = self.folder / ".studio"
        self.datasets = self.folder / "datasets"
        self.output = self.folder / "output"
        for folder in (home, self.folder, self.datasets, self.output, state):
            if folder.is_symlink():
                raise ValueError("训练目录不能是符号链接。")
            folder.mkdir(exist_ok=True)
        self.history = state / "jobs.json"
        self.owner = state / "instance"
        if self.owner.is_symlink() or self.history.is_symlink():
            raise ValueError("任务记录不能是符号链接。")
        self.instance = instance
        self.db = base / "ai-toolkit" / "aitk_db.db"
        self.last_saved = None

    def check_available(self):
        # Best-effort guard for another computer. Forced VM termination leaves a stale marker.
        if (
            self.owner.exists()
            and self.owner.read_text() != self.instance
            and time.time() - self.owner.stat().st_mtime < 180
        ):
            raise RuntimeError(
                "此云盘项目已有 AI Toolkit 实例。强制停止后请等待 3 分钟。"
            )

    def acquire(self):
        if self.owner.exists():
            self.check_available()
            self.owner.unlink()
        with self.owner.open("x") as marker:
            marker.write(self.instance)

    def release(self):
        if self.owner.exists() and self.owner.read_text() == self.instance:
            self.owner.unlink()

    def configure(self):
        initialized = self.db.with_suffix(".initialized")
        if not self.db.is_file():
            raise RuntimeError("AI Toolkit 任务库未创建，请检查安装日志。")
        with closing(sqlite3.connect(self.db)) as db, db:
            db.executemany(
                "INSERT INTO Settings(key,value) VALUES (?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                [
                    ("TRAINING_FOLDER", str(self.output)),
                    ("DATASETS_FOLDER", str(self.datasets)),
                ],
            )
            if not initialized.exists() and self.history.exists():
                try:
                    jobs = json.loads(self.history.read_text(encoding="utf-8"))
                    if not isinstance(jobs, list):
                        raise TypeError
                    for job in jobs:
                        json.loads(job["job_config"])
                    columns = ",".join(JOB_FIELDS)
                    params = ",".join(":" + key for key in JOB_FIELDS)
                    db.executemany(
                        f"INSERT INTO Job ({columns}) VALUES ({params})", jobs
                    )
                except (ValueError, TypeError, KeyError, sqlite3.Error) as exc:
                    raise RuntimeError(
                        "任务记录损坏，已保留云盘原件。请检查 ai-toolkit/.studio/jobs.json。"
                    ) from exc
                print(
                    f"已恢复 {len(jobs)} 条 AI Toolkit 任务记录，请手动继续训练。",
                    flush=True,
                )
            # No stale PID, running queue or pending action should carry into a new launch.
            db.execute("UPDATE Queue SET is_running=0")
            db.execute(
                "UPDATE Job SET pid=NULL, stop=0, return_to_queue=0, save_now=0, sample_now=0"
            )
            db.execute(
                "UPDATE Job SET status='stopped', info='请检查最近的检查点后继续训练', speed_string='' "
                "WHERE status IN ('running','stopping','queued')"
            )
        initialized.touch()

    def save(self):
        if self.owner.read_text() != self.instance:
            raise RuntimeError("云盘任务记录正在由其他实例使用。")
        self.owner.touch()
        with closing(sqlite3.connect(self.db)) as db:
            db.row_factory = sqlite3.Row
            jobs = [
                dict(row)
                for row in db.execute("SELECT " + ",".join(JOB_FIELDS) + " FROM Job")
            ]
        data = json.dumps(jobs, ensure_ascii=False).encode()
        if data == self.last_saved:
            return
        # Write next to the final file, so a partial upload never truncates the last snapshot.
        pending = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=self.history.parent, delete=False
            ) as tmp:
                pending = Path(tmp.name)
                tmp.write(data)
            pending.replace(self.history)
        finally:
            if pending:
                pending.unlink(missing_ok=True)
        self.last_saved = data


def run_setup(stage, args, cwd, env=None):
    # Jupyter doesn't reliably forward a subprocess's inherited stdout/stderr.
    try:
        subprocess.run(
            args,
            cwd=cwd,
            env=env,
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.CalledProcessError as exc:
        lines = [
            line.strip() for line in (exc.stdout or "").splitlines() if line.strip()
        ]
        for line in lines[-30:]:
            print(f"[{stage}] {line}", flush=True)
        # The manager ends with a command dump. Keep the underlying error on
        # the final exception line as the desktop CLI only retains its tail.
        causes = [line for line in lines if not line.startswith("[x] Command failed")]
        detail = " ".join(causes[-3:])[-340:] or f"退出码 {exc.returncode}"
        raise RuntimeError(f"AI Toolkit {stage}失败。{detail}") from None


def prepare_toolkit(root, gpu):
    if not root.exists():
        print("正在获取 AI Toolkit v0.14.8。", flush=True)
        subprocess.run(["git", "init", "-q", str(root)], check=True)
        subprocess.run(
            [
                "git",
                "fetch",
                "--depth=1",
                "https://github.com/ostris/ai-toolkit.git",
                TOOLKIT_COMMIT,
            ],
            cwd=root,
            check=True,
        )
        subprocess.run(
            ["git", "checkout", "-q", "--detach", TOOLKIT_COMMIT], cwd=root, check=True
        )
    if not (root / "manager" / "launch.py").is_file():
        raise RuntimeError("AI Toolkit 源码不完整，请换新实例。")
    stamp = root / ".studio-built"
    if not stamp.exists():
        print(
            "正在为 Colab 安装训练环境和 Web UI 依赖，首次启动需要一些时间。",
            flush=True,
        )
        run_setup("安装依赖", [sys.executable, "-c", TOOLKIT_INSTALL, gpu], root)
    # Reuse the manager's Python, Node and FFmpeg paths without modifying the kernel environment.
    env = json.loads(
        subprocess.check_output(
            [
                sys.executable,
                "-c",
                "import json; from manager.launch import build_env; print(json.dumps(build_env()))",
            ],
            cwd=root,
        )
    )
    env["NEXT_TELEMETRY_DISABLED"] = "1"
    if not stamp.exists():
        print("正在构建训练页面。", flush=True)
        for script, stage in (("update_db", "初始化数据库"), ("build", "构建训练页面")):
            run_setup(stage, ["npm", "run", script], root / "ui", env)
        stamp.touch()
    return env


def stop_trainers(instance):
    # The upstream worker launches detached trainers. Never signal a PID from restored history.
    import signal

    import psutil

    trainers = []
    for proc in psutil.process_iter():
        try:
            if "run.py" not in [Path(arg).name for arg in proc.cmdline()[:3]]:
                continue
            env = proc.environ()
            if env.get("COLAB_STUDIO_INSTANCE") == instance and env.get("AITK_JOB_ID"):
                proc.send_signal(signal.SIGINT)
                trainers.append(proc)
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            continue
    _, pending = psutil.wait_procs(trainers, timeout=25)
    for proc in pending:
        proc.kill()
    if pending:
        psutil.wait_procs(pending, timeout=3)


class ToolkitServer:
    def __init__(self, workspace):
        self.workspace = workspace
        self.children = []
        self.closed = False
        self.done = threading.Event()
        self.thread = threading.Thread(target=self.backup, daemon=True)

    def backup(self):
        while not self.done.wait(30):
            try:
                self.workspace.save()
            except (OSError, RuntimeError, sqlite3.Error):
                # A transient Drive failure must not end periodic backups. Retry on shutdown too.
                print("AI Toolkit 任务记录备份失败，稍后重试。", flush=True)

    def shutdown(self):
        if self.closed:
            return
        self.done.set()
        if self.thread.is_alive():
            self.thread.join()
        for child in reversed(self.children):
            globals()["stop_server"](child)
        stop_trainers(self.workspace.instance)
        self.workspace.save()
        self.workspace.release()
        self.closed = True

    def start(self, root, env):
        import requests

        env["COLAB_STUDIO_INSTANCE"] = self.workspace.instance
        log_path = root / "studio.log"
        print("STUDIO_STARTING", flush=True)
        with log_path.open("w") as log:
            # Run the worker and Next directly so both are owned and HTTP stays on loopback.
            for command in (
                ["node", "dist/cron/worker.js"],
                [
                    "node",
                    "node_modules/next/dist/bin/next",
                    "start",
                    "-H",
                    "127.0.0.1",
                    "-p",
                    "8675",
                ],
            ):
                self.children.append(
                    subprocess.Popen(
                        command,
                        cwd=root / "ui",
                        env=env,
                        stdout=log,
                        stderr=subprocess.STDOUT,
                    )
                )
        self.thread.start()
        for _ in range(90):
            if any(proc.poll() is not None for proc in self.children):
                break
            try:
                response = requests.get(
                    "http://127.0.0.1:8675/api/queue", timeout=3, allow_redirects=False
                )
                if response.status_code == 200 and isinstance(
                    response.json().get("queues"), list
                ):
                    print("AI Toolkit 已就绪。", flush=True)
                    return
            except (requests.RequestException, ValueError):
                pass
            time.sleep(1)
        raise RuntimeError(
            "AI Toolkit 启动失败。\n" + log_path.read_text(errors="replace")[-1800:]
        )


def start_toolkit(gpu, project, instance, restart=False, base_dir="/content"):
    base = Path(base_dir)
    root = base / "ai-toolkit"
    workspace = ToolkitWorkspace(base, project, instance)
    workspace.check_available()
    if restart and globals().get("studio_cleanup"):
        globals()["studio_cleanup"]()
        globals().pop("studio_cleanup")
    with socket.socket() as probe:
        probe.settimeout(2)
        if probe.connect_ex(("127.0.0.1", 8675)) == 0:
            raise RuntimeError("云端 8675 端口仍被占用，请检查原服务后重试。")
    env = prepare_toolkit(root, gpu)
    disk = shutil.disk_usage(base)
    print("STUDIO_DISK", disk.total, disk.free, flush=True)
    print("STUDIO_OUTPUT ai-toolkit/output", flush=True)
    print("数据集目录", workspace.datasets, flush=True)
    print("训练输出", workspace.output, flush=True)
    workspace.acquire()
    try:
        workspace.configure()
        workspace.save()
    except Exception:
        workspace.release()
        raise
    server = ToolkitServer(workspace)
    globals()["studio_cleanup"] = server.shutdown
    try:
        server.start(root, env)
    except Exception:
        server.shutdown()
        raise


start_toolkit(**globals()["studio_options"])
print("STUDIO_READY", flush=True)
