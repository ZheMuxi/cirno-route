"""Hybrid routing uses only existing leaderboard measurements."""

import pytest
from test_benchmarks import Search, model, needs, store  # noqa: F401

from cirno_route.benchmark_scoring import TaskScores


@pytest.mark.parametrize("failure", [False, True])
async def test_snapshot_never_queries_or_reuses_search(store, failure):  # noqa: F811
    search = Search()
    service = TaskScores(store, search)
    if failure:
        store.failed("arena-webdev", "READ_FAILED_TIMEOUT")
    # Even a populated supplement cache must not become a snapshot.
    await service.score(needs(), [model("text-only")])
    assert search.calls
    search.calls.clear()
    result = await service.score(
        needs(),
        [model("demo-1.0"), model("text-only"), model("not-listed")],
        snapshot_only=True,
    )
    measured, missing, absent = result["candidates"]
    assert measured["quality_level"] == 5.0
    assert measured["evidence_ids"]
    assert missing["quality_level"] is absent["quality_level"] is None
    assert all(not row["lookups"] for row in result["candidates"])
    unknown = await service.score(
        needs(requirements=["vision"]), [model("demo-1.0")], snapshot_only=True
    )
    assert not unknown["candidates"][0]["hard_ok"]
    assert not search.calls
