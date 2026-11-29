"""Keep native speech diagnostics independent of the Windows system code page."""
import sys


def configure_unicode_output() -> None:
    """Configure existing service streams too, including direct uvicorn launches.

    F5 prints reference/generated text outside its show_info callback. A hidden
    Windows process otherwise inherits ANSI log streams and raises before audio
    generation for characters such as Polish ę. Do not alter speech input text.
    pythonw may have no streams; embedded/captured streams may not reconfigure.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="backslashreplace")
            except (OSError, ValueError):
                # Closed or externally managed streams are not ours to replace.
                continue
