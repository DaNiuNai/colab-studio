"""Offline checks. Never call the real CLI, Drive or a model host."""

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import civitai
import comfy_colab
import download_model
from colab_runtime import STOP_CODE, ColabRuntime, Stopped

URL = "https://example.com/weight.safetensors"
FILE = "weight.safetensors"
DATA = b"test model"
SHA = hashlib.sha256(DATA).hexdigest()


class OfflineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        output = redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)


class LauncherTests(OfflineTest):
    def setUp(self):
        super().setUp()
        self.drive = self.root / "drive" / "MyDrive"
        self.torch = MagicMock()
        self.torch.__version__ = "offline"
        self.torch.cuda.get_device_properties.return_value.total_memory = 24 * 2**30
        self.colab = MagicMock()
        self.network = MagicMock()
        modules = patch.dict(
            sys.modules,
            {
                "torch": self.torch,
                "requests": self.network,
                "google": MagicMock(),
                "google.colab": self.colab,
            },
        )
        modules.start()
        self.addCleanup(modules.stop)

    def run_remote(self, source, scope):
        # Simulate the VM filesystem and kernel without calling Colab.
        exec(source.replace("/content", str(self.root)), scope)  # noqa: S102

    def test_cloud_launch_and_stop(self):
        self.drive.mkdir(parents=True)
        project = self.drive / "Comfy-Colab"

        def install(cmd, check):
            if cmd[:2] == ["git", "clone"]:
                root = Path(cmd[-1])
                root.mkdir()
                (root / "requirements.txt").touch()
            else:
                self.assertEqual(cmd[1:4], ["-m", "pip", "install"])

        for gpu in comfy_colab.GPUS:
            self.torch.cuda.is_available.return_value = gpu != "CPU"
            scope = {}
            with self.subTest(gpu=gpu), patch("subprocess.run", install), patch("subprocess.Popen") as start:
                start.return_value.poll.return_value = None
                self.run_remote(comfy_colab.compose(gpu), scope)
                start.assert_called_once()
                args = start.call_args.args[0]
                self.assertEqual("--cpu" in args, gpu == "CPU")
                for key in ("input", "user", "models"):
                    self.assertEqual(args[args.index(f"--{key}-directory") + 1], str(project / key))
                self.assertEqual(Path(args[args.index("--output-directory") + 1]).parent, project / "output")
                self.assertEqual(
                    {p.name for p in (project / "models").iterdir()}, set(download_model.DIRECTORIES)
                )
                self.network.get.assert_called_once_with("http://127.0.0.1:8188/system_stats", timeout=3)
                self.network.reset_mock()
                self.run_remote(STOP_CODE, scope)
                start.return_value.terminate.assert_called_once()
                self.colab.drive.flush_and_unmount.assert_called_once()
                self.colab.reset_mock()

    def test_missing_drive_or_wrong_hardware_stops_before_install(self):
        self.torch.cuda.is_available.return_value = False
        with patch("subprocess.run") as install, patch("subprocess.Popen") as start:
            with self.assertRaisesRegex(RuntimeError, "Drive"):
                self.run_remote(comfy_colab.compose("CPU"), {})
            self.drive.mkdir(parents=True)
            with self.assertRaisesRegex(RuntimeError, "GPU"):
                self.run_remote(comfy_colab.compose("G4"), {})
            install.assert_not_called()
            start.assert_not_called()


class DownloadTests(OfflineTest):
    def setUp(self):
        super().setUp()
        self.target = self.root / "Comfy-Colab/models/loras/风格" / FILE
        self.get = MagicMock()
        modules = patch.dict(
            sys.modules, {"requests": SimpleNamespace(get=self.get, RequestException=ConnectionError)}
        )
        modules.start()
        self.addCleanup(modules.stop)

    def fetch(self, expected=SHA):
        code = download_model.compose(URL, "loras/风格", FILE, expected)
        # Exercise the exact code sent to the VM with a temporary Drive and fake requests.
        exec(code.replace("/content/drive/MyDrive", str(self.root)), {})  # noqa: S102

    def response(self, data=DATA, **headers):
        reply = MagicMock(status_code=200, headers=headers, is_redirect=False)
        reply.__enter__.return_value = reply
        reply.iter_content.return_value = [data]
        return reply

    def test_hugging_face_and_direct_links(self):
        url = "https://huggingface.co/owner/repo/blob/main/a%20b.safetensors?download=true"
        self.assertEqual(download_model.normalize_url(url), url.replace("/blob/", "/resolve/"))
        self.assertEqual(download_model.normalize_url(URL), URL)
        for invalid in ["http://example.com/x", "file:///url", "https://huggingface.co/owner/repo", ""]:
            with self.assertRaises(ValueError):
                download_model.normalize_url(invalid)

    def test_destination_prompts(self):
        with patch("builtins.input", side_effect=["", ""]):
            self.assertEqual(download_model.choose_directory("loras"), "loras")
            self.assertEqual(download_model.choose_filename("loras", FILE), FILE)
        with patch("builtins.input", side_effect=["99", "../other", "2", "../bad", "新模型.v1.1"]):
            folder = download_model.choose_directory("checkpoints")
            self.assertEqual(folder, "diffusion_models")
            self.assertEqual(download_model.choose_filename(folder, FILE), "新模型.v1.1.safetensors")
        with patch("builtins.input", side_effect=["loras/Anima/", "测试.safetensors"]):
            folder = download_model.choose_directory()
            self.assertEqual(folder, "loras/Anima")
            self.assertEqual(download_model.choose_filename(folder, FILE), "测试.safetensors")
        with patch("builtins.input", side_effect=["", "模型", "模型.gguf"]):
            self.assertEqual(download_model.choose_filename("diffusion_models", ""), "模型.gguf")
        with patch("builtins.input", return_value="q"), self.assertRaises(Stopped):
            download_model.choose_filename("loras", FILE)

    def test_path_validation_and_symlink(self):
        for folder, name in [("/other", FILE), ("../other", FILE), ("models/vae", FILE), ("vae", "../file")]:
            with self.assertRaises(ValueError):
                download_model.validate_destination(folder, name)
        other = self.root / "unrelated"
        other.mkdir()
        (self.root / "Comfy-Colab").symlink_to(other)
        with self.assertRaises(ValueError):
            self.fetch()
        self.assertFalse(list(other.iterdir()))
        self.get.assert_not_called()

    def test_redirect_success_and_duplicate(self):
        redirect = self.response(Location="https://cdn.example.com/file")
        redirect.is_redirect = True
        self.get.side_effect = [redirect, self.response(**{"Content-Length": str(len(DATA))})]
        self.fetch()
        self.fetch()
        self.fetch(None)
        with self.assertRaisesRegex(RuntimeError, "同名文件校验失败"):
            self.fetch("0" * 64)
        self.assertEqual(self.get.call_count, 2)
        self.assertEqual(self.target.read_bytes(), DATA)
        self.assertEqual(list(self.target.parent.iterdir()), [self.target])

    def test_bad_responses_leave_no_weights(self):
        interrupted = self.response()

        def chunks(chunk_size):
            yield b"partial"
            raise ConnectionError()

        interrupted.iter_content.side_effect = chunks
        for reply in [
            self.response(b""),
            self.response(b"<html>login"),
            self.response(b"wrong hash"),
            self.response(**{"Content-Length": "999"}),
            self.response(**{"Content-Type": "text/html"}),
            interrupted,
        ]:
            self.get.return_value = reply
            with self.assertRaises(RuntimeError):
                self.fetch()
            self.assertFalse(list(self.target.parent.iterdir()))


class CivitaiTests(OfflineTest):
    def setUp(self):
        super().setUp()
        self.file = {
            "id": 456,
            "name": FILE,
            "type": "Model",
            "sizeKB": 2000,
            "hashes": {"SHA256": SHA.upper()},
            "metadata": {"format": "SafeTensor", "fp": "fp16"},
            "downloadUrl": "https://other.invalid/dont-use-this",
        }
        self.version = {
            "id": 123,
            "modelId": 42,
            "name": "v2",
            "baseModel": "Anima",
            "model": {"type": "LORA", "name": "Demo"},
            "files": [self.file],
        }
        self.model = {"id": 42, "name": "Demo", "type": "LORA", "modelVersions": [self.version]}

    def test_interactive_destination_before_confirmation(self):
        args = SimpleNamespace(
            url=None,
            directory=None,
            name=None,
            sha256=None,
            dry_run=False,
            yes=False,
            preview=False,
            cpu=False,
        )
        for host in ("civitai.com", "civitai.red"):
            answers = [f"https://{host}/models/42", "loras/Anima/人物", "角色 A", "q"]
            with patch("builtins.input", side_effect=answers), patch.object(civitai, "Client") as client:
                client.return_value.metadata.return_value = self.model
                with (
                    patch.object(download_model, "active_canvas", return_value=None),
                    self.assertRaises(Stopped),
                ):
                    download_model.download(args)
                client.return_value.signed_url.assert_not_called()
                self.assertIn("Comfy-Colab/models/loras/Anima/人物/角色 A.safetensors", sys.stdout.getvalue())

    def test_page_and_file_choice(self):
        self.model["modelVersions"].insert(0, dict(self.version, id=100, name="old"))
        self.version["files"].insert(0, dict(self.file, id=455, name="alt.safetensors"))
        self.version["files"].insert(0, dict(self.file, id=454, name="training.zip"))
        get_json = MagicMock(return_value=self.model)
        page = civitai.parse_page("https://www.civitai.red/models/42/demo")
        with patch("builtins.input", side_effect=["2", "2"]) as prompt:
            chosen = civitai.select(page, get_json)
        self.assertEqual(prompt.call_count, 2)
        self.assertEqual(page.host, "civitai.red")
        get_json.assert_called_once_with("/api/v1/models/42")
        self.assertEqual(chosen, civitai.Selection("/api/download/models/123?fileId=456", FILE, "loras", SHA))

    def test_one_version_and_one_file(self):
        with patch("builtins.input", side_effect=AssertionError):
            for host in ("civitai.red", "civitai.com"):
                for path in (
                    "/models/42",
                    "/models/42/slug?modelVersionId=123",
                    "/model-versions/123",
                    "/api/download/models/123?type=Model&format=SafeTensor&fp=fp16",
                ):
                    page = civitai.parse_page("https://" + host + path)
                    data = self.version if page.version else self.model
                    self.assertEqual(civitai.select(page, MagicMock(return_value=data)).name, FILE)

    def test_pinned_file_and_mismatched_version(self):
        self.version["files"].append(dict(self.file, id=999, name="vae.safetensors", type="VAE"))
        page = civitai.parse_page("https://civitai.com/api/download/models/123?fileId=999")
        self.assertEqual(civitai.select(page, lambda _: self.version).folder, "vae")
        wrong = civitai.parse_page("https://civitai.com/models/99?modelVersionId=123")
        with self.assertRaises(ValueError):
            civitai.select(wrong, lambda _: self.version)

    def test_credentials_only_go_to_exact_origin(self):
        for host in ("civitai.com", "civitai.red"):
            with patch("http.client.HTTPSConnection") as connect:
                client = civitai.Client(host, "dummy-secret")
                response = connect.return_value.getresponse.return_value
                response.status = 307
                response.getheader.return_value = "https://example.com/file?temporary=abc"
                self.assertEqual(
                    client.signed_url("/api/download/models/123"), response.getheader.return_value
                )
                self.assertEqual(connect.call_args.args[0], host)
                request = connect.return_value.request
                request.assert_called_once()
                self.assertEqual(request.call_args.kwargs["headers"]["Authorization"], "Bearer dummy-secret")
                response.getheader.return_value = "https://example.com/?token=dummy-secret"
                with self.assertRaises(RuntimeError):
                    client.signed_url("/api/download/models/123")
                response.status = 403
                with self.assertRaisesRegex(RuntimeError, "403"):
                    client.signed_url("/api/download/models/123")
        self.assertIsNone(civitai.parse_page("https://civitai.red.example.com/models/42"))
        with self.assertRaises(ValueError):
            civitai.Client("other.invalid", "dummy-secret")
        with self.assertRaises(ValueError):
            civitai.parse_page("https://civitai.red/models/42?token=oops")

    def test_reuse_end_to_end_without_leaking_credentials(self):
        ui = ColabRuntime(self.root, "comfy-", "stop")
        dl = ColabRuntime(self.root / "download", "comfy-dl-", "stop")
        session = "comfy-0123456789abcdef"
        (self.root / "session").write_text(session)
        link = "https://storage.example.net/download?temporary=abc"
        incoming = MagicMock(is_redirect=False, status_code=200, headers={})
        incoming.__enter__.return_value = incoming
        incoming.iter_content.return_value = [DATA]
        get = MagicMock(return_value=incoming)
        modules = {"requests": SimpleNamespace(get=get, RequestException=ConnectionError)}
        argv = ["download_model.py", "https://civitai.red/models/42", "--yes"]
        mock_http = MagicMock()
        meta, signed = MagicMock(status=200), MagicMock(status=307)
        meta.read.return_value = json.dumps(self.model).encode()
        signed.getheader.return_value = link
        mock_http.return_value.getresponse.side_effect = [meta, signed]
        for stub in [
            patch.object(download_model, "canvas", ui),
            patch.object(download_model, "runtime", dl),
            patch.dict(os.environ, {"CIVITAI_API_KEY": "dummy-secret"}),
            patch.object(sys, "argv", argv),
            patch.dict(sys.modules, modules),
            patch("http.client.HTTPSConnection", mock_http),
            patch("subprocess.run", side_effect=AssertionError),
            patch("subprocess.Popen", side_effect=AssertionError),
            patch("os.umask"),
        ]:
            stub.start()
            self.addCleanup(stub.stop)

        def step(name, *cmd):
            self.assertNotIn("CIVITAI_API_KEY", os.environ)
            self.assertEqual(name, session)
            self.assertNotIn("dummy-secret", repr(cmd))
            self.assertNotIn(link, repr(cmd))
            if cmd[1] == "upload":
                self.assertEqual(Path(cmd[-2]).read_text(), link)
                (self.root / Path(cmd[-1]).name).write_text(link)
            else:
                self.assertEqual(cmd[1], "exec")
                code = Path(cmd[-1]).read_text()
                self.assertNotIn("dummy-secret", code)
                self.assertNotIn(link, code)
                server = MagicMock()
                server.poll.return_value = None
                scope = {"server": server}
                exec(code.replace("/content", str(self.root)), scope)  # noqa: S102
                self.assertNotIn("link", scope)
                self.assertNotIn("params", scope)
                server.terminate.assert_not_called()

        drive = self.root / "drive/MyDrive"
        drive.mkdir(parents=True)
        with ui.lock() as owned, patch.object(dl, "run_step", side_effect=step) as run:
            self.assertTrue(owned)
            self.assertEqual(download_model.main(), 0)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(ui.session(), session)
        self.assertIsNone(dl.session())
        self.assertEqual((drive / "Comfy-Colab/models/loras" / FILE).read_bytes(), DATA)
        self.assertEqual(get.call_args.args[0], link)
        self.assertNotIn("Authorization", get.call_args.kwargs["headers"])
        self.assertFalse(list(self.root.rglob("*.txt")))
        self.assertNotIn("dummy-secret", sys.stdout.getvalue())
        self.assertNotIn(link, sys.stdout.getvalue())

    def test_stale_or_stopping_canvas(self):
        ui = ColabRuntime(self.root, "comfy-", "stop")
        with patch.object(download_model, "canvas", ui):
            self.assertIsNone(download_model.active_canvas())
            session = "comfy-0123456789abcdef"
            (self.root / "session").write_text(session)
            with self.assertRaises(RuntimeError):
                download_model.active_canvas()
            with ui.lock(), self.assertRaises(RuntimeError):
                (self.root / (session + ".stop")).touch()
                download_model.active_canvas()


class RuntimeTests(OfflineTest):
    def setUp(self):
        super().setUp()
        self.runtime = ColabRuntime(self.root / "download", "comfy-dl-", "重试")
        self.ui = self.root / "session"
        self.ui.write_text("comfy-0123456789abcdef")
        self.calls = []
        self.failure = None
        for mock in [
            patch("signal.signal"),
            patch("subprocess.run", self.run_cli),
            patch("subprocess.Popen", self.popen),
        ]:
            mock.start()
            self.addCleanup(mock.stop)

    def run_cli(self, cmd, **kwargs):
        self.calls.append(cmd)
        if cmd[1] == self.failure and kwargs.get("check"):
            raise subprocess.CalledProcessError(1, cmd)
        report = "Current balance: 1.00" if cmd[1] == "usage" else ""
        return subprocess.CompletedProcess(cmd, int(cmd[1] == self.failure), report, "")

    def popen(self, cmd):
        self.calls.append(cmd)
        if "-f" in cmd:
            code = Path(cmd[-1]).read_text()
            self.assertIn("download_on_colab(*params)", code)
            self.assertNotIn("main.py", code)
        child = MagicMock(returncode=int(cmd[1] == self.failure))
        child.__enter__.return_value = child
        child.poll.return_value = child.returncode
        return child

    def test_cpu_lifecycle(self):
        args = SimpleNamespace(
            url=URL, directory="vae", name=None, sha256=SHA, dry_run=False, yes=True, preview=False, cpu=True
        )
        with patch.object(download_model, "runtime", self.runtime):
            download_model.download(args)
        self.assertEqual(
            [c[1] for c in self.calls], ["usage", "new", "usage", "drivemount", "exec", "exec", "stop"]
        )
        name = self.calls[1][3]
        self.assertEqual(self.calls[1], ["colab", "new", "-s", name])
        self.assertTrue(name.startswith("comfy-dl-"))
        for cmd in self.calls:
            if cmd[1] != "usage":
                self.assertEqual(cmd[3], name)
        self.assertIsNone(self.runtime.session())
        self.assertEqual(self.ui.read_text(), "comfy-0123456789abcdef")

    def test_release_after_mount_failure_and_cancellation(self):
        self.failure = "drivemount"
        with self.assertRaises(RuntimeError), self.runtime.create("CPU"):
            self.fail("Failed mount must not reach the download")
        self.assertEqual(self.calls[-1][1], "stop")
        self.failure = None
        with self.assertRaises(Stopped), self.runtime.create("CPU") as name:
            self.runtime.interrupt()
            self.runtime.checkpoint(name)
        self.assertEqual(self.calls[-1], ["colab", "stop", "-s", name])

    def test_sync_error_does_not_prevent_stop(self):
        self.failure = "exec"
        error = self.assertRaisesRegex(RuntimeError, "同步未确认")
        with redirect_stderr(io.StringIO()), error, self.runtime.create("CPU") as name:
            pass
        self.assertEqual(self.calls[-1], ["colab", "stop", "-s", name])
        self.assertIsNone(self.runtime.session())

    def test_no_credit_no_instance(self):
        with patch("subprocess.run", return_value=SimpleNamespace(stdout="Current balance: 0.00")) as run:
            with self.assertRaisesRegex(RuntimeError, "计算单元"), self.runtime.create("CPU"):
                self.fail("Unexpected paid session")
            run.assert_called_once()
            self.assertEqual(run.call_args.args[0], ["colab", "usage"])
            self.assertIsNone(self.runtime.session())

    def test_stop_retry_and_duplicate_prevention(self):
        self.failure = "stop"
        with self.assertRaises(RuntimeError), self.runtime.create("CPU") as name:
            pass
        self.assertEqual(self.runtime.session(), name)
        self.failure = None
        with self.assertRaises(RuntimeError), self.runtime.create("CPU"):
            self.fail("Unexpected duplicate session")
        self.runtime.stop()
        self.assertIsNone(self.runtime.session())
        self.assertEqual(sum(cmd[1] == "new" for cmd in self.calls), 1)
        self.assertEqual(self.calls[-1], ["colab", "stop", "-s", name])


if __name__ == "__main__":
    unittest.main()
