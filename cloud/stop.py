from pathlib import Path

from google.colab import drive

cleanup = globals().get("studio_cleanup")
try:
    if cleanup:
        cleanup()
    else:
        globals()["stop_server"](globals().get("server"))
    if not Path("/content/drive/MyDrive").is_dir():
        raise RuntimeError("未找到挂载的云盘，无法确认同步。")
    drive.flush_and_unmount(timeout_ms=120000)
    globals().pop("studio_cleanup", None)
    print("云端已完成同步。")
except Exception:
    if cleanup:
        print("STUDIO_SYNC_FAILED", flush=True)
    raise
