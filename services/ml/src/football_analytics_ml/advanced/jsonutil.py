"""JSON conversion for NumPy values stored in experiment reports."""

from __future__ import annotations

import math
from typing import Any

import numpy as np


def json_ready(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(key): json_ready(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_ready(item) for item in value]
    if isinstance(value, np.ndarray):
        return json_ready(value.tolist())
    if isinstance(value, np.floating):
        number = float(value)
    elif isinstance(value, np.integer):
        return int(value)
    elif isinstance(value, float):
        number = value
    else:
        return value
    if not math.isfinite(number):
        raise ValueError("experiment JSON cannot store a non-finite number")
    return number
