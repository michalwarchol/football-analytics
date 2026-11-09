"""Commands for frozen prospective predictions.

Dry-run is the default. Storing a row requires --execute. Creation timestamps
come from the clock at execution and are not backdated.
"""

from __future__ import annotations

import json
import os
import subprocess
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

    args = [arg for arg in (sys.argv[1:] if argv is None else argv) if arg != "--"]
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
    predict.add_argument("--policy", default="")
    evaluate = sub.add_parser("evaluate")
    evaluate.add_argument("--deployment", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective"))
    evaluate.add_argument("--policy", default="lead-24h", help="Prediction policy. The default remains lead-24h. The operational manual policy is manual-daily-v1.")
    report = sub.add_parser("report")
    report.add_argument("--policy", default="lead-24h")
    schedule = sub.add_parser("schedule")
    schedule.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    schedule.add_argument("--once", action="store_true")
    schedule.add_argument("--execute-sync", action="store_true")
    audit = sub.add_parser("audit")
    audit.add_argument("--policy", default="lead-24h")
    compare = sub.add_parser("compare")
    compare.add_argument("--policy", default="lead-24h", help="Prediction policy. Use manual-daily-v1 for the operational shadow comparison.")
    distribution = sub.add_parser("distribution")
    distribution.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    distribution.add_argument("--policy", default="lead-24h")
    workflow = sub.add_parser("workflow")
    workflow.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    workflow.add_argument("--execute", action="store_true")
    workflow.add_argument("--include-sync", action="store_true")
    health = sub.add_parser("health")
    health.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    health.add_argument("--policy", default="lead-24h")
    daily = sub.add_parser("daily")
    daily.add_argument("--mode", choices=("check", "execute"), required=True)
    daily.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    daily.add_argument("--shadow", action="store_true")
    refit = sub.add_parser("refit")
    refit.add_argument("--config", default=str(ROOT / "config" / "prospective.json"))
    refit.add_argument("--deployment", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective"))
    refit.add_argument("--execute", action="store_true")
    promote = sub.add_parser("promote")
    promote.add_argument("--model", required=True, choices=("xgboost_c", "elo"))
    promote.add_argument("--version", required=True)
    promote.add_argument("--confirm", action="store_true")
    rollback = sub.add_parser("rollback")
    rollback.add_argument("--confirm", action="store_true")
    coverage = sub.add_parser("coverage")
    coverage.add_argument("--start", default="2026-11-07")
    coverage.add_argument("--end", default="2026-11-08")
    coverage.add_argument("--policy", default="manual-daily-v1")
    coverage.add_argument("--season", default="2026/2027")
    coverage.add_argument("--reference", default="2026-11-06T23:24:00+00:00")
    coverage.add_argument("--output", default=str(ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"))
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
    if parsed.command == "audit":
        return _audit(parsed.policy)
    if parsed.command == "compare":
        return _compare(parsed.policy)
    if parsed.command == "distribution":
        return _distribution(parsed)
    if parsed.command == "workflow":
        return _workflow(parsed)
    if parsed.command == "health":
        return _health(parsed)
    if parsed.command == "daily":
        return _daily(parsed)
    if parsed.command == "refit":
        return _refit(parsed)
    if parsed.command == "promote":
        return _promote(parsed)
    if parsed.command == "rollback":
        return _rollback(parsed)
    if parsed.command == "coverage":
        return _coverage(parsed)
    return 2


def _predict(parsed: object) -> int:
    code, summary = _run_prediction(
        config_path=Path(parsed.config),  # type: ignore[attr-defined]
        deployment_dir=Path(parsed.deployment),  # type: ignore[attr-defined]
        execute=bool(parsed.execute),  # type: ignore[attr-defined]
        allow_early=bool(parsed.allow_early),  # type: ignore[attr-defined]
        allow_late=bool(parsed.allow_late),  # type: ignore[attr-defined]
        lead_hours_raw=str(parsed.lead_hours),  # type: ignore[attr-defined]
        policy=str(parsed.policy),  # type: ignore[attr-defined]
        write_report=True,
    )
    if code != 0:
        print(json.dumps(summary, indent=2), file=sys.stderr)
        return code
    print(json.dumps(summary, indent=2))
    return 0


def _run_prediction(
    *,
    config_path: Path,
    deployment_dir: Path,
    execute: bool,
    allow_early: bool,
    allow_late: bool,
    lead_hours_raw: str,
    policy: str,
    write_report: bool,
    shadow: bool = False,
) -> tuple[int, dict[str, object]]:
    config = _read_json(config_path)
    if policy == "manual-daily-v1":
        if lead_hours_raw.strip() or allow_early or allow_late:
            return 2, {"error": "manual-daily-v1 does not accept lead-hour overrides or early or late flags."}
        horizon = config.get("manual_daily")
        if not isinstance(horizon, dict):
            return 2, {"error": "manual_daily configuration is missing."}
        leads: list[float] = []
    elif policy:
        return 2, {"error": f"Unknown prediction policy: {policy}"}
    else:
        horizon = None
        leads = _lead_hours(lead_hours_raw, config)
    deployment = load_deployment(deployment_dir)
    try:
        deployment, model_dirs, shadow_payload = _resolve_models(deployment_dir, deployment, config, shadow=shadow)
    except (FileNotFoundError, RuntimeError, KeyError) as error:
        return 2, {"error": str(error), "category": "model_artifact_unavailable"}
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        return 2, {"error": "DATABASE_URL is not set."}
    repository = FootballRepository(create_read_only_engine(database_url))
    summary = run_batch(
        matches=repository.load_all_matches(),
        statistics=repository.load_all_match_statistics(str(config["statistics_provider"])),
        snapshots=repository.load_all_team_snapshots(),
        observation_rows=repository.load_match_observations(),
        config=config,
        deployment=deployment,
        created_at=datetime.now(timezone.utc),
        allow_early=allow_early,
        allow_late=allow_late,
        lead_hours=leads,
        execute=execute,
        database_url=database_url,
        model_dirs=model_dirs,
        horizon=horizon if isinstance(horizon, dict) else None,
        shadow=shadow_payload,
    )
    public = _public_summary(summary)
    if write_report:
        path = _write_report("predict", public)
        public = {**public, "report": str(path)}
    return 0, public


def _evaluate(policy: str, deployment_dir: Path) -> int:
    del deployment_dir
    code, report = _run_evaluation(policy, associate=True, report_kind="evaluation")
    if code != 0:
        print(report.get("error", "Evaluation failed."), file=sys.stderr)
        return code
    _warn_policy_selection(policy, report)
    print(json.dumps(report, indent=2, default=str))
    return 0


def _run_evaluation(policy: str, *, associate: bool, report_kind: str | None) -> tuple[int, dict[str, object]]:
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        return 2, {"error": "DATABASE_URL is not set."}
    engine = create_write_engine(database_url)
    predictions = fetch_predictions(engine)
    match_ids = sorted({str(row["match_id"]) for row in predictions})
    matches = fetch_match_states(engine, match_ids)
    repository = FootballRepository(create_read_only_engine(database_url))
    observed = result_observation_index(repository.load_match_observations())
    if associate:
        for match in matches:
            classified = _outcome_row(match, observed.get(str(match["match_id"])))
            upsert_outcome(engine, classified)
    report = build_evaluation_report(predictions, matches, policy_name=policy, observed_at=observed)
    report.pop("outcomes", None)
    if report_kind is not None:
        path = _write_report(report_kind, report)
        report = {**report, "report": str(path)}
    return 0, report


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
                        "pnpm data:current:health",
                        "pnpm data:current:sync --execute",
                        "pnpm ml:prospective:freeze",
                        "pnpm ml:prospective:predict --execute",
                        "pnpm ml:prospective:evaluate",
                        "pnpm ml:prospective:compare",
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


def _daily(parsed: object) -> int:
    from football_analytics_ml.prospective.daily import (
        CommandOutput,
        DailyDependencies,
        extract_json_object,
        missing_model_artifacts,
        pnpm_command,
        redact_text,
        run_manual_daily,
    )
    from football_analytics_ml.prospective.monitor import build_monitoring_report
    from football_analytics_ml.prospective.operations import append_failure

    config_path = Path(parsed.config)  # type: ignore[attr-defined]
    config = _read_json(config_path)
    mode = str(parsed.mode)  # type: ignore[attr-defined]
    execute = mode == "execute"
    section = config.get("manual_daily") if isinstance(config.get("manual_daily"), dict) else {}
    sync_config = ROOT / str(section.get("sync_config") or "config/current-season.json")
    current_season = _read_json(sync_config) if sync_config.is_file() else None
    reports = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    secret = os.environ.get("FOOTYSTATS_API_KEY", "").strip().strip('"').strip("'")
    secrets = [secret] if secret else []

    def run_pnpm(script: str, *flags: str, required_key: str) -> CommandOutput:
        command = pnpm_command(script, *flags)
        completed = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=False)
        stdout = redact_text(completed.stdout, secrets)
        stderr = redact_text(completed.stderr, secrets)
        payload = extract_json_object(stdout, required_key)
        error = None if completed.returncode == 0 else (stderr.strip() or stdout.strip() or f"{script} exited {completed.returncode}")
        return CommandOutput(completed.returncode, payload, None if error is None else error[-2000:])

    def health() -> CommandOutput:
        output = run_pnpm("data:current:health", required_key="report")
        if output.code != 0 or output.payload is None:
            return output
        report_path = output.payload.get("report")
        if not isinstance(report_path, str):
            return CommandOutput(1, None, "Ingestion health did not name a report file.")
        try:
            payload = json.loads(Path(report_path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            return CommandOutput(1, None, str(error))
        if not isinstance(payload, dict):
            return CommandOutput(1, None, "Ingestion health report was not an object.")
        return CommandOutput(0, payload, None)

    shadow_config = config.get("shadow") if isinstance(config.get("shadow"), dict) else {}
    shadow = bool(getattr(parsed, "shadow", False) or shadow_config.get("enabled"))

    def predict(store: bool) -> dict[str, object]:
        code, summary = _run_prediction(
            config_path=config_path,
            deployment_dir=ROOT / "services" / "ml" / "artifacts" / "prospective",
            execute=store,
            allow_early=False,
            allow_late=False,
            lead_hours_raw="",
            policy="manual-daily-v1",
            write_report=store,
            shadow=shadow,
        )
        if code != 0:
            raise RuntimeError(str(summary.get("error") or "Prediction generation failed."))
        return summary

    def evaluate(store: bool) -> dict[str, object]:
        code, report = _run_evaluation(
            "manual-daily-v1",
            associate=store,
            report_kind="daily-evaluation" if store else None,
        )
        if code != 0:
            raise RuntimeError(str(report.get("error") or "Evaluation failed."))
        return report

    def monitor(store: bool) -> dict[str, object]:
        if not store:
            return {"written": False, "policy_name": "manual-daily-v1"}
        database_url = os.environ.get("DATABASE_URL")
        predictions: list[dict[str, object]] = []
        evaluation = None
        if database_url:
            engine = create_write_engine(database_url)
            predictions = [
                row for row in fetch_predictions(engine) if str(row.get("policy_name")) == "manual-daily-v1"
            ]
            matches = fetch_match_states(engine, sorted({str(row["match_id"]) for row in predictions}))
            evaluation = build_evaluation_report(predictions, matches, policy_name="manual-daily-v1")
            evaluation.pop("outcomes", None)
        monitoring = build_monitoring_report(predictions, evaluation, reference=_reference_frame())
        monitoring["prediction_policy"] = "manual-daily-v1"
        monitoring["automatic_tuning"] = False
        path = _write_report("daily-monitoring", monitoring)
        return {"written": True, "report": str(path), "policy_name": "manual-daily-v1"}

    result = run_manual_daily(
        config=config,
        current_season=current_season,
        execute=execute,
        env=os.environ,
        now=datetime.now(timezone.utc),
        clock=lambda: datetime.now(timezone.utc),
        dependencies=DailyDependencies(
            plan=lambda: run_pnpm("data:current:plan", required_key="competitions"),
            sync=lambda: run_pnpm("data:current:sync", "--execute", required_key="reports"),
            health=health,
            predict=predict,
            evaluate=evaluate,
            monitor=monitor,
            on_failure=lambda event: append_failure(reports, {"kind": "manual_daily", **event}),
        ),
        lock_path=reports / ".daily.lock",
        workflow_lock_path=reports / ".workflow.lock",
        artifacts_missing=missing_model_artifacts(ROOT, str(config.get("deployment_version") or "")),
        secret_values=secrets,
    )
    summary = dict(result.summary)
    summary["shadow_inference"] = shadow
    summary.update(_daily_context(config, now=datetime.now(timezone.utc), reports=reports))
    from football_analytics_ml.prospective.upcoming import format_operator_summary, operator_recommendation

    recommendation = operator_recommendation(
        fixture_recommendation=summary.get("next_recommended_manual_run") if isinstance(summary.get("next_recommended_manual_run"), dict) else None,
        freshness=summary.get("freshness") if isinstance(summary.get("freshness"), dict) else None,
        synchronization=summary.get("synchronization") if isinstance(summary.get("synchronization"), dict) else None,
    )
    summary["next_recommended_manual_run"] = recommendation
    upcoming = summary.get("upcoming_prediction_opportunities")
    if isinstance(upcoming, dict):
        upcoming["recommendation"] = recommendation
    summary["operator_summary"] = format_operator_summary(summary)
    summary["report_state"] = "final"
    path = _write_report("daily-run" if execute else "daily-check", summary)
    summary["report"] = str(path)
    _write_named_report(reports / "daily_execution_summary.json", summary)
    print(json.dumps(summary, indent=2, default=str))
    print(summary.get("operator_summary") or "")
    return result.exit_code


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


def _audit(policy: str) -> int:
    predictions, matches = _ledger(policy)
    from football_analytics_ml.prospective.audit import build_match_audit, write_audit

    audit = build_match_audit(predictions, matches, policy_name=policy)
    directory = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    json_path, markdown_path = write_audit(audit, directory)
    print(json.dumps({"fixtures": audit["fixture_count"], "issues": audit["issues"], "json": str(json_path), "markdown": str(markdown_path)}, indent=2))
    return 1 if audit["issues"] else 0


def _compare(policy: str) -> int:
    predictions, matches = _ledger(policy)
    report = build_evaluation_report(predictions, matches, policy_name=policy)
    report.pop("outcomes", None)
    directory = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    directory.mkdir(parents=True, exist_ok=True)
    safe_policy = policy.replace("/", "-")
    json_path = directory / f"per-match-evaluation-{safe_policy}.json"
    json_path.write_text(json.dumps(report, indent=2, default=str) + "\n", encoding="utf-8")
    if policy == "lead-24h":
        (directory / "per-match-evaluation.json").write_text(json_path.read_text(encoding="utf-8"), encoding="utf-8")
    table = report.get("per_match_versions")
    if not isinstance(table, list) or not table:
        table = report.get("per_match", [])
    csv_path = directory / f"per-match-evaluation-{safe_policy}.csv"
    parquet_path = directory / f"per-match-evaluation-{safe_policy}.parquet"
    _write_comparison_table(table if isinstance(table, list) else [], csv_path, parquet_path)
    comparison = report.get("version_comparisons")
    comparison_path = None
    if isinstance(comparison, dict):
        comparison_path = directory / f"shadow_comparison-{safe_policy}.json"
        _write_named_report(comparison_path, comparison)
        if policy == "manual-daily-v1":
            _write_named_report(directory / "shadow_comparison.json", comparison)
    _warn_policy_selection(policy, report)
    print(
        json.dumps(
            {
                "policy_name": policy,
                "matches": len({row.get("match_id") for row in table}) if isinstance(table, list) else 0,
                "json": str(json_path),
                "csv": str(csv_path),
                "parquet": str(parquet_path),
                "shadow_comparison": None if comparison_path is None else str(comparison_path),
            },
            indent=2,
        )
    )
    return 0


def _warn_policy_selection(policy: str, report: dict[str, object]) -> None:
    excluded = report.get("excluded_by_policy")
    if not isinstance(excluded, dict) or not excluded:
        return
    print(
        json.dumps(
            {
                "policy_name": policy,
                "cli_default": "lead-24h",
                "excluded_by_policy": excluded,
                "count_unit": "prediction_rows",
                "message": "The selected policy excluded other prediction rows. Pass --policy to score a different ledger. This is not a model failure.",
            }
        ),
        file=sys.stderr,
    )


def _distribution(parsed: object) -> int:
    import pandas as pd

    from football_analytics_ml.prospective.distribution import compare_to_reference, reference_from_frame, write_reference
    from football_analytics_ml.prospective.schema import variant_c_columns
    from football_analytics_ml.prospective.store import fetch_feature_snapshots

    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    source = ROOT / "services" / "ml" / "data" / "processed" / "cross-competition" / "variant_c_full_context.parquet"
    metadata_path = source.parent / "dataset_metadata.json"
    if not source.is_file():
        print("Cross-competition variant C parquet is not available. No reference was invented.", file=sys.stderr)
        return 2
    frame = pd.read_parquet(source)
    fingerprint = None
    if metadata_path.is_file():
        fingerprint = json.loads(metadata_path.read_text(encoding="utf-8")).get("fingerprint")
    features = variant_c_columns()
    numeric = [name for name in features if name in frame.columns and pd.api.types.is_numeric_dtype(frame[name])]
    deployment_root = ROOT / "services" / "ml" / "artifacts" / "prospective"
    references = {}
    for name, seasons in (
        ("xgboost_c", list(config["xgboost_c"]["training_period"])),
        ("elo", list(config["elo"]["refit_seasons"])),
    ):
        reference = reference_from_frame(
            frame,
            seasons=seasons,
            features=numeric,
            model_name=name,
            model_version=str(config["deployment_version"]),
            dataset_fingerprint=None if fingerprint is None else str(fingerprint),
        )
        path = deployment_root / name / str(config["deployment_version"]) / "feature_reference.json"
        write_reference(reference, path)
        references[name] = reference
    snapshots: list[dict[str, object]] = []
    database_url = os.environ.get("DATABASE_URL")
    if database_url:
        snapshots = fetch_feature_snapshots(create_write_engine(database_url), policy_name=str(parsed.policy))  # type: ignore[attr-defined]
    comparison = compare_to_reference(references["xgboost_c"], snapshots, min_current_rows=int(config.get("min_drift_sample", 30)))
    payload = {
        "kind": "feature_distribution",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "model_versions": {"xgboost_c": config["deployment_version"], "elo": config["deployment_version"]},
        "dataset_fingerprint": fingerprint,
        "prediction_policy": parsed.policy,  # type: ignore[attr-defined]
        "xgboost_reference_rows": references["xgboost_c"]["reference_rows"],
        "xgboost_training_seasons": references["xgboost_c"]["training_seasons"],
        "elo_reference_rows": references["elo"]["reference_rows"],
        "elo_training_seasons": references["elo"]["training_seasons"],
        "excluded_from_reference": references["xgboost_c"]["excluded_seasons_present_in_source"],
        "comparison": {key: value for key, value in comparison.items() if key != "features"},
        "flagged_for_investigation": comparison["investigate"][:25],
        "warnings": [comparison["reason"]],
        "failures": [],
    }
    path = _write_report("feature-distribution", payload)
    stable = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports" / "feature-distribution.json"
    stable.write_text(path.read_text(encoding="utf-8"), encoding="utf-8")
    print(json.dumps({"report": str(stable), "sample": comparison["sample_size"], "insufficient_sample": comparison["insufficient_sample"]}, indent=2))
    return 0


def _workflow(parsed: object) -> int:
    from football_analytics_ml.prospective.operations import build_workflow_plan, workflow_lock, write_json
    from football_analytics_ml.prospective.store import fetch_operational_fixtures

    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    now = datetime.now(timezone.utc)
    lock_path = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports" / ".workflow.lock"
    with workflow_lock(lock_path) as acquired:
        if not acquired:
            print(json.dumps({"status": "overlap", "message": "Another workflow holds the lock."}, indent=2))
            return 1
        latest_fetch = None
        scan = {"counts": {}, "attention": []}
        database_url = os.environ.get("DATABASE_URL")
        if database_url:
            engine = create_write_engine(database_url)
            fixtures, latest_fetch = fetch_operational_fixtures(
                engine,
                season_name=str(config["season"]),
                leagues=[item["name"] for item in _league_config(config)],
                policy_name="lead-24h",
            )
            instant = [row for row in fixtures if row.get("kickoff_precision") == "INSTANT" and isinstance(row.get("kickoff"), datetime)]
            from football_analytics_ml.prospective.operations import scan_fixtures

            scan = scan_fixtures(instant, now=now, early_window_hours=float(config["early_window_hours"]))
        plan = build_workflow_plan(
            config=config,
            now=now,
            latest_fetch=latest_fetch,
            fixture_scan=scan,
            execute=bool(parsed.execute),  # type: ignore[attr-defined]
            include_sync=bool(parsed.include_sync),  # type: ignore[attr-defined]
        )
        path = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports" / "workflow-plan.json"
        write_json(path, plan)
        if not parsed.execute:  # type: ignore[attr-defined]
            print(json.dumps({**plan, "report": str(path)}, indent=2, default=str))
            return 0
        if plan["blocked_reasons"] or parsed.include_sync:  # type: ignore[attr-defined]
            from football_analytics_ml.prospective.operations import append_failure

            reasons = list(plan["blocked_reasons"])
            if parsed.include_sync:  # type: ignore[attr-defined]
                reasons.append("Run pnpm data:current:sync --execute separately. This workflow does not call FootyStats.")
            append_failure(path.parent, {"kind": "workflow_blocked", "reasons": reasons})
            print(json.dumps({**plan, "blocked_reasons": reasons}, indent=2, default=str))
            return 1
        predict_code = main(["predict", "--execute", "--config", str(parsed.config)])  # type: ignore[attr-defined]
        if predict_code != 0:
            return predict_code
        evaluate_code = main(["evaluate"])
        if evaluate_code != 0:
            return evaluate_code
        return main(["report"])


def _health(parsed: object) -> int:
    from football_analytics_ml.prospective.operations import (
        append_failure,
        read_failures,
        scan_fixtures,
        scheduler_health,
        workflow_lock,
        write_json,
    )
    from football_analytics_ml.prospective.store import fetch_operational_fixtures, fetch_predictions

    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    now = datetime.now(timezone.utc)
    directory = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    database_url = os.environ.get("DATABASE_URL")
    predictions: list[dict[str, object]] = []
    scan = {"counts": {}, "attention": []}
    latest_fetch = None
    if database_url:
        engine = create_write_engine(database_url)
        predictions = fetch_predictions(engine)
        fixtures, latest_fetch = fetch_operational_fixtures(
            engine,
            season_name=str(config["season"]),
            leagues=[item["name"] for item in _league_config(config)],
            policy_name=str(parsed.policy),  # type: ignore[attr-defined]
        )
        instant = [row for row in fixtures if row.get("kickoff_precision") == "INSTANT" and isinstance(row.get("kickoff"), datetime)]
        scan = scan_fixtures(instant, now=now, policy_name=str(parsed.policy), early_window_hours=float(config["early_window_hours"]))  # type: ignore[attr-defined]
    freshness = _freshness_report(predictions, latest_fetch, now, float(config["stale_fetch_hours"]))
    lock_path = directory / ".workflow.lock"
    with workflow_lock(lock_path) as acquired:
        health = scheduler_health(
            config=config,
            now=now,
            lock_held_by_other=not acquired,
            latest_report=str(directory / "latest-monitoring.json") if (directory / "latest-monitoring.json").is_file() else None,
            failure_count=len(read_failures(directory)),
            fixture_scan=scan,
        )
    missed = {
        "kind": "missed_predictions",
        "generated_at": now.isoformat(),
        "policy_name": parsed.policy,  # type: ignore[attr-defined]
        "model_versions": {"xgboost_c": config["deployment_version"], "elo": config["deployment_version"]},
        "counts": scan.get("counts", {}),
        "missed": [row for row in scan.get("attention", []) if row["state"] == "MISSED"],
        "discovered_late": [row for row in scan.get("attention", []) if row["state"] == "DISCOVERED_LATE"],
        "warnings": ["A missed window is not backfilled with an ON_TIME label."],
        "failures": [],
    }
    if missed["missed"]:
        append_failure(directory, {"kind": "missed_prediction_window", "count": len(missed["missed"])})
    readiness = _readiness(config, freshness, health, missed, len(predictions))
    write_json(directory / "feature-freshness.json", freshness)
    write_json(directory / "scheduler-health.json", health)
    write_json(directory / "missed-predictions.json", missed)
    write_json(directory / "production-readiness.json", readiness)
    print(json.dumps({"freshness": str(directory / "feature-freshness.json"), "scheduler": health["status"], "missed": len(missed["missed"])}, indent=2))
    return 0


def _refit(parsed: object) -> int:
    from football_analytics_ml.prospective.production_refit import execute_production_refit
    from football_analytics_ml.prospective.refit import build_refit_plan

    config = _read_json(Path(parsed.config))  # type: ignore[attr-defined]
    deployment_dir = Path(parsed.deployment)  # type: ignore[attr-defined]
    reports = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    if not parsed.execute:  # type: ignore[attr-defined]
        plan = build_refit_plan(config, deployment_dir=deployment_dir)
        path = reports / "production-refit-plan.json"
        path.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"executed": False, "proposed_version": plan["proposed_version"], "report": str(path)}, indent=2))
        return 0
    dataset = ROOT / "services" / "ml" / "data" / "processed" / "cross-competition" / "variant_c_full_context.parquet"
    metadata = dataset.parent / "dataset_metadata.json"
    report = execute_production_refit(
        config,
        deployment_dir=deployment_dir,
        dataset_path=dataset,
        metadata_path=metadata,
    )
    versions = {
        "kind": "model_versions",
        "generated_at": report["generated_at"],
        "primary": {"xgboost_c": "1.0.0", "elo": "1.0.0"},
        "shadow_candidates": {"xgboost_c": report["proposed_version"], "elo": report["proposed_version"]},
        "shadow_enabled": False,
        "automatic_promotion": False,
        "promoted": False,
        "artifacts": {
            "xgboost_c": report["xgboost_c"],
            "elo": report["elo"],
        },
        "training_seasons": report["training_seasons"],
        "dataset_fingerprint": report["dataset_fingerprint"],
        "independent_historical_evaluation": None,
    }
    refit_path = reports / "production_refit.json"
    versions_path = reports / "model_versions.json"
    refit_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    versions_path.write_text(json.dumps(versions, indent=2) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "executed": True,
                "deployed": False,
                "promoted": False,
                "proposed_version": report["proposed_version"],
                "training_rows": report["dataset_audit"]["training_rows"],
                "report": str(refit_path),
                "versions": str(versions_path),
            },
            indent=2,
        )
    )
    return 0


def _promote(parsed: object) -> int:
    from football_analytics_ml.prospective.roles import promote_model

    path = ROOT / "services" / "ml" / "artifacts" / "prospective" / "model-roles.json"
    try:
        roles = promote_model(
            path,
            model_name=str(parsed.model),  # type: ignore[attr-defined]
            version=str(parsed.version),  # type: ignore[attr-defined]
            confirm=bool(parsed.confirm),  # type: ignore[attr-defined]
        )
    except RuntimeError as error:
        print(json.dumps({"promoted": False, "error": str(error)}, indent=2), file=sys.stderr)
        return 2
    print(json.dumps({"promoted": True, "primary": roles["primary"], "artifacts_deleted": False}, indent=2))
    return 0


def _rollback(parsed: object) -> int:
    from football_analytics_ml.prospective.roles import rollback_models

    path = ROOT / "services" / "ml" / "artifacts" / "prospective" / "model-roles.json"
    try:
        roles = rollback_models(path, confirm=bool(parsed.confirm))  # type: ignore[attr-defined]
    except RuntimeError as error:
        print(json.dumps({"rolled_back": False, "error": str(error)}, indent=2), file=sys.stderr)
        return 2
    print(json.dumps({"rolled_back": True, "primary": roles["primary"], "predictions_rewritten": False}, indent=2))
    return 0


def _resolve_models(
    deployment_dir: Path,
    deployment: dict[str, object],
    config: dict[str, object],
    *,
    shadow: bool,
) -> tuple[dict[str, object], dict[str, Path], dict[str, object] | None]:
    from football_analytics_ml.prospective.production_refit import describe_saved_model
    from football_analytics_ml.prospective.roles import load_roles

    roles = load_roles(deployment_dir / "model-roles.json")
    models = dict(deployment.get("models") or {})
    if not isinstance(models, dict):
        raise RuntimeError("Deployment models are missing.")
    dirs: dict[str, Path] = {}
    resolved_models: dict[str, object] = {}
    for name in ("xgboost_c", "elo"):
        current = models.get(name)
        if not isinstance(current, dict):
            raise RuntimeError(f"Deployment is missing {name}.")
        version = str(roles["primary"][name])
        if version == str(current.get("version")):
            dirs[name] = deployment_dir / name / version
            resolved_models[name] = current
            continue
        spec = describe_saved_model(deployment_dir, name, version)
        dirs[name] = deployment_dir / name / version
        resolved_models[name] = spec
    resolved = {**deployment, "models": resolved_models}
    if not shadow:
        return resolved, dirs, None
    shadow_config = config.get("shadow") if isinstance(config.get("shadow"), dict) else {}
    configured = shadow_config.get("versions") if isinstance(shadow_config.get("versions"), dict) else {}
    shadow_versions = {
        "xgboost_c": str(configured.get("xgboost_c") or roles["shadow"]["xgboost_c"]),
        "elo": str(configured.get("elo") or roles["shadow"]["elo"]),
    }
    shadow_models = {}
    shadow_dirs = {}
    for name, version in shadow_versions.items():
        if version == str(resolved_models[name]["version"]):  # type: ignore[index]
            raise RuntimeError(f"Shadow version for {name} must be different from the primary version.")
        shadow_models[name] = describe_saved_model(deployment_dir, name, version)
        shadow_dirs[name] = deployment_dir / name / version
    return resolved, dirs, {"models": shadow_models, "dirs": shadow_dirs}


def _daily_context(config: dict[str, object], *, now: datetime, reports: Path) -> dict[str, object]:
    from football_analytics_ml.prospective.coupe import investigate_coupe_de_france
    from football_analytics_ml.prospective.shadow import build_shadow_comparison
    from football_analytics_ml.prospective.store import fetch_target_fixtures
    from football_analytics_ml.prospective.upcoming import build_upcoming_report

    section = config.get("manual_daily") if isinstance(config.get("manual_daily"), dict) else {}
    season = str(config.get("season") or "")
    leagues = [str(name) for name in section.get("target_competitions") or []]
    upcoming: dict[str, object] | None = None
    comparison: dict[str, object] | None = None
    database_url = os.environ.get("DATABASE_URL")
    if database_url and leagues:
        try:
            engine = create_write_engine(database_url)
            fixtures = fetch_target_fixtures(engine, season_name=season, leagues=leagues, policy_name="manual-daily-v1")
            upcoming = build_upcoming_report(
                fixtures,
                now=now,
                min_lead_hours=float(section.get("min_lead_hours") or 6),
                max_lead_hours=float(section.get("max_lead_hours") or 48),
                policy_name=str(section.get("policy_name") or "manual-daily-v1"),
            )
            predictions = fetch_predictions(engine)
            matches = fetch_match_states(engine, sorted({str(row["match_id"]) for row in predictions}))
            comparison = build_shadow_comparison(
                predictions,
                matches,
                policy_name="manual-daily-v1",
                tolerance_seconds=float(section.get("timestamp_tolerance_seconds") or 120),
                now=now,
            )
        except Exception as error:  # noqa: BLE001 - the daily result is already stored
            upcoming = {"status": "unavailable", "reason": str(error), "fixtures": []}
            comparison = {"status": "unavailable", "reason": str(error), "pairs": []}
    else:
        upcoming = {"status": "unavailable", "reason": "DATABASE_URL is not set.", "fixtures": []}
        comparison = {"status": "unavailable", "reason": "DATABASE_URL is not set.", "pairs": []}
    sync_config = ROOT / str(section.get("sync_config") or "config/current-season.json")
    current = _read_json(sync_config) if sync_config.is_file() else {}
    manifest_path = ROOT / str(current.get("cupManifest") or "data/footystats/current-cup-discovery.json")
    catalog_path = ROOT / "config" / "competition-catalog.json"
    manifest = _read_json(manifest_path) if manifest_path.is_file() else None
    catalog = _read_json(catalog_path) if catalog_path.is_file() else None
    cups = current.get("cups") if isinstance(current.get("cups"), list) else []
    coupe = investigate_coupe_de_france(
        catalog=catalog,
        cup_manifest=manifest,
        season=str(current.get("season") or season),
        selected_in_current_config="Coupe de France" in cups,
    )
    if isinstance(upcoming, dict):
        _write_named_report(reports / "upcoming_prediction_opportunities.json", upcoming)
    if isinstance(comparison, dict):
        _write_named_report(reports / "shadow_comparison.json", comparison)
    _write_named_report(reports / "coupe-de-france.json", coupe)
    return {
        "upcoming_prediction_opportunities": upcoming,
        "next_recommended_manual_run": None if not isinstance(upcoming, dict) else upcoming.get("recommendation"),
        "coupe_de_france": coupe,
        "shadow_comparison": comparison,
    }


def _write_named_report(path: Path, payload: dict[str, object]) -> None:
    from football_analytics_ml.prospective.operations import write_json

    write_json(path, payload)


def _coverage(parsed: object) -> int:
    from datetime import date

    from football_analytics_ml.prospective.weekend_coverage import load_weekend_coverage, render_weekend_markdown

    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    start = date.fromisoformat(str(parsed.start))  # type: ignore[attr-defined]
    end = date.fromisoformat(str(parsed.end))  # type: ignore[attr-defined]
    reference = datetime.fromisoformat(str(parsed.reference))  # type: ignore[attr-defined]
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)
    engine = create_read_only_engine(database_url)
    report = load_weekend_coverage(
        engine,
        season_name=str(parsed.season),  # type: ignore[attr-defined]
        policy_name=str(parsed.policy),  # type: ignore[attr-defined]
        start_date=start,
        end_date=end,
        reference_time=reference,
        as_of=datetime.now(timezone.utc),
    )
    output = Path(str(parsed.output))  # type: ignore[attr-defined]
    output.mkdir(parents=True, exist_ok=True)
    stem = f"weekend-coverage-{start.isoformat()}_{end.isoformat()}"
    json_path = output / f"{stem}.json"
    markdown_path = output / f"{stem}.md"
    json_path.write_text(json.dumps(report, indent=2, default=str) + "\n", encoding="utf-8")
    markdown_path.write_text(render_weekend_markdown(report), encoding="utf-8")
    print(
        json.dumps(
            {
                "json": str(json_path),
                "markdown": str(markdown_path),
                "provider_requests": report["provider_requests"],
                "footystats_called": False,
                "target_fixtures": report["target_fixtures"],
            },
            indent=2,
        )
    )
    return 0


def _ledger(policy: str) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    del policy
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        raise SystemExit(2)
    engine = create_write_engine(database_url)
    predictions = fetch_predictions(engine)
    matches = fetch_match_states(engine, sorted({str(row["match_id"]) for row in predictions}))
    return predictions, matches


def _write_comparison_table(rows: list[dict[str, object]], csv_path: Path, parquet_path: Path) -> None:
    import csv

    import pandas as pd

    flat = []
    for row in rows:
        models = row.get("models")
        if not isinstance(models, dict):
            continue
        for name, body in models.items():
            if not isinstance(body, dict):
                continue
            probabilities = body.get("probabilities")
            if not isinstance(probabilities, dict):
                continue
            flat.append(
                {
                    "match_id": row.get("match_id"),
                    "match_name": row.get("match_name"),
                    "league": row.get("league"),
                    "kickoff": row.get("kickoff"),
                    "final_score": row.get("final_score"),
                    "actual_outcome": row.get("actual_outcome"),
                    "model": name,
                    "model_version": body.get("model_version"),
                    "home_win": probabilities.get("H"),
                    "draw": probabilities.get("D"),
                    "away_win": probabilities.get("A"),
                    "log_loss": body.get("log_loss"),
                    "brier_score": body.get("brier_score"),
                    "argmax": body.get("argmax"),
                    "correct": body.get("correct"),
                    "created_at": body.get("created_at"),
                    "freshness": body.get("freshness"),
                    "timing": body.get("timing"),
                    "policy_name": body.get("policy_name"),
                }
            )
    fieldnames = list(flat[0].keys()) if flat else ["match_id"]
    with csv_path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(flat)
    pd.DataFrame(flat).to_parquet(parquet_path, index=False)


def _freshness_report(
    predictions: list[dict[str, object]],
    latest_fetch: datetime | None,
    now: datetime,
    stale_hours: float,
) -> dict[str, object]:
    from collections import Counter

    statuses = Counter(str(row.get("freshness_status") or "unknown") for row in predictions)
    historical_unverified = 0
    for row in predictions:
        provenance = row.get("provenance")
        if isinstance(provenance, str):
            provenance = json.loads(provenance)
        if isinstance(provenance, dict) and int(provenance.get("unverified_history_count") or 0) > 0:
            historical_unverified += 1
    age_hours = None if latest_fetch is None else (now - latest_fetch).total_seconds() / 3600
    return {
        "kind": "feature_freshness",
        "generated_at": now.isoformat(),
        "prediction_policy": "lead-24h",
        "stored_freshness": dict(statuses),
        "historical_provenance": {
            "predictions_with_unverified_history": historical_unverified,
            "meaning": "Historical rows without a publication timestamp stay UNVERIFIED. A later fetch does not become a publication time.",
        },
        "latest_successful_observation_fetch": None if latest_fetch is None else latest_fetch.isoformat(),
        "latest_fetch_age_hours": age_hours,
        "current_fixture_freshness": "STALE" if age_hours is not None and age_hours > stale_hours else ("MISSING" if latest_fetch is None else "RECENT"),
        "recent_result_freshness": "RECENT" if age_hours is not None and age_hours <= stale_hours else "UNKNOWN",
        "stale_fetch_hours": stale_hours,
        "prediction_readiness": "DEGRADED" if historical_unverified else "READY",
        "warnings": [
            "UNVERIFIED on the stored rows is historical provenance, not a statement that the current-season fetch is missing.",
        ],
        "failures": [],
    }


def _readiness(
    config: dict[str, object],
    freshness: dict[str, object],
    health: dict[str, object],
    missed: dict[str, object],
    prediction_count: int,
) -> dict[str, object]:
    return {
        "kind": "production_readiness",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "model_versions": {"xgboost_c": config["deployment_version"], "elo": config["deployment_version"]},
        "prediction_policy": "lead-24h",
        "prospective_predictions": prediction_count,
        "scheduler_enabled": bool(config.get("scheduler_enabled", False)),
        "unattended_operation_enabled": False,
        "freshness_status": freshness.get("prediction_readiness"),
        "missed_windows": len(missed.get("missed", [])),  # type: ignore[arg-type]
        "scheduler_status": health.get("status"),
        "protected_artifacts": ["xgboost_c 1.0.0", "elo 1.0.0"],
        "warnings": [
            "Historical provenance is UNVERIFIED because publication timestamps were not recorded for older results.",
            "A five-match sample does not establish model superiority.",
            "Scheduling files are examples. They are not installed by this command.",
        ],
        "failures": [],
    }


def _league_config(config: dict[str, object]) -> list[dict[str, str]]:
    raw = config.get("leagues")
    if isinstance(raw, list) and raw:
        return raw
    return _default_leagues()


def _default_leagues() -> list[dict[str, str]]:
    return [
        {"name": "Premier League"},
        {"name": "La Liga"},
        {"name": "Serie A"},
        {"name": "Bundesliga"},
        {"name": "Ligue 1"},
    ]


def _reference_frame():
    path = ROOT / "services" / "ml" / "data" / "processed" / "cross-competition" / "variant_c_full_context.parquet"
    if not path.is_file():
        return None
    import pandas as pd

    return pd.read_parquet(path)


def _write_report(kind: str, payload: dict[str, object]) -> Path:
    from football_analytics_ml.prospective.operations import write_json

    directory = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports"
    directory.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    path = directory / f"{kind}-{stamp}.json"
    write_json(path, payload)
    write_json(directory / f"latest-{kind}.json", payload)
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
