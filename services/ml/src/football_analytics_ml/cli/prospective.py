"""Commands for frozen prospective predictions.

Dry-run is the default. Storing a row requires --execute. Creation timestamps
come from the clock at execution and are not backdated.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.prospective.deploy import freeze_deployment, load_deployment
from football_analytics_ml.prospective.evaluate import build_evaluation_report
from football_analytics_ml.prospective.monitor import build_monitoring_report
from football_analytics_ml.prospective.observations import result_observation_index
from football_analytics_ml.prospective.predict import run_batch
from football_analytics_ml.prospective.store import create_write_engine, fetch_match_states, fetch_predictions, upsert_outcome


def main(argv: list[str] | None = None) -> int:
    import argparse

    args = list(sys.argv[1:] if argv is None else argv)
    while args and args[0] == "--":
        args = args[1:]
    parser = argparse.ArgumentParser(description="Prospective prediction commands.")
    sub = parser.add_subparsers(dest="command", required=True)
    freeze = sub.add_parser("freeze")
    freeze.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    freeze.add_argument("--output", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective"))
    predict = sub.add_parser("predict")
    predict.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    predict.add_argument("--deployment", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective"))
    predict.add_argument("--execute", action="store_true")
    predict.add_argument("--allow-early", action="store_true")
    predict.add_argument("--allow-late", action="store_true")
    predict.add_argument("--lead-hours", default="")
    evaluate = sub.add_parser("evaluate")
    evaluate.add_argument("--deployment", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective"))
    evaluate.add_argument("--policy", default="lead-24h")
    report = sub.add_parser("report")
    report.add_argument("--policy", default="lead-24h")
    schedule = sub.add_parser("schedule")
    schedule.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    schedule.add_argument("--once", action="store_true")
    schedule.add_argument("--execute-sync", action="store_true")
    parsed = parser.parse_args(args)
    _load_env(ROOT / ".env")
    if parsed.command == "freeze":
        manifest = freeze_deployment(_read_json(Path(parsed.config)), destination=Path(parsed.output))
        print(json.dumps({"deployment_version": manifest["deployment_version"], "retrained": False}, indent=2))
        return 0
    if parsed.command == "predict":
        return _predict(parsed)
    if parsed.command == "evaluate":
        return _evaluate(parsed.policy, Path(parsed.deployment))
    if parsed.command == "report":
        return _report(parsed.policy)
    if parsed.command == "schedule":
        return _schedule(parsed)
    return 2


def _predict(parsed: object) -> int:
    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    deployment_dir = Path(parsed.deployment)  # type: ignore[attr-defined]
    deployment = load_deployment(deployment_dir)
    version = deployment["deployment_version"]
    model_dirs = {
        "xgboost_c": deployment_dir / "xgboost_c" / version,
        "elo": deployment_dir / "elo" / version,
    }
    leads = _lead_hours(parsed.lead_hours, config)  # type: ignore[attr-defined]
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    repository = FootballRepository(create_read_only_engine(database_url))
    summary = run_batch(
        matches=repository.load_all_matches(),
        statistics=repository.load_all_match_statistics(str(config["statistics_provider"])),
        snapshots=repository.load_all_team_snapshots(),
        observation_rows=repository.load_match_observations(),
        config=config,
        deployment=deployment,
        created_at=datetime.now(timezone.utc),
        allow_early=bool(parsed.allow_early),  # type: ignore[attr-defined]
        allow_late=bool(parsed.allow_late),  # type: ignore[attr-defined]
        lead_hours=leads,
        execute=bool(parsed.execute),  # type: ignore[attr-defined]
        database_url=database_url,
        model_dirs=model_dirs,
    )
    path = _write_report("predict", _public_summary(summary))
    print(json.dumps({**_public_summary(summary), "report": str(path)}, indent=2))
    return 0


def _evaluate(policy: str, deployment_dir: Path) -> int:
    del deployment_dir
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    engine = create_write_engine(database_url)
    predictions = fetch_predictions(engine)
    match_ids = sorted({str(row["match_id"]) for row in predictions})
    matches = fetch_match_states(engine, match_ids)
    repository = FootballRepository(create_read_only_engine(database_url))
    observed = result_observation_index(repository.load_match_observations())
    for match in matches:
        classified = _outcome_row(match, observed.get(str(match["match_id"])))
        upsert_outcome(engine, classified)
    report = build_evaluation_report(predictions, matches, policy_name=policy, observed_at=observed)
    report.pop("outcomes", None)
    path = _write_report("evaluation", report)
    print(json.dumps({**report, "report": str(path)}, indent=2, default=str))
    return 0


def _report(policy: str) -> int:
    database_url = os.environ.get("DATABASE_URL")
    predictions: list[dict[str, object]] = []
    evaluation = None
    if database_url:
        engine = create_write_engine(database_url)
        predictions = fetch_predictions(engine)
        matches = fetch_match_states(engine, sorted({str(row["match_id"]) for row in predictions}))
        evaluation = build_evaluation_report(predictions, matches, policy_name=policy)
        evaluation.pop("outcomes", None)
    reference = _reference_frame()
    monitoring = build_monitoring_report(predictions, evaluation, reference=reference)
    path = _write_report("monitoring", monitoring)
    print(json.dumps({**monitoring, "report": str(path)}, indent=2, default=str))
    return 0


def _schedule(parsed: object) -> int:
    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    if not config.get("scheduler_enabled"):
        print(
            json.dumps(
                {
                    "enabled": False,
                    "message": "The scheduler is off. Run the manual commands, then set scheduler_enabled to true in config/prospective.json.",
                    "manual_order": [
                        "pnpm data:current:plan",
                        "pnpm data:current:sync -- --execute --discover",
                        "pnpm ml:prospective:freeze",
                        "pnpm ml:prospective:predict -- --execute",
                        "pnpm ml:prospective:evaluate",
                        "pnpm ml:prospective:report",
                    ],
                },
                indent=2,
            )
        )
        return 2
    if parsed.execute_sync:  # type: ignore[attr-defined]
        print("Automatic provider sync is still a separate explicit command. This scheduler does not call FootyStats.", file=sys.stderr)
    if not parsed.once:  # type: ignore[attr-defined]
        print("scheduler_enabled is true, but this process does not stay running. Invoke it from cron with --once after manual testing.")
        return 0
    predict_code = main(["predict", "--execute", "--config", str(parsed.config)])  # type: ignore[attr-defined]
    if predict_code != 0:
        return predict_code
    return main(["evaluate"])


def _outcome_row(match: dict[str, object], observed_at: datetime | None) -> dict[str, object]:
    from football_analytics_ml.prospective.ledger import classify_match_outcome
    import uuid

    classified = classify_match_outcome(match)
    return {
        "id": str(uuid.uuid4()),
        "match_id": str(match["match_id"]),
        "status": str(match.get("status") or "UNKNOWN"),
        "home_goals": match.get("home_goals"),
        "away_goals": match.get("away_goals"),
        "semantics": match.get("score_semantics"),
        "observed_at": observed_at,
        "eligible": bool(classified["eligible"]),
        "reason": classified["exclusion_reason"],
        "updated_at": datetime.now(timezone.utc),
    }


def _lead_hours(raw: str, config: dict[str, object]) -> list[float]:
    if raw.strip():
        return [float(item) for item in raw.split(",") if item.strip()]
    return [float(config["default_lead_hours"])]


def _public_summary(summary: dict[str, object]) -> dict[str, object]:
    public = dict(summary)
    public.pop("dry_run_rows", None)
    public["preview_rows"] = len(summary.get("dry_run_rows", []))  # type: ignore[arg-type]
    return public


def _reference_frame():
    path = ROOT / "services" / "ml" / "data" / "processed" / "cross-competition" / "variant_c_full_context.parquet"
    if not path.is_file():
        return None
    import pandas as pd

    return pd.read_parquet(path)


def _write_report(kind: str, payload: dict[str, object]) -> Path:
    directory = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    directory.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = directory / f"{kind}-{stamp}.json"
    path.write_text(json.dumps(payload, indent=2, default=str) + "\n", encoding="utf-8")
    (directory / f"latest-{kind}.json").write_text(path.read_text(encoding="utf-8"), encoding="utf-8")
    return path


def _read_json(path: Path) -> dict[str, object]:
    return json.loads(path.read_text(encoding="utf-8"))


def _load_env(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


if __name__ == "__main__":
    raise SystemExit(main())
