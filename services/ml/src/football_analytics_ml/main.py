"""HTTP entrypoint for the analytics service.

Predictive models are intentionally absent. Dataset generation runs through
``python -m football_analytics_ml.cli.build_dataset``.
"""

from fastapi import FastAPI

app = FastAPI(
    title="Football Analytics ML",
    version="0.1.0",
    description="Local foundation for pre-match football datasets. No predictions are served.",
)


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "football-analytics-ml"}
