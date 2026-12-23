"""Task-conditioned scores, calibrated against named reference runs, never the Pi roster."""

import asyncio
import bisect
import hashlib
import json
import math
from collections import Counter, defaultdict

from .benchmark_matching import MatchIndex, environment_matches, match_name
from .benchmark_panels import select_reference_panel
from .benchmark_search import (
    PROVIDER_DOCS,
    description_state,
    names_model,
    provider_document,
    vendor,
)
from .benchmark_sources import (
    AUTO,
    DIMENSIONS,
    EPOCH_TASKS,
    MANUAL_TASKS,
    POLICY,
    REFERENCE,
    SCORING_VERSION,
    identity,
    spec,
)
from .errors import ClassifierError
from .task_profile import TAXONOMY

HARD = tuple(TAXONOMY["requirements"])


def hard_states(raw):
    """Accept old wire booleans, never treat 'false' or 'unknown' as truthy."""
    states = {}
    for name in HARD:
        value = raw.get(name) if isinstance(raw, dict) else None
        if value is True or value == "supported":
            states[name] = "supported"
        elif value is False or value == "unsupported":
            states[name] = "unsupported"
        else:
            states[name] = "unknown"
    return states


def searched_capability(facts, name, model, provider):
    # Never let a malformed positive, a vendor generalization, or result order
    # override the endpoint's own explicit restriction.
    choices = []
    for fact in facts:
        url, quote = fact["url"], fact.get("quote")
        direct = provider_document(provider, url)
        if (
            (not direct and not vendor(model, url))
            or not isinstance(quote, str)
            or not names_model(model, quote)
        ):
            continue
        state = (
            "unsupported"
            if fact["kind"] == "unsupported"
            else description_state(model, name, quote, quote)
        )
        if state != "unknown":
            choices.append((direct, state == "unsupported", url, state))
    if not choices:
        return "unknown", None
    _, _, url, state = max(choices)
    return state, url


APPLIES = {
    "arena-text": {"text", "chinese", "coding", "math", "reasoning"},
    "arena-webdev": {"frontend"},
    "epoch": {d for d, _ in EPOCH_TASKS.values()},
    **{s: set(m.values()) for s, m in MANUAL_TASKS.items()},
}


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()


def percentile(raw, anchors, direction="higher"):
    """Interpolate empirical midranks. Tied observations share a rank."""
    if direction == "lower":
        raw, anchors = -raw, [-a for a in anchors]
    values = sorted(anchors)
    if len(set(values)) < 2:
        return None
    unique = sorted(set(values))
    ranks = [
        (bisect.bisect_left(values, v) + bisect.bisect_right(values, v) - 1) * 5 / (len(values) - 1)
        for v in unique
    ]
    i = bisect.bisect_left(unique, raw)
    if i < len(unique) and unique[i] == raw:
        return ranks[i]
    if i == 0:
        return 0.0
    if i == len(unique):
        return 10.0
    return ranks[i - 1] + (ranks[i] - ranks[i - 1]) * (raw - unique[i - 1]) / (
        unique[i] - unique[i - 1]
    )


def finite_score(value):
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def supplement_facts(facts, query):
    """Keep independently usable evidence from a lookup or a persisted result."""
    if not isinstance(facts, list):
        raise ValueError("invalid supplement facts")
    protocols = {p["id"]: p for p in query["protocols"]}
    accepted = []
    for fact in facts:
        if not isinstance(fact, dict) or fact.get("dimension") != query["dimension"]:
            continue
        kind = fact.get("kind")
        if kind not in ("inferred", "unsupported", "measurement"):
            continue
        if not isinstance(fact.get("url"), str) or not fact["url"]:
            continue
        description = {"kind": kind, "dimension": query["dimension"], "url": fact["url"]}
        for field in ("quote", "published_at"):
            if field in fact and (isinstance(fact[field], str) or fact[field] is None):
                description[field] = fact[field]
        if kind != "measurement":
            accepted.append(description)
            continue
        protocol, raw = fact.get("protocol"), fact.get("raw")
        if not isinstance(protocol, str) or protocol not in protocols or not finite_score(raw):
            continue
        # A stale or malformed cached measurement must not impersonate a direct
        # match and displace a correctly attributed conditional observation.
        p = protocols[protocol]
        if any(k in fact and fact[k] != p[k] for k in ("environment", "evaluation")):
            continue
        if p["version"] != "from-source" and fact.get("version", p["version"]) != p["version"]:
            continue
        if fact.get("effort", query["effort"]) != query["effort"]:
            continue
        if "model" in fact:
            try:
                name, level, variant = identity(fact["model"])
            except ValueError:
                continue
            if (name, variant) != (query["model"], query["variant"]) or (
                level and level != query["effort"]
            ):
                continue
        measurement = {**description, "protocol": protocol, "raw": raw}
        anchors = fact.get("reference_scores")
        if isinstance(anchors, list) and all(finite_score(value) for value in anchors):
            measurement["reference_scores"] = anchors
        for field in ("model", "effort", "environment", "version", "evaluation"):
            if isinstance(fact.get(field), str):
                measurement[field] = fact[field]
        accepted.append(measurement)
    if facts and not accepted:
        raise ValueError("invalid supplement facts")
    return accepted


def task_metric(evaluation, dim, needs):
    source, _, section = evaluation.partition(":")
    section = section.split("/", 1)[0]
    task = needs["task_profile"]
    specialty = needs.get("specialty", "general")
    if source == "arena-webdev":
        return section == needs.get("webdev_focus", "overall")
    if source == "livebench":
        if section == "agentic":
            return task["kind"] == "plan" or "tools" in task["requirements"]
        if section == "browser_use":
            return "web" in task["requirements"]
        if section == "research":
            return task["kind"] == "research"
        if section == "data_analysis":
            return specialty == "data_analysis"
        if dim == "text":
            focus = (
                "instruction_following"
                if "structured_output" in task["requirements"]
                else "language"
            )
            return section == focus
    if source == "superclue":
        if section == "science_reasoning":
            return specialty == "science"
        if section == "task_planning":
            return task["kind"] == "plan"
        if section == "instruction_following":
            return "structured_output" in task["requirements"]
    if source == "decathlon":
        if dim == "math" and task["kind"] in {"math_calculate", "math_prove"}:
            return section == "math" or (section == "proof" and task["kind"] == "math_prove")
        if dim == "coding":
            if specialty in {"optimization", "algorithm_contest", "game_development", "physics"}:
                return section == ("game_ai" if specialty == "game_development" else specialty)
            return section == ("systems" if task["kind"] == "code_design" else "coding")
        if section in {"spatial", "geometry", "rendering"}:
            return section == specialty
    if source == "arena-text" and dim == "text":
        if task["kind"] in {"write_create", "write_edit"}:
            return section == "creative_writing"
        if "structured_output" in task["requirements"]:
            return section == "instruction_following"
        return section == "overall"
    if source == "epoch" and dim == "math" and task["kind"] in {"math_prove", "math_calculate"}:
        if task["difficulty"] == "routine":
            return section == "math_level_5"
        return section in {"frontiermath_tiers_1_3_v2", "otis_mock_aime_2024_2025"}
    return True


class Tables:
    def __init__(self, state):
        self.state = state
        self.index = MatchIndex()
        self.protocols = defaultdict(list)
        groups = defaultdict(dict)
        ambiguous = defaultdict(set)
        for board in state.values():
            if not board["enabled"]:
                continue
            for r in board.get("rows", []):
                self.index.variants[match_name(r["model"])].add(r["variant"])
                if not r["dimension"]:
                    continue
                key = (
                    r["evaluation"],
                    r["version"],
                    r["environment"],
                    r["variant"],
                    r["unit"],
                    r["details"].get("metric", "rating"),
                    r.get("direction", "higher"),
                )
                model = (r["model"], r["effort"], r["variant"])
                old = groups[key].get(model)
                if (
                    old
                    and r["source"].startswith("arena-")
                    and None not in (old["raw"], r["raw"])
                    and old["raw"] != r["raw"]
                ):
                    ambiguous[key].add(model)
                # Replicates contribute once. Prefer the latest run, never the highest result.
                if old is None or (r["details"].get("started", ""), r["details"].get("run", "")) > (
                    old["details"].get("started", ""),
                    old["details"].get("run", ""),
                ):
                    groups[key][model] = r
        for group, rows in groups.items():
            for model in ambiguous[group]:
                rows.pop(model)
            if not rows:
                continue
            r = next(iter(rows.values()))
            cohort, anchors = select_reference_panel(r, rows, ambiguous=ambiguous[group])
            protocol = self.protocol(
                r["evaluation"],
                r["version"],
                r["environment"],
                r["variant"],
                r["unit"],
                group[-2],
                group[-1],
                cohort,
            )
            self.protocols[r["dimension"]].append((protocol, anchors))
            self.index.add(rows, protocol, anchors, ambiguous[group])

        # A cold or damaged source can still be calibrated if Search returns the exact
        # model and the entire fixed cohort in one comparable first-party results table.
        existing = {p["evaluation"] for entries in self.protocols.values() for p, _ in entries}
        sections = {
            "arena-text": [
                "overall",
                "coding",
                "chinese",
                "math",
                "hard_prompts",
                "creative_writing",
                "instruction_following",
            ],
            "arena-webdev": ["overall", "webdev_react", "webdev_html", "image_to_webdev"],
            "epoch": list(EPOCH_TASKS),
        }
        for source, names in sections.items():
            for name in names:
                evaluation = source + ":" + name
                if evaluation in existing:
                    continue
                dim, key, unit = spec(source, name)
                cohort = {"version": POLICY + "/" + key, "models": REFERENCE[key]}
                env = (
                    "epoch/inspect/" + name
                    if source == "epoch"
                    else "arena/" + source.split("-")[1] + "/raw"
                )
                metric = "mean_score" if source == "epoch" else "rating"
                p = self.protocol(
                    evaluation, "from-source", env, "", unit, metric, "higher", cohort
                )
                self.protocols[dim].append((p, []))

    @staticmethod
    def protocol(evaluation, version, environment, variant, unit, metric, direction, cohort):
        source, section = evaluation.split(":", 1)
        if source == "epoch":
            witness = [section.replace("_", " "), "mean_score", "inspect"]
        elif source in AUTO:
            witness = [source.split("-")[1], section, "rating"]
            if version != "from-source":
                witness.append(version)
        else:
            witness = [section, version, environment, metric, unit]
        return {
            "id": digest(
                [evaluation, version, environment, variant, unit, metric, direction, cohort]
            )[:18],
            "evaluation": evaluation,
            "source": source,
            "version": version,
            "unit": unit,
            "environment": environment,
            "variant": variant,
            "witness": witness,
            "reference_version": cohort["version"],
            "reference_models": cohort["models"],
            "direction": direction,
            "metric": metric,
        }

    def sources(self, dim):
        return [s for s, b in self.state.items() if b["enabled"] and dim in APPLIES[s]]

    def selected(self, dim, needs, variant, environment):
        available = {
            p["id"]: (p, anchors)
            for p, anchors in self.protocols[dim]
            if self.state[p["source"]]["enabled"]
            and task_metric(p["evaluation"], dim, needs)
            and p["variant"] == variant
            and environment_matches(environment, p["environment"])
        }
        published = {
            k: (p, a)
            for k, (p, a) in available.items()
            if p["version"] != "from-source" or self.state[p["source"]]["error"]
        }
        selected = published or available
        specific = {
            p["source"] for p, _ in selected.values() if not p["evaluation"].endswith(":overall")
        }
        parents = {
            p["evaluation"].split("/", 1)[0] for p, _ in selected.values() if "/" in p["evaluation"]
        }
        if any(p["evaluation"] == "decathlon:proof" for p, _ in selected.values()):
            parents.add("decathlon:math")
        return {
            k: (p, a)
            for k, (p, a) in selected.items()
            if (p["source"] not in specific or not p["evaluation"].endswith(":overall"))
            and p["evaluation"] not in parents
        }

    def case(self, model, dim, measured):
        enabled = [s for s, b in self.state.items() if b["enabled"]]
        relevant = self.sources(dim)
        failed = [s for s in relevant if self.state[s]["error"]]
        if not measured and match_name(model) not in self.index.variants:
            uncertain = [s for s in enabled if self.state[s]["error"]]
            if uncertain:
                return "read_failed", sorted(set(uncertain + failed))
            return "not_listed", relevant
        if failed:
            return "read_failed", failed
        return (None, []) if measured else ("missing", relevant)


def snapshot_score(run):
    record, anchors, protocol = run
    return {
        **record,
        "points": percentile(record["raw"], anchors, protocol["direction"]),
        "via": "snapshot",
        "reference_version": protocol["reference_version"],
    }


def component_evidence(tables, key, mode, environment, selected, samples):
    """Prefer exact measurements (including Search) to any conditional observation."""
    by_eval = defaultdict(list)
    for sample in samples.values():
        if environment_matches(environment, sample["environment"]):
            by_eval[sample["evaluation"]].append(sample)
    evidence = [items[0] for items in by_eval.values() if len(items) == 1]
    _, effort, _ = key
    # An unspecified worker request and an unlabelled result do not prove that
    # the provider and benchmark used the same reasoning budget.
    uncertain = mode in ("default", "unknown") and not effort
    if evidence and not uncertain:
        return evidence, None
    conflicts = {name for name, items in by_eval.items() if len(items) > 1}
    if evidence:
        references = [("effort", sample) for sample in evidence]
    elif mode in ("explicit", "default", "unknown", "na"):
        choices, ambiguous = tables.index.alternatives(key, selected, environment, conflicts)
        references = [
            (reason, snapshot_score(run))
            for reason, run in choices
            if mode != "na" or reason == "task"
        ]
        if ambiguous and not references:
            return [], "ambiguous"
    else:
        # Legacy callers without request metadata retain exact matching.
        references = []
    if references:
        return [
            {**sample, "match": reason, "requested_effort": effort, "requested_effort_mode": mode}
            for reason, sample in references
        ], references[0][0]
    return [], "ambiguous" if conflicts else tables.index.reason(key, selected)


def finish_score(row, parts):
    # Never fill a hole in observed coverage with reference data. Normalize
    # references separately, and only when the candidate has no direct score.
    direct = any(evidence and not reason for _, _, _, evidence, reason in parts)
    weighted = 0.0
    reasons = []
    for dim, weight, expected, evidence, reason in parts:
        if reason and direct:
            evidence = []
        if reason:
            reasons.append(reason)
        points = sum(e["points"] for e in evidence) / len(evidence) if evidence else None
        coverage = len(evidence) / len(expected) if expected else 0
        row["components"].append(
            {
                "dimension": dim,
                "weight": weight,
                "score": points,
                "evidence": evidence,
                "missing_evaluations": sorted(
                    expected - {e["evaluation"] for e in evidence if not e.get("match")}
                ),
                "coverage": coverage,
            }
        )
        if points is not None:
            row["coverage"] += weight * coverage
            weighted += points * weight * coverage
            row["evidence_ids"].extend(e["evaluation"] for e in evidence)
    if row["coverage"]:
        row["quality_level"] = round(weighted / row["coverage"], 1)
        if direct:
            row["basis"] = "measured" if row["coverage"] >= 0.9999 else "partial"
        else:
            row["basis"] = "reference"
            row["match_reason"] = "task" if "task" in reasons else "effort"
    else:
        row["match_reason"] = (
            "read_failed"
            if any(q["case"] == "read_failed" for q in row["lookups"])
            else next(iter(reasons), "unavailable")
        )
        if {p[0] for p in parts} <= {f["dimension"] for f in row["inferred"]}:
            row["basis"] = "inferred"
            row["evidence_ids"] = sorted({f["url"] for f in row["inferred"]})
    return row


class TaskScores:
    def __init__(self, store, search, *, concurrency=2, ttl=604800, unknown_ttl=3600, retry=300):
        self.store, self.search = store, search
        self.slots = asyncio.Semaphore(concurrency)
        self.ttl, self.unknown_ttl, self.retry = ttl, unknown_ttl, retry

    async def supplement(self, query, *, endpoint=""):
        key = digest(
            [
                POLICY,
                "evidence-v2",
                endpoint,
                query.get("provider"),
                query["model"],
                query["effort"],
                query["variant"],
                query["dimension"],
                query["sources"],
                query["protocols"],
            ]
        )
        async with self.store.lock("lookup:" + key):
            try:
                cached = self.store.cached(key)
            except (OSError, ValueError, TypeError, RecursionError):
                cached = None
            if isinstance(cached, dict) and "error" in cached:
                error = cached["error"]
                if error is None or isinstance(error, str):
                    try:
                        facts = supplement_facts(cached.get("facts"), query)
                    except ValueError:
                        pass
                    else:
                        return {"facts": facts, "error": error}, True
            try:
                async with self.slots:
                    facts = supplement_facts(await self.search(query), query)
                value = {"facts": facts, "error": None}
                ttl = self.ttl if facts else self.unknown_ttl
            except Exception as exc:
                # The search adapter is an external boundary. Never swallow cancellation
                # (CancelledError inherits BaseException) or expose a provider error body.
                code = exc.code if isinstance(exc, ClassifierError) else "SEARCH_UNAVAILABLE"
                if code.startswith("PRIVACY_") or code == "CANCELLED":
                    raise
                value = {"facts": [], "error": code}
                ttl = self.retry
            try:
                self.store.cache(key, value, ttl)
            except (OSError, ValueError, TypeError, RecursionError):
                pass
            return value, False

    async def score(self, needs, models, *, snapshot_only=False):
        state = await asyncio.to_thread(self.store.state, True)
        tables = Tables(state)
        primary, secondary = needs["primary"], needs["secondary"]
        if primary not in DIMENSIONS or secondary not in (*DIMENSIONS, "none"):
            raise ValueError("invalid task dimensions")
        weights = {primary: 1} if secondary in (primary, "none") else {primary: 0.7, secondary: 0.3}

        async def one(m):
            row = {k: m[k] for k in ("candidate_id", "provider", "model")}
            row.update(
                quality_level=None,
                coverage=0,
                basis="unknown",
                evidence_ids=[],
                components=[],
                lookups=[],
                inferred=[],
                hard_ok=False,
                missing_requirements=[],
            )
            if needs["input_status"] != "ready":
                return row
            try:
                api_identity = identity(m["model"])
                model, effort, variant = (
                    identity(m["canonical"]) if m.get("canonical") else api_identity
                )
            except ValueError:
                return row
            effort = m.get("effort", "") or effort
            if not isinstance(effort, str):
                return row
            if effort == "off":
                effort = "none"
            key = (match_name(model), effort, variant)
            states = hard_states(m.get("hard"))
            row["hard_states"] = states
            row["hard_sources"] = {}

            async def lookup(dim, case, sources, protocols):
                if snapshot_only:
                    return []
                query = {
                    "model": model,
                    "effort": effort,
                    "variant": variant,
                    "dimension": dim,
                    "case": case,
                    "sources": sorted(sources),
                    "protocols": protocols,
                }
                endpoint = ""
                if dim in HARD:
                    # Never forward a registry URL or local account label to Search.
                    provider = m["provider"]
                    # A leaderboard alias proves neither API capabilities nor
                    # the availability of a feature on the calling endpoint.
                    query["model"], _, query["variant"] = api_identity
                    query["provider"] = provider if provider in PROVIDER_DOCS else ""
                    endpoint = digest([provider, m["model"], m.get("endpoint")])
                value, cached = await self.supplement(query, endpoint=endpoint)
                row["lookups"].append(
                    {
                        "dimension": dim,
                        "case": case,
                        "sources": sources,
                        "cache_hit": cached,
                        "error": value["error"],
                    }
                )
                return value["facts"]

            requirements = needs["task_profile"]["requirements"]
            if (
                m.get("web_via_tools") is True
                and "web" in requirements
                and "tools" not in requirements
            ):
                requirements = [*requirements, "tools"]
            denied = [req for req in requirements if states.get(req) == "unsupported"]
            if denied:
                row["missing_requirements"] = denied
                row["match_reason"] = "hard"
                return row
            for req in requirements:
                if states.get(req) == "supported":
                    continue
                if req not in HARD or (req == "long_context" and needs.get("context_tokens")):
                    # Generic "long context" prose cannot prove a numeric limit.
                    row["missing_requirements"].append(req)
                    continue
                case, sources = tables.case(api_identity[0], req, False)
                facts = await lookup(req, case, sources, [])
                states[req], url = searched_capability(facts, req, api_identity[0], m["provider"])
                if url:
                    row["hard_sources"][req] = url
                if states[req] != "supported":
                    row["missing_requirements"].append(req)
            if row["missing_requirements"]:
                row["match_reason"] = "hard"
                return row
            row["hard_ok"] = True
            parts = []
            plan = {
                dim: tables.selected(dim, needs, variant, m.get("environment")) for dim in weights
            }
            specific_sources = {
                p["source"]
                for protocols in plan.values()
                for p, _ in protocols.values()
                if not p["evaluation"].endswith(":overall")
            }
            for dim, weight in weights.items():
                selected = {
                    k: (p, a)
                    for k, (p, a) in plan[dim].items()
                    if p["source"] not in specific_sources
                    or not p["evaluation"].endswith(":overall")
                }
                expected = {p["evaluation"] for p, _ in selected.values()}
                samples = {
                    pid: snapshot_score(run) for pid, run in tables.index.exact(key, selected)
                }
                counts = Counter(s["evaluation"] for s in samples.values())
                missing = {e for e in expected if counts[e] != 1}
                case, sources = tables.case(model, dim, bool(expected) and not missing)
                if case:
                    failed = {s for s in sources if tables.state[s]["error"]}
                    protocols = {
                        k: (p, a)
                        for k, (p, a) in selected.items()
                        if p["evaluation"] in missing or p["source"] in failed
                    }
                    if protocols:
                        sources = sorted(failed | {p["source"] for p, _ in protocols.values()})
                    facts = await lookup(dim, case, sources, [p for p, _ in protocols.values()])
                    for f in facts:
                        if f["kind"] == "inferred":
                            row["inferred"].append(f)
                        elif f["kind"] == "measurement" and f["protocol"] in protocols:
                            p, anchors = protocols[f["protocol"]]
                            if len(set(anchors)) < 2:
                                anchors = f.get("reference_scores", [])
                                if (
                                    len(anchors) != len(p["reference_models"])
                                    or len(set(anchors)) < 2
                                ):
                                    continue
                            points = percentile(f["raw"], anchors, p["direction"])
                            if not finite_score(points):
                                continue
                            samples.setdefault(
                                p["id"],
                                {
                                    **p,
                                    **f,
                                    "points": points,
                                    "via": "search",
                                },
                            )
                evidence, reason = component_evidence(
                    tables, key, m.get("effort_mode"), m.get("environment"), selected, samples
                )
                parts.append((dim, weight, expected, evidence, reason))
            return finish_score(row, parts)

        async def isolated(m):
            try:
                return await one(m)
            except (ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError):
                return {
                    **{key: m[key] for key in ("candidate_id", "provider", "model")},
                    "quality_level": None,
                    "coverage": 0,
                    "basis": "unknown",
                    "evidence_ids": [],
                    "components": [],
                    "lookups": [],
                    "inferred": [],
                    "hard_ok": False,
                    "missing_requirements": [],
                    "error": "INVALID_MODEL_DATA",
                }

        candidates = await asyncio.gather(
            *(
                isolated(m)
                for m in models
                if isinstance(m, dict)
                and all(isinstance(m.get(k), str) for k in ("candidate_id", "provider", "model"))
            )
        )
        return {
            "score_scale": 10,
            "pipeline_version": SCORING_VERSION,
            "source": "gemma",
            "status": "ok" if any(m["evidence_ids"] for m in candidates) else "abstain",
            "input_status": needs["input_status"],
            "task_profile": needs["task_profile"],
            "weights": weights,
            "boards": [{k: v for k, v in b.items() if k != "rows"} for b in state.values()],
            "candidates": candidates,
            "reason_codes": [],
        }
