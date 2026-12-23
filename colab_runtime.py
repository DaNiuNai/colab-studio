"""Shared lifecycle for independently owned Colab CLI sessions."""

import contextlib
import fcntl
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

STOP_CODE = """
from pathlib import Path
from subprocess import TimeoutExpired
from google.colab import drive
if globals().get('server') is not None and server.poll() is None:
    server.terminate()
    try:
        server.wait(timeout=12)
    except TimeoutExpired:
        server.kill()
        server.wait(timeout=5)
if Path('/content/drive/MyDrive').is_dir():
    drive.flush_and_unmount(timeout_ms=120000)
    print('云端已完成同步。')
else:
    raise RuntimeError('未找到挂载的云盘，无法确认同步。')
"""


class Stopped(Exception):
    pass


def terminate(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=6)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def check_balance():
    usage = subprocess.run(["colab", "usage"], stdout=subprocess.PIPE, text=True, check=True, timeout=180)
    print(usage.stdout.strip())
    result = re.search(r"Current balance:\s*([0-9,.]+)", usage.stdout, re.IGNORECASE)
    if not result or float(result.group(1).replace(",", "")) <= 0:
        raise RuntimeError("未确认有可用的 Colab 计算单元。未申请实例，请运行 colab usage 核对。")


class ColabRuntime:
    """Each type of task has its own lock, session record and stop request."""

    def __init__(self, directory, prefix, stop_hint):
        self.directory = directory
        self.prefix = prefix
        self.stop_hint = stop_hint
        self.cancelled = False

    def session(self):
        path = self.directory / "session"
        try:
            name = path.read_text().strip()
        except FileNotFoundError:
            return None
        if not re.fullmatch(re.escape(self.prefix) + r"[0-9a-f]{16}", name):
            raise RuntimeError("会话记录异常，已拒绝操作。请用 colab sessions 核对现有实例。")
        return name

    @contextlib.contextmanager
    def lock(self):
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.directory / "owner.lock").open("a") as stream:
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
            else:
                yield True

    def interrupt(self, *_):
        self.cancelled = True

    def on_hangup(self, *_):
        # A closed Terminal cannot display release messages. Keep cleanup operational.
        self.interrupt()
        with open(os.devnull, "r+b", buffering=0) as sink:
            for stream in (0, 1, 2):
                os.dup2(sink.fileno(), stream)

    def checkpoint(self, name):
        if self.cancelled or (self.directory / (name + ".stop")).exists():
            raise Stopped

    def run_step(self, name, *cmd):
        """Keep drive consent interactive and allow the second launcher to cancel startup."""
        self.checkpoint(name)
        with subprocess.Popen(cmd) as child:
            try:
                while child.poll() is None:
                    self.checkpoint(name)
                    time.sleep(0.35)
            finally:
                terminate(child)
        if child.returncode:
            raise RuntimeError(f"{cmd[0]} {cmd[1]} 执行失败，请查看上方提示。")
        self.checkpoint(name)

    def release(self, name, sync):
        """Best-effort Drive flush, followed by a targeted stop even if sync fails."""
        if self.session() != name:
            raise RuntimeError("会话记录已发生变化，未执行停止。")
        sync_error = None
        if sync:
            print("正在等待云盘同步…", flush=True)
            try:
                subprocess.run(
                    ["colab", "exec", "-s", name, "--timeout", "160"],
                    input=STOP_CODE,
                    text=True,
                    timeout=180,
                    check=True,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                sync_error = exc
                print("未能确认云盘同步完成，仍会尝试释放实例。", file=sys.stderr)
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
            raise RuntimeError(
                f"未确认已释放，可能仍在计费！请{self.stop_hint}或执行 colab stop -s {name}"
            ) from exc
        (self.directory / "session").unlink()
        (self.directory / (name + ".stop")).unlink(missing_ok=True)
        if sync_error:
            raise RuntimeError("云盘同步未确认，请核对云盘中的文件。") from sync_error

    def stop(self):
        with self.lock() as owned:
            name = self.session()
            if not name:
                print("没有本脚本记录的会话。")
                return
            if owned:
                # Recover a session whose launcher was killed or whose stop previously failed.
                self.release(name, True)
                return
            (self.directory / (name + ".stop")).touch()
        print(f"已通知脚本停止 {name}，请等待云盘同步和实例释放。")
        deadline = time.monotonic() + 320
        while self.session() == name:
            with self.lock() as owned:
                if owned and self.session() == name:
                    self.release(name, True)
                    return
            if time.monotonic() > deadline:
                raise RuntimeError(f"等待超时，仍需确认 {name} 是否已释放。请运行 colab sessions 检查。")
            time.sleep(0.5)
        print("本次会话已结束。")

    def execute(self, name, code):
        with tempfile.TemporaryDirectory(dir=self.directory, prefix="work-") as work:
            payload = Path(work) / "deploy.py"
            payload.write_text(code, encoding="utf-8")
            self.run_step(name, "colab", "exec", "-s", name, "--timeout", "1800", "-f", str(payload))

    @contextlib.contextmanager
    def create(self, gpu):
        """Own exactly one new instance, including during mount and deployment failures."""
        self.cancelled = False
        for signum in (signal.SIGINT, signal.SIGTERM):
            signal.signal(signum, self.interrupt)
        signal.signal(signal.SIGHUP, self.on_hangup)
        with self.lock() as owned:
            if not owned:
                raise RuntimeError("已有同类任务在运行，请返回原窗口。")
            if self.session():
                raise RuntimeError(f"上次的会话尚未确认释放。请先{self.stop_hint}，避免重复计费。")
            check_balance()
            name = self.prefix + uuid.uuid4().hex[:16]
            new = ["colab", "new", "-s", name]
            if gpu != "CPU":
                new += ["--gpu", gpu]
            self.checkpoint(name)
            (self.directory / "pending").write_text(name)
            (self.directory / "pending").replace(self.directory / "session")
            mounted = False
            try:
                print(f"正在创建 {name}。需要中止时请按 Ctrl+C。")
                # Complete the assignment transaction before responding to a stop.
                subprocess.run(new, check=True, timeout=240, start_new_session=True)
                self.checkpoint(name)
                print("当前账号的总消耗速率如下，可能包含其他实例。")
                try:
                    subprocess.run(["colab", "usage"], check=True, timeout=20)
                except subprocess.SubprocessError:
                    print("暂时读不到速率，可另开终端执行 colab usage。")
                self.checkpoint(name)
                print("请按照浏览器提示，使用同一 Google 账号完成云盘授权。")
                self.run_step(name, "colab", "drivemount", "-s", name)
                mounted = True
                yield name
            finally:
                self.release(name, mounted)
