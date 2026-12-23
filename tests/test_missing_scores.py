import json
from dataclasses import replace

import pytest

from cirno_route.benchmark_matching import MatchIndex
from cirno_route.benchmark_sources import REFERENCE, record
from cirno_route.experiments import __main__ as cli
from cirno_route.experiments.matrix import (
    BASELINE,
    SNAPSHOTS,
    Cell,
    Matrix,
    build_matrix,
    load_matrix,
)
from cirno_route.experiments.missing import RATES, SCENARIOS, experiment, mask, trial
from cirno_route.experiments.predict import Visible, fit_folds, model_fold, predict


def _protocol(section):
    return {
        "evaluation": "arena-webdev:" + section,
        "version": "day",
        "environment": "raw",
        "unit": "rating",
        "metric": "rating",
        "direction": "higher",
        "variant": "",
    }


@pytest.fixture
def matrix():
    protocols = {name: _protocol(name) for name in ("webdev_html", "overall", "image_to_webdev")}
    scores = {
        Cell(f"m{i}", "", level, pid): float(i % 6 + j + k)
        for i in range(100)
        for j, level in enumerate(("", "none", "high", "max"))
        for k, pid in enumerate(("webdev_html", "overall"))
    }
    return Matrix(
        scores,
        protocols,
        {k: {} for k in scores},
        {
            "models": 100,
            "protocols": 2,
            "cells": len(scores),
            "zeros": 0,
            "tens": 0,
        },
    )


def test_matrix_uses_only_calibrated_unambiguous_non_reference_cells():
    def item(name, score):
        return record("arena-text", "math", name, score, "v1", "https://arena.ai")

    rows = [item(name, idx * 10) for idx, name in enumerate(REFERENCE["arena"])]
    rows.extend(
        [
            item("Zero", 0),
            item("Alpha", 15),
            item("Alpha", 15),
            item("Missing", None),
            item("Conflict", 7),
            item("Conflict", 11),
            item("Alpha (fp8)", 14),
            item("Claude Opus 4.6 (Low)", 15),
        ]
    )
    m = build_matrix({"arena-text": {"enabled": True, "rows": rows}})
    assert {c.model: v for c, v in m.scores.items()} == {"zero": 0, "alpha": 5}
    assert m.summary["reserved_cells"] == 5
    assert m.summary["zeros"] == 1


def test_checksum_and_tag_are_checked_before_reading_any_live_data(tmp_path):
    manifest = tmp_path / "manifest.json"
    manifest.write_text('{"tag":"v0.7.0"}')
    with pytest.raises(ValueError, match="manifest"):
        load_matrix(tmp_path)
    meta = {
        "tag": "v0.8.0",
        "commit": BASELINE,
        "snapshots": [
            {"source": name, "sha256": sha, "file": name + ".json"}
            for name, sha in SNAPSHOTS.items()
        ],
    }
    manifest.write_text(json.dumps(meta))
    (tmp_path / "arena-text.json").write_text("[]")
    with pytest.raises(ValueError, match="checksum"):
        load_matrix(tmp_path)
    meta["snapshots"][0]["file"] = "../live.json"
    manifest.write_text(json.dumps(meta))
    with pytest.raises(ValueError, match="identity"):
        load_matrix(tmp_path)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_masks_are_nested_order_independent_and_do_not_split_groups(matrix, scenario):
    reverse = replace(matrix, scores=dict(reversed(matrix.scores.items())))
    previous = set()
    for rate in RATES:
        hidden, stats = mask(matrix, scenario, rate, 59)
        assert (hidden, stats) == mask(reverse, scenario, rate, 59)
        assert previous <= set(hidden)
        previous = set(hidden)
        assert stats["hidden_cells"] == len(hidden)
        if scenario == "random":
            assert len(hidden) == len(matrix.scores) * rate // 100
        else:
            field = {"effort": "effort", "model": "model", "task": "protocol"}[scenario]
            groups = {getattr(k, field) for k in hidden}
            assert groups.isdisjoint(getattr(k, field) for k in matrix.scores.keys() - set(hidden))
            if scenario == "effort":
                assert "" not in groups
                assert stats["units"] == 3  # explicit none is a named budget


def test_hidden_truth_cannot_affect_references_fit_predictions_or_intervals(matrix):
    hidden, _ = mask(matrix, "random", 30, 42)
    changed = replace(matrix, scores={**matrix.scores, **{k: 10.0 for k in hidden}})
    a, b = [], []
    _, fits = trial(matrix, hidden, 42, a.append)
    _, other = trial(changed, hidden, 42, b.append)
    assert fits == other
    assert any(x["radii"]["weighted"] is not None for x in a)
    hidden_set = set(hidden)
    for row, modified in zip(a, b, strict=True):
        assert not hidden_set.intersection(row["evidence"].values())
        row.pop("truth")
        modified.pop("truth")
        assert row == modified
    visible = Visible(matrix.scores, matrix.protocols)
    with pytest.raises(ValueError, match="must be hidden"):
        predict(visible, hidden[0], fit_folds(visible, 42)[0])


def test_calibration_never_uses_a_models_own_scores(matrix):
    fold = model_fold("m2", 42)
    a = fit_folds(Visible(matrix.scores, matrix.protocols), 42)
    different = {k: 9 if model_fold(k.model, 42) == fold else v for k, v in matrix.scores.items()}
    b = fit_folds(Visible(different, matrix.protocols), 42)
    assert a[fold] == b[fold]
    assert a != b
    assert a[fold].training["task"]["models"] >= 10


def test_fitted_weights_prefer_precise_source_and_sparse_calibration_abstains(matrix):
    scores = {cell: float(cell.protocol == "overall") for cell in matrix.scores if cell.effort}
    fits = fit_folds(Visible(scores, matrix.protocols), 42)
    assert all(fit.effort_weight == 1 for fit in fits)
    assert all(fit.weight_fitted for fit in fits)
    sparse = {cell: value for cell, value in scores.items() if cell.model == "m1"}
    for fit in fit_folds(Visible(sparse, matrix.protocols), 42):
        assert fit.effort_weight == 0.5
        assert not fit.weight_fitted
        assert all(item["radius"] is None for item in fit.radii.values())


@pytest.mark.parametrize("effort", ["", "none", "low", "medium", "high", "thinking"])
@pytest.mark.parametrize("levels", [(), ("minimal", "high"), ("thinking", ""), ("max",)])
def test_single_component_reference_agrees_with_production(matrix, effort, levels):
    target = Cell("candidate", "", effort, "webdev_html")
    parent = target._replace(protocol="overall")
    available = {target._replace(effort=e): 0.0 for e in levels if e != effort}
    available[parent] = 8.5
    index = MatchIndex()
    for key in available:
        index.runs[key.model, key.variant][key.protocol][key.effort] = (
            key,
            (),
            matrix.protocols[key.protocol],
        )
    choices, ambiguous = index.alternatives(
        (target.model, target.effort, target.variant),
        {target.protocol: (matrix.protocols[target.protocol], [])},
        "raw",
        set(),
    )
    assert not ambiguous
    expected = choices[0][1][0]
    visible = Visible(available, matrix.protocols)
    evidence, estimates, _ = predict(visible, target, fit_folds(visible, 42)[0])
    assert (evidence.effort or evidence.task) == expected
    assert estimates["v0.8.0"] == available[expected]


def test_parent_never_crosses_protocol_variant_level_or_model(matrix):
    target = Cell("m", "", "high", "webdev_html")
    parent = target._replace(protocol="overall")
    scores = {parent: 0, parent._replace(variant="fp8"): 6, parent._replace(model="m2"): 8}
    visible = Visible(scores, matrix.protocols)
    assert visible.references(target).task == parent
    assert not any(visible.references(target._replace(effort="low")))
    assert not any(visible.references(target._replace(protocol="image_to_webdev")))
    for field in ("version", "unit", "environment", "metric", "direction"):
        alt = {**matrix.protocols, "overall": {**matrix.protocols["overall"], field: "changed"}}
        assert not any(Visible(scores, alt).references(target))


def test_cold_start_and_whole_task_do_not_leak_labels(matrix):
    report = experiment(matrix, scenarios=("model", "task"), rates=(50,), repeats=1)
    models, tasks = report["results"]
    assert models["metrics"]["v0.8.0"]["predicted"] == 0
    assert models["metrics"]["weighted"]["mae"] is None
    assert models["metrics"]["peer_mean"]["coverage"] == 1
    assert tasks["metrics"]["peer_mean"]["predicted"] == 0
    assert tasks["metrics"]["effort"]["predicted"] == 0
    assert report == experiment(matrix, scenarios=("model", "task"), rates=(50,), repeats=1)
    json.dumps(report, allow_nan=False)


def test_cli_exports_auditable_rows_without_overwriting(matrix, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(cli, "load_matrix", lambda _: matrix)
    dest = tmp_path / "new"
    args = ["--scenarios", "random", "--rates", "10", "--repeats", "1"]
    cli.main(args)
    assert not list(tmp_path.iterdir())
    args.extend(["--output", str(dest), "--details"])
    cli.main(args)
    assert "缺失成绩预测" in capsys.readouterr().out
    summary = json.loads((dest / "report.json").read_text())
    exported = json.loads((dest / "matrix.json").read_text())
    rows = [json.loads(line) for line in (dest / "predictions.jsonl").read_text().splitlines()]
    metrics = summary["results"][0]["metrics"]["weighted"]
    assert len(rows) == metrics["targets"] == 80
    assert len(exported["cells"]) == 800
    assert sum(r["predictions"]["weighted"] is not None for r in rows) == metrics["predicted"]
    with pytest.raises(SystemExit):
        cli.main(args)
    assert "already exists" in capsys.readouterr().err
