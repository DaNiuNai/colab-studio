def stop_server(server):
    """Stop only the process launched by this kernel, leaving Drive mounted."""
    from subprocess import TimeoutExpired

    if server is None or server.poll() is not None:
        return
    server.terminate()
    try:
        server.wait(timeout=12)
    except TimeoutExpired:
        server.kill()
        server.wait(timeout=5)
