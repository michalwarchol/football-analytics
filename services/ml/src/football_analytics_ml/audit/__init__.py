"""Read-only data, feature, and model quality audit.

The package inspects PostgreSQL, existing dataset artifacts, and saved model
predictions. It does not import provider data, retrain models, or update
source rows.
"""

from football_analytics_ml.audit.runner import run_audit

__all__ = ["run_audit"]
