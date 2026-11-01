"""Repository paths for commands started from services/ml."""

from pathlib import Path


def repo_root() -> Path:
    for parent in Path(__file__).resolve().parents:
        if (parent / "pnpm-workspace.yaml").is_file() and (parent / "services" / "ml").is_dir():
            return parent
    raise RuntimeError("Could not find the football-analytics repository root")


ROOT = repo_root()
ML_ROOT = ROOT / "services" / "ml"
