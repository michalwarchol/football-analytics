"""HTTP entrypoint for the analytics service.

Predictive models are intentionally absent. This process only exposes health
and will later host dataset and evaluation code.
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
