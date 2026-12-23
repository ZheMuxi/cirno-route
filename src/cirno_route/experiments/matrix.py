"""Read only the frozen public v0.8.0 snapshot and build a sparse, calibrated matrix."""

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import NamedTuple

from ..benchmark_matching import LEVELS, PARENTS, match_name
from ..benchmark_scoring import Tables, digest, snapshot_score
from ..benchmark_sources import identity

BASELINE = "8d2855a21fedc1a22477692b78532eca0fb454c9"
ARENA_REVISION = "4e9c2f140324df03c630a1fe91aaeacfb241f1ca"
MATRIX_SHA256 = "99960db7e6e3659d42fd2fa6620c0fccfd1fa1a1091d76bcdb2cd42c4a1f96a5"
# Pin the inputs independently of the local manifest. Never fall back to the live database.
SNAPSHOTS = {
    "arena-text": "3d4b66bc303df861b0e5bfe8cd721b3d9415a4dfb6014594e9485f47c3a95624",
    "arena-webdev": "8b835afc62ed9aea077a5f0175ada06cf40b535823fd9d854502751c2e93daf7",
    "epoch": "b9d5e994896a66f40deddf731fac7f2d27142be8e5cf1146cbe765fb6fccbea2",
}


class Cell(NamedTuple):
    model: str
    variant: str
    effort: str
    protocol: str


@dataclass
class Matrix:
    scores: dict[Cell, float]
    protocols: dict[str, dict]
    records: dict[Cell, dict]
    summary: dict


def build_matrix(state):
    # Tables applies production identity, duplicate, conflict and reference-panel rules.
    tables = Tables(state)
    protocols = {
        p["id"]: p
        for entries in tables.protocols.values()
        for p, anchors in entries
        if len(set(anchors)) >= 2
    }
    # Hold out entire reference models across tasks and budgets, including backup panels.
    reserved = {
        match_name(identity(label)[0])
        for p in protocols.values()
        for label in p["reference_models"]
    }
    scores, records = {}, {}
    reserved_cells = 0
    for (model, variant), by_protocol in sorted(tables.index.runs.items()):
        for pid, runs in sorted(by_protocol.items()):
            for effort, run in sorted(runs.items()):
                if model in reserved:
                    reserved_cells += 1
                    continue
                key = Cell(model, variant, effort, pid)
                row = snapshot_score(run)
                scores[key] = row["points"]
                records[key] = {
                    k: row.get(k) for k in ("original_model", "dimension", "raw", "url", "details")
                }
    if not scores:
        raise ValueError("no usable non-reference scores")
    summary = {
        "input_rows": sum(len(b["rows"]) for b in state.values()),
        "reference_models": sorted(reserved),
        "reserved_cells": reserved_cells,
        "models": len({c.model for c in scores}),
        "configurations": len({c[:3] for c in scores}),
        "protocols": len({c.protocol for c in scores}),
        "cells": len(scores),
        "undisclosed_effort": sum(not c.effort for c in scores),
        "zeros": sum(value == 0 for value in scores.values()),
        "tens": sum(value == 10 for value in scores.values()),
    }
    return Matrix(scores, protocols, records, summary)


def load_matrix(directory: Path) -> Matrix:
    manifest = json.loads((directory / "manifest.json").read_bytes())
    if (
        not isinstance(manifest, dict)
        or manifest.get("commit") != BASELINE
        or manifest.get("tag") != "v0.8.0"
    ):
        raise ValueError("expected the v0.8.0 baseline manifest")
    snapshots = manifest.get("snapshots")
    if not isinstance(snapshots, list) or len(snapshots) != len(SNAPSHOTS):
        raise ValueError("expected three public snapshot files")
    state = {}
    for item in snapshots:
        source = item.get("source") if isinstance(item, dict) else None
        if not isinstance(source, str) or source not in SNAPSHOTS or source in state:
            raise ValueError("unexpected or duplicate snapshot")
        filename = source + ".json"
        if item.get("file") != filename or item.get("sha256") != SNAPSHOTS[source]:
            raise ValueError(f"unexpected snapshot identity for {source}")
        data = (directory / filename).read_bytes()
        if hashlib.sha256(data).hexdigest() != SNAPSHOTS[source]:
            raise ValueError(f"snapshot checksum mismatch for {source}")
        rows = json.loads(data)
        # Arena's manifest pins a dataset revision. Individual panels carry different dates.
        version = ARENA_REVISION if source.startswith("arena-") else rows[0]["version"]
        if (
            len(rows) != item.get("rows")
            or item.get("version") != version
            or any(row["source"] != source for row in rows)
        ):
            raise ValueError(f"snapshot metadata mismatch for {source}")
        state[source] = {"enabled": True, "error": None, "rows": rows}
    matrix = build_matrix(state)
    fingerprint = digest([matrix.protocols, sorted(matrix.scores.items()), LEVELS, PARENTS])
    if fingerprint != MATRIX_SHA256:
        raise ValueError("score matrix or matching rules differ from v0.8.0")
    matrix.summary["matrix_sha256"] = fingerprint
    matrix.summary["snapshots"] = snapshots
    return matrix
