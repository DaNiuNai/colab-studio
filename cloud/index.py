def read_metadata(project, drive_root="/content/drive/MyDrive"):
    import json
    from pathlib import Path

    home = Path(drive_root) / project / "comfyui"
    directory = home / "metadata" / "models"
    if home.parent.is_symlink() or home.is_symlink() or not directory.resolve().is_relative_to(home.resolve()):
        raise ValueError("请检查元数据目录。")
    for path in directory.glob("*.json"):
        try:
            if path.is_symlink() or path.stat().st_size > 32768:
                continue
            data = json.loads(path.read_text(encoding="utf-8"))
            relative = data["path"]
            root = home / "models"
            file = root / relative
            if root.is_symlink() or not file.resolve().is_relative_to(root.resolve()) or not file.is_file():
                continue
            print(
                "STUDIO_MODEL",
                json.dumps(
                    {
                        key: data[key]
                        for key in ("path", "name", "sha256", "size", "source", "date", "meta")
                        if key in data
                    }
                ),
            )
        except (OSError, ValueError, TypeError, KeyError):
            continue
    print("STUDIO_INDEXED", flush=True)


if "studio_options" in globals():
    read_metadata(globals()["studio_options"]["project"])
