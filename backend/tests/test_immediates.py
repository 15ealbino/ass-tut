"""
Tests for the immediate-operand map feature (feat/constant-tracer).

Two layers:
  * Pure-function unit tests for `classify_immediate` / `instruction_immediates` /
    `analyze_immediates` — no gcc required.
  * End-to-end `/compile` tests that exercise the real transpiler + gcc pipeline
    and assert the immediate signal reaches the API response — in particular that
    a Python literal (`x = 42`) is traceable to the `$42` immediate its line's
    assembly embeds.

The e2e tests are skipped automatically if gcc (with -m32 support) is missing, so
the suite still passes in a toolchain-less environment. The TranspileError ->
HTTP 422 failure-path test runs everywhere: a transpile failure is raised before
gcc is ever invoked.
"""
import shutil
import subprocess

import pytest

from app.immediates import (
    analyze_immediates,
    classify_immediate,
    instruction_immediates,
)

# asyncio_mode=auto (pytest.ini) auto-detects the async e2e tests; the sync unit
# tests below need no marker.


# ─── gcc availability guard (mirrors the real pipeline's requirements) ───────

def _gcc_m32_available() -> bool:
    if shutil.which("gcc") is None:
        return False
    try:
        r = subprocess.run(
            ["gcc", "-S", "-O0", "-m32", "-x", "c", "-o", "/dev/null", "-"],
            input='#include <stdio.h>\nint main(){printf("");return 0;}',
            capture_output=True,
            text=True,
            timeout=10,
        )
        return r.returncode == 0
    except Exception:
        return False


needs_gcc = pytest.mark.skipif(
    not _gcc_m32_available(), reason="gcc with -m32 support not available"
)


# ─── Unit: classify_immediate ────────────────────────────────────────────────

@pytest.mark.parametrize(
    "immediate,expected",
    [
        # literal — plain numeric constants, the numbers a learner typed
        ("$5", "literal"), ("$0", "literal"), ("$-1", "literal"),
        ("$42", "literal"), ("$0x10", "literal"), ("$-0x20", "literal"),
        ("$4294967295", "literal"),
        # address — symbolic address constants the compiler materialised
        ("$.LC0", "address"), ("$helper", "address"), ("$main", "address"),
        ("$_shim_dict_d_get", "address"),
        # the leading '$' is optional / stripped defensively
        ("5", "literal"), (".LC0", "address"),
        # a '$' that is not followed by a clean number is an address, not a literal
        ("$5f", "address"), ("$1+2", "address"),
    ],
)
def test_classify_immediate(immediate, expected):
    assert classify_immediate(immediate) == expected


def test_classify_immediate_strips_whitespace():
    assert classify_immediate("  $7 ") == "literal"
    assert classify_immediate("  $.LC0 ") == "address"


# ─── Unit: instruction_immediates ─────────────────────────────────────────────

@pytest.mark.parametrize(
    "text,expected",
    [
        # a literal assignment / compare carries its immediate as the source
        ("movl $42, -4(%ebp)", ["$42"]),
        ("cmpl $10, -8(%ebp)", ["$10"]),
        ("addl $7, %eax", ["$7"]),
        ("movl $0, %eax", ["$0"]),
        # a symbolic address immediate (string-literal address)
        ("movl $.LC0, (%esp)", ["$.LC0"]),
        # no immediate — register/memory operands only
        ("movl -24(%ebp,%eax,4), %eax", []),
        ("addl %eax, %edx", []),
        ("leal .LC0(%ebx), %eax", []),  # address FORM, not a $-immediate
        # operand-less instructions contribute nothing
        ("ret", []), ("cltd", []), ("leave", []),
        # labels and directives are not instructions — .long is DATA, not an operand
        (".L2:", []), (".long 5", []), (".cfi_def_cfa 5, 8", []), ("  ", []),
    ],
)
def test_instruction_immediates(text, expected):
    assert instruction_immediates(text) == expected


def test_instruction_immediates_keeps_indexed_operand_intact():
    # The scaled-index operand carries internal commas; the splitter must keep it
    # as ONE operand so the immediate source is still isolated cleanly.
    assert instruction_immediates("movl $3, -8(%ebp,%ecx,4)") == ["$3"]


def test_instruction_immediates_order_is_source_order():
    # If an instruction ever carried two immediates, they come back in source
    # (left-to-right) order.
    assert instruction_immediates("foo $1, $2") == ["$1", "$2"]


# ─── Unit: analyze_immediates (pure, no gcc) ─────────────────────────────────

def test_analyze_immediates_per_line_and_totals():
    asm_lines = [
        "movl $42, -4(%ebp)",   # 1 → $42
        "cmpl $10, -8(%ebp)",   # 2 → $10
        "movl $0, %eax",        # 3 → $0
        "movl $.LC0, (%esp)",   # 4 → $.LC0 (address)
    ]
    line_map = {
        1: {"c_lines": [1], "asm_lines": [1], "color": "#FF6B6B"},
        2: {"c_lines": [2], "asm_lines": [2, 3], "color": "#4ECDC4"},
        3: {"c_lines": [3], "asm_lines": [4], "color": "#45B7D1"},
    }

    summary = analyze_immediates(line_map, asm_lines)

    # Per-line immediates, first-appearance order, written in place.
    assert line_map[1]["immediates"] == ["$42"]
    assert line_map[2]["immediates"] == ["$10", "$0"]
    assert line_map[3]["immediates"] == ["$.LC0"]

    # Totals: literals first (by ascending text among count ties), then addresses.
    assert summary["immediate_totals"] == {"$0": 1, "$10": 1, "$42": 1, "$.LC0": 1}
    assert list(summary["immediate_totals"].keys()) == ["$0", "$10", "$42", "$.LC0"]
    # Distinct-of-each-kind counts.
    assert summary["literals"] == 3
    assert summary["addresses"] == 1


def test_analyze_immediates_totals_order_literals_before_addresses():
    # Addresses always sort after every literal, regardless of count.
    asm_lines = [
        "movl $.LC0, %eax",   # address, count 2
        "movl $.LC0, %edx",
        "movl $7, %ecx",      # literal, count 1
    ]
    line_map = {1: {"c_lines": [1], "asm_lines": [1, 2, 3], "color": "#000"}}
    summary = analyze_immediates(line_map, asm_lines)
    # $7 (literal) must come before $.LC0 (address) even though $.LC0 is used more.
    assert list(summary["immediate_totals"].keys()) == ["$7", "$.LC0"]
    assert summary["immediate_totals"] == {"$7": 1, "$.LC0": 2}


def test_analyze_immediates_totals_order_by_descending_count_within_kind():
    asm_lines = [
        "movl $5, %eax",   # $5 used on 3 lines
        "movl $5, %ebx",
        "movl $5, %ecx",
        "movl $9, %edx",   # $9 used on 1 line
    ]
    line_map = {1: {"c_lines": [1], "asm_lines": [1, 2, 3, 4], "color": "#000"}}
    summary = analyze_immediates(line_map, asm_lines)
    # Both literals; the more-used one comes first.
    assert list(summary["immediate_totals"].keys()) == ["$5", "$9"]
    assert summary["immediate_totals"] == {"$5": 3, "$9": 1}


def test_analyze_immediates_counts_one_instruction_once_per_distinct_immediate():
    # An immediate repeated within a single instruction counts once for that
    # instruction (instruction-count semantics, matching the sibling passes).
    asm_lines = ["foo $5, $5"]
    line_map = {1: {"c_lines": [1], "asm_lines": [1], "color": "#000"}}
    summary = analyze_immediates(line_map, asm_lines)
    assert line_map[1]["immediates"] == ["$5"]  # distinct, de-duped
    assert summary["immediate_totals"] == {"$5": 1}


def test_analyze_immediates_same_immediate_across_lines_accumulates():
    asm_lines = ["movl $0, -4(%ebp)", "movl $0, -8(%ebp)"]
    line_map = {
        1: {"c_lines": [1], "asm_lines": [1], "color": "#000"},
        2: {"c_lines": [2], "asm_lines": [2], "color": "#111"},
    }
    summary = analyze_immediates(line_map, asm_lines)
    assert summary["immediate_totals"] == {"$0": 2}
    assert summary["literals"] == 1 and summary["addresses"] == 0


def test_analyze_immediates_ignores_out_of_range_asm_lines():
    asm_lines = ["movl $1, -4(%ebp)"]
    line_map = {1: {"c_lines": [1], "asm_lines": [1, 99], "color": "#000"}}
    summary = analyze_immediates(line_map, asm_lines)
    assert line_map[1]["immediates"] == ["$1"]
    assert summary["immediate_totals"] == {"$1": 1}


def test_analyze_immediates_empty_line_map():
    assert analyze_immediates({}, []) == {
        "immediate_totals": {}, "literals": 0, "addresses": 0,
    }


def test_analyze_immediates_line_with_no_immediates():
    # A line whose asm is register/memory-only (or labels) embeds no immediates.
    line_map = {1: {"c_lines": [1], "asm_lines": [1, 2], "color": "#000"}}
    summary = analyze_immediates(line_map, ["addl %eax, %edx", "ret"])
    assert line_map[1]["immediates"] == []
    assert summary == {"immediate_totals": {}, "literals": 0, "addresses": 0}


def test_analyze_immediates_kind_counts_match_totals_keys():
    # Invariant: literals + addresses == number of distinct immediates.
    asm_lines = ["movl $1, %eax", "movl $2, %ebx", "movl $.LC0, %ecx"]
    line_map = {1: {"c_lines": [1], "asm_lines": [1, 2, 3], "color": "#000"}}
    summary = analyze_immediates(line_map, asm_lines)
    assert summary["literals"] + summary["addresses"] == len(summary["immediate_totals"])


# ─── End-to-end: /compile carries the immediate signal ────────────────────────

@needs_gcc
async def test_compile_response_includes_immediate_summary(client):
    r = await client.post("/compile", json={"code": "x = 1\ny = x + 2\n"})
    assert r.status_code == 200
    body = r.json()
    assert "immediate_summary" in body and body["immediate_summary"] is not None
    totals = body["immediate_summary"]["immediate_totals"]
    assert isinstance(totals, dict)
    # Every immediate is a $-prefixed operand.
    assert all(k.startswith("$") for k in totals)
    # Every mapped line carries an immediates list.
    for mapping in body["line_map"].values():
        assert "immediates" in mapping and isinstance(mapping["immediates"], list)


@needs_gcc
async def test_compile_traces_python_literal_to_immediate(client):
    # The headline lesson: the number a learner writes appears as a $-immediate in
    # the machine code, on the very line that declared it.
    r = await client.post("/compile", json={"code": "x = 42\n"})
    assert r.status_code == 200
    body = r.json()
    totals = body["immediate_summary"]["immediate_totals"]
    assert "$42" in totals, f"expected $42 in immediate_totals, got {totals}"
    # And at least one Python line's own immediates list carries it.
    assert any(
        "$42" in m.get("immediates", []) for m in body["line_map"].values()
    ), "expected some Python line to trace to the $42 immediate"


@needs_gcc
async def test_compile_loop_bound_appears_as_immediate(client):
    # A `range(10)` loop bound is compared against as an immediate. GCC often
    # canonicalises `i < 10` to `i <= 9` (cmpl $9 + jle), so accept either.
    r = await client.post("/compile", json={"code": "s = 0\nfor i in range(10):\n    s = s + i\n"})
    assert r.status_code == 200
    totals = r.json()["immediate_summary"]["immediate_totals"]
    assert "$10" in totals or "$9" in totals, f"expected the loop bound ($10 or $9) as an immediate, got {totals}"


@needs_gcc
async def test_compile_kind_counts_consistent(client):
    r = await client.post("/compile", json={"code": "a = 5\nb = a + 7\nc = b + a\n"})
    assert r.status_code == 200
    summ = r.json()["immediate_summary"]
    # literals + addresses equals the number of distinct immediates, and the
    # literal count reflects the numbers the learner wrote (5, 7, …).
    assert summ["literals"] + summ["addresses"] == len(summ["immediate_totals"])
    assert summ["literals"] >= 1


@needs_gcc
async def test_compile_immediate_totals_accumulate_across_lines(client):
    # The same constant used on two lines is counted on both.
    r = await client.post("/compile", json={"code": "x = 0\ny = 0\n"})
    assert r.status_code == 200
    totals = r.json()["immediate_summary"]["immediate_totals"]
    assert totals.get("$0", 0) >= 2, f"expected $0 counted at least twice, got {totals}"


# ─── Failure path: TranspileError -> HTTP 422 (no gcc needed) ─────────────────

async def test_compile_transpile_error_returns_422(client):
    # An unsupported import raises TranspileError before gcc is ever invoked, so
    # the endpoint returns 422 and never produces an immediate_summary.
    r = await client.post("/compile", json={"code": "import os\n"})
    assert r.status_code == 422
    assert "immediate_summary" not in r.json()
