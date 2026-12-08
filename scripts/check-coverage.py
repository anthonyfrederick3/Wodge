#!/usr/bin/env python3
"""Check line coverage against the targets: 80% overall, 40% per file (issue #53).

    check-coverage.py rust coverage.json   # cargo llvm-cov report --json --summary-only
    check-coverage.py web  web/coverage/coverage-summary.json   # vitest json-summary

Prints a table to stdout (and to the GitHub job summary when run in Actions),
marks files under the per-file floor as warnings, and exits non-zero when the
overall target is missed or, with --strict-files, when any file is under 40%.
"""
import json
import os
import sys

OVERALL, PER_FILE = 80.0, 40.0


def rust(path):
    data = json.load(open(path))["data"][0]
    files = {f["filename"]: f["summary"]["lines"]["percent"] for f in data["files"]}
    return data["totals"]["lines"]["percent"], files


def web(path):
    data = json.load(open(path))
    total = data.pop("total")["lines"]["pct"]
    return total, {name: d["lines"]["pct"] for name, d in data.items()}


def main():
    kind, path, *flags = sys.argv[1:]
    total, files = {"rust": rust, "web": web}[kind](path)
    root = os.getcwd() + os.sep
    low = sorted((pct, name.replace(root, "")) for name, pct in files.items() if pct < PER_FILE)

    lines = [f"### {kind} line coverage: {total:.2f}% (target {OVERALL:.0f}%)", ""]
    if low:
        lines += [f"Files under {PER_FILE:.0f}%:", ""] + [f"- `{name}`: {pct:.1f}%" for pct, name in low]
    else:
        lines.append(f"Every file is at {PER_FILE:.0f}% or more.")
    report = "\n".join(lines)
    print(report)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a") as f:
            f.write(report + "\n\n")
    for pct, name in low:
        print(f"::warning file={name}::{name} has {pct:.1f}% line coverage, under the {PER_FILE:.0f}% per-file floor")

    failed = total < OVERALL or ("--strict-files" in flags and low)
    if total < OVERALL:
        print(f"::error::{kind} line coverage {total:.2f}% is under {OVERALL:.0f}%")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
