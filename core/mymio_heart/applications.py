"""Serve independent Studio and Live static builds beside their shared Heart."""
import os
from pathlib import Path

from fastapi import FastAPI
from fastapi import HTTPException
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles


def mount_applications(application: FastAPI) -> None:
    root = Path(__file__).resolve().parents[2]
    for name in ("studio", "live"):
        directory = Path(os.getenv(f"MYMIO_{name.upper()}_DIR", root / "apps" / name / "out"))
        if directory.is_dir():
            application.mount(f"/{name}", StaticFiles(directory=directory, html=True), name=f"mymio-{name}")

    # Existing bookmarks keep working; the original build remains a compatibility
    # shell for /voices etc. New app launchers always use the independent builds.
    @application.get("/", include_in_schema=False)
    async def home():
        if not os.getenv("MYMIO_WEB_DIR") and (root / "apps" / "live" / "out" / "index.html").is_file():
            return RedirectResponse("/live/voices/")
        index = Path(os.getenv("MYMIO_WEB_DIR", root / "apps" / "web" / "out")) / "index.html"
        if index.is_file():
            return FileResponse(index)
        raise HTTPException(404, "Build Mymio Studio and Live before opening the apps.")

    directory = Path(os.getenv("MYMIO_WEB_DIR", root / "apps" / "web" / "out"))
    if directory.is_dir():
        application.mount("/", StaticFiles(directory=directory, html=True), name="mymio-web")
