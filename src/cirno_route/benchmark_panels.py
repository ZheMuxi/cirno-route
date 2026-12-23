"""Fixed reference panels for leaderboard snapshot calibration."""

import math

from .benchmark_sources import POLICY, REFERENCE, identity

_IMAGE_SHARED_MODELS = ("Claude Opus 4.6 (High)", "GPT-6 Luna (Max)", "Grok 4.5")
_IMAGE_PRIMARY_MODELS = ("GLM-5.1", *_IMAGE_SHARED_MODELS)
# Arena webdev revision 4e9c2f140324df03c630a1fe91aaeacfb241f1ca,
# image_to_webdev published 2026-11-19. The shared models span ~1544–1567.
# Gemini 2.5 Pro (~1285), GPT-6 Sol Max (~1659), and Opus 5.5 Max (~1758)
# extend the covered range with measured default-variant runs.
_IMAGE_PANEL_MODELS = (
    "Gemini 2.5 Pro",
    *_IMAGE_SHARED_MODELS,
    "GPT-6 Sol (Max)",
    "Claude Opus 5.5 (Max)",
)


def _scores(models, rows):
    scores = [rows.get(identity(model), {}).get("raw") for model in models]
    return scores if None not in scores else []


def _arena_image_row(row):
    return (
        row["source"] == "arena-webdev"
        and row["evaluation"] == "arena-webdev:image_to_webdev"
        and row["environment"] == "arena/webdev/raw"
        and row["variant"] == ""
        and row["unit"] == "rating"
        and row["details"].get("metric", "rating") == "rating"
        and row.get("direction", "higher") == "higher"
        and row["group"] == "arena"
    )


def select_reference_panel(row, rows, *, ambiguous=()):
    """Return the cohort and scores for one protocol's deduplicated snapshot rows."""
    cohort = row.get(
        "references",
        {"version": POLICY + "/" + row["group"], "models": REFERENCE[row["group"]]},
    )
    anchors = _scores(cohort["models"], rows)
    if (
        anchors
        or not _arena_image_row(row)
        or tuple(cohort["models"]) != _IMAGE_PRIMARY_MODELS
        or any("references" in run for run in rows.values())
    ):
        return cohort, anchors

    glm = identity(_IMAGE_PRIMARY_MODELS[0])
    if glm in ambiguous or rows.get(glm, {}).get("raw") is not None:
        return cohort, anchors

    keys = tuple(map(identity, _IMAGE_PANEL_MODELS))
    if any(
        key in ambiguous
        or key not in rows
        or not _arena_image_row(rows[key])
        or rows[key]["version"] != row["version"]
        for key in keys
    ):
        return cohort, anchors

    backup = _scores(_IMAGE_PANEL_MODELS, rows)
    if len(set(backup)) < 2 or not all(math.isfinite(score) for score in backup):
        return cohort, anchors
    return {"version": POLICY + "/image-panel-v1", "models": list(_IMAGE_PANEL_MODELS)}, backup
