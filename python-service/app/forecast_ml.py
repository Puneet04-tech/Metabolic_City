"""Neural network calibration for the forecast model.

The Node forecast engine combines the trend, hourly weather forecast, flood
screening model and live alerts into a base risk. This module trains a small
multi-layer perceptron (MLP) on verified forecast snapshots. It learns the
correction from the base risk to the risk that was actually observed.

The network is pure NumPy: no deep-learning runtime is needed, so it runs on a
normal laptop. It has six inputs, two hidden layers (12 and 6 units), and one
output bounded by tanh. Training uses Adam with L2 weight decay. The newest
20% of points are held out as a test window and the 20% before them as a
validation window. The model is rejected unless it beats the untrained base
forecast on both windows.

The trained model is stored in the shared `forecastcalibrations` collection in
the same shape the Node backend reads. The Node engine applies the forward
pass with the same weights and tanh activations.
"""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from typing import Any

import numpy as np

from .common import to_datetime
from .db import db, json_safe

FORECAST_MODEL_VERSION = "hybrid-trend-weather-flood-v2"
FEATURE_NAMES = ["bias", "baseRisk", "floodRisk", "alertRisk", "leadFraction", "subscoreMean"]

MIN_SAMPLES = 30
MIN_VALIDATION = 5
# A window where the base forecast already has almost no error cannot show a
# gain. Reject it as uninformative instead of requiring a model to beat zero.
MIN_BASELINE_MAE = 0.01
MAX_CORRECTION = 2.5
VALIDATION_SHARE = 0.2
TEST_SHARE = 0.2
DEFAULT_HIDDEN = (12, 6)
DEFAULT_SEED = 42
DEFAULT_EPOCHS = 320
LEARNING_RATE = 0.01
L2_DECAY = 1e-3
PATIENCE = 40
# Huber loss is less driven by a few large residual spikes than squared
# error, which matches the mean-absolute-error validation gate. Outer test
# windows showed a gain from this loss on its own; architecture/seed search
# and alpha tuning did not show a steady gain, so they are not used.
HUBER_DELTA = 0.1
TRAINING_WINDOW_DAYS = 30
FALLBACK_WINDOW_DAYS = 90
TRAINING_SNAPSHOT_LIMIT = 3000
STALE_MODEL_HOURS = 7 * 24
TRAIN_LOCK = threading.Lock()


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _number(value: Any) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return 0.0
    return parsed if np.isfinite(parsed) else 0.0


def features_for_point(point: dict[str, Any] | None) -> list[float]:
    """The same six bounded inputs the Node forecast engine uses."""
    point = point or {}
    base = _number(point.get("baseRisk") if point.get("baseRisk") is not None else point.get("risk"))
    flood = _number(point.get("floodRisk"))
    alert = _number(point.get("alertRisk"))
    minutes = _number(point.get("minutes"))
    mobility = _number(point.get("mobility"))
    climate = _number(point.get("climate"))
    return [
        1.0,
        _clamp(base / 10.0, 0.0, 1.5),
        _clamp(flood / 10.0, 0.0, 1.0),
        _clamp(alert / 10.0, 0.0, 1.0),
        _clamp(minutes / 180.0, 0.0, 1.0),
        _clamp((mobility + climate) / 20.0, 0.0, 1.0),
    ]


def build_training_rows(snapshots: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    raw = list(snapshots or [])
    ordered = sorted(
        range(len(raw)),
        key=lambda index: (
            to_datetime(raw[index].get("generatedAt")).timestamp()
            if to_datetime(raw[index].get("generatedAt"))
            else 0.0,
            index,
        ),
    )
    for snapshot_order, index in enumerate(ordered):
        snapshot = raw[index]
        snapshot_at = to_datetime(snapshot.get("generatedAt"))
        for point in snapshot.get("points") or []:
            if point.get("verification") != "VERIFIED":
                continue
            actual = point.get("actualRisk")
            base = point.get("baseRisk") if point.get("baseRisk") is not None else point.get("risk")
            if actual is None or base is None:
                continue
            try:
                actual_value = float(actual)
                base_value = float(base)
            except (TypeError, ValueError):
                continue
            if not np.isfinite(actual_value) or not np.isfinite(base_value):
                continue
            clamped_base = _clamp(base_value, 0.0, 10.0)
            clamped_actual = _clamp(actual_value, 0.0, 10.0)
            point_at = to_datetime(point.get("at")) or snapshot_at
            rows.append(
                {
                    "features": features_for_point({**point, "baseRisk": base_value}),
                    "base": clamped_base,
                    "actual": clamped_actual,
                    "residual": clamped_actual - clamped_base,
                    "at": point_at.timestamp() if point_at else 0.0,
                    "snapshot": snapshot_order,
                    "snapshotAt": snapshot_at.timestamp() if snapshot_at else 0.0,
                }
            )
    rows.sort(key=lambda row: row["at"])
    return rows


def split_rows_by_snapshot(
    rows: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]] | None:
    """Keep every point of one snapshot in the same time-ordered window."""
    ordered = sorted(
        rows, key=lambda row: (row.get("snapshotAt", 0.0), row.get("snapshot", 0))
    )
    groups: list[list[dict[str, Any]]] = []
    for row in ordered:
        key = (row.get("snapshotAt", 0.0), row.get("snapshot", 0))
        if not groups or groups[-1][0].get("snapshot", 0) != key[1] or groups[-1][0].get("snapshotAt", 0.0) != key[0]:
            groups.append([row])
        else:
            groups[-1].append(row)
    if len(groups) < 3:
        return None

    total = len(rows)
    validation_target = max(MIN_VALIDATION, int(total * VALIDATION_SHARE))
    test_target = max(MIN_VALIDATION, int(total * TEST_SHARE))

    test_groups: list[list[dict[str, Any]]] = []
    test_count = 0
    while len(groups) > 2 and test_count < test_target:
        group = groups.pop()
        test_groups.insert(0, group)
        test_count += len(group)

    validation_groups: list[list[dict[str, Any]]] = []
    validation_count = 0
    while len(groups) > 1 and validation_count < validation_target:
        group = groups.pop()
        validation_groups.insert(0, group)
        validation_count += len(group)

    train_rows = [row for group in groups for row in group]
    validation_rows = [row for group in validation_groups for row in group]
    test_rows = [row for group in test_groups for row in group]
    if min(len(train_rows), len(validation_rows), len(test_rows)) < MIN_VALIDATION:
        return None
    return train_rows, validation_rows, test_rows


def _window_stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
    snapshot_ids = {row.get("snapshot") for row in rows}
    times = [row.get("snapshotAt") or row.get("at") or 0.0 for row in rows]
    return {
        "points": len(rows),
        "snapshots": len(snapshot_ids),
        "startAt": datetime.fromtimestamp(min(times), tz=timezone.utc).isoformat()
        if times
        else None,
        "endAt": datetime.fromtimestamp(max(times), tz=timezone.utc).isoformat()
        if times
        else None,
    }


def _init_layers(rng: np.random.Generator, sizes: list[int]) -> list[list[np.ndarray]]:
    layers: list[list[np.ndarray]] = []
    for fan_in, fan_out in zip(sizes[:-1], sizes[1:]):
        limit = float(np.sqrt(6.0 / (fan_in + fan_out)))
        weights = rng.uniform(-limit, limit, size=(fan_in, fan_out)).astype(np.float64)
        bias = np.zeros(fan_out, dtype=np.float64)
        layers.append([weights, bias])
    return layers


def _forward(layers: list[list[np.ndarray]], x: np.ndarray) -> tuple[np.ndarray, list[np.ndarray]]:
    activations = x
    outputs: list[np.ndarray] = []
    for weights, bias in layers:
        activations = np.tanh(activations @ weights + bias)
        outputs.append(activations)
    return activations[:, 0], outputs


def _serialize_layers(layers: list[list[np.ndarray]]) -> list[dict[str, Any]]:
    return [
        {
            "weights": [[round(float(value), 6) for value in row] for row in weights],
            "bias": [round(float(value), 6) for value in bias],
        }
        for weights, bias in layers
    ]


def forward_from_document(features: list[float], document: dict[str, Any]) -> float:
    """Apply a stored model document to one raw feature vector."""
    mean = np.asarray(document["featureMean"], dtype=np.float64)
    std = np.asarray(document["featureStd"], dtype=np.float64)
    scaled = (np.asarray(features, dtype=np.float64) - mean) / std
    activation = scaled
    for layer in document["layers"]:
        weights = np.asarray(layer["weights"], dtype=np.float64)
        bias = np.asarray(layer["bias"], dtype=np.float64)
        activation = np.tanh(activation @ weights + bias)
    return float(activation[0])


def apply_calibration(point: dict[str, Any], document: dict[str, Any]) -> float:
    """The calibrated risk for one point, inside the 0..10 scale."""
    base = _clamp(_number(point.get("baseRisk") if point.get("baseRisk") is not None else point.get("risk")), 0.0, 10.0)
    alpha = _clamp(_number(document.get("alpha")), 0.0, 1.0)
    out = forward_from_document(features_for_point({**point, "baseRisk": base}), document)
    correction = _clamp(out * MAX_CORRECTION * alpha, -MAX_CORRECTION, MAX_CORRECTION)
    return _clamp(base + correction, 0.0, 10.0)


def _calibrated_batch(base: np.ndarray, x: np.ndarray, layers: list[list[np.ndarray]], alpha: float) -> np.ndarray:
    out, _ = _forward(layers, x)
    correction = np.clip(out * MAX_CORRECTION * alpha, -MAX_CORRECTION, MAX_CORRECTION)
    return np.clip(base + correction, 0.0, 10.0)


def _mean_absolute_error(predictions: np.ndarray, actual: np.ndarray) -> float:
    if predictions.size == 0:
        return float("nan")
    return float(np.mean(np.abs(predictions - actual)))


def _fit_candidate(
    x_train: np.ndarray,
    target: np.ndarray,
    x_val: np.ndarray,
    base_val: np.ndarray,
    actual_val: np.ndarray,
    alpha: float,
    hidden: tuple[int, ...],
    epochs: int,
    seed: int,
) -> tuple[list[list[np.ndarray]], float]:
    """Train one MLP with Huber loss and return its best-validation weights."""
    sizes = [len(FEATURE_NAMES), *[int(unit) for unit in hidden], 1]
    rng = np.random.default_rng(seed)
    layers = _init_layers(rng, sizes)

    moments = [[np.zeros_like(weights), np.zeros_like(bias)] for weights, bias in layers]
    velocities = [[np.zeros_like(weights), np.zeros_like(bias)] for weights, bias in layers]
    beta1, beta2 = 0.9, 0.999

    best_val = float("inf")
    best_layers = [[weights.copy(), bias.copy()] for weights, bias in layers]
    stale_epochs = 0
    sample_count = x_train.shape[0]

    for epoch in range(1, max(1, epochs) + 1):
        out, outputs = _forward(layers, x_train)
        error = out - target
        if HUBER_DELTA <= 0:
            grad_raw = 2.0 * error
        else:
            # Smooth Huber derivative: linear near zero, bounded for outliers.
            grad_raw = np.where(
                np.abs(error) <= HUBER_DELTA,
                error / HUBER_DELTA,
                np.sign(error),
            )
        grad = ((1.0 / sample_count) * grad_raw)[:, None]

        gradients: list[list[np.ndarray]] = [[None, None] for _ in layers]  # type: ignore[list-item]
        for index in range(len(layers) - 1, -1, -1):
            activation = outputs[index]
            delta = grad * (1.0 - activation * activation)
            previous = x_train if index == 0 else outputs[index - 1]
            gradients[index][0] = previous.T @ delta + L2_DECAY * layers[index][0]
            gradients[index][1] = delta.sum(axis=0)
            if index > 0:
                grad = delta @ layers[index][0].T

        for index, (weights, bias) in enumerate(layers):
            for part, parameter in enumerate((weights, bias)):
                momentum = moments[index][part]
                velocity = velocities[index][part]
                gradient = gradients[index][part]
                momentum[:] = beta1 * momentum + (1.0 - beta1) * gradient
                velocity[:] = beta2 * velocity + (1.0 - beta2) * (gradient * gradient)
                m_hat = momentum / (1.0 - beta1 ** epoch)
                v_hat = velocity / (1.0 - beta2 ** epoch)
                parameter -= LEARNING_RATE * m_hat / (np.sqrt(v_hat) + 1e-8)

        validation_prediction = _calibrated_batch(base_val, x_val, layers, alpha)
        validation_mae = _mean_absolute_error(validation_prediction, actual_val)
        if validation_mae < best_val - 1e-6:
            best_val = validation_mae
            best_layers = [[weights.copy(), bias.copy()] for weights, bias in layers]
            stale_epochs = 0
        else:
            stale_epochs += 1
            if stale_epochs >= PATIENCE:
                break

    final_mae = _mean_absolute_error(_calibrated_batch(base_val, x_val, best_layers, alpha), actual_val)
    return best_layers, final_mae


def train_calibration_from_snapshots(
    snapshots: list[dict[str, Any]] | None,
    *,
    hidden: tuple[int, ...] = DEFAULT_HIDDEN,
    epochs: int = DEFAULT_EPOCHS,
    seed: int = DEFAULT_SEED,
) -> dict[str, Any]:
    """Train and validate the MLP on verified forecast points.

    The network size, seed and shrinkage alpha are fixed. Only the Huber loss
    change survived a separate test window check; the model is still rejected
    unless it beats the base forecast on the held-out window.
    """
    rows = build_training_rows(snapshots)
    if len(rows) < MIN_SAMPLES:
        return {"trained": False, "reason": "not-enough-verified-points", "samples": len(rows)}

    split = split_rows_by_snapshot(rows)
    if split is None:
        return {"trained": False, "reason": "not-enough-training-points", "samples": len(rows)}
    train_rows, validation_rows, test_rows = split
    train_count = len(train_rows)

    x_all = np.asarray([row["features"] for row in train_rows], dtype=np.float64)
    mean = x_all.mean(axis=0)
    std = x_all.std(axis=0)
    std = np.where(std < 1e-6, 1.0, std)

    x_train = (np.asarray([row["features"] for row in train_rows], dtype=np.float64) - mean) / std
    x_val = (np.asarray([row["features"] for row in validation_rows], dtype=np.float64) - mean) / std
    base_train = np.asarray([row["base"] for row in train_rows], dtype=np.float64)
    base_val = np.asarray([row["base"] for row in validation_rows], dtype=np.float64)
    actual_train = np.asarray([row["actual"] for row in train_rows], dtype=np.float64)
    actual_val = np.asarray([row["actual"] for row in validation_rows], dtype=np.float64)
    x_test = (np.asarray([row["features"] for row in test_rows], dtype=np.float64) - mean) / std
    base_test = np.asarray([row["base"] for row in test_rows], dtype=np.float64)
    actual_test = np.asarray([row["actual"] for row in test_rows], dtype=np.float64)
    target = np.clip((actual_train - base_train) / MAX_CORRECTION, -1.0, 1.0)

    alpha = train_count / (train_count + 50.0)
    layers, model_mae = _fit_candidate(
        x_train,
        target,
        x_val,
        base_val,
        actual_val,
        alpha,
        tuple(hidden),
        epochs,
        int(seed),
    )
    baseline_mae = _mean_absolute_error(base_val, actual_val)
    if not np.isfinite(model_mae) or not np.isfinite(baseline_mae):
        return {"trained": False, "reason": "validation-failed", "samples": len(rows)}
    test_mae = _mean_absolute_error(_calibrated_batch(base_test, x_test, layers, alpha), actual_test)
    baseline_test_mae = _mean_absolute_error(base_test, actual_test)
    if not np.isfinite(test_mae) or not np.isfinite(baseline_test_mae):
        return {"trained": False, "reason": "validation-failed", "samples": len(rows)}
    if baseline_mae < MIN_BASELINE_MAE:
        return {
            "trained": False,
            "reason": "validation-window-not-useful",
            "samples": len(rows),
            "validationMae": round(model_mae, 3),
            "baselineValidationMae": round(baseline_mae, 3),
            "testMae": round(test_mae, 3),
            "baselineTestMae": round(baseline_test_mae, 3),
        }
    if baseline_test_mae < MIN_BASELINE_MAE:
        return {
            "trained": False,
            "reason": "test-window-not-useful",
            "samples": len(rows),
            "validationMae": round(model_mae, 3),
            "baselineValidationMae": round(baseline_mae, 3),
            "testMae": round(test_mae, 3),
            "baselineTestMae": round(baseline_test_mae, 3),
        }
    if model_mae >= baseline_mae - 1e-9:
        return {
            "trained": False,
            "reason": "did-not-beat-base-forecast",
            "samples": len(rows),
            "validationMae": round(model_mae, 3),
            "baselineValidationMae": round(baseline_mae, 3),
            "testMae": round(test_mae, 3),
            "baselineTestMae": round(baseline_test_mae, 3),
        }
    if test_mae >= baseline_test_mae - 1e-9:
        return {
            "trained": False,
            "reason": "did-not-beat-base-forecast-on-test",
            "samples": len(rows),
            "validationMae": round(model_mae, 3),
            "baselineValidationMae": round(baseline_mae, 3),
            "testMae": round(test_mae, 3),
            "baselineTestMae": round(baseline_test_mae, 3),
        }

    return {
        "trained": True,
        "modelType": "mlp",
        "samples": len(rows),
        "snapshotCount": len({row.get("snapshot") for row in rows}),
        "trainSampleCount": train_count,
        "validationSampleCount": len(validation_rows),
        "testSampleCount": len(test_rows),
        "validationWindow": _window_stats(validation_rows),
        "testWindow": _window_stats(test_rows),
        "validationMae": round(model_mae, 3),
        "baselineValidationMae": round(baseline_mae, 3),
        "testMae": round(test_mae, 3),
        "baselineTestMae": round(baseline_test_mae, 3),
        "alpha": round(alpha, 4),
        "loss": "huber",
        "target": "residual-over-base-risk",
        "featureNames": FEATURE_NAMES,
        "hiddenUnits": [int(unit) for unit in hidden],
        "epochs": max(1, epochs),
        "learningRate": LEARNING_RATE,
        "l2": L2_DECAY,
        "featureMean": [round(float(value), 6) for value in mean],
        "featureStd": [round(float(value), 6) for value in std],
        "layers": _serialize_layers(layers),
    }


def _model_summary(document: dict[str, Any] | None) -> dict[str, Any]:
    if not document:
        return {"active": False, "modelType": None, "modelVersion": None}
    hidden = document.get("hiddenUnits") or []
    architecture = (
        f"{len(FEATURE_NAMES)}->{'->'.join(str(unit) for unit in hidden)}->1"
        if document.get("modelType") == "mlp" and hidden
        else "linear-ridge"
    )
    trained_at = to_datetime(document.get("trainedAt"))
    age_hours = None
    if trained_at:
        if trained_at.tzinfo is None:
            trained_at = trained_at.replace(tzinfo=timezone.utc)
        age_hours = max(0.0, (datetime.now(timezone.utc) - trained_at).total_seconds() / 3600.0)
    test_mae = document.get("testMae")
    baseline_test_mae = document.get("baselineTestMae")
    gate_passed = bool(
        test_mae is not None
        and baseline_test_mae is not None
        and _number(test_mae) < _number(baseline_test_mae) - 1e-9
    )
    return {
        "active": True,
        "modelType": document.get("modelType") or "ridge",
        "architecture": architecture,
        "modelVersion": document.get("modelVersion"),
        "loss": document.get("loss"),
        "trainedAt": document.get("trainedAt"),
        "modelAgeHours": round(age_hours, 1) if age_hours is not None else None,
        "stale": bool(age_hours is not None and age_hours > STALE_MODEL_HOURS),
        "gatePassed": gate_passed,
        "samples": document.get("sampleCount"),
        "snapshotCount": document.get("snapshotCount"),
        "trainSampleCount": document.get("trainSampleCount"),
        "validationSampleCount": document.get("validationSampleCount"),
        "testSampleCount": document.get("testSampleCount"),
        "validationMae": document.get("validationMae"),
        "baselineValidationMae": document.get("baselineValidationMae"),
        "testMae": test_mae,
        "baselineTestMae": baseline_test_mae,
        "validationWindow": document.get("validationWindow"),
        "testWindow": document.get("testWindow"),
        "alpha": document.get("alpha"),
        "featureNames": document.get("featureNames") or FEATURE_NAMES,
        "hiddenUnits": hidden or None,
    }


def model_status() -> dict[str, Any]:
    """The active calibration model, without its weight matrices."""
    try:
        document = db().forecastcalibrations.find_one(
            {"active": True}, sort=[("trainedAt", -1)]
        )
        result = _model_summary(document)
        result["modelCount"] = db().forecastcalibrations.count_documents({})
        result["verifiedSnapshots"] = db().forecastsnapshots.count_documents(
            {"points.verification": "VERIFIED"}
        )
        return json_safe(result)
    except Exception as error:
        return {"active": False, "error": f"{type(error).__name__}: {str(error)[:200]}"}


def train_and_store(now: datetime | None = None) -> dict[str, Any]:
    """Train from stored verified snapshots and save the active model."""
    if not TRAIN_LOCK.acquire(blocking=False):
        return {"trained": False, "reason": "training-in-progress", "samples": 0}
    try:
        return _train_and_store(now)
    finally:
        TRAIN_LOCK.release()


def _train_and_store(now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)

    def load_recent(days: int) -> list[dict[str, Any]]:
        since = now - timedelta(days=days)
        # Take the newest snapshots first, then restore time order for the
        # time-ordered train/validation split.
        documents = list(
            db()
            .forecastsnapshots.find(
                {
                    "generatedAt": {"$gte": since},
                    "points.verification": "VERIFIED",
                }
            )
            .sort("generatedAt", -1)
            .limit(TRAINING_SNAPSHOT_LIMIT)
        )
        documents.reverse()
        return documents

    snapshots = load_recent(TRAINING_WINDOW_DAYS)
    if len(build_training_rows(snapshots)) < MIN_SAMPLES:
        # Sparse recent traffic: widen the window only when the recent slice
        # does not have enough verified points to train.
        snapshots = load_recent(FALLBACK_WINDOW_DAYS)
    result = train_calibration_from_snapshots(snapshots)
    if not result.get("trained"):
        return json_safe(result)

    trained_at = now
    stamp = trained_at.strftime("%Y%m%d%H%M")
    model_version = f"{FORECAST_MODEL_VERSION}-mlp-{stamp}"
    document = {
        "modelVersion": model_version,
        "modelType": "mlp",
        "trainedAt": trained_at,
        "active": True,
        "target": result["target"],
        "featureNames": result["featureNames"],
        "alpha": result["alpha"],
        "featureMean": result["featureMean"],
        "featureStd": result["featureStd"],
        "layers": result["layers"],
        "hiddenUnits": result["hiddenUnits"],
        "epochs": result["epochs"],
        "learningRate": result["learningRate"],
        "loss": result.get("loss"),
        "l2": result["l2"],
        "sampleCount": result["samples"],
        "snapshotCount": result["snapshotCount"],
        "trainSampleCount": result["trainSampleCount"],
        "validationSampleCount": result["validationSampleCount"],
        "testSampleCount": result["testSampleCount"],
        "validationWindow": result["validationWindow"],
        "testWindow": result["testWindow"],
        "validationMae": result["validationMae"],
        "baselineValidationMae": result["baselineValidationMae"],
        "testMae": result["testMae"],
        "baselineTestMae": result["baselineTestMae"],
        "createdAt": now,
        "updatedAt": now,
    }
    created = db().forecastcalibrations.insert_one(document)
    db().forecastcalibrations.update_many(
        {"active": True, "_id": {"$ne": created.inserted_id}},
        {"$set": {"active": False}},
    )
    return json_safe(
        {
            **result,
            "modelVersion": model_version,
            "trainedAt": trained_at,
            "architecture": f"{len(FEATURE_NAMES)}->{'->'.join(str(unit) for unit in result['hiddenUnits'])}->1",
        }
    )
