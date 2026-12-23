"""Conditional snapshot evidence. Keep task identity, model version and protocol separate."""

import re
from collections import defaultdict

# Ordinal proximity is only a tie-break between observations, never a score correction.
LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
# Explicit whitelist of broader tasks. Never substitute a text-only result for a
# vision benchmark or take a general-purpose score as proof of a hard capability.
PARENTS = {
    "arena-webdev:webdev_react": "arena-webdev:overall",
    "arena-webdev:webdev_html": "arena-webdev:overall",
    "arena-text:creative_writing": "arena-text:overall",
    "arena-text:instruction_following": "arena-text:overall",
    "livebench:instruction_following": "livebench:language",
    "decathlon:proof": "decathlon:math",
    "decathlon:systems": "decathlon:coding",
    "decathlon:optimization": "decathlon:coding",
    "decathlon:algorithm_contest": "decathlon:coding",
    "decathlon:game_ai": "decathlon:coding",
}


def match_name(model):
    # Arena uses "Claude Haiku 5.5" where Epoch uses "claude-haiku-5-5".
    # Only canonicalize this exact presentation. Keep dates, editions and all
    # API/search identifiers intact, including names such as qwen3.8-flash-next.
    return re.sub(r"^(claude-(?:opus|sonnet|haiku)-[0-9])-([0-9])$", r"\1.\2", model)


def environment_matches(requested, observed):
    # Ignore presentation only. Keep distinct harnesses, tool settings and versions apart.
    if requested is not None and not isinstance(requested, str):
        raise ValueError("invalid evaluation environment")
    return not requested or " ".join(requested.casefold().split()) == " ".join(
        observed.casefold().split()
    )


def closest_run(runs, requested):
    """Choose by disclosed effort only, never by best score or file order."""
    if requested in runs:
        return runs[requested]
    ordered = [level for level in LEVELS if level in runs]
    if requested in LEVELS and ordered:
        i = LEVELS.index(requested)
        chosen = min(ordered, key=lambda level: abs(LEVELS.index(level) - i))
        return runs[chosen]  # Equal distances prefer the lower level.
    if not requested and ordered:
        return runs[ordered[(len(ordered) - 1) // 2]]
    # On/off style labels do not specify a budget. Never treat them as numeric levels.
    for label in ("", "non-thinking", "thinking"):
        if label in runs:
            return runs[label]
    return None


class MatchIndex:
    """One index per snapshot read. All entries belong to a single calibrated protocol."""

    def __init__(self):
        self.runs = defaultdict(lambda: defaultdict(dict))
        self.conflicts = defaultdict(set)
        self.unscaled = defaultdict(set)
        self.variants = defaultdict(set)

    def add(self, rows, protocol, anchors, ambiguous):
        pid = protocol["id"]
        for name, level, variant in ambiguous:
            self.conflicts[match_name(name), level, variant].add(pid)
        calibrated = len(set(anchors)) >= 2
        for (raw_name, level, variant), item in rows.items():
            name = match_name(raw_name)
            if item["raw"] is None:
                continue
            if calibrated:
                runs = self.runs[name, variant][pid]
                key = name, level, variant
                if level in runs and runs[level][0]["raw"] != item["raw"]:
                    self.conflicts[key].add(pid)
                if pid in self.conflicts.get(key, ()):
                    runs.pop(level, None)
                    continue
                runs[level] = (item, anchors, protocol)
            else:
                self.unscaled[name, variant].add(pid)

    def exact(self, key, selected):
        name, effort, variant = key
        for pid, runs in self.runs.get((name, variant), {}).items():
            if pid in selected and effort in runs:
                yield pid, runs[effort]

    def alternatives(self, key, eligible, environment, blocked):
        """One run per evaluation. Never resolve a protocol conflict by picking a score."""
        model, effort, variant = key
        result = defaultdict(list)
        parents = defaultdict(list)
        for target, _ in eligible.values():
            if parent := PARENTS.get(target["evaluation"]):
                parents[parent].append(target)
        for pid, runs in self.runs.get((model, variant), {}).items():
            if not runs:
                continue
            protocol = next(iter(runs.values()))[2]
            evaluation = protocol["evaluation"]
            if evaluation in blocked or pid in self.conflicts.get(key, ()):
                continue
            if pid in eligible:
                run = closest_run(runs, effort)
                reason = "effort"
            elif evaluation in parents and environment_matches(
                environment, protocol["environment"]
            ):
                # One relaxation at a time. A parent must match the requested effort.
                if len(parents[evaluation]) != 1:
                    continue
                target = parents[evaluation][0]
                if target["evaluation"] in blocked:
                    continue
                if target["version"] not in ("from-source", protocol["version"]) or any(
                    target[k] != protocol[k] for k in ("environment", "metric", "unit", "direction")
                ):
                    continue
                run = runs.get(effort)
                reason = "task"
            else:
                continue
            if run:
                result[evaluation].append((reason, run))
        unique = [choices[0] for choices in result.values() if len(choices) == 1]
        same_task = [entry for entry in unique if entry[0] == "effort"]
        return same_task or unique, any(len(choices) > 1 for choices in result.values())

    def reason(self, key, selected):
        if self.conflicts.get(key, set()).intersection(selected):
            return "ambiguous"
        name, _, variant = key
        if variant not in self.variants.get(name, ()):
            return "variant" if name in self.variants else "not_listed"
        if self.unscaled.get((name, variant), set()).intersection(selected):
            return "no_panel"
        if any(pid in selected for pid in self.runs.get((name, variant), ())):
            return "effort"
        return "unavailable"
