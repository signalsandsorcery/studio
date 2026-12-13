"""
Worker entrypoint: `python -m app.worker` (fly.toml process group 'worker').

Requires the linux-x64 sas-audio-tool binary at settings.arranger_audio_tool_path
(staged into the image from vendor/ — see Dockerfile) and ffmpeg on PATH.
"""
import logging
import os
import shutil
import sys

from app.config import settings
from app.logging_config import configure_logging
from app.services.arranger.storage import StorageNotConfigured, TigrisStorage
from app.worker.poller import Worker, install_signal_handlers

configure_logging(level="DEBUG" if settings.debug else "INFO")
logger = logging.getLogger(__name__)


def main() -> int:
    tool = settings.arranger_audio_tool_path
    if not (os.path.isfile(tool) and os.access(tool, os.X_OK)):
        logger.critical(
            "sas-audio-tool binary missing or not executable at %s — stage the "
            "linux-x64 build into vendor/ before deploying (see vendor/README.md)",
            tool,
        )
        return 1
    if shutil.which(settings.arranger_ffmpeg_path) is None:
        logger.critical("ffmpeg not found at %s", settings.arranger_ffmpeg_path)
        return 1
    try:
        storage = TigrisStorage()
    except StorageNotConfigured as e:
        logger.critical(str(e))
        return 1

    os.makedirs(settings.arranger_data_dir, exist_ok=True)
    machine_id = os.environ.get("FLY_MACHINE_ID", f"local-{os.getpid()}")
    worker = Worker(machine_id, storage)
    install_signal_handlers(worker)  # S-194: SIGINT/SIGTERM → a clean stop
    worker.run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
