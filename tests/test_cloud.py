"""Run the Colab scripts against a temporary Drive with no network or package installs."""

import hashlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

from cloud.download import run_download
from cloud.index import read_metadata

CLOUD = Path(__file__).resolve().parents[1] / "cloud"
SCRIPT = "\n".join((CLOUD / name).read_text(encoding="utf-8") for name in ("server.py", "comfyui.py"))


class CloudTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.base = Path(directory)
        self.project = self.base / "drive" / "MyDrive" / "My Project"
        self.project.mkdir(parents=True)
        self.comfy = self.project / "comfyui"
        self.nodes = self.comfy / "custom_nodes"
        self.root = self.base / "ComfyUI-v0.49.0"
        self.checkout()
        torch = MagicMock()
        torch.cuda.is_available.return_value = False
        self.enterContext(patch.dict(sys.modules, torch=torch, requests=MagicMock()))
        self.enterContext(patch("importlib.metadata.version", return_value="1.0"))
        self.pip = self.enterContext(patch("subprocess.run"))
        self.popen = self.enterContext(patch("subprocess.Popen"))
        self.popen.side_effect = lambda *a, **kw: MagicMock(**{"poll.return_value": None})
        self.probe = self.enterContext(patch("socket.socket")).return_value.__enter__.return_value
        self.probe.connect_ex.return_value = 1
        self.logs = self.enterContext(redirect_stdout(io.StringIO()))
        self.kernel = {}

    def checkout(self):
        (self.root / "comfy").mkdir(parents=True)
        (self.root / "requirements.txt").touch()
        (self.root / "manager_requirements.txt").touch()
        self.cli_args = self.root / "comfy" / "cli_args.py"
        self.cli_args.write_text("--models-directory --disable-partner-nodes --disable-api-nodes")

    def launch(self, **options):
        self.kernel["studio_options"] = dict(
            gpu="CPU",
            project=self.project.name,
            version="v0.49.0",
            base_dir=str(self.base),
            **options,
        )
        exec(SCRIPT, self.kernel)  # noqa: S102 - local scripts share a simulated Colab kernel
        return self.popen.call_args.args[0]

    def test_parallel_instances_share_workflows_and_nodes_but_not_output(self):
        first = self.launch(custom_nodes=True)
        self.kernel = {}
        second = self.launch(custom_nodes=True)
        for key in ("--base-directory", "--models-directory", "--user-directory", "--input-directory"):
            self.assertEqual(first[first.index(key) + 1], second[second.index(key) + 1])
        output1 = Path(first[first.index("--output-directory") + 1])
        output2 = Path(second[second.index("--output-directory") + 1])
        self.assertNotEqual(output1, output2)
        for output in [output1, output2]:
            self.assertTrue(output.is_dir())
            self.assertEqual(output.parent, self.comfy / "output")
            self.assertIn(f"STUDIO_OUTPUT comfyui/output/{output.name}", self.logs.getvalue())
        self.assertEqual(set(self.project.iterdir()), {self.comfy})
        for option, folder in [("--models-directory", "models"), ("--user-directory", "user"), ("--input-directory", "input")]:
            self.assertEqual(Path(first[first.index(option) + 1]), self.comfy / folder)

    def test_enable_and_disable_on_same_instance(self):
        args = self.launch()
        self.assertIn("--disable-all-custom-nodes", args)
        self.assertIn("--disable-partner-nodes", args)
        self.assertNotIn("--enable-manager", args)
        self.assertFalse(self.nodes.exists())
        output = args[args.index("--output-directory") + 1]
        first = self.kernel["server"]
        self.pip.reset_mock()
        args = self.launch(restart=True, custom_nodes=True)
        first.terminate.assert_called_once()
        first.wait.assert_called_once()
        self.assertEqual(args[args.index("--output-directory") + 1], output)
        self.assertIn("--enable-manager", args)
        self.assertNotIn("--disable-all-custom-nodes", args)
        self.assertEqual(args[args.index("--base-directory") + 1], str(self.comfy))
        self.assertEqual(args[args.index("--temp-directory") + 1], str(self.root))
        self.assertTrue(self.nodes.is_dir())
        self.pip.assert_called_once()
        self.assertIn(str(self.root / "manager_requirements.txt"), self.pip.call_args.args[0])
        self.pip.reset_mock()
        (self.nodes / "example.py").touch()
        args = self.launch(restart=True, custom_nodes=False)
        self.pip.assert_not_called()
        self.assertNotIn("--enable-manager", args)
        self.assertIn("--disable-all-custom-nodes", args)
        self.assertTrue((self.nodes / "example.py").is_file())

    def test_older_release_uses_drive_models_and_legacy_api_flag(self):
        self.cli_args.write_text("--base-directory --disable-api-nodes")
        args = self.launch()
        self.assertNotIn("--models-directory", args)
        self.assertEqual(args[args.index("--base-directory") + 1], str(self.comfy))
        self.assertEqual(args[args.index("--temp-directory") + 1], str(self.root))
        self.assertIn("--disable-all-custom-nodes", args)
        self.assertNotIn("--disable-partner-nodes", args)
        self.assertIn("--disable-api-nodes", args)
        args = self.launch(restart=True, custom_nodes=True, manager=False, disable_partner_nodes=False)
        self.assertEqual(args.count("--base-directory"), 1)
        self.assertNotIn("--disable-api-nodes", args)
        first = self.kernel["server"]
        self.cli_args.write_text("--base-directory")
        with self.assertRaisesRegex(RuntimeError, "API"):
            self.launch(restart=True)
        first.terminate.assert_not_called()

    def test_restore_skips_disabled_and_survives_broken_nodes(self):
        for name in ["bad", "good", "old.disabled", ".disabled", "__pycache__"]:
            path = self.nodes / name
            path.mkdir(parents=True)
            (path / "requirements.txt").touch()
        manifest = self.nodes / "registry" / "pyproject.toml"
        manifest.parent.mkdir()
        manifest.write_text('[project]\ndependencies = ["example>=1"]', encoding="utf-8")
        restored = []

        def install(args, cwd=None, **kwargs):
            if cwd:
                restored.append(cwd.name)
                constraints = Path(args[args.index("-c") + 1]).read_text()
                self.assertIn("torch==1.0", constraints)
                if cwd.name == "bad":
                    raise subprocess.CalledProcessError(1, args)
                if cwd.name == "good":
                    self.assertEqual(args[-2:], ["-r", str(cwd / "requirements.txt")])
                if cwd.name == "registry":
                    self.assertEqual(args[-1], "example>=1")

        self.pip.side_effect = install
        args = self.launch(custom_nodes=True, manager=False, disable_partner_nodes=False)
        self.assertNotIn("--enable-manager", args)
        self.assertNotIn("--disable-partner-nodes", args)
        self.assertEqual(restored, ["bad", "good", "registry"])
        self.assertIn("STUDIO_NODE_WARNING", self.logs.getvalue())
        self.assertIn("STUDIO_READY", self.logs.getvalue())
        self.pip.reset_mock()
        self.launch(restart=True, custom_nodes=True, manager=False, restore_deps=False)
        self.pip.assert_not_called()

    def test_restart_refuses_an_unknown_listener(self):
        self.probe.connect_ex.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "8188"):
            self.launch(restart=True)
        self.popen.assert_not_called()

    def test_new_vm_uses_the_same_drive_and_reports_import_failures(self):
        self.launch(custom_nodes=True)
        node = self.nodes / "example"
        node.mkdir()
        requirements = node / "requirements.txt"
        requirements.touch()

        # Replace the VM's Python state and source checkout, keeping only the mounted Drive.
        self.kernel = {}
        self.root.rename(self.base / "previous-checkout")
        self.checkout()
        self.pip.reset_mock()

        def start(*args, stdout, **kwargs):
            stdout.write(f"   1.2 seconds (IMPORT FAILED): {node}\n")
            return MagicMock(**{"poll.return_value": None})

        self.popen.side_effect = start
        self.launch(custom_nodes=True)
        self.assertEqual(self.pip.call_count, 3)
        self.assertIn(str(requirements), self.pip.call_args.args[0])
        self.assertIn("STUDIO_NODE_WARNING 1 个扩展导入失败（example）", self.logs.getvalue())
        self.assertTrue(self.logs.getvalue().endswith("STUDIO_READY\n"))

    def test_incompatible_manager_keeps_previous_server(self):
        self.launch()
        first = self.kernel["server"]
        (self.root / "manager_requirements.txt").unlink()
        with self.assertRaisesRegex(RuntimeError, "Manager"):
            self.launch(restart=True, custom_nodes=True)
        first.terminate.assert_not_called()


class DownloadTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.drive = Path(directory)
        self.home = self.drive / "Project"
        self.requests = MagicMock()
        self.enterContext(patch.dict(sys.modules, requests=self.requests))
        self.requests.RequestException = ConnectionError
        self.response = self.requests.get.return_value
        self.response.__enter__.return_value = self.response
        self.response.is_redirect = False
        self.response.status_code = 200
        self.response.headers = {"Content-Type": "application/json"}
        self.payload = b'{"demo":true}'
        self.response.iter_content.return_value = [self.payload]

    def fetch(self, folder, name, destination="file", **extra):
        ticket = self.drive / "ticket"
        ticket.write_text("https://example.org/download")
        options = {
            "ticket": str(ticket),
            "cancel": str(self.drive / "cancel"),
            "project": "Project",
            "folder": folder,
            "name": name,
            "sha": hashlib.sha256(self.payload).hexdigest(),
            "source": "example.org",
            "destination": destination,
        }
        with redirect_stdout(io.StringIO()) as output:
            run_download({**options, **extra}, self.drive)
        self.assertFalse(ticket.exists())
        self.events = output.getvalue().splitlines()
        if self.events[-1] == "STUDIO_CANCELLED":
            self.assertFalse((self.drive / "cancel").exists())
            return None
        return json.loads(output.getvalue().split("STUDIO_RESULT ")[-1])

    def test_first_chunk_and_existing_file_report_progress(self):
        size = len(self.payload)
        self.response.headers["Content-Length"] = str(size)
        self.fetch("data", "tiny.json")
        self.assertEqual(self.events[:4], [
            "STUDIO_CHECKING", "STUDIO_CONNECTING",
            f"STUDIO_PROGRESS 0 {size}", f"STUDIO_PROGRESS {size} {size}",
        ])
        self.assertEqual(self.events[-2], "STUDIO_SAVING")
        self.assertTrue(self.fetch("data", "tiny.json")["skipped"])
        self.assertIn(f"STUDIO_VERIFY 0 {size}", self.events)
        self.requests.get.assert_called_once()

    def test_cancel_before_connect_and_between_redirects(self):
        cancel = self.drive / "cancel"
        cancel.touch()
        self.assertIsNone(self.fetch("data", "tiny.json"))
        self.requests.get.assert_not_called()

        def redirect(*args, **kwargs):
            cancel.touch()
            self.response.is_redirect = True
            self.response.headers["Location"] = "/other"
            return self.response

        self.requests.get.side_effect = redirect
        self.assertIsNone(self.fetch("data", "tiny.json"))
        self.requests.get.assert_called_once()
        self.response.iter_content.assert_not_called()

    def test_cancel_during_transfer_removes_partial_and_never_publishes(self):
        def chunks(**kwargs):
            yield self.payload
            (self.drive / "cancel").touch()
            yield self.payload

        self.response.iter_content.side_effect = chunks
        self.assertIsNone(self.fetch("data", "tiny.json"))
        self.assertEqual(list((self.home / "data").iterdir()), [])

    def test_project_files_and_model_metadata_are_separate(self):
        result = self.fetch("datasets/demo", "config.json")
        self.assertEqual(result["path"], "datasets/demo/config.json")
        self.assertEqual((self.home / result["path"]).read_bytes(), self.payload)
        self.assertTrue(self.fetch("datasets/demo", "config.json")["skipped"])
        self.assertEqual(self.fetch("", "README")["path"], "README")
        self.assertFalse((self.home / "metadata").exists())
        self.assertFalse((self.home / "models").exists())
        with self.assertRaisesRegex(RuntimeError, "文本"):
            self.fetch("loras", "invalid.pt", "model")
        self.response.headers["Content-Type"] = "application/octet-stream"
        model = self.fetch("loras", "example.pt", "model")
        self.assertEqual(model["path"], "loras/example.pt")
        comfy = self.home / "comfyui"
        self.assertTrue((comfy / "models" / model["path"]).is_file())
        self.assertEqual(len(list((comfy / "metadata" / "models").glob("*.json"))), 1)
        self.assertFalse((self.home / "metadata").exists())
        self.assertFalse((self.home / "models").exists())
        with redirect_stdout(io.StringIO()) as output:
            read_metadata(self.home.name, self.drive)
        self.assertIn('"path": "loras/example.pt"', output.getvalue())
        self.assertIn("STUDIO_INDEXED", output.getvalue())

    def test_invalid_directory_html_and_checksum_cannot_write_a_file(self):
        for folder in ["ColabStudio/models", "Comfy-Colab/models", "comfyui/models"]:
            with self.assertRaises(ValueError):
                self.fetch(folder, "example.pt", "model")
        for folder in ["../escape", "/root", "a//b", ".hidden", "metadata/models", "comfyui/metadata/models", "a\\b"]:
            with self.assertRaises(ValueError):
                self.fetch(folder, "example.txt")
        with self.assertRaises(ValueError):
            self.fetch("ok", "../bad")
        with self.assertRaises(ValueError):
            self.fetch("ok", "file", project="../bad")
        self.requests.get.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, "SHA-256"):
            self.fetch("ok", "example.json", sha="0" * 64)
        self.response.headers["Content-Type"] = "text/html"
        with self.assertRaisesRegex(RuntimeError, "网页"):
            self.fetch("ok", "example.json")
        self.assertEqual(list((self.home / "ok").iterdir()), [])


if __name__ == "__main__":
    unittest.main()
