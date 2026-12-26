"""Simulate the Colab kernel and Drive with a real SQLite job database."""

import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

CLOUD = Path(__file__).resolve().parents[1] / "cloud"
PRELUDE = (CLOUD / "server.py").read_text(encoding="utf-8") + "\n"
START = PRELUDE + (CLOUD / "ai_toolkit.py").read_text(encoding="utf-8")
STOP = PRELUDE + (CLOUD / "stop.py").read_text(encoding="utf-8")


class ToolkitTest(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.drive = self.base / "drive" / "MyDrive"
        self.drive.mkdir(parents=True)
        self.project = "训练项目"
        self.data = self.drive / self.project / "ai-toolkit"
        self.history = self.data / ".studio" / "jobs.json"
        self.root = self.base / "ai-toolkit"
        self.db = self.root / "aitk_db.db"
        self.requests = MagicMock()
        self.requests.get.return_value.status_code = 200
        self.requests.get.return_value.json.return_value = {"queues": []}
        self.psutil = MagicMock()
        self.psutil.wait_procs.return_value = ([], [])
        self.colab = MagicMock()
        self.enterContext(
            patch.dict(
                sys.modules,
                {
                    "google.colab": self.colab,
                    "requests": self.requests,
                    "psutil": self.psutil,
                },
            )
        )
        self.run = self.enterContext(patch("subprocess.run", side_effect=self.install))
        self.enterContext(
            patch("subprocess.check_output", return_value=b'{"PATH":"node"}')
        )
        self.popen = self.enterContext(patch("subprocess.Popen"))
        self.popen.side_effect = lambda *a, **kw: MagicMock(
            **{"poll.return_value": None}
        )
        self.probe = self.enterContext(
            patch("socket.socket")
        ).return_value.__enter__.return_value
        self.probe.connect_ex.return_value = 1
        self.enterContext(patch("threading.Thread.start"))
        self.log = self.enterContext(redirect_stdout(io.StringIO()))
        self.kernel = {}

    def install(self, args, **kwargs):
        if args[:2] == ["git", "checkout"]:
            (self.root / "manager").mkdir(parents=True)
            (self.root / "manager" / "launch.py").touch()
        if args == ["npm", "run", "update_db"]:
            with closing(sqlite3.connect(self.db)) as db:
                db.executescript("""
                    CREATE TABLE Settings(key TEXT UNIQUE, value TEXT);
                    CREATE TABLE Queue(is_running INTEGER);
                    CREATE TABLE Job(id TEXT PRIMARY KEY, name TEXT UNIQUE, gpu_ids TEXT,
                        job_config TEXT, created_at INTEGER, updated_at INTEGER, status TEXT,
                        step INTEGER, total_steps INTEGER, info TEXT, queue_position INTEGER,
                        job_type TEXT, job_ref TEXT, pid INTEGER, stop INTEGER,
                        return_to_queue INTEGER, save_now INTEGER, sample_now INTEGER,
                        speed_string TEXT);
                    INSERT INTO Queue VALUES (1);
                """)

    def launch(self, restart=False, instance="aitk-0123456789abcdef", gpu="L4"):
        self.kernel["studio_options"] = {
            "gpu": gpu,
            "project": self.project,
            "instance": instance,
            "restart": restart,
            "base_dir": str(self.base),
        }
        exec(START, self.kernel)  # noqa: S102 - sends the same source as the desktop client

    def stop(self):
        script = STOP.replace("/content/drive/MyDrive", self.drive.as_posix())
        exec(script, self.kernel)  # noqa: S102 - the stop script runs in the same kernel

    def add_job(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("INSERT INTO Settings VALUES ('HF_TOKEN','private-token')")
            db.execute("UPDATE Queue SET is_running=1")
            db.execute("""
                INSERT INTO Job(id,name,gpu_ids,job_config,created_at,updated_at,status,step,pid)
                VALUES ('1','人像','0','{"config":{"name":"人像"}}',1,2,'running',123,9876)
            """)

    def test_start_restart_and_fresh_vm_restore_only_history(self):
        self.launch()
        self.assertIn("STUDIO_OUTPUT ai-toolkit/output", self.log.getvalue())
        self.assertIn("STUDIO_READY", self.log.getvalue())
        commands = [c.args[0] for c in self.run.call_args_list]
        self.assertIn(
            [sys.executable, "-c", self.kernel["TOOLKIT_INSTALL"], "L4"], commands
        )
        self.assertIn(["npm", "run", "build"], commands)
        worker, web = self.popen.call_args_list
        self.assertEqual(worker.args[0], ["node", "dist/cron/worker.js"])
        self.assertEqual(web.args[0][-4:], ["-H", "127.0.0.1", "-p", "8675"])
        self.assertEqual(web.kwargs["env"]["PATH"], "node")
        self.assertEqual(
            self.requests.get.call_args.args[0], "http://127.0.0.1:8675/api/queue"
        )
        with closing(sqlite3.connect(self.db)) as db:
            settings = dict(db.execute("SELECT key,value FROM Settings"))
            self.assertEqual(settings["TRAINING_FOLDER"], str(self.data / "output"))
            self.assertEqual(settings["DATASETS_FOLDER"], str(self.data / "datasets"))
        (self.data / "output" / "step.safetensors").touch()
        (self.data / "datasets" / "人物").mkdir()
        self.add_job()
        original = self.kernel["studio_cleanup"].__self__
        self.run.reset_mock()
        self.launch(restart=True)
        for child in original.children:
            child.terminate.assert_called_once()
        self.run.assert_not_called()
        with closing(sqlite3.connect(self.db)) as db, db:
            self.assertEqual(db.execute("SELECT count(*) FROM Job").fetchone()[0], 1)
            db.execute("UPDATE Job SET status='queued',step=150")
        self.stop()
        self.colab.drive.flush_and_unmount.assert_called_once()
        history = self.history.read_text(encoding="utf-8")
        self.assertNotIn("private-token", history)
        self.assertNotIn("pid", history)
        self.assertEqual(json.loads(history)[0]["step"], 150)

        self.root.rename(self.base / "old-vm")
        self.kernel = {}
        self.launch(instance="aitk-1111111111111111")
        with closing(sqlite3.connect(self.db)) as db:
            row = db.execute(
                "SELECT name,step,status,pid,job_config FROM Job"
            ).fetchone()
            self.assertEqual(row[:4], ("人像", 150, "stopped", None))
            self.assertEqual(json.loads(row[4])["config"]["name"], "人像")
            self.assertEqual(
                db.execute("SELECT is_running FROM Queue").fetchone()[0], 0
            )
            self.assertIsNone(
                db.execute("SELECT value FROM Settings WHERE key='HF_TOKEN'").fetchone()
            )
        self.assertTrue((self.data / "output" / "step.safetensors").exists())
        self.assertTrue((self.data / "datasets" / "人物").exists())
        self.stop()

    def test_optional_natten_index_is_not_used_for_required_dependencies(self):
        self.launch(gpu="T4")
        manager = MagicMock()
        manager.spec.NATTEN_FIND_LINKS = "https://whl.natten.org"
        manager.spec.NATTEN_VERSION = "0.21.7"
        plan = manager.spec.build_spec.return_value
        plan.python_version = "3.12"
        plan.find_links = ["other-source", manager.spec.NATTEN_FIND_LINKS]
        plan.optional_packages = [
            "flash-linear-attention",
            "natten==0.21.7+torch2130cu130",
        ]
        args = next(
            call.args[0]
            for call in self.run.call_args_list
            if call.args[0][0] == sys.executable
        )
        with (
            patch.dict(sys.modules, manager=manager),
            patch.object(sys, "argv", ["-c", args[-1]]),
            patch("platform.machine", return_value="x86_64"),
        ):
            exec(args[2], {})  # noqa: S102 - execute the actual manager adapter against a fake plan
        manager.spec.build_spec.assert_called_once_with(
            manager.detect.detect.return_value, allow_cpu=False
        )
        manager.env.sync.assert_called_once_with(
            plan, manager.detect.detect.return_value
        )
        self.assertEqual(plan.find_links, ["other-source"])
        self.assertEqual(
            plan.optional_packages,
            [
                "flash-linear-attention",
                (
                    "https://github.com/SHI-Labs/NATTEN/releases/download/v0.21.7/"
                    "natten-0.21.7%2Btorch2130cu130-cp312-cp312-linux_x86_64.whl"
                ),
            ],
        )
        self.stop()

    def test_setup_failure_surfaces_installer_output_instead_of_subprocess_traceback(
        self,
    ):
        def fail(args, **kwargs):
            if args[0] == sys.executable:
                self.assertEqual(kwargs["stdout"], subprocess.PIPE)
                self.assertEqual(kwargs["stderr"], subprocess.STDOUT)
                raise subprocess.CalledProcessError(
                    1,
                    args,
                    output="error: Failed to fetch package index\n  cause: HTTP 404 Not Found\n[x] Command failed (2): uv pip install ...\n",
                )
            self.install(args, **kwargs)

        self.run.side_effect = fail
        with self.assertRaisesRegex(RuntimeError, "安装依赖失败.*HTTP 404") as caught:
            self.launch()
        self.assertNotIn("Command failed", str(caught.exception))
        self.assertIn("Failed to fetch package index", self.log.getvalue())
        self.assertFalse((self.root / ".studio-built").exists())
        self.assertFalse(self.history.exists())
        self.popen.assert_not_called()

    def test_corrupt_history_is_never_replaced_even_on_restart(self):
        self.history.parent.mkdir(parents=True)
        self.history.write_text("broken")
        for restart in (False, True):
            with self.assertRaisesRegex(RuntimeError, "任务记录损坏"):
                self.launch(restart=restart)
            self.assertEqual(self.history.read_text(), "broken")
            self.assertFalse((self.history.parent / "instance").exists())
        self.popen.assert_not_called()

    def test_backup_failure_preserves_previous_snapshot_and_can_retry(self):
        self.launch()
        self.add_job()
        with (
            patch.object(Path, "replace", side_effect=OSError("Drive full")),
            self.assertRaises(OSError),
        ):
            self.stop()
        self.assertIn("STUDIO_SYNC_FAILED", self.log.getvalue())
        self.colab.drive.flush_and_unmount.assert_not_called()
        self.assertEqual(self.history.read_text(), "[]")
        self.stop()
        self.assertEqual(len(json.loads(self.history.read_text(encoding="utf-8"))), 1)
        self.colab.drive.flush_and_unmount.assert_called_once()

    def test_periodic_snapshot_and_unmount_retry(self):
        self.launch()
        self.add_job()
        server = self.kernel["studio_cleanup"].__self__
        with patch.object(server.done, "wait", side_effect=[False, True]) as wait:
            server.backup()
            wait.assert_called_with(30)
        jobs = json.loads(self.history.read_text(encoding="utf-8"))
        self.assertEqual(jobs[0]["step"], 123)
        self.colab.drive.flush_and_unmount.side_effect = [OSError("Drive busy"), None]
        with self.assertRaises(OSError):
            self.stop()
        self.assertIn("STUDIO_SYNC_FAILED", self.log.getvalue())
        self.stop()
        self.assertNotIn("studio_cleanup", self.kernel)
        for child in server.children:
            child.terminate.assert_called_once()

    def test_failed_worker_does_not_leave_a_web_server_or_drive_marker(self):
        worker = MagicMock(**{"poll.return_value": 1})
        web = MagicMock(**{"poll.return_value": None})
        self.popen.side_effect = [worker, web]
        with self.assertRaisesRegex(RuntimeError, "启动失败"):
            self.launch()
        web.terminate.assert_called_once()
        self.assertNotIn("STUDIO_READY", self.log.getvalue())
        self.assertFalse((self.history.parent / "instance").exists())
        self.stop()

    def test_busy_project_expiration_and_unknown_listener(self):
        marker = self.history.parent / "instance"
        marker.parent.mkdir(parents=True)
        marker.write_text("other-vm")
        with self.assertRaisesRegex(RuntimeError, "已有 AI Toolkit"):
            self.launch()
        os.utime(marker, (1, 1))
        self.probe.connect_ex.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "8675"):
            self.launch(restart=True)
        self.run.assert_not_called()
        self.popen.assert_not_called()
        self.probe.connect_ex.return_value = 1
        self.launch(gpu="CPU")
        self.assertIn(
            [sys.executable, "-c", self.kernel["TOOLKIT_INSTALL"], "CPU"],
            [c.args[0] for c in self.run.call_args_list],
        )
        self.stop()
        self.assertFalse(marker.exists())

    def test_only_signal_trainers_from_this_instance(self):
        self.launch()
        owned, foreign, unrelated = (MagicMock() for _ in range(3))
        for proc in (owned, foreign, unrelated):
            proc.cmdline.return_value = [
                "python",
                "/content/ai-toolkit/run.py",
                "config.json",
            ]
        tag = self.kernel["studio_options"]["instance"]
        owned.environ.return_value = {"COLAB_STUDIO_INSTANCE": tag, "AITK_JOB_ID": "a"}
        foreign.environ.return_value = {
            "COLAB_STUDIO_INSTANCE": "other",
            "AITK_JOB_ID": "b",
        }
        unrelated.environ.return_value = {"COLAB_STUDIO_INSTANCE": tag}
        self.psutil.process_iter.return_value = [owned, foreign, unrelated]
        self.stop()
        owned.send_signal.assert_called_once()
        foreign.send_signal.assert_not_called()
        unrelated.send_signal.assert_not_called()
