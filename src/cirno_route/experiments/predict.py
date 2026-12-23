"""Single-component transfer using only visible scores. No network, model or price lookup."""

import hashlib
import math
from collections import defaultdict
from dataclasses import dataclass
from statistics import fmean
from typing import NamedTuple

from ..benchmark_matching import PARENTS, closest_run
from .matrix import Cell

METHODS = ("peer_mean", "v0.8.0", "effort", "task", "equal", "weighted")
FOLDS = 5
MIN_MODELS = 10
INTERVAL = 0.90


class Evidence(NamedTuple):
    effort: Cell | None
    task: Cell | None

    @property
    def kind(self):
        if self.effort and self.task:
            return "both"
        if self.effort:
            return "effort"
        return "task" if self.task else "missing"


def _parent_protocols(protocols):
    # Same eligibility as MatchIndex.alternatives for a single target component.
    # Keep both paths available for ablations even when the router prefers effort.
    parents = {}
    for pid, target in protocols.items():
        parent = PARENTS.get(target["evaluation"])
        if parent is None:
            continue
        compatible = [
            key
            for key, p in protocols.items()
            if p["evaluation"] == parent
            and all(
                p[k] == target[k]
                for k in ("version", "environment", "variant", "unit", "direction", "metric")
            )
        ]
        if len(compatible) == 1:
            parents[pid] = compatible[0]
    return parents


class Visible:
    def __init__(self, scores, protocols):
        self.scores = scores
        self.parents = _parent_protocols(protocols)
        self.runs = defaultdict(dict)
        peers = defaultdict(list)
        for cell, score in scores.items():
            self.runs[cell.model, cell.variant, cell.protocol][cell.effort] = cell
            peers[cell.protocol, cell.effort].append(score)
        self.means = {key: fmean(values) for key, values in peers.items()}

    def references(self, target: Cell) -> Evidence:
        model, variant, effort, pid = target
        levels = self.runs.get((model, variant, pid), {})
        # Also used on visible cells to simulate one missing label for calibration.
        other = {k: v for k, v in levels.items() if k != effort}
        parent = self.parents.get(pid)
        related = self.runs.get((model, variant, parent), {}).get(effort)
        return Evidence(closest_run(other, effort), related)

    def transfers(self, evidence: Evidence, weight: float):
        a, b = (self.scores.get(key) for key in evidence)
        baseline = a if a is not None else b
        if a is None or b is None:
            equal = weighted = baseline
        else:
            equal = (a + b) / 2
            weighted = a * weight + b * (1 - weight)
        return {"v0.8.0": baseline, "effort": a, "task": b, "equal": equal, "weighted": weighted}


@dataclass
class Calibration:
    effort_weight: float
    weight_fitted: bool
    training: dict
    radii: dict


def _fit(visible, training, calibration):
    # Reliability is estimated only on models outside the evaluation and interval folds.
    errors = {"effort": [], "task": []}
    models = {"effort": set(), "task": set()}
    for cell, evidence in training:
        for kind, key in evidence._asdict().items():
            if key is not None:
                errors[kind].append(visible.scores[key] - visible.scores[cell])
                models[kind].add(cell.model)
    stats = {
        name: {
            "count": len(values),
            "models": len(models[name]),
            "mse": fmean(x * x for x in values) if values else None,
        }
        for name, values in errors.items()
    }
    weight, fitted = 0.5, False
    if min(map(len, models.values())) >= MIN_MODELS:
        a, b = stats["effort"]["mse"], stats["task"]["mse"]
        if a + b > 0:
            # Normalized inverse MSE, well-defined even if one source has zero error.
            weight, fitted = b / (a + b), True

    # Independent empirical residuals by type of evidence available at prediction time.
    residuals = defaultdict(list)
    contributors = defaultdict(set)
    for cell, evidence in calibration:
        for method, prediction in visible.transfers(evidence, weight).items():
            if prediction is not None:
                key = method + "/" + evidence.kind
                residuals[key].append(abs(prediction - visible.scores[cell]))
                contributors[key].add(cell.model)
    radii = {}
    for key, errors_for_key in residuals.items():
        rank = math.ceil((len(errors_for_key) + 1) * INTERVAL)
        enough = len(contributors[key]) >= MIN_MODELS and rank <= len(errors_for_key)
        radii[key] = {
            "radius": sorted(errors_for_key)[rank - 1] if enough else None,
            "models": len(contributors[key]),
            "count": len(errors_for_key),
        }
    return Calibration(weight, fitted, stats, radii)


def model_fold(model: str, seed: int):
    return int.from_bytes(hashlib.sha256(f"{seed}/{model}".encode()).digest()[:8]) % FOLDS


def fit_folds(visible: Visible, seed: int):
    """Cross-fit by exact model. All variants, tasks and levels of a model stay together."""
    buckets = [[] for _ in range(FOLDS)]
    for cell in visible.scores:
        evidence = visible.references(cell)
        if any(evidence):
            buckets[model_fold(cell.model, seed)].append((cell, evidence))
    # For fold i, i+1 and i+2 train weights, i+3 and i+4 calibrate intervals.
    return [
        _fit(
            visible,
            buckets[(i + 1) % FOLDS] + buckets[(i + 2) % FOLDS],
            buckets[(i + 3) % FOLDS] + buckets[(i + 4) % FOLDS],
        )
        for i in range(FOLDS)
    ]


def predict(visible: Visible, target: Cell, fit: Calibration):
    if target in visible.scores:
        raise ValueError("the target must be hidden before prediction")
    evidence = visible.references(target)
    estimates = visible.transfers(evidence, fit.effort_weight)
    estimates["peer_mean"] = visible.means.get((target.protocol, target.effort))
    radii = {
        method: fit.radii.get(method + "/" + evidence.kind, {}).get("radius")
        for method in estimates
    }
    return evidence, estimates, radii
