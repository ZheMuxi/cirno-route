"""Deterministic outer masks and evaluation of v0.8.0's single-component fallback."""

import hashlib
import json
from collections import Counter
from dataclasses import asdict

from .matrix import BASELINE, Matrix
from .metrics import summarize
from .predict import FOLDS, INTERVAL, METHODS, MIN_MODELS, Visible, fit_folds, model_fold, predict

SCENARIOS = ("random", "model", "task", "effort")
RATES = (10, 30, 50, 70, 90)


def _unit(cell, scenario, protocols):
    if scenario == "model":
        return cell.model
    if scenario == "task":
        return protocols[cell.protocol]["evaluation"]
    if scenario == "effort":
        return cell.effort or None  # No disclosed effort is not a named level.
    if scenario == "random":
        return cell
    raise ValueError("unknown masking scenario")


def mask(matrix: Matrix, scenario: str, percent: int, seed: int):
    """Sample units without replacement, using nested prefixes for the five rates."""
    if not 0 < percent < 100:
        raise ValueError("mask rate must be between 0 and 100")
    units = {key: _unit(key, scenario, matrix.protocols) for key in matrix.scores}
    distinct = set(units.values()) - {None}
    if not distinct:
        raise ValueError(f"no eligible targets for {scenario}")

    def order(unit):
        data = json.dumps([scenario, seed, unit], ensure_ascii=False).encode()
        return hashlib.sha256(data).digest()

    count = max(1, (len(distinct) * percent + 50) // 100)
    chosen = set(sorted(distinct, key=order)[:count])
    hidden = sorted(cell for cell, unit in units.items() if unit in chosen)
    return hidden, {
        "units": len(distinct),
        "hidden_units": count,
        "eligible_cells": sum(u is not None for u in units.values()),
        "hidden_cells": len(hidden),
        "mask_sha256": hashlib.sha256(json.dumps(hidden).encode()).hexdigest(),
    }


def trial(matrix, hidden, seed, write=None):
    """All methods see the same visible cells. Reveal truth only after making predictions."""
    keys = set(hidden)
    if not keys or len(keys) != len(hidden) or not keys <= matrix.scores.keys():
        raise ValueError("expected a nonempty mask of distinct observed cells")
    visible = Visible({k: v for k, v in matrix.scores.items() if k not in keys}, matrix.protocols)
    fits = fit_folds(visible, seed)
    rows = []
    for cell in hidden:
        fold = model_fold(cell.model, seed)
        refs, values, radii = predict(visible, cell, fits[fold])
        truth = matrix.scores[cell]
        group = seed, cell.protocol, cell.effort
        rows.append((group, truth, refs.kind, values, radii))
        if write:
            write(
                {
                    "cell": cell,
                    "fold": fold,
                    "evidence": refs._asdict(),
                    "truth": truth,
                    "predictions": values,
                    "radii": radii,
                }
            )
    return rows, [asdict(fit) for fit in fits]


def summarize_rows(rows, methods=METHODS):
    return {
        name: summarize(
            (group, truth, estimates[name], radii[name])
            for group, truth, _, estimates, radii in rows
        )
        for name in methods
    }


def _run_setting(matrix, scenario, rate, seeds, detail):
    runs, pooled = [], []
    dual_targets = set()
    for seed in seeds:
        hidden, counts = mask(matrix, scenario, rate, seed)
        context = {"scenario": scenario, "percent": rate, "seed": seed}

        def record(row, context=context):
            detail({**context, **row})

        rows, calibration = trial(matrix, hidden, seed, record if detail else None)
        dual = [k for k, row in zip(hidden, rows, strict=True) if row[2] == "both"]
        dual_targets.update(dual)
        pooled.extend(rows)
        runs.append(
            {
                "seed": seed,
                **counts,
                "dual_fitted": sum(
                    calibration[model_fold(c.model, seed)]["weight_fitted"] for c in dual
                ),
                "folds": calibration,
                "metrics": summarize_rows(rows),
            }
        )
    both = [row for row in pooled if row[2] == "both"]
    comparable = [r for r in pooled if r[3]["v0.8.0"] is not None and r[3]["peer_mean"] is not None]
    interior = [r for r in pooled if 0 < r[1] < 10]
    targets = len(pooled)
    eligible = sum(r["eligible_cells"] for r in runs)
    return {
        "scenario": scenario,
        "percent": rate,
        "hidden_share": targets / (len(seeds) * len(matrix.scores)),
        "eligible_hidden_share": targets / eligible,
        "distinct_masks": len({r["mask_sha256"] for r in runs}),
        "distinct_dual_cells": len(dual_targets),
        "dual_fitted": sum(r["dual_fitted"] for r in runs),
        "evidence": dict(Counter(r[2] for r in pooled)),
        "metrics": summarize_rows(pooled),
        "dual_evidence": summarize_rows(both, METHODS[1:]),
        "paired_peer": summarize_rows(comparable, ("v0.8.0", "peer_mean")),
        "interior": summarize_rows(interior, ("v0.8.0", "weighted")),
        "runs": runs,
    }


def experiment(
    matrix: Matrix, *, seed=42, repeats=5, scenarios=SCENARIOS, rates=RATES, detail=None
):
    if repeats < 1 or not scenarios or not rates:
        raise ValueError("at least one repeat, scenario and percentage are required")
    seeds = list(range(seed, seed + repeats))
    results = [
        _run_setting(matrix, scenario, rate, seeds, detail)
        for scenario in scenarios
        for rate in rates
    ]
    return {
        "schema": "cirno-missing-v1",
        "baseline_commit": BASELINE,
        "matrix": matrix.summary,
        "config": {
            "seeds": seeds,
            "scenarios": scenarios,
            "rates": rates,
            "folds": FOLDS,
            "min_models": MIN_MODELS,
            "target_interval": INTERVAL,
            "methods": METHODS,
        },
        "results": results,
    }
