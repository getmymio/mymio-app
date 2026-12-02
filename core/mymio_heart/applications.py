"""Serve independent Studio and Live static builds beside their shared Heart."""
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles


def mount_applications(application: FastAPI) -> None:
    root = Path(__file__).resolve().parents[2]
    exports = {
        name: Path(os.getenv(f"MYMIO_{name.upper()}_DIR") or root / "apps" / name / "out")
        for name in ("studio", "live")
    }
    for name, directory in exports.items():
        if directory.is_dir():
            application.mount(f"/{name}", StaticFiles(directory=directory, html=True), name=f"mymio-{name}")

    web_override = os.getenv("MYMIO_WEB_DIR")
    web_directory = Path(web_override or root / "apps" / "web" / "out")

    # Existing bookmarks keep working; the original build remains a compatibility
    # shell for /voices etc. New app launchers always use the independent builds.
    @application.get("/", include_in_schema=False)
    async def home():
        if not web_override and (exports["live"] / "voices" / "index.html").is_file():
            return RedirectResponse("/live/voices/")
        index = web_directory / "index.html"
        if index.is_file():
            return FileResponse(index)
        raise HTTPException(404, "Build Mymio Studio and Live before opening the apps.")

    if web_directory.is_dir():
        application.mount("/", StaticFiles(directory=web_directory, html=True), name="mymio-web")
