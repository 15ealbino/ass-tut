"""
Tests for the floor-division / modulo sign-semantics feature
(feat/divmod-semantics).

This is the third lens on the same `//` / `%` the strength pass reads through
the *cost* lens (a runtime divisor is a real, costly `idiv`) and the divzero pass
reads through the *crash* lens (an `idiv` by zero faults with SIGFPE). This pass
reads it through the *value-semantics* lens: the transpiler lowers Python `//`
and `%` to C `/` and `%`, but C integer division truncates toward zero (Python
`//` floors toward −∞) and C `%` takes the sign of the dividend (Python `%` takes
the sign of the divisor). So for operands of opposite sign the compiled asm
returns a DIFFERENT number than the Python it came from — a silent Python→C
porting bug (`-7 // 2` is -4 in Python, -3 in C; `-7 % 2` is 1 in Python, -1 in C).

Two kinds are flagged:
  * floordiv-trunc — a `//` whose emitted C `/` truncates toward zero;
  * mod-sign       — a `%`  whose emitted C `%` takes the dividend's sign.

Two layers, mirroring test_divzero.py:
  * Pure-function unit tests for `risk_for_binop` / `collect_divmod_risks` /
    `analyze_divmod_semantics` — no gcc, no assembly needed (the pass is
    source-driven).
  * End-to-end `/compile` tests that exercise the real transpiler + gcc pipeline
    and assert both that the summary reaches the API and that the asm the hint
    describes (an `idiv`) is actually what gcc emits.

The e2e tests are skipped automatically if gcc (with -m32 support) is missing,
so the suite still passes in a toolchain-less environment.
"""
import ast
import shutil
import subprocess

import pytest

from app.divmod_semantics import (
    KIND_FLOORDIV_TRUNC,
    KIND_MOD_SIGN,
    analyze_divmod_semantics,
    collect_divmod_risks,
    risk_for_binop,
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


# ─── Unit: risk_for_binop (pure, no gcc) ─────────────────────────────────────

def _binop(expr: str) -> ast.BinOp:
    """Parse a single expression string into its top-level BinOp node."""
    node = ast.parse(expr, mode="eval").body
    assert isinstance(node, ast.BinOp), f"{expr!r} is not a BinOp"
    return node


@pytest.mark.parametrize(
    "expr",
    [
        # ── floor division with at least one runtime operand ──
        "a // b",
        "a // 2",            # runtime dividend, constant divisor: negatives still differ
        "7 // b",            # constant dividend, runtime divisor
        "total // count",
        "a // f(x)",         # a call result
        "a // xs[i]",        # a subscript
        "a // (b - c)",      # a nested runtime expression
    ],
)
def test_risk_for_binop_fires_floordiv(expr):
    risk = risk_for_binop(_binop(expr))
    assert risk is not None, f"expected a risk for {expr!r}"
    assert risk[0] == KIND_FLOORDIV_TRUNC
    assert risk[1] and isinstance(risk[1], str)


@pytest.mark.parametrize(
    "expr",
    [
        # ── modulo with at least one runtime operand ──
        "a % b",
        "a % 2",
        "7 % b",
        "n % divisor",
        "a % f(x)",
        "a % xs[i]",
    ],
)
def test_risk_for_binop_fires_mod(expr):
    risk = risk_for_binop(_binop(expr))
    assert risk is not None, f"expected a risk for {expr!r}"
    assert risk[0] == KIND_MOD_SIGN


@pytest.mark.parametrize(
    "expr",
    [
        # ── fully constant //, %: folded by gcc, no idiv reaches the pane ──
        "7 // 2",
        "(-7) // 2",
        "10 % 3",
        "6 // (2 * 3)",
        # ── true division is out of scope (int-vs-float, a different lesson) ──
        "a / b",
        "a / 2",
        # ── not a division at all ──
        "a * b",
        "a + b",
        "a - b",
    ],
)
def test_risk_for_binop_silent(expr):
    assert risk_for_binop(_binop(expr)) is None


def test_floordiv_message_names_the_divergence():
    _, message = risk_for_binop(_binop("a // b"))
    assert "truncates toward zero" in message
    assert "idiv" in message
    # The concrete numeric example anchors the lesson.
    assert "-7 // 2" in message


def test_mod_message_names_the_divergence():
    _, message = risk_for_binop(_binop("a % b"))
    assert "dividend" in message
    assert "divisor" in message
    assert "idiv" in message


# ─── Unit: collect_divmod_risks (pure, no gcc) ───────────────────────────────

def test_collect_attributes_floordiv_to_its_line():
    src = "a = 3\nb = 4\nc = a // b\n"
    risks = collect_divmod_risks(src)
    assert risks[3][0]["kind"] == KIND_FLOORDIV_TRUNC
    # Non-division lines are not flagged.
    assert 1 not in risks and 2 not in risks


def test_collect_attributes_mod_to_its_line():
    src = "a = 3\nb = a % n\n"
    risks = collect_divmod_risks(src)
    assert risks[2][0]["kind"] == KIND_MOD_SIGN


def test_collect_power_of_two_divisor_still_flagged():
    # `a // 2` is a cheap shift (the strength pass's lane) but the shift still
    # truncates toward zero, so it still diverges from Python's floor for a
    # negative dividend — this pass must flag it.
    risks = collect_divmod_risks("a = 7\nb = a // 2\n")
    assert risks[2][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_collect_true_division_is_silent():
    # Python `/` is float division; the transpiler emits integer `/`. That is a
    # separate int-vs-float lesson, deliberately out of scope here.
    assert collect_divmod_risks("a = 7\nb = a / 2\nc = a / b\n") == {}


def test_collect_constant_division_is_not_flagged():
    # A fully constant //, % is folded by gcc — no idiv reaches the pane.
    assert collect_divmod_risks("x = 7 // 2\ny = 10 % 3\n") == {}


def test_collect_multiply_is_silent():
    assert collect_divmod_risks("a = 2\nb = 3\nc = a * b\n") == {}


def test_collect_dedupes_same_kind_per_line():
    # Two floor-divides on one line collapse to a single floordiv-trunc entry.
    risks = collect_divmod_risks("z = a // b + c // d\n")
    assert len(risks[1]) == 1
    assert risks[1][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_collect_keeps_distinct_kinds_on_one_line_in_order():
    # One line with both a floor-divide and a modulo: both kinds kept, ordered
    # floordiv-trunc before mod-sign.
    kinds = [r["kind"] for r in collect_divmod_risks("z = a // b + c % d\n")[1]]
    assert kinds == [KIND_FLOORDIV_TRUNC, KIND_MOD_SIGN]


def test_collect_finds_divmod_nested_in_constructs():
    src = "def f(total, n):\n    for _ in range(1):\n        m = total // n\n    return m\n"
    risks = collect_divmod_risks(src)
    assert risks[3][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_collect_empty_for_no_divmod():
    assert collect_divmod_risks("x = 1\ny = x + 2\nprint(y)\n") == {}


def test_collect_syntax_error_returns_empty():
    assert collect_divmod_risks("def (:\n") == {}


# ─── Unit: analyze_divmod_semantics (pure, no gcc) ───────────────────────────

def _line_map(*linenos):
    return {n: {"c_lines": [n], "asm_lines": [], "color": "#000"} for n in linenos}


def test_analyze_annotates_line_map_and_summary():
    src = "a = 10\nb = 3\nc = a // b\n"
    line_map = _line_map(1, 2, 3)
    summary = analyze_divmod_semantics(line_map, src)

    assert line_map[3]["divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    assert summary["risk_totals"] == {KIND_FLOORDIV_TRUNC: 1}
    assert [r["py_line"] for r in summary["risks"]] == [3]


def test_analyze_unflagged_lines_get_empty_list():
    line_map = _line_map(1, 2)
    analyze_divmod_semantics(line_map, "x = 1\ny = x + 2\n")
    assert line_map[1]["divmod_hints"] == []
    assert line_map[2]["divmod_hints"] == []


def test_analyze_risk_totals_ordered_and_zero_omitted():
    # A modulo (line 2) and a floor-divide (line 4): both kinds present, ordered
    # floordiv-trunc before mod-sign regardless of source order.
    src = "a = 5\nb = a % c\nd = 3\ne = a // d\n"
    summary = analyze_divmod_semantics(_line_map(1, 2, 3, 4), src)
    assert list(summary["risk_totals"].items()) == [
        (KIND_FLOORDIV_TRUNC, 1),
        (KIND_MOD_SIGN, 1),
    ]
    assert [(r["py_line"], r["kind"]) for r in summary["risks"]] == [
        (2, KIND_MOD_SIGN),
        (4, KIND_FLOORDIV_TRUNC),
    ]


def test_analyze_does_not_disturb_existing_fields():
    # Regression: the pass only adds divmod_hints, leaving prior annotations
    # (here strength/divzero placeholders) untouched.
    line_map = {1: {"c_lines": [1], "asm_lines": [], "color": "#000",
                    "strength_hints": [{"kind": "div-var", "message": "x"}],
                    "divzero_hints": [{"kind": "div-by-runtime", "message": "y"}]}}
    analyze_divmod_semantics(line_map, "a = c // d\n")
    assert line_map[1]["strength_hints"] == [{"kind": "div-var", "message": "x"}]
    assert line_map[1]["divzero_hints"] == [{"kind": "div-by-runtime", "message": "y"}]
    assert line_map[1]["divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_analyze_empty_line_map_still_reports_source_summary():
    summary = analyze_divmod_semantics({}, "a = c // d\n")
    assert summary["risk_totals"] == {KIND_FLOORDIV_TRUNC: 1}
    assert summary["risks"][0]["py_line"] == 1


# ─── End-to-end: /compile carries the divmod summary + matches real asm ──────

def _asm_for_line(body: dict, py_line: str) -> str:
    """Join the display-asm text lines that a Python line maps to."""
    mapping = body["line_map"][py_line]
    return "\n".join(body["asm_lines"][i - 1] for i in mapping["asm_lines"])


@needs_gcc
async def test_compile_response_includes_divmod_summary(client):
    r = await client.post("/compile", json={"code": "a = 10\nb = 3\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["divmod_summary"] is not None
    totals = body["divmod_summary"]["risk_totals"]
    assert totals.get(KIND_FLOORDIV_TRUNC) == 1
    assert body["line_map"]["3"]["divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    # Every mapped line exposes a divmod_hints list (empty where none fires).
    for mapping in body["line_map"].values():
        assert "divmod_hints" in mapping
        assert isinstance(mapping["divmod_hints"], list)


@needs_gcc
async def test_compile_floordiv_really_emits_idiv(client):
    # Ground the hint in reality: a runtime floor-divide must actually compile to
    # an `idiv` — exactly the instruction the hint points at.
    r = await client.post("/compile", json={"code": "a = 10\nb = 3\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    assert "idiv" in _asm_for_line(body, "3")


@needs_gcc
async def test_compile_mod_emits_idiv(client):
    # `%` is integer remainder — the same `idiv`, remainder read from %edx.
    r = await client.post("/compile", json={"code": "a = 10\nb = 3\nc = a % b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["divmod_hints"][0]["kind"] == KIND_MOD_SIGN
    assert "idiv" in _asm_for_line(body, "3")


@needs_gcc
async def test_compile_power_of_two_floordiv_flagged_but_no_idiv(client):
    # `a // 2` is strength-reduced to a shift (no idiv), yet the shift still
    # truncates toward zero, so the value still diverges from Python's floor for
    # a negative dividend: the hint must fire even though no `idiv` appears.
    r = await client.post("/compile", json={"code": "a = 20\nb = a // 2\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    asm = _asm_for_line(body, "2")
    assert "idiv" not in asm
    assert "sar" in asm  # the arithmetic-shift strength reduction


@needs_gcc
async def test_compile_true_division_is_not_flagged(client):
    # Python `/` is float division but the transpiler emits integer `/`; that is
    # the int-vs-float lesson, out of scope here, so this pass stays quiet.
    r = await client.post("/compile", json={"code": "a = 10\nb = a / 2\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["divmod_hints"] == []
    assert body["divmod_summary"]["risk_totals"] == {}


@needs_gcc
async def test_compile_no_division_has_empty_divmod_summary(client):
    r = await client.post("/compile", json={"code": "x = 1\nprint(x)\n"})
    assert r.status_code == 200
    summary = r.json()["divmod_summary"]
    assert summary["risk_totals"] == {}
    assert summary["risks"] == []


@needs_gcc
async def test_compile_divmod_coexists_with_strength_and_divzero(client):
    # A runtime floor-divide line carries THREE hints on the same idiv: strength
    # `div-var` (cost lens), divzero `div-by-runtime` (crash lens), and divmod
    # `floordiv-trunc` (value lens). The three passes must not clobber each other.
    r = await client.post("/compile", json={"code": "a = 10\nb = 3\nc = a // b\n"})
    assert r.status_code == 200
    mapping = r.json()["line_map"]["3"]
    assert any(h["kind"] == "div-var" for h in mapping["strength_hints"])
    assert any(h["kind"] == "div-by-runtime" for h in mapping["divzero_hints"])
    assert any(h["kind"] == KIND_FLOORDIV_TRUNC for h in mapping["divmod_hints"])
