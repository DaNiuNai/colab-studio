from pathlib import Path
from subprocess import TimeoutExpired

from google.colab import drive

server = globals().get("server")
if server is not None and server.poll() is None:
    server.terminate()
    try:
        server.wait(timeout=12)
    except TimeoutExpired:
        server.kill()
        server.wait(timeout=5)
if Path("/content/drive/MyDrive").is_dir():
    drive.flush_and_unmount(timeout_ms=120000)
    print("云端已完成同步。")
else:
    raise RuntimeError("未找到挂载的云盘，无法确认同步。")
