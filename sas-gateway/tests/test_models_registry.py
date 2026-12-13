"""Every model module must be imported by app.models.__init__.

Regression guard for the arranger-worker crash-loop: User.audio_usage
references UserAudioUsage by name, but app/models/__init__.py historically
omitted that module — so any process importing app.models WITHOUT also
importing audio_usage_service failed SQLAlchemy mapper configuration. The
API app masked it (routes import the service); the worker didn't.
"""
import pathlib
import sys

from sqlalchemy.orm import configure_mappers

import app.models  # noqa: F401 — the package init under test


def test_every_model_module_is_imported_by_the_package_init():
    models_dir = pathlib.Path(app.models.__file__).parent
    on_disk = {
        p.stem
        for p in models_dir.glob("*.py")
        if p.stem not in ("__init__", "base")
    }
    imported = {
        name.rsplit(".", 1)[1]
        for name in sys.modules
        if name.startswith("app.models.") and name.count(".") == 2
    }
    missing = on_disk - imported
    assert not missing, (
        f"app/models/__init__.py must import every model module; missing: {sorted(missing)}"
    )


def test_all_mappers_configure_from_package_init_alone():
    # Fails if any relationship references a class whose module the package
    # init does not import (the exact worker crash-loop failure mode).
    configure_mappers()
