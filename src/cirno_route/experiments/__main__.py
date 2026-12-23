"""Run the missing-score experiment without starting Pi or refreshing its data."""

import argparse
import json
import tempfile
from pathlib import Path

from .matrix import load_matrix
from .missing import RATES, SCENARIOS, experiment

LABELS = {"random": "随机", "model": "整款模型", "task": "整个分项", "effort": "指定档位"}


def _number(value, fmt=".3f"):
    return "—" if value is None else format(value, fmt)


def report_text(report):
    m = report["matrix"]
    seeds = report["config"]["seeds"]
    lines = [
        "# CirnoRoute 缺失成绩预测",
        "",
        f"对照版本为 v0.8.0（`{report['baseline_commit'][:12]}`）。"
        f"使用 {m['models']} 个型号、{m['protocols']} 个评测口径和 {m['cells']} 个已知成绩。"
        f"种子从 {seeds[0]} 到 {seeds[-1]}，共 {len(seeds)} 轮。",
        "",
        "## 预测覆盖与误差",
        "",
        "原版采用 v0.8.0 单分项参考规则。加权方法仅在两类证据都存在时改变得分，"
        "两者预测范围相同。实际隐藏比例的分母为全部可评估成绩。",
        "",
        "| 情形 | 目标比例 | 实际隐藏 | 能预测 / 隐藏 | 预测覆盖率 | 原版 MAE | 加权 MAE |"
        " 加权 RMSE | 均值法覆盖率 | 均值法 MAE |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for result in report["results"]:
        base, w = (result["metrics"][name] for name in ("v0.8.0", "weighted"))
        peer = result["metrics"]["peer_mean"]
        lines.append(
            f"| {LABELS[result['scenario']]} | {result['percent']}% | {result['hidden_share']:.1%} "
            f"| {base['predicted']} / {base['targets']} | {base['coverage']:.1%} "
            f"| {_number(base['mae'])} | {_number(w['mae'])} | {_number(w['rmse'])} "
            f"| {peer['coverage']:.1%} | {_number(peer['mae'])} |"
        )
    lines.extend(
        [
            "",
            "均值法取其他模型在同一评测口径和档位下的可见平均成绩。"
            "它与原版的可预测样本不同，直接比较两列 MAE 容易误导。配对结果见 JSON 的 paired_peer。",
            "",
            "## 排名与经验区间",
            "",
            "下表比较所有隐藏候选上的 Top-1。加权方法另外列出可预测子集上的 Top-1 和"
            " Spearman 相关系数。括号内为有效组数。区间目标覆盖率为 90%，宽度以十分制计。",
            "",
            "| 情形 | 目标比例 | 原版全组 Top-1 | 加权全组 Top-1 | 加权子集 Top-1 |"
            " 加权 Spearman | 有区间 / 能预测 | 区间覆盖率 | 平均宽度 |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
        ]
    )
    for result in report["results"]:
        base, w = (result["metrics"][name] for name in ("v0.8.0", "weighted"))
        lines.append(
            f"| {LABELS[result['scenario']]} | {result['percent']}% "
            f"| {_number(base['top1_all'], '.1%')}（{base['top1_all_groups']}） "
            f"| {_number(w['top1_all'], '.1%')}（{w['top1_all_groups']}） "
            f"| {_number(w['top1'], '.1%')}（{w['top1_groups']}） "
            f"| {_number(w['spearman'])}（{w['rank_groups']}） "
            f"| {w['interval_count']} / {w['predicted']} "
            f"| {_number(w['interval_coverage'], '.1%')} | {_number(w['interval_width'])} |"
        )
    lines.extend(
        [
            "",
            "## 同时拥有跨档位和相关分项证据的样本",
            "",
            "下表只比较两种证据都可用的相同样本。原版优先跨档位。各误差为十分制 MAE。",
            "",
            "| 情形 | 目标比例 | 样本次数 | 去重后 | 学习次数 | 跨档位 | 相关分项 | 等权 | 加权 |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
        ]
    )
    for result in report["results"]:
        dual = result["dual_evidence"]
        if n := dual["weighted"]["targets"]:
            errors = " | ".join(
                _number(dual[name]["mae"]) for name in ("effort", "task", "equal", "weighted")
            )
            lines.append(
                f"| {LABELS[result['scenario']]} | {result['percent']}% | {n} "
                f"| {result['distinct_dual_cells']} | {result['dual_fitted']} | {errors} |"
            )
    if not any(r["distinct_dual_cells"] for r in report["results"]):
        lines.append("| 没有满足条件的样本 | — | 0 | 0 | 0 | — | — | — | — |")
    masks = [run["mask_sha256"] for r in report["results"] for run in r["runs"]]
    lines.extend(
        [
            "",
            "## 如何解读",
            "",
            "- 隐藏比例按单元、型号、分项或已披露的档位标签抽取。不同组大小不一。"
            f"共 {len(masks)} 轮，含 {len(set(masks))} 组不同的遮蔽位置。"
            "重复轮次合并统计，同一成绩可能多次进入评估。",
            "- 学习权重依据可见数据中的历史均方误差估计。训练型号不足时回退等权。",
            "- 误差只评价可预测样本。排名在同轮次、评测口径和档位内比较。"
            "并列预测第一时，按其中真实第一的比例计分。全组第一名包含未能预测的候选，"
            "整组弃权得 0。真实成绩相同的组不参与排名，预测相同的组不计算相关系数。"
            "横线代表无法估计。",
            f"- 有 {m['zeros']} 个 0 分和 {m['tens']} 个 10 分。"
            "固定参照组换算会产生截尾与并列。相关分项与总榜可能共享题目。",
            "- 预测区间仅统计具备校准依据的样本。同型号的多项成绩相关，"
            "区间目标覆盖率没有理论保证。榜单补分实验无法证明实际任务完成率提高。",
        ]
    )
    return "\n".join(lines) + "\n"


def _save(path, data):
    path.write_text(
        json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8"
    )


def run(args):
    matrix = load_matrix(args.baseline)
    settings = dict(
        seed=args.seed, repeats=args.repeats, scenarios=args.scenarios, rates=args.rates
    )
    if not args.output:
        return report_text(experiment(matrix, **settings))
    destination = args.output
    if destination.exists():
        raise ValueError("output directory already exists; choose a new directory")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        stage = Path(directory) / "results"
        stage.mkdir()
        if args.details:
            with (stage / "predictions.jsonl").open("w", encoding="utf-8") as handle:

                def record(row):
                    handle.write(json.dumps(row, ensure_ascii=False, allow_nan=False) + "\n")

                report = experiment(matrix, detail=record, **settings)
        else:
            report = experiment(matrix, **settings)
        text = report_text(report)
        _save(stage / "report.json", report)
        (stage / "report.md").write_text(text, encoding="utf-8")
        _save(
            stage / "matrix.json",
            {
                "protocols": matrix.protocols,
                "cells": [
                    {"cell": cell, "score": score, **matrix.records[cell]}
                    for cell, score in matrix.scores.items()
                ],
            },
        )
        stage.rename(destination)
    return text


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", type=Path, default=Path(".runtime/baselines/v0.8.0"))
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--scenarios", nargs="+", choices=SCENARIOS, default=SCENARIOS)
    parser.add_argument("--rates", nargs="+", type=int, choices=RATES, default=RATES)
    parser.add_argument("--output", type=Path, help="new directory for report and matrix")
    parser.add_argument("--details", action="store_true", help="also export per-target predictions")
    args = parser.parse_args(argv)
    if args.details and not args.output:
        parser.error("--details requires --output")
    if len(set(args.scenarios)) != len(args.scenarios) or len(set(args.rates)) != len(args.rates):
        parser.error("duplicate scenario or rate")
    try:
        print(run(args), end="")
    except (ValueError, OSError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
