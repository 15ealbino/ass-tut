"""
Tests for the division-by-zero-risk-hints feature (feat/div-by-zero-hints).

Where the strength pass reads a divide through the *cost* lens (a runtime
divisor is a real, costly `idiv`) and the overflow pass reads a multiply through
the *overflow* lens, this pass reads a divide through the *crash* lens: Python's
`//` and `%` raise a catchable ZeroDivisionError on a zero divisor, but the C
`int` divide this transpiler emits lowers to a single `idiv`, and `idiv` by zero
is a CPU divide-error (#DE) the kernel turns into SIGFPE — the process dies with
nothing to catch (CWE-369, a one-instruction denial of service).

Two kinds are flagged:
  * div-zero-const  — a constant zero divisor (`a // 0`, `a % 0`) — a guaranteed
    fault that gcc itself warns about yet still emits the faulting `idiv` for;
  * div-by-runtime  — a runtime divisor (`a // b`, `a % xs[i]`) that may be zero.

Two layers, mirroring test_overflow.py:
  * Pure-function unit tests for `risk_for_binop` / `collect_divzero_risks` /
    `analyze_divzero` — no gcc, no assembly needed (the pass is source-driven).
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

from app.divzero import (
    KIND_DIV_BY_RUNTIME,
    KIND_DIV_ZERO_CONST,
    analyze_divzero,
    collect_divzero_risks,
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
        # ── a runtime divisor: a name, call, subscript, or expression ──
        "a / b",
        "a // b",
        "a % b",
        "total // count",
        "n % divisor",
        "a // f(x)",        # a call result can be zero
        "a % xs[i]",        # a subscript can be zero
        "a // (b - c)",     # a nested runtime expression can be zero
    ],
)
def test_risk_for_binop_fires_on_runtime_divisor(expr):
    risk = risk_for_binop(_binop(expr))
    assert risk is not None, f"expected a risk for {expr!r}"
    assert risk[0] == KIND_DIV_BY_RUNTIME
    assert risk[1] and isinstance(risk[1], str)


@pytest.mark.parametrize(
    "expr",
    [
        # ── a constant ZERO divisor: a guaranteed fault ──
        "a / 0",
        "a // 0",
        "a % 0",
        "a // -0",          # -0 is still zero
        "a // +0",
    ],
)
def test_risk_for_binop_fires_on_constant_zero(expr):
    risk = risk_for_binop(_binop(expr))
    assert risk is not None, f"expected a risk for {expr!r}"
    assert risk[0] == KIND_DIV_ZERO_CONST


@pytest.mark.parametrize(
    "expr",
    [
        # ── a NONZERO constant divisor: can never be zero, not flagged ──
        "a / 2",
        "a // 4",
        "a % 8",
        "a // 3",
        "a // -5",
        "a // (2 * 3)",     # a folded nonzero constant divisor
        # ── not a division at all ──
        "a * b",
        "a + b",
        "a - b",
        "a * 0",            # multiply by zero is not a divide-by-zero
        # ── both operands constant: folded at compile time (nonzero divisor) ──
        "6 // 2",
        "10 % 3",
    ],
)
def test_risk_for_binop_silent(expr):
    assert risk_for_binop(_binop(expr)) is None


def test_runtime_message_names_idiv_and_sigfpe():
    _, message = risk_for_binop(_binop("a // b"))
    assert "idiv" in message
    assert "SIGFPE" in message
    assert "CWE-369" in message


def test_const_zero_message_names_idiv_and_the_fault():
    _, message = risk_for_binop(_binop("a // 0"))
    assert "idiv" in message
    assert "SIGFPE" in message


# ─── Unit: collect_divzero_risks (pure, no gcc) ──────────────────────────────

def test_collect_attributes_runtime_divisor_to_its_line():
    src = "a = 3\nb = 4\nc = a // b\n"
    risks = collect_divzero_risks(src)
    assert risks[3][0]["kind"] == KIND_DIV_BY_RUNTIME
    # Non-division lines are not flagged.
    assert 1 not in risks and 2 not in risks


def test_collect_attributes_const_zero_to_its_line():
    src = "a = 3\nb = a % 0\n"
    risks = collect_divzero_risks(src)
    assert risks[2][0]["kind"] == KIND_DIV_ZERO_CONST


def test_collect_modulo_runtime_divisor():
    src = "x = 10\ny = x % n\n"
    risks = collect_divzero_risks(src)
    assert risks[2][0]["kind"] == KIND_DIV_BY_RUNTIME


def test_collect_nonzero_constant_divisor_is_silent():
    # A nonzero constant divisor can never be zero — the cost story is the
    # strength pass's lane, not a crash risk here.
    assert collect_divzero_risks("x = 7\ny = x // 4\nz = x % 8\n") == {}


def test_collect_multiply_is_silent():
    # Multiplication has no divide-by-zero semantics (that is the overflow lane).
    assert collect_divzero_risks("a = 2\nb = 3\nc = a * b\n") == {}


def test_collect_dedupes_same_kind_per_line():
    # Two runtime divides on one line collapse to a single div-by-runtime entry.
    risks = collect_divzero_risks("z = a // b + c % d\n")
    assert len(risks[1]) == 1
    assert risks[1][0]["kind"] == KIND_DIV_BY_RUNTIME


def test_collect_keeps_distinct_kinds_on_one_line_in_order():
    # One line with both a const-zero divide and a runtime divide: both kinds
    # kept, ordered div-zero-const before div-by-runtime.
    kinds = [r["kind"] for r in collect_divzero_risks("z = a // 0 + c // d\n")[1]]
    assert kinds == [KIND_DIV_ZERO_CONST, KIND_DIV_BY_RUNTIME]


def test_collect_finds_divide_nested_in_constructs():
    # The walk covers the whole tree: a divide inside a function / loop body is
    # flagged at its own line.
    src = "def mean(total, n):\n    for _ in range(1):\n        m = total // n\n    return m\n"
    risks = collect_divzero_risks(src)
    assert risks[3][0]["kind"] == KIND_DIV_BY_RUNTIME


def test_collect_empty_for_no_division():
    assert collect_divzero_risks("x = 1\ny = x + 2\nprint(y)\n") == {}


def test_collect_constant_division_is_not_flagged():
    # A fully constant divide is folded by gcc; the divisor (2) is nonzero.
    assert collect_divzero_risks("x = 6 // 2\n") == {}


def test_collect_syntax_error_returns_empty():
    # Defensive: a parse failure yields no risks rather than raising.
    assert collect_divzero_risks("def (:\n") == {}


# ─── Unit: analyze_divzero (pure, no gcc) ────────────────────────────────────

def _line_map(*linenos):
    return {n: {"c_lines": [n], "asm_lines": [], "color": "#000"} for n in linenos}


def test_analyze_annotates_line_map_and_summary():
    src = "a = 10\nb = 2\nc = a // b\n"
    line_map = _line_map(1, 2, 3)
    summary = analyze_divzero(line_map, src)

    # Per-line annotation.
    assert line_map[3]["divzero_hints"][0]["kind"] == KIND_DIV_BY_RUNTIME
    # Program-wide summary.
    assert summary["risk_totals"] == {KIND_DIV_BY_RUNTIME: 1}
    assert [r["py_line"] for r in summary["risks"]] == [3]


def test_analyze_unflagged_lines_get_empty_list():
    # Every mapped line gets a divzero_hints list, empty when nothing fires.
    line_map = _line_map(1, 2)
    analyze_divzero(line_map, "x = 1\ny = x + 2\n")
    assert line_map[1]["divzero_hints"] == []
    assert line_map[2]["divzero_hints"] == []


def test_analyze_risk_totals_ordered_and_zero_omitted():
    # A const-zero divide (line 2) and a runtime divide (line 4): both kinds
    # present, ordered div-zero-const before div-by-runtime.
    src = "a = 5\nb = a // 0\nc = 3\nd = a // c\n"
    summary = analyze_divzero(_line_map(1, 2, 3, 4), src)
    assert list(summary["risk_totals"].items()) == [
        (KIND_DIV_ZERO_CONST, 1),
        (KIND_DIV_BY_RUNTIME, 1),
    ]
    assert [(r["py_line"], r["kind"]) for r in summary["risks"]] == [
        (2, KIND_DIV_ZERO_CONST),
        (4, KIND_DIV_BY_RUNTIME),
    ]


def test_analyze_does_not_disturb_existing_fields():
    # Regression: the pass only adds divzero_hints, leaving prior annotations
    # (here strength/overflow placeholders) untouched.
    line_map = {1: {"c_lines": [1], "asm_lines": [], "color": "#000",
                    "strength_hints": [{"kind": "div-var", "message": "x"}],
                    "overflow_hints": []}}
    analyze_divzero(line_map, "a = c // d\n")
    assert line_map[1]["strength_hints"] == [{"kind": "div-var", "message": "x"}]
    assert line_map[1]["overflow_hints"] == []
    assert line_map[1]["divzero_hints"][0]["kind"] == KIND_DIV_BY_RUNTIME


def test_analyze_empty_line_map_still_reports_source_summary():
    summary = analyze_divzero({}, "a = c // d\n")
    # No mapped lines to annotate, but the source-level summary still reports it.
    assert summary["risk_totals"] == {KIND_DIV_BY_RUNTIME: 1}
    assert summary["risks"][0]["py_line"] == 1


# ─── End-to-end: /compile carries the divzero summary + matches real asm ─────

def _asm_for_line(body: dict, py_line: str) -> str:
    """Join the display-asm text lines that a Python line maps to."""
    mapping = body["line_map"][py_line]
    return "\n".join(body["asm_lines"][i - 1] for i in mapping["asm_lines"])


@needs_gcc
async def test_compile_response_includes_divzero_summary(client):
    r = await client.post("/compile", json={"code": "a = 10\nb = 2\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["divzero_summary"] is not None
    totals = body["divzero_summary"]["risk_totals"]
    assert totals.get(KIND_DIV_BY_RUNTIME) == 1
    # The flagged line carries the hint inline too.
    assert body["line_map"]["3"]["divzero_hints"][0]["kind"] == KIND_DIV_BY_RUNTIME
    # Every mapped line exposes a divzero_hints list (empty where none fires).
    for mapping in body["line_map"].values():
        assert "divzero_hints" in mapping
        assert isinstance(mapping["divzero_hints"], list)


@needs_gcc
async def test_compile_runtime_divisor_really_emits_idiv(client):
    # Ground the hint in reality: a runtime divisor must actually compile to an
    # `idiv` — exactly the instruction the hint points at.
    r = await client.post("/compile", json={"code": "a = 10\nb = 2\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["divzero_hints"][0]["kind"] == KIND_DIV_BY_RUNTIME
    asm = _asm_for_line(body, "3")
    assert "idiv" in asm


@needs_gcc
async def test_compile_modulo_runtime_divisor_emits_idiv(client):
    # `%` is integer remainder — the same faulting `idiv`, result in %edx.
    r = await client.post("/compile", json={"code": "a = 10\nb = 3\nc = a % b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["divzero_hints"][0]["kind"] == KIND_DIV_BY_RUNTIME
    asm = _asm_for_line(body, "3")
    assert "idiv" in asm


@needs_gcc
async def test_compile_constant_zero_divisor_is_flagged_and_compiles(client):
    # `a // 0` is a guaranteed fault; gcc warns (-Wdiv-by-zero) but still
    # compiles, so the request succeeds and the line is flagged div-zero-const.
    r = await client.post("/compile", json={"code": "a = 5\nb = a // 0\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["divzero_hints"][0]["kind"] == KIND_DIV_ZERO_CONST
    assert body["divzero_summary"]["risk_totals"].get(KIND_DIV_ZERO_CONST) == 1


@needs_gcc
async def test_compile_nonzero_constant_divisor_is_not_flagged(client):
    # `a // 4` is a strength-reduced shift (the strength pass's lane) and can
    # never be zero; the divzero pass must stay quiet on a nonzero constant.
    r = await client.post("/compile", json={"code": "a = 20\nb = a // 4\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["divzero_hints"] == []
    assert body["divzero_summary"]["risk_totals"] == {}


@needs_gcc
async def test_compile_no_division_has_empty_divzero_summary(client):
    r = await client.post("/compile", json={"code": "x = 1\nprint(x)\n"})
    assert r.status_code == 200
    summary = r.json()["divzero_summary"]
    assert summary["risk_totals"] == {}
    assert summary["risks"] == []


@needs_gcc
async def test_compile_divzero_coexists_with_strength_div_var(client):
    # A runtime-divisor line carries BOTH a strength `div-var` hint (cost lens)
    # and a divzero `div-by-runtime` hint (crash lens) — the two passes describe
    # the same `idiv` from different angles and must not clobber each other.
    r = await client.post("/compile", json={"code": "a = 10\nb = 2\nc = a // b\n"})
    assert r.status_code == 200
    mapping = r.json()["line_map"]["3"]
    assert any(h["kind"] == "div-var" for h in mapping["strength_hints"])
    assert any(h["kind"] == KIND_DIV_BY_RUNTIME for h in mapping["divzero_hints"])
