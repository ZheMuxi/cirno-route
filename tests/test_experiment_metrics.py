import json
from math import sqrt

import pytest

from cirno_route.experiments.metrics import summarize


def test_summarize_macro_averages_groups_and_uses_only_predictions():
    rows = [
        ("a", 8, 10, 2),
        ("a", 8, 7, 1),
        ("a", 2, 10, None),
        ("a", 9, None, None),
        ("b", 1, 0, 0.5),
        ("b", 5, 4, 20),
        ("c", 2, 3, None),
        ("c", 6, 3, None),
        ("d", 5, 4, None),
        ("d", 5, 6, None),
        ("e", 0, 0, None),
    ]

    expected = {
        "targets": 11,
        "predicted": 10,
        "coverage": 10 / 11,
        "mae": 1.9,
        "rmse": sqrt(8.3),
        "bias": 0.5,
        "error_sd": sqrt(80.5 / 9),
        "spearman": 0.25,
        "rank_groups": 2,
        "top1": 2 / 3,
        "top1_groups": 3,
        "top1_all": 0.5,
        "top1_all_groups": 3,
        "interval_count": 4,
        "interval_coverage": 3 / 4,
        "interval_width": 3.625,
    }
    assert summarize(iter(rows)) == pytest.approx(expected)
    assert summarize(reversed(rows)) == pytest.approx(expected)
    assert json.loads(json.dumps(summarize(rows), allow_nan=False)) == pytest.approx(expected)


@pytest.mark.parametrize("rows", [[], [("group", 5, None, None)]])
def test_no_predictions(rows):
    assert summarize(rows) == {
        "targets": len(rows),
        "predicted": 0,
        "coverage": 0.0 if rows else None,
        "mae": None,
        "rmse": None,
        "bias": None,
        "error_sd": None,
        "spearman": None,
        "rank_groups": 0,
        "top1": None,
        "top1_groups": 0,
        "top1_all": None,
        "top1_all_groups": 0,
        "interval_count": 0,
        "interval_coverage": None,
        "interval_width": None,
    }


def test_single_prediction_and_zero_radius():
    summary = summarize([((1, "protocol", "low"), 0, 0, 0)])
    assert summary["coverage"] == 1.0
    assert summary["mae"] == summary["rmse"] == summary["bias"] == 0.0
    assert summary["error_sd"] is None
    assert summary["spearman"] is None
    assert summary["top1"] is None
    assert summary["interval_count"] == 1
    assert summary["interval_coverage"] == 1.0
    assert summary["interval_width"] == 0.0


def test_full_top1_counts_abstentions_and_missing_winners():
    summary = summarize(
        [
            ("g", 2, 4, None),
            ("g", 5, 7, None),
            ("g", 8, None, None),
            ("h", 3, None, None),
            ("h", 9, None, None),
            ("i", 2, None, None),
            ("i", 6, 5, None),
        ]
    )
    assert summary["top1"] == 1
    assert summary["top1_all"] == pytest.approx(1 / 3)
    assert summary["top1_all_groups"] == 3


def test_top1_allows_constant_predictions_and_tied_truths():
    summary = summarize([("g", 3, 4, None), ("g", 5, 4, None), ("g", 5, 4, None)])
    assert summary["spearman"] is None
    assert summary["rank_groups"] == 0
    assert summary["top1"] == pytest.approx(2 / 3)
    assert summary["top1_groups"] == 1


def test_tiny_errors_and_interval_widths_retain_precision():
    summary = summarize([("g", 0.0, 1e-200, None), ("h", 5.0, 5.0, 1e-20)])
    assert summary["rmse"] == pytest.approx(1e-200 / sqrt(2), abs=0)
    assert summary["interval_width"] == pytest.approx(2e-20, abs=0)


@pytest.mark.parametrize(
    ("truth", "prediction", "radius"),
    [
        (float("nan"), None, None),
        (float("inf"), 0, None),
        (-1, 0, None),
        (11, 0, None),
        (True, 0, None),
        (0, float("nan"), None),
        (0, -1, None),
        (0, 11, None),
        (0, "1", None),
        (0, None, 1),
        (0, 1, -1),
        (0, 1, float("inf")),
        (0, 1, float("nan")),
        (0, 1, True),
    ],
)
def test_invalid_scores_or_radii_raise(truth, prediction, radius):
    with pytest.raises(ValueError):
        summarize([("group", truth, prediction, radius)])


def test_unhashable_group_raises_even_without_prediction():
    with pytest.raises(TypeError):
        summarize([([], 5.0, None, None)])
