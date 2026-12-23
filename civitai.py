"""Resolve Civitai pages on the Mac. Only a short-lived file URL goes to the VM."""

from __future__ import annotations

import http.client
import json
import math
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, unquote, urlsplit

from colab_runtime import Stopped

ORIGINS = {"civitai.com", "civitai.red"}
FOLDERS = {
    "checkpoint": "checkpoints",
    "lora": "loras",
    "locon": "loras",
    "lycoris": "loras",
    "dora": "loras",
    "vae": "vae",
    "textualinversion": "embeddings",
    "embedding": "embeddings",
    "controlnet": "controlnet",
    "upscaler": "upscale_models",
    "hypernetwork": "hypernetworks",
    "textencoder": "text_encoders",
    "diffusionmodel": "diffusion_models",
}
WEIGHTS = (".safetensors", ".sft", ".gguf", ".ckpt", ".bin", ".pt", ".pth", ".onnx")


def number(value):
    if not re.fullmatch(r"[1-9][0-9]{0,18}", str(value)):
        raise ValueError("Civitai 的模型、版本或文件编号无效。")
    return int(value)


def clean(value):
    return "".join(c for c in str(value or "") if c.isprintable())[:150]


@dataclass(frozen=True)
class Page:
    host: str
    model: int | None
    version: int | None
    file: int | None
    filters: dict


def parse_page(url):
    parts = urlsplit(url)
    host = (parts.hostname or "").removeprefix("www.")
    if host not in ORIGINS:
        return None
    if parts.scheme != "https" or parts.port not in (None, 443) or parts.username is not None:
        raise ValueError("请使用 Civitai 官方 HTTPS 链接。")
    query = parse_qs(parts.query, keep_blank_values=True, max_num_fields=60)
    if any(k.lower() in {"token", "apikey", "api_key", "access_token"} for k in query):
        raise ValueError("请移除链接中的密钥。下载器只读取 CIVITAI_API_KEY 环境变量。")

    def param(key):
        values = query.get(key, [None])
        if len(values) != 1:
            raise ValueError(f"链接中有重复的 {key}。")
        return values[0]

    match = re.fullmatch(r"/models/([0-9]+)(?:/[^/]*)?/?", parts.path)
    model = number(match[1]) if match else None
    version = number(param("modelVersionId")) if "modelVersionId" in query else None
    if model is None:
        match = re.fullmatch(r"/(?:model-versions|api/download/models)/([0-9]+)/?", parts.path)
        if not match:
            raise ValueError("请粘贴 Civitai 单个模型页面、模型版本页面或模型下载链接。")
        if version and version != number(match[1]):
            raise ValueError("链接中的版本编号不一致。")
        version = number(match[1])
    file_id = number(param("fileId")) if "fileId" in query else None
    filters = {}
    if parts.path.startswith("/api/download/") and not file_id:
        filters = {k: param(k) for k in ("type", "format", "size", "fp") if k in query}
    return Page(host, model, version, file_id, filters)


def size_label(file):
    size = float(file.get("sizeKB") or 0) * 1024
    if not math.isfinite(size) or size <= 0:
        return "大小未知"
    return f"{size / 1e9:.2f} GB" if size >= 1e9 else f"{size / 1e6:.1f} MB"


def choose(label, items, describe):
    if not items:
        raise ValueError(f"没有可下载的{label}，请检查该版本、账号权限和文件类型。")
    if len(items) == 1:
        return items[0]
    print(f"\n选择{label}")
    for i, item in enumerate(items, 1):
        print(f"  {i}  {describe(item)}")
    while True:
        answer = input("输入序号，按 q 退出 › ").strip().lower()
        if answer in {"q", ""}:
            raise Stopped
        if answer.isdecimal() and 1 <= int(answer) <= len(items):
            return items[int(answer) - 1]
        print("请输入列表中的序号。")


def file_summary(file):
    meta = file.get("metadata") or {}
    profile = " ".join(clean(meta.get(k)) for k in ("format", "fp", "size") if meta.get(k))
    return f"{clean(file.get('name'))}  {size_label(file)}  {clean(file.get('type'))}  {profile}"


@dataclass(frozen=True)
class Selection:
    path: str
    name: str
    folder: str | None
    sha256: str | None


def select(page, get_json):
    if page.version:
        version = get_json(f"/api/v1/model-versions/{page.version}")
        if number(version.get("id")) != page.version or (
            page.model and number(version.get("modelId")) != page.model
        ):
            raise ValueError("Civitai 返回的版本与链接不匹配。")
        model = version.get("model") or {}
    else:
        model = get_json(f"/api/v1/models/{page.model}")
        if number(model.get("id")) != page.model:
            raise ValueError("Civitai 返回的模型与链接不匹配。")
        versions = model.get("modelVersions") or []
        if page.file:
            versions = [v for v in versions if any(f.get("id") == page.file for f in v.get("files", []))]
        version = choose(
            "模型版本",
            versions,
            lambda v: f"{clean(v.get('name'))}  {clean(v.get('baseModel'))}  ID {number(v.get('id'))}",
        )
    vid = number(version.get("id"))
    kind = clean(model.get("type"))
    print(f"模型  {clean(model.get('name'))}  {kind}")
    print(f"版本  {clean(version.get('name'))}  {clean(version.get('baseModel'))}  ID {vid}")
    files = []
    for file in version.get("files") or []:
        if not str(file.get("name") or "").lower().endswith(WEIGHTS):
            continue
        if page.file and file.get("id") != page.file:
            continue
        attrs = {**(file.get("metadata") or {}), "type": file.get("type")}
        if any(str(attrs.get(k)).lower() != v.lower() for k, v in page.filters.items()):
            continue
        files.append(file)
    file = choose("权重文件", files, file_summary)
    print("文件 ", file_summary(file))
    file_kind = clean(file.get("type")).replace(" ", "").lower()
    folder = FOLDERS.get(file_kind) or FOLDERS.get(kind.replace(" ", "").lower())
    digest = (file.get("hashes") or {}).get("SHA256")
    if digest and not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
        raise ValueError("Civitai 返回的 SHA-256 格式无效。")
    # Build the request on the fixed API origin. A linked VAE may belong to another version.
    path = f"/api/download/models/{vid}?fileId={number(file.get('id'))}"
    if file_kind == "vae":
        url = urlsplit(file.get("downloadUrl") or "")
        if url.path == f"/api/download/models/{vid}" and parse_qs(url.query).get("type") == ["VAE"]:
            path = url.path + "?type=VAE"
    return Selection(path, file["name"], folder, digest.lower() if digest else None)


class Client:
    def __init__(self, host, key):
        if host not in ORIGINS:
            raise ValueError("不支持的 Civitai API 域名。")
        self._host = host
        self._key = key.strip()
        if self._key and not re.fullmatch(r"[!-~]+", self._key):
            raise ValueError("请检查 CIVITAI_API_KEY 中是否有无效字符。")
        self._proxy = False

    def _request(self, path, metadata):
        # Never forward the Authorization header to a redirect or a URL supplied by the API.
        headers = {"User-Agent": "Comfy-Colab/1.0", "Accept": "application/json" if metadata else "*/*"}
        if self._key:
            headers["Authorization"] = "Bearer " + self._key
        for proxy in [True] if self._proxy else [False, True]:
            if proxy:
                conn = http.client.HTTPSConnection("127.0.0.1", 10808, timeout=20)
                conn.set_tunnel(self._host, 443)
            else:
                conn = http.client.HTTPSConnection(self._host, timeout=6)
            try:
                conn.request("GET", path, headers=headers)
                resp = conn.getresponse()
                self._proxy = proxy
                if resp.status in (401, 403):
                    raise RuntimeError(
                        f"Civitai 拒绝访问（HTTP {resp.status}），请检查 CIVITAI_API_KEY 以及账号的下载权限。"
                    )
                if resp.status == 429:
                    raise RuntimeError("Civitai 请求过于频繁，请稍后重试。")
                if not metadata and resp.status in (301, 302, 303, 307, 308):
                    return resp.getheader("Location", "")
                if resp.status != 200 or not metadata:
                    raise RuntimeError(f"Civitai 未返回所需信息（HTTP {resp.status}），请核对页面及权限。")
                body = resp.read(32 * 1024 * 1024 + 1)
                if len(body) > 32 * 1024 * 1024:
                    raise RuntimeError("模型页面信息过大，请使用指定版本的链接。")
                try:
                    result = json.loads(body)
                except (ValueError, UnicodeError):
                    raise RuntimeError("Civitai 未返回有效的模型信息，请检查网络或访问限制。") from None
                if not isinstance(result, dict) or not result.get("id"):
                    raise RuntimeError("Civitai 模型信息格式异常。")
                return result
            except (OSError, http.client.HTTPException):
                if proxy:
                    raise RuntimeError("无法连接 Civitai，请检查网络和本机代理 127.0.0.1:10808。") from None
                print("直连 Civitai 失败，尝试本机代理 127.0.0.1:10808。")
            finally:
                conn.close()

    def metadata(self, path):
        return self._request(path, True)

    def signed_url(self, path):
        link = self._request(path, False)
        parts = urlsplit(link)
        if (
            parts.scheme != "https"
            or not parts.hostname
            or parts.hostname.removeprefix("www.") in ORIGINS
            or parts.username is not None
            or (self._key and self._key in unquote(link))
        ):
            raise RuntimeError("未获取可用的临时下载链接，请检查 CIVITAI_API_KEY 和该文件的访问权限。")
        return link
