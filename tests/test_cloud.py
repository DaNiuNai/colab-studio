"""Run the Colab scripts against a temporary Drive with no network or package installs."""

import io
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch

CLOUD = Path(__file__).resolve().parents[1] / "cloud"
SCRIPT = "\n".join((CLOUD / name).read_text(encoding="utf-8") for name in ("server.py", "start.py"))


class CloudTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.base = Path(directory)
        self.project = self.base / "drive" / "MyDrive" / "My Project"
        self.project.mkdir(parents=True)
        self.nodes = self.project / "custom_nodes"
        self.root = self.base / "ComfyUI-v0.49.0"
        self.root.mkdir()
        (self.root / "requirements.txt").touch()
        (self.root / "manager_requirements.txt").touch()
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
        self.assertEqual(args[args.index("--base-directory") + 1], str(self.project))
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
        self.root.mkdir()
        (self.root / "requirements.txt").touch()
        (self.root / "manager_requirements.txt").touch()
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


if __name__ == "__main__":
    unittest.main()
