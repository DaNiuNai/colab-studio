from pathlib import Path

from google.colab import drive

globals()["stop_server"](globals().get("server"))
if Path("/content/drive/MyDrive").is_dir():
    drive.flush_and_unmount(timeout_ms=120000)
    print("云端已完成同步。")
else:
    raise RuntimeError("未找到挂载的云盘，无法确认同步。")
