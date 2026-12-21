"""
Tests for the division-semantics (truncation) hints feature
(feat/division-truncation-hints).

Where the strength pass reads a divide through the *cost* lens (a runtime divisor
is a real, costly `idiv`) and the divzero pass through the *crash* lens (`idiv`
by zero faults with SIGFPE), this pass reads a divide through the *wrong-answer*
lens: the quotient the emitted C computes silently DISAGREES with Python, because
`transpiler.py` maps BOTH Python division operators onto the one truncating C
`int` divide (`ast.Div: "/"`, `ast.FloorDiv: "/"`):

  * `/`  — Python true division returns a float (`7 / 2 == 3.5`); the C `int`
    divide truncates toward zero (`3`), dropping the fraction (truediv-trunc).
  * `//` — Python floor division rounds toward −∞ (`-7 // 2 == -4`); C truncates
    toward 0 (`-7 / 2 == -3`). They agree for non-negative operands, so only a
    negative operand diverges — off by one (floordiv-neg).

Two layers, mirroring test_divzero.py:
  * Pure-function unit tests for `hint_for_binop` / `collect_truncation_hints` /
    `analyze_truncation` — no gcc, no assembly needed (the pass is source-driven).
  * End-to-end `/compile` tests that exercise the real transpiler + gcc pipeline
    and assert both that the summary reaches the API and that the asm the hint
    describes (a truncating divide — an `idiv`, or a strength-reduced shift for a
    power-of-two divisor) is actually what gcc emits.

The e2e tests are skipped automatically if gcc (with -m32 support) is missing,
so the suite still passes in a toolchain-less environment.
"""
import ast
import shutil
import subprocess

import pytest

from app.truncation import (
    KIND_FLOORDIV_NEG,
    KIND_TRUEDIV_TRUNC,
    analyze_truncation,
    collect_truncation_hints,
    hint_for_binop,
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


# ─── Unit: hint_for_binop (pure, no gcc) ─────────────────────────────────────

def _binop(expr: str) -> ast.BinOp:
    """Parse a single expression string into its top-level BinOp node."""
    node = ast.parse(expr, mode="eval").body
    assert isinstance(node, ast.BinOp), f"{expr!r} is not a BinOp"
    return node


@pytest.mark.parametrize(
    "expr",
    [
        # ── Python true division `/` with a runtime operand: becomes a
        #    truncating C int divide, dropping the fraction ──
        "a / b",
        "a / 2",            # runtime dividend, constant divisor — still truncates
        "10 / b",           # constant dividend, runtime divisor
        "total / count",
        "a / f(x)",
        "xs[i] / n",
        "(a + b) / c",
    ],
)
def test_hint_fires_truediv_on_runtime_operand(expr):
    hint = hint_for_binop(_binop(expr))
    assert hint is not None, f"expected a truediv hint for {expr!r}"
    assert hint[0] == KIND_TRUEDIV_TRUNC
    assert hint[1] and isinstance(hint[1], str)


@pytest.mark.parametrize(
    "expr",
    [
        # ── Python floor division `//` with a syntactically negative operand:
        #    Python floors toward −∞, C truncates toward 0 — off by one ──
        "-a // b",
        "a // -b",
        "-7 // 2",
        "a // -3",
        "(-x) // y",
    ],
)
def test_hint_fires_floordiv_on_negative_operand(expr):
    hint = hint_for_binop(_binop(expr))
    assert hint is not None, f"expected a floordiv hint for {expr!r}"
    assert hint[0] == KIND_FLOORDIV_NEG


@pytest.mark.parametrize(
    "expr",
    [
        # ── a fully-constant `/`: folded by gcc, no instruction in the pane ──
        "7 / 2",
        "8 / 4",
        # ── `//` with only non-negative operands: agrees with C, not flagged ──
        "a // b",
        "a // 2",
        "10 // 3",
        "xs[i] // n",
        # ── not a division at all (other passes' lanes) ──
        "a * b",
        "a + b",
        "a - b",
        # ── remainder `%` is explicitly out of scope for this pass ──
        "a % b",
        "-a % b",
        "a % 0",
    ],
)
def test_hint_silent(expr):
    assert hint_for_binop(_binop(expr)) is None


def test_truediv_message_names_float_and_truncation():
    _, message = hint_for_binop(_binop("a / b"))
    assert "float" in message
    assert "truncat" in message.lower()


def test_floordiv_message_names_floor_and_negative_infinity():
    _, message = hint_for_binop(_binop("-a // b"))
    assert "floor" in message.lower()
    assert "−∞" in message or "negative infinity" in message.lower()


# ─── Unit: collect_truncation_hints (pure, no gcc) ───────────────────────────

def test_collect_attributes_truediv_to_its_line():
    src = "a = 7\nb = 2\nc = a / b\n"
    hints = collect_truncation_hints(src)
    assert hints[3][0]["kind"] == KIND_TRUEDIV_TRUNC
    # Non-division lines are not flagged.
    assert 1 not in hints and 2 not in hints


def test_collect_attributes_floordiv_neg_to_its_line():
    src = "a = 7\nb = a // -2\n"
    hints = collect_truncation_hints(src)
    assert hints[2][0]["kind"] == KIND_FLOORDIV_NEG


def test_collect_nonneg_floordiv_is_silent():
    # `//` on non-negative operands agrees with C integer division.
    assert collect_truncation_hints("x = 7\ny = x // 4\nz = x // n\n") == {}


def test_collect_constant_truediv_is_silent():
    # A fully constant `/` is folded by gcc; no instruction reaches the pane.
    assert collect_truncation_hints("x = 7 / 2\n") == {}


def test_collect_modulo_is_silent():
    # `%` divergence is real but explicitly out of scope for this pass.
    assert collect_truncation_hints("a = 7\nb = -a % 3\n") == {}


def test_collect_dedupes_same_kind_per_line():
    # Two true-divides on one line collapse to a single truediv-trunc entry.
    hints = collect_truncation_hints("z = a / b + c / d\n")
    assert len(hints[1]) == 1
    assert hints[1][0]["kind"] == KIND_TRUEDIV_TRUNC


def test_collect_keeps_distinct_kinds_on_one_line_in_order():
    # One line with both a true-divide and a negative floor-divide: both kinds
    # kept, ordered truediv-trunc before floordiv-neg.
    kinds = [h["kind"] for h in collect_truncation_hints("z = a / b + c // -d\n")[1]]
    assert kinds == [KIND_TRUEDIV_TRUNC, KIND_FLOORDIV_NEG]


def test_collect_finds_divide_nested_in_constructs():
    # The walk covers the whole tree: a divide inside a function / loop body is
    # flagged at its own line.
    src = "def mean(total, n):\n    for _ in range(1):\n        m = total / n\n    return m\n"
    hints = collect_truncation_hints(src)
    assert hints[3][0]["kind"] == KIND_TRUEDIV_TRUNC


def test_collect_empty_for_no_division():
    assert collect_truncation_hints("x = 1\ny = x + 2\nprint(y)\n") == {}


def test_collect_syntax_error_returns_empty():
    # Defensive: a parse failure yields no hints rather than raising.
    assert collect_truncation_hints("def (:\n") == {}


# ─── Unit: analyze_truncation (pure, no gcc) ─────────────────────────────────

def _line_map(*linenos):
    return {n: {"c_lines": [n], "asm_lines": [], "color": "#000"} for n in linenos}


def test_analyze_annotates_line_map_and_summary():
    src = "a = 7\nb = 2\nc = a / b\n"
    line_map = _line_map(1, 2, 3)
    summary = analyze_truncation(line_map, src)

    # Per-line annotation.
    assert line_map[3]["truncation_hints"][0]["kind"] == KIND_TRUEDIV_TRUNC
    # Program-wide summary.
    assert summary["hint_totals"] == {KIND_TRUEDIV_TRUNC: 1}
    assert [h["py_line"] for h in summary["hints"]] == [3]


def test_analyze_unflagged_lines_get_empty_list():
    # Every mapped line gets a truncation_hints list, empty when nothing fires.
    line_map = _line_map(1, 2)
    analyze_truncation(line_map, "x = 1\ny = x + 2\n")
    assert line_map[1]["truncation_hints"] == []
    assert line_map[2]["truncation_hints"] == []


def test_analyze_hint_totals_ordered_and_zero_omitted():
    # A floor-divide on a negative (line 2) and a true-divide (line 4): both
    # kinds present, ordered truediv-trunc before floordiv-neg.
    src = "a = 5\nb = a // -2\nc = 3\nd = a / c\n"
    summary = analyze_truncation(_line_map(1, 2, 3, 4), src)
    assert list(summary["hint_totals"].items()) == [
        (KIND_TRUEDIV_TRUNC, 1),
        (KIND_FLOORDIV_NEG, 1),
    ]
    assert [(h["py_line"], h["kind"]) for h in summary["hints"]] == [
        (2, KIND_FLOORDIV_NEG),
        (4, KIND_TRUEDIV_TRUNC),
    ]


def test_analyze_does_not_disturb_existing_fields():
    # Regression: the pass only adds truncation_hints, leaving prior annotations
    # (here strength/divzero placeholders) untouched.
    line_map = {1: {"c_lines": [1], "asm_lines": [], "color": "#000",
                    "strength_hints": [{"kind": "div-var", "message": "x"}],
                    "divzero_hints": [{"kind": "div-by-runtime", "message": "y"}]}}
    analyze_truncation(line_map, "a = c / d\n")
    assert line_map[1]["strength_hints"] == [{"kind": "div-var", "message": "x"}]
    assert line_map[1]["divzero_hints"] == [{"kind": "div-by-runtime", "message": "y"}]
    assert line_map[1]["truncation_hints"][0]["kind"] == KIND_TRUEDIV_TRUNC


def test_analyze_empty_line_map_still_reports_source_summary():
    summary = analyze_truncation({}, "a = c / d\n")
    # No mapped lines to annotate, but the source-level summary still reports it.
    assert summary["hint_totals"] == {KIND_TRUEDIV_TRUNC: 1}
    assert summary["hints"][0]["py_line"] == 1


# ─── End-to-end: /compile carries the truncation summary + matches real asm ──

def _asm_for_line(body: dict, py_line: str) -> str:
    """Join the display-asm text lines that a Python line maps to."""
    mapping = body["line_map"][py_line]
    return "\n".join(body["asm_lines"][i - 1] for i in mapping["asm_lines"])


@needs_gcc
async def test_compile_response_includes_truncation_summary(client):
    r = await client.post("/compile", json={"code": "a = 7\nb = 2\nc = a / b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["truncation_summary"] is not None
    totals = body["truncation_summary"]["hint_totals"]
    assert totals.get(KIND_TRUEDIV_TRUNC) == 1
    # The flagged line carries the hint inline too.
    assert body["line_map"]["3"]["truncation_hints"][0]["kind"] == KIND_TRUEDIV_TRUNC
    # Every mapped line exposes a truncation_hints list (empty where none fires).
    for mapping in body["line_map"].values():
        assert "truncation_hints" in mapping
        assert isinstance(mapping["truncation_hints"], list)


@needs_gcc
async def test_compile_truediv_really_emits_a_truncating_divide(client):
    # Ground the hint in reality: a runtime `/` must actually compile to a real
    # `idiv` — the truncating divide whose result drops the fraction Python keeps.
    r = await client.post("/compile", json={"code": "a = 7\nb = 2\nc = a / b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["truncation_hints"][0]["kind"] == KIND_TRUEDIV_TRUNC
    asm = _asm_for_line(body, "3")
    assert "idiv" in asm


@needs_gcc
async def test_compile_truediv_by_power_of_two_is_a_shift_still_flagged(client):
    # `/ 2` strength-reduces to a shift (no idiv), but the result is STILL
    # truncated toward zero — Python's 3.5 becomes 3. The truncation hint fires
    # regardless of whether the divide is an idiv or a strength-reduced shift.
    r = await client.post("/compile", json={"code": "a = 7\nb = a / 2\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["truncation_hints"][0]["kind"] == KIND_TRUEDIV_TRUNC
    asm = _asm_for_line(body, "2")
    # Strength-reduced: a shift, not an idiv (mirrors the strength pass's claim).
    assert "sar" in asm or "shr" in asm
    assert "idiv" not in asm


@needs_gcc
async def test_compile_floordiv_negative_is_flagged(client):
    # A `//` with a negative operand diverges (floor vs trunc) and compiles.
    r = await client.post("/compile", json={"code": "a = 7\nb = a // -2\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["truncation_hints"][0]["kind"] == KIND_FLOORDIV_NEG
    assert body["truncation_summary"]["hint_totals"].get(KIND_FLOORDIV_NEG) == 1


@needs_gcc
async def test_compile_nonneg_floordiv_is_not_flagged(client):
    # `a // b` on non-negative operands agrees with C integer division; the
    # truncation pass must stay quiet (the cost story is the strength pass's lane).
    r = await client.post("/compile", json={"code": "a = 20\nb = a // 4\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["truncation_hints"] == []


@needs_gcc
async def test_compile_no_division_has_empty_truncation_summary(client):
    r = await client.post("/compile", json={"code": "x = 1\nprint(x)\n"})
    assert r.status_code == 200
    summary = r.json()["truncation_summary"]
    assert summary["hint_totals"] == {}
    assert summary["hints"] == []


@needs_gcc
async def test_compile_truncation_coexists_with_strength_and_divzero(client):
    # A runtime-divisor `/` line carries THREE lenses on the one idiv: a strength
    # `div-var` (cost), a divzero `div-by-runtime` (crash), and a truncation
    # `truediv-trunc` (wrong answer). They must not clobber each other.
    r = await client.post("/compile", json={"code": "a = 7\nb = 2\nc = a / b\n"})
    assert r.status_code == 200
    mapping = r.json()["line_map"]["3"]
    assert any(h["kind"] == "div-var" for h in mapping["strength_hints"])
    assert any(h["kind"] == "div-by-runtime" for h in mapping["divzero_hints"])
    assert any(h["kind"] == KIND_TRUEDIV_TRUNC for h in mapping["truncation_hints"])
