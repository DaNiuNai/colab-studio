#!/usr/bin/env python3
"""Download a model on the running ComfyUI instance or a dedicated CPU runtime."""

import argparse
import contextlib
import inspect
import os
import re
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path
from urllib.parse import unquote, urlsplit

import civitai
from colab_runtime import ColabRuntime, Stopped
from comfy_colab import runtime as canvas

runtime = ColabRuntime(
    Path(__file__).resolve().parent / ".runtime" / "download",
    "comfy-dl-",
    "运行 python3 download_model.py --stop",
)
DIRECTORIES = {
    "checkpoints": "整合模型",
    "diffusion_models": "扩散模型",
    "text_encoders": "文本编码器",
    "vae": "图像编解码器",
    "loras": "LoRA",
    "controlnet": "ControlNet",
    "clip_vision": "视觉编码器",
    "upscale_models": "放大模型",
}


def normalize_url(url):
    if any(c.isspace() or not c.isprintable() for c in url) or "\\" in url:
        raise ValueError("链接包含空白或无效字符，请复制完整的 HTTPS 文件链接。")
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username is not None:
        raise ValueError("请提供 HTTPS 文件链接，链接中不能包含用户名和密码。")
    if parts.port == 0:
        raise ValueError("无效的端口。")
    path = parts.path
    if parts.hostname in {"huggingface.co", "hf.co"}:
        path = re.sub(r"^(/[^/]+/[^/]+)/blob/", r"\1/resolve/", path, count=1)
        if not re.match(r"^/[^/]+/[^/]+/resolve/[^/]+/.+", path):
            raise ValueError("请打开 Hugging Face 中的具体模型文件，粘贴文件页面或下载链接。")
    return parts._replace(path=path, fragment="").geturl()


def validate_destination(folder, name=None):
    parts = folder.split("/")
    if name is not None:
        parts.append(name)
    for part in parts:
        if (
            not part
            or part.startswith(".")
            or part != part.strip()
            or "/" in part
            or "\\" in part
            or not part.isprintable()
            or len(part.encode()) > 255
        ):
            raise ValueError("请输入 models 下的相对子目录和单独的文件名，不允许隐藏文件或路径跳转。")
    if folder.split("/")[0].lower() in {"comfy-colab", "models"}:
        raise ValueError("请从 models 的下一级开始填写，例如 loras 或 loras/风格。")


def choose_directory(suggested=None):
    print("\n选择「Comfy-Colab/models」下的目标目录")
    for i, (key, label) in enumerate(DIRECTORIES.items(), 1):
        print(f"  {i}  {key:<18}  {label}")
    if suggested:
        print(f"回车使用推荐目录 {suggested}")
    while True:
        choice = input("输入序号或相对目录（如 loras/Anima），按 q 退出 › ").strip()
        if choice.lower() == "q" or (not choice and not suggested):
            raise Stopped
        if not choice:
            return suggested
        if choice.isdecimal():
            if 1 <= int(choice) <= len(DIRECTORIES):
                return list(DIRECTORIES)[int(choice) - 1]
            print("目录序号超出范围，请重新输入。")
            continue
        folder = choice.rstrip("/")
        try:
            validate_destination(folder)
        except ValueError as error:
            print(error)
            continue
        return folder


def choose_filename(folder, suggested):
    suffix = Path(suggested).suffix
    if suggested:
        print(f"\n回车保留文件名 {suggested}")
        if suffix:
            print(f"将保留 {suffix} 扩展名，输入新名称时可以省略它。")
    while True:
        name = input("输入文件名，按 q 退出 › ").strip()
        if name.lower() == "q":
            raise Stopped
        name = name or suggested
        if not name or name.endswith(".") or (not suffix and not Path(name).suffix):
            print("请输入工作流所需的完整文件名（含扩展名）。")
            continue
        if suffix and not name.lower().endswith(suffix.lower()):
            name += suffix
        try:
            validate_destination(folder, name)
        except ValueError as error:
            print(error)
            continue
        return name


def download_on_colab(url, folder, name, expected, drive_root="/content/drive/MyDrive"):
    """Only this function and path validation are sent to the Colab kernel."""
    import hashlib
    import tempfile
    import time
    from pathlib import Path
    from urllib.parse import urljoin, urlsplit

    import requests

    validate_destination(folder, name)
    parent = Path(drive_root)
    if not parent.is_dir():
        raise RuntimeError("未找到已挂载的 Google Drive，下载已取消。")
    for part in ["Comfy-Colab", "models", *folder.split("/")]:
        parent = parent / part
        if parent.is_symlink():
            raise ValueError("项目及模型目录不能是符号链接。")
        parent.mkdir(exist_ok=True)
    target = parent / name
    if target.is_symlink():
        raise ValueError("目标文件不能是符号链接。")
    if target.exists():
        if not target.is_file() or not target.stat().st_size:
            raise RuntimeError("同名文件为空或目标是目录，请先检查云盘。")
        if expected:
            digest = hashlib.sha256()
            with target.open("rb") as existing:
                for chunk in iter(lambda: existing.read(4 * 1024**2), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected:
                raise RuntimeError("云盘中的同名文件校验失败，已保留原文件。")
            print("同名文件已通过 SHA-256 校验，跳过下载。")
        else:
            print("同名文件已存在，未校验内容，跳过下载。")
        return

    def open_stream(link):
        for _ in range(10):
            parts = urlsplit(link)
            if parts.scheme != "https" or not parts.hostname or parts.username is not None:
                raise ValueError("拒绝无效或非 HTTPS 的跳转链接。")
            response = requests.get(
                link,
                stream=True,
                allow_redirects=False,
                timeout=(30, 120),
                headers={"Accept-Encoding": "identity"},
            )
            if not response.is_redirect:
                return response
            with response:
                link = urljoin(link, response.headers["Location"])
        raise RuntimeError("链接跳转次数过多。")

    partial = None
    try:
        with open_stream(url) as response:
            if response.status_code != 200:
                raise RuntimeError(f"下载失败，HTTP {response.status_code}。请核对文件链接和访问权限。")
            mime = response.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if mime.startswith("text/") or mime in {
                "application/json",
                "application/xhtml+xml",
                "application/xml",
            }:
                raise RuntimeError("链接返回了网页或文本，请使用可公开下载的模型文件链接。")
            total = int(response.headers.get("Content-Length", 0))
            if response.headers.get("Content-Encoding", "identity") != "identity":
                total = 0
            received = 0
            digest = hashlib.sha256()
            last = time.monotonic()
            print(f"云端开始下载 {name}", flush=True)
            with tempfile.NamedTemporaryFile(
                dir=parent, prefix=".download-", suffix=".part", delete=False
            ) as out:
                partial = Path(out.name)
                for chunk in response.iter_content(chunk_size=4 * 1024**2):
                    if not chunk:
                        continue
                    if not received and chunk[:256].lstrip().lower().startswith(
                        (b"<!doctype html", b"<html", b"version https://git-lfs.github.com/spec/")
                    ):
                        raise RuntimeError("链接返回了网页或 Git LFS 指针，请换用实际文件链接。")
                    out.write(chunk)
                    digest.update(chunk)
                    received += len(chunk)
                    if time.monotonic() - last >= 5:
                        percent = f"（{received / total:.1%}）" if total else ""
                        print(f"已下载 {received / 1e9:.2f} GB {percent}", flush=True)
                        last = time.monotonic()
        if not received or (total and received != total):
            raise RuntimeError("文件为空或下载长度不符。")
        checksum = digest.hexdigest()
        if expected and checksum != expected:
            raise RuntimeError("SHA-256 校验失败，未保存模型。")
        if target.is_symlink() or target.exists():
            raise RuntimeError("下载期间出现同名文件，已保留原文件。")
        partial.rename(target)
        partial = None
        print(f"已写入 {target}（{received:,} 字节）\nSHA-256  {checksum}", flush=True)
    except requests.RequestException as exc:
        raise RuntimeError(f"云端网络请求失败（{type(exc).__name__}），请检查链接后重试。") from None
    finally:
        if partial:
            partial.unlink(missing_ok=True)


def read_ticket(path):
    from pathlib import Path

    ticket = Path(path)
    try:
        return ticket.read_text(encoding="utf-8")
    finally:
        ticket.unlink(missing_ok=True)


def compose(url, folder, name, expected, *, ticket=None, reuse=False):
    # Colab CLI logs the submitted code, so pass signed URLs separately as temporary data.
    source = [inspect.getsource(validate_destination), inspect.getsource(download_on_colab)]
    if ticket:
        source.extend([inspect.getsource(read_ticket), f"link = read_ticket({ticket!r})"])
    else:
        source.append(f"link = {url!r}")
    if reuse:
        source.extend(
            [
                "if globals().get('server') is None or server.poll() is not None:",
                "    raise RuntimeError('画布服务未就绪，请等待启动完成或指定 --cpu。')",
            ]
        )
    source.extend(
        [
            f"params = (link, {folder!r}, {name!r}, {expected!r})",
            "try:",
            "    download_on_colab(*params)",
            "finally:",
            "    del params, link",
        ]
    )
    code = "\n".join(source)
    compile(code, "download.py", "exec")
    return code


def active_canvas():
    name = canvas.session()
    if name:
        with canvas.lock() as available:
            if available or canvas.session() != name or (canvas.directory / (name + ".stop")).exists():
                raise RuntimeError("画布会话记录尚在，但启动器已退出或正在停止。请核对会话或指定 --cpu。")
    return name


@contextlib.contextmanager
def target_session(reuse):
    if not reuse:
        with runtime.create("CPU") as session:
            yield session
        return
    # The launcher owns the VM. Only serialize downloads; never mount, unmount or release its Drive.
    with runtime.lock() as owned:
        if not owned or runtime.session():
            raise RuntimeError("已有下载任务或未释放的下载实例，请先核对原下载窗口。")
        if active_canvas() != reuse:
            raise RuntimeError("画布会话已改变，未申请额外实例，请重试。")
        yield reuse


def execute_download(session, url, folder, name, expected, *, signed, reuse):
    if not signed:
        runtime.execute(session, compose(url, folder, name, expected, reuse=reuse))
        return
    remote = f"content/comfy-download-{uuid.uuid4().hex}.txt"
    code = compose(None, folder, name, expected, ticket="/" + remote, reuse=reuse)
    with tempfile.TemporaryDirectory(dir=runtime.directory, prefix="ticket-") as work:
        ticket = Path(work) / "url.txt"
        ticket.write_text(url, encoding="utf-8")
        runtime.run_step(session, "colab", "upload", "-s", session, str(ticket), remote)
    try:
        runtime.execute(session, code)
    except (Exception, KeyboardInterrupt):
        # The kernel normally removes the ticket on read. Clean up a failed submission too.
        with contextlib.suppress(OSError, subprocess.SubprocessError):
            subprocess.run(
                ["colab", "rm", "-s", session, remote], capture_output=True, timeout=20, check=False
            )
        raise


def download(args, key=""):
    raw = args.url or input("粘贴 Civitai 模型页面、Hugging Face 文件页或 HTTPS 直链，按 q 退出 › ").strip()
    if raw.lower() in {"", "q"}:
        raise Stopped
    url = normalize_url(raw)
    parts = urlsplit(url)
    page = civitai.parse_page(url)
    expected = args.sha256
    if expected and not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError("SHA-256 应为 64 位十六进制字符串。")
    if page and args.dry_run:
        print(f"Civitai 模型编号 {page.model or '待解析'}，版本编号 {page.version or '待选择'}。")
        print("链接格式检查通过。查看文件信息请使用 --preview。未联网或申请实例。")
        return

    suggested_folder = None
    if page:
        client = civitai.Client(page.host, key)
        print("已读取 CIVITAI_API_KEY。" if key.strip() else "未设置 CIVITAI_API_KEY，将尝试公开访问。")
        choice = civitai.select(page, client.metadata)
        suggested_folder = choice.folder
        suggested_name = choice.name
        if expected and choice.sha256 and expected != choice.sha256:
            raise ValueError("指定的 SHA-256 与 Civitai 不一致，已取消。")
        expected = expected or choice.sha256
        if not expected:
            print("此文件未提供 SHA-256，无法校验发布者摘要。")
    else:
        suggested_name = unquote(parts.path.rsplit("/", 1)[-1])
        if not Path(suggested_name).suffix:
            suggested_name = ""

    interactive = not (args.yes or args.dry_run or args.preview)
    folder = args.directory or suggested_folder
    if not folder or (interactive and not args.directory):
        folder = choose_directory(suggested_folder)
    validate_destination(folder)
    name = args.name or suggested_name
    if interactive and not args.name:
        if suggested_name:
            validate_destination(folder, suggested_name)
        name = choose_filename(folder, suggested_name)
    if not name:
        raise ValueError("链接未提供文件名，请用 --name 指定含扩展名的文件名。")
    validate_destination(folder, name)
    print(f"\n来源  {parts.hostname}\n目标  我的云端硬盘 / Comfy-Colab/models/{folder}/{name}")
    if expected:
        print("预期 SHA-256 ", expected)
    if args.dry_run:
        compose(url, folder, name, expected)
        print("离线检查通过，未联网或申请实例。")
        return
    if args.preview:
        print("预览结束，未连接 Colab 或下载权重。")
        return

    reuse = None if args.cpu else active_canvas()
    if reuse:
        print(f"将复用当前画布 {reuse}，按原实例费率计费。请保持画布运行，下载后不会停止它。")
    else:
        print("将单独申请 Colab CPU，挂载授权覆盖整个 Drive。结束后自动释放本次 CPU 实例。")
    print("运行期间可能消耗计算单元。同名文件不会被覆盖。")
    if not args.yes and input("回车开始，输入任意内容取消 › ").strip():
        raise Stopped
    if page:
        url = client.signed_url(choice.path)
    with target_session(reuse) as session:
        execute_download(session, url, folder, name, expected, signed=bool(page), reuse=bool(reuse))
    print("可在 ComfyUI 中刷新模型列表。")


def main():
    parser = argparse.ArgumentParser(description="优先复用当前画布实例，下载模型到 Google Drive")
    parser.add_argument("url", nargs="?", help="Civitai 模型页、HTTPS 直链或 Hugging Face 文件页")
    parser.add_argument("--dir", dest="directory", help="覆盖自动识别的 models 子目录，如 loras")
    parser.add_argument("--name", help="自定义文件名")
    parser.add_argument("--sha256", type=str.lower, help="核对发布者提供的 SHA-256")
    parser.add_argument(
        "--yes", action="store_true", help="采用已指定或推荐的路径并跳过确认，多版本和文件仍需选择"
    )
    parser.add_argument("--cpu", action="store_true", help="强制使用独立 CPU，不复用画布")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true", help="解析模型信息并预览，不使用 Colab")
    mode.add_argument("--dry-run", action="store_true", help="仅离线检查，不联网")
    mode.add_argument("--stop", action="store_true", help="仅停止此下载脚本记录的 CPU 会话")
    args = parser.parse_args()
    os.umask(0o077)
    # Prevent the CLI, its browser opener and other child processes inheriting the key.
    key = os.environ.pop("CIVITAI_API_KEY", "")
    try:
        if args.stop:
            if args.url or args.directory or args.name or args.sha256 or args.yes or args.cpu:
                parser.error("--stop 请单独使用。")
            runtime.stop()
        else:
            download(args, key)
    except (Stopped, EOFError, KeyboardInterrupt):
        print("操作已取消。")
    except (OSError, subprocess.SubprocessError, ValueError, RuntimeError) as exc:
        print(f"操作未完成。{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
