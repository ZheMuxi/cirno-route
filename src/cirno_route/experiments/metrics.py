"""Metrics for offline predictions of missing benchmark scores on a 0–10 scale."""

from collections import defaultdict
from collections.abc import Hashable, Iterable
from math import hypot, isfinite, sqrt
from statistics import correlation, fmean, stdev


def _valid_score(value: float) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 10


def summarize(
    rows: Iterable[tuple[Hashable, float, float | None, float | None]],
) -> dict[str, int | float | None]:
    """Summarize predicted targets and intervals, with ranking metrics macro-averaged by group."""
    targets = 0
    errors: list[float] = []
    groups: dict[Hashable, list[tuple[float, float]]] = defaultdict(list)
    all_truths: dict[Hashable, list[float]] = defaultdict(list)
    interval_hits = 0
    interval_widths: list[float] = []
    for group, truth, prediction, radius in rows:
        targets += 1
        if not _valid_score(truth):
            raise ValueError("truth must be a finite score from 0 to 10")
        all_truths[group].append(truth)
        if prediction is None:
            if radius is not None:
                raise ValueError("an interval radius requires a prediction")
            continue
        if not _valid_score(prediction):
            raise ValueError("prediction must be a finite score from 0 to 10")
        error = prediction - truth
        errors.append(error)
        groups[group].append((truth, prediction))
        if radius is not None:
            if (
                not isinstance(radius, (int, float))
                or isinstance(radius, bool)
                or not isfinite(radius)
                or radius < 0
            ):
                raise ValueError("interval radius must be finite and nonnegative")
            interval_hits += abs(error) <= radius
            # Equivalent to clipping both endpoints, without subtracting nearly equal floats.
            interval_widths.append(min(prediction, radius) + min(10 - prediction, radius))

    rank_scores: list[float] = []
    top1_scores: list[float] = []
    all_top1: list[float] = []
    for group_id, actual in all_truths.items():
        if len(actual) < 2 or max(actual) == min(actual):
            continue
        group_rows = groups[group_id]
        if not group_rows:
            all_top1.append(0.0)
            continue
        truths, predictions = zip(*group_rows, strict=True)
        best_prediction = max(predictions)
        winners = [truth for truth, prediction in group_rows if prediction == best_prediction]
        # Also score against the entire hidden set, including missing true winners.
        all_top1.append(winners.count(max(actual)) / len(winners))
        best_truth = max(truths)
        if best_truth == min(truths):
            continue
        if best_prediction != min(predictions):
            rank_scores.append(correlation(truths, predictions, method="ranked"))
        top1_scores.append(winners.count(best_truth) / len(winners))

    predicted = len(errors)
    interval_count = len(interval_widths)
    return {
        "targets": targets,
        "predicted": predicted,
        "coverage": predicted / targets if targets else None,
        "mae": fmean(map(abs, errors)) if predicted else None,
        "rmse": hypot(*errors) / sqrt(predicted) if predicted else None,
        "bias": fmean(errors) if predicted else None,
        "error_sd": stdev(errors) if predicted > 1 else None,
        "spearman": fmean(rank_scores) if rank_scores else None,
        "rank_groups": len(rank_scores),
        "top1": fmean(top1_scores) if top1_scores else None,
        "top1_groups": len(top1_scores),
        "top1_all": fmean(all_top1) if all_top1 else None,
        "top1_all_groups": len(all_top1),
        "interval_count": interval_count,
        "interval_coverage": interval_hits / interval_count if interval_count else None,
        "interval_width": fmean(interval_widths) if interval_count else None,
    }
