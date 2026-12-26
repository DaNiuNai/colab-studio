def validate_destination(project, folder, name, destination):
    if destination not in {"model", "file"}:
        raise ValueError("未知下载类型。")
    parts = [] if destination == "file" and not folder else folder.split("/")
    for part in [project, *parts, name]:
        if (
            not part
            or part.startswith(".")
            or part != part.strip()
            or "/" in part
            or "\\" in part
            or not part.isprintable()
            or len(part.encode()) > 255
        ):
            raise ValueError("请输入相对目录和单独的文件名，不允许隐藏文件或路径跳转。")
    if destination == "file":
        target = [part.lower() for part in [*parts, name]]
        if target[:2] == ["comfyui", "metadata"] or target[0] == "metadata":
            raise ValueError("请勿在模型索引目录中下载普通文件。")
        return parts
    if parts[0].lower() in {"colabstudio", "comfy-colab", "comfyui", "models"}:
        raise ValueError("请从 comfyui/models 的下一级开始填写，例如 loras 或 loras/风格。")
    return ["comfyui", "models", *parts]


def download_on_colab(
    url, folder, name, expected, project, cancel, drive_root="/content/drive/MyDrive", destination="model"
):
    """Only this function and path validation are sent to the Colab kernel."""
    import hashlib
    import tempfile
    import time
    from pathlib import Path
    from urllib.parse import urljoin, urlsplit

    import requests

    def check_cancel():
        if cancel.exists():
            raise InterruptedError("任务已取消")

    print("STUDIO_CHECKING", flush=True)
    check_cancel()
    parts = validate_destination(project, folder, name, destination)
    parent = Path(drive_root)
    if not parent.is_dir():
        raise RuntimeError("未找到已挂载的 Google Drive，下载已取消。")
    for part in [project, *parts]:
        parent = parent / part
        if parent.is_symlink():
            raise ValueError("项目及下载目录不能是符号链接。")
        parent.mkdir(exist_ok=True)
    target = parent / name
    if target.is_symlink():
        raise ValueError("目标文件不能是符号链接。")
    check_cancel()
    if target.exists():
        if not target.is_file() or not target.stat().st_size:
            raise RuntimeError("同名文件为空或目标是目录，请先检查云盘。")
        if expected:
            digest = hashlib.sha256()
            size = target.stat().st_size
            checked = 0
            last = time.monotonic()
            print(f"STUDIO_VERIFY 0 {size}", flush=True)
            with target.open("rb") as existing:
                for chunk in iter(lambda: existing.read(4 * 1024**2), b""):
                    check_cancel()
                    digest.update(chunk)
                    checked += len(chunk)
                    if time.monotonic() - last >= 1:
                        print(f"STUDIO_VERIFY {checked} {size}", flush=True)
                        last = time.monotonic()
            if digest.hexdigest() != expected:
                raise RuntimeError("云盘中的同名文件校验失败，已保留原文件。")
            print("同名文件已通过 SHA-256 校验，跳过下载。")
        else:
            print("同名文件已存在，未校验内容，跳过下载。")
        return target, expected or "", True

    def open_stream(link):
        for _ in range(10):
            check_cancel()
            parts = urlsplit(link)
            if parts.scheme != "https" or not parts.hostname or parts.username is not None:
                raise ValueError("拒绝无效或非 HTTPS 的跳转链接。")
            response = requests.get(
                link,
                stream=True,
                allow_redirects=False,
                timeout=(15, 45),
                headers={"Accept-Encoding": "identity"},
            )
            if not response.is_redirect:
                return response
            with response:
                link = urljoin(link, response.headers["Location"])
        raise RuntimeError("链接跳转次数过多。")

    partial = None
    try:
        print("STUDIO_CONNECTING", flush=True)
        with open_stream(url) as response:
            check_cancel()
            if response.status_code != 200:
                raise RuntimeError(f"下载失败，HTTP {response.status_code}。请核对文件链接和访问权限。")
            mime = response.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if mime in {"text/html", "application/xhtml+xml"}:
                raise RuntimeError("链接返回了网页，请换用实际文件链接。")
            if destination == "model" and (
                mime.startswith("text/") or mime in {"application/json", "application/xml"}
            ):
                raise RuntimeError("链接返回了文本，请使用可公开下载的模型文件链接。")
            total = int(response.headers.get("Content-Length", 0))
            if response.headers.get("Content-Encoding", "identity") != "identity":
                total = 0
            received = 0
            digest = hashlib.sha256()
            last = time.monotonic()
            print(f"STUDIO_PROGRESS 0 {total}", flush=True)
            with tempfile.NamedTemporaryFile(
                dir=parent, prefix=".download-", suffix=".part", delete=False
            ) as out:
                partial = Path(out.name)
                for chunk in response.iter_content(chunk_size=256 * 1024):
                    check_cancel()
                    if not chunk:
                        continue
                    if not received and chunk[:256].lstrip().lower().startswith(
                        (b"<!doctype html", b"<html", b"version https://git-lfs.github.com/spec/")
                    ):
                        raise RuntimeError("链接返回了网页或 Git LFS 指针，请换用实际文件链接。")
                    out.write(chunk)
                    digest.update(chunk)
                    received += len(chunk)
                    if received == len(chunk) or time.monotonic() - last >= 1:
                        print(f"STUDIO_PROGRESS {received} {total}", flush=True)
                        last = time.monotonic()
                check_cancel()
                print(f"STUDIO_PROGRESS {received} {total}", flush=True)
                print("STUDIO_SAVING", flush=True)
        if not received or (total and received != total):
            raise RuntimeError("文件为空或下载长度不符。")
        checksum = digest.hexdigest()
        if expected and checksum != expected:
            raise RuntimeError("SHA-256 校验失败，未保存文件。")
        if target.is_symlink() or target.exists():
            raise RuntimeError("下载期间出现同名文件，已保留原文件。")
        check_cancel()
        partial.rename(target)
        partial = None
        return target, checksum, False
    except requests.RequestException as exc:
        check_cancel()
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


def run_download(options, drive_root="/content/drive/MyDrive"):
    import hashlib
    import json
    from datetime import UTC, datetime
    from pathlib import Path

    cancel = Path(options["cancel"])
    try:
        url = read_ticket(options["ticket"])
        destination = options.get("destination", "model")
        path, digest, skipped = download_on_colab(
            url, options["folder"], options["name"], options["sha"], options["project"], cancel,
            drive_root, destination,
        )
        relative = "/".join(filter(None, (options["folder"], path.name)))
        info = {
            "path": relative,
            "name": path.name,
            "sha256": digest,
            "size": path.stat().st_size,
            "source": options["source"],
            "date": datetime.now(UTC).isoformat(),
        }
        if destination == "model" and options.get("meta"):
            info["meta"] = options["meta"]
        if destination == "model" and not skipped:
            home = Path(drive_root) / options["project"] / "comfyui"
            metadata = home / "metadata" / "models"
            if home.is_symlink() or not metadata.resolve().is_relative_to(home.resolve()):
                raise ValueError("元数据目录超出项目范围。")
            metadata.mkdir(exist_ok=True, parents=True)
            record = metadata / (hashlib.sha256(relative.encode()).hexdigest() + ".json")
            partial = record.with_suffix(".new")
            if partial.is_symlink() or record.is_symlink():
                raise ValueError("元数据文件不能是符号链接。")
            partial.write_text(json.dumps(info, ensure_ascii=False), encoding="utf-8")
            partial.replace(record)
        print("STUDIO_RESULT", json.dumps(dict(**info, skipped=skipped)), flush=True)
    except InterruptedError:
        print("STUDIO_CANCELLED", flush=True)
    finally:
        cancel.unlink(missing_ok=True)


if "studio_options" in globals():
    run_download(globals()["studio_options"])
