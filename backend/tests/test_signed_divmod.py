"""
Tests for the signed floor-division / modulo semantics feature
(feat/signed-divmod-hints).

Where the strength pass teaches *cost* (a `//` by a power of two is a cheap shift,
a `//` by a runtime value is a costly `idiv`) and the divzero pass teaches *crash*
(an `idiv` by zero faults), this pass teaches a silent *correctness* divergence:
the C integer division the transpiler emits rounds differently from Python.

Verified against the app's real build (`gcc -O0 -m32`):

  * `-7 // 2`  == -4 in Python (floor toward −∞) but the emitted C `-7 / 2`
    truncates toward zero to -3.
  * `-7 % 3`   == 2 in Python (sign of the divisor) but the emitted C `-7 % 3`
    takes the sign of the dividend, giving -1.

Three layers, mirroring test_strength_hints.py:
  * Pure-function unit tests for `hint_for_binop` / `collect_divergences` /
    `analyze_signed_divmod` — no gcc, no assembly needed (the pass is
    source-driven).
  * End-to-end `/compile` tests that exercise the real transpiler + gcc pipeline
    and assert both that the summary reaches the API and that the asm the hint
    describes (the truncating `idiv`, or the `sar` for a power-of-two divisor) is
    actually what gcc emits.
  * A compile-AND-run divergence proof: it builds a tiny `-m32` program and runs
    it, asserting C truly yields the truncating / dividend-signed answer while
    Python yields the floor / divisor-signed one — grounding the hint's claim in
    an executed binary, not just a message string.

The e2e tests skip automatically if gcc (with -m32 support) is missing, and the
run-divergence proof additionally skips if 32-bit binaries cannot be executed, so
the suite still passes in a toolchain-less environment.
"""
import ast
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from app.signed_divmod import (
    KIND_FLOORDIV_TRUNC,
    KIND_MOD_SIGN,
    analyze_signed_divmod,
    collect_divergences,
    hint_for_binop,
)

# asyncio_mode=auto (pytest.ini) auto-detects the async e2e tests; the sync unit
# tests below need no marker.


# ─── gcc availability guards (mirror the real pipeline's requirements) ───────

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


def _gcc_m32_can_run() -> bool:
    """True if a 32-bit binary both compiles and *executes* here — needed for the
    divergence proof, which runs the program to read its printed result."""
    if not _gcc_m32_available():
        return False
    try:
        with tempfile.TemporaryDirectory() as d:
            exe = Path(d) / "probe"
            c = subprocess.run(
                ["gcc", "-m32", "-O0", "-x", "c", "-o", str(exe), "-"],
                input='#include <stdio.h>\nint main(){printf("%d", -7/2);return 0;}',
                capture_output=True, text=True, timeout=15,
            )
            if c.returncode != 0:
                return False
            r = subprocess.run([str(exe)], capture_output=True, text=True, timeout=10)
            return r.returncode == 0 and r.stdout.strip() == "-3"
    except Exception:
        return False


needs_gcc = pytest.mark.skipif(
    not _gcc_m32_available(), reason="gcc with -m32 support not available"
)
needs_gcc_run = pytest.mark.skipif(
    not _gcc_m32_can_run(), reason="cannot execute 32-bit binaries here"
)


# ─── Unit: hint_for_binop (pure, no gcc) ─────────────────────────────────────

def _binop(expr: str) -> ast.BinOp:
    """Parse a single expression string into its top-level BinOp node."""
    node = ast.parse(expr, mode="eval").body
    assert isinstance(node, ast.BinOp), f"{expr!r} is not a BinOp"
    return node


@pytest.mark.parametrize(
    "expr,kind",
    [
        # ── floor division with at least one runtime operand ──
        ("a // b", KIND_FLOORDIV_TRUNC),
        ("n // 2", KIND_FLOORDIV_TRUNC),          # pow2 divisor, runtime dividend
        ("n // 3", KIND_FLOORDIV_TRUNC),          # non-pow2 constant divisor
        ("10 // n", KIND_FLOORDIV_TRUNC),         # runtime divisor
        ("(a + 1) // 2", KIND_FLOORDIV_TRUNC),    # runtime nested dividend
        ("xs[i] // k", KIND_FLOORDIV_TRUNC),      # subscript operand
        # ── modulo with at least one runtime operand ──
        ("a % b", KIND_MOD_SIGN),
        ("n % 2", KIND_MOD_SIGN),
        ("n % 3", KIND_MOD_SIGN),
        ("10 % n", KIND_MOD_SIGN),
    ],
)
def test_hint_for_binop_fires(expr, kind):
    hint = hint_for_binop(_binop(expr))
    assert hint is not None, f"expected a hint for {expr!r}"
    assert hint[0] == kind
    assert hint[1] and isinstance(hint[1], str)


@pytest.mark.parametrize(
    "expr",
    [
        # ── fully constant //,% : folded at compile time, no idiv in the asm ──
        "7 // 2",
        "16 // 4",
        "10 % 3",
        "(-7) // 2",            # a folded negative — diverges, but no instruction
        "-7 % 3",
        "(1 + 2) // (3 * 1)",   # nested but all-constant → folded
        # ── operators this pass deliberately ignores ──
        "a / b",                # true division: a *type* divergence, out of scope
        "10 / n",
        "a * b",
        "a + b",
        "a - b",
        "a << 2",
        "a & 7",
    ],
)
def test_hint_for_binop_silent(expr):
    assert hint_for_binop(_binop(expr)) is None


def test_true_division_is_never_flagged_even_with_runtime_operands():
    # `/` is explicitly out of scope (its divergence is float-vs-int, a separate
    # lesson); only `//` and `%` are this pass's concern.
    assert hint_for_binop(_binop("a / b")) is None
    assert hint_for_binop(_binop("total / count")) is None


def test_floordiv_message_names_floor_vs_truncate_and_the_example():
    _, message = hint_for_binop(_binop("a // b"))
    assert "floor" in message
    assert "truncate" in message or "truncates" in message
    assert "-7 // 2" in message          # the canonical divergence example
    assert "idiv" in message


def test_mod_message_names_divisor_vs_dividend_sign():
    _, message = hint_for_binop(_binop("a % b"))
    assert "DIVISOR" in message
    assert "DIVIDEND" in message
    assert "-7 % 3" in message


# ─── Unit: collect_divergences (pure, no gcc) ────────────────────────────────

def test_collect_attributes_to_source_lines():
    src = "x = a // b\ny = n % 3\nz = p + q\n"
    hints = collect_divergences(src)
    assert hints[1][0]["kind"] == KIND_FLOORDIV_TRUNC
    assert hints[2][0]["kind"] == KIND_MOD_SIGN
    assert 3 not in hints  # a plain add is not flagged


def test_collect_dedupes_same_kind_per_line():
    # Two floor-divides on one line collapse to a single floordiv-trunc entry so
    # the signal stays quiet.
    hints = collect_divergences("w = a // b + c // d\n")
    assert len(hints[1]) == 1
    assert hints[1][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_collect_keeps_distinct_kinds_on_one_line_in_order():
    # A line with both a floor-divide and a modulo keeps both, ordered
    # floordiv-trunc before mod-sign.
    hints = collect_divergences("r = a // b + c % d\n")
    kinds = [h["kind"] for h in hints[1]]
    assert kinds == [KIND_FLOORDIV_TRUNC, KIND_MOD_SIGN]


def test_collect_finds_arithmetic_inside_nested_constructs():
    # The walk is over the whole tree, so a `//` inside a loop / function body is
    # flagged at its own line.
    src = "def f(n):\n    for i in range(n):\n        y = i // 2\n    return y\n"
    hints = collect_divergences(src)
    assert 3 in hints
    assert hints[3][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_collect_empty_for_no_floordiv_or_mod():
    assert collect_divergences("x = 1\ny = a * b\nprint(x)\n") == {}


def test_collect_syntax_error_returns_empty():
    # Defensive: a parse failure yields no hints rather than raising.
    assert collect_divergences("def (:\n") == {}


# ─── Unit: analyze_signed_divmod (pure, no gcc) ──────────────────────────────

def _line_map(*linenos):
    return {n: {"c_lines": [n], "asm_lines": [], "color": "#000"} for n in linenos}


def test_analyze_annotates_line_map_and_summary():
    src = "x = a // b\ny = n % 3\n"
    line_map = _line_map(1, 2)
    summary = analyze_signed_divmod(line_map, src)

    # Per-line annotation.
    assert line_map[1]["signed_divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    assert line_map[2]["signed_divmod_hints"][0]["kind"] == KIND_MOD_SIGN
    # Program-wide summary.
    assert summary["risk_totals"] == {KIND_FLOORDIV_TRUNC: 1, KIND_MOD_SIGN: 1}
    assert [r["py_line"] for r in summary["risks"]] == [1, 2]


def test_analyze_unflagged_lines_get_empty_list():
    # Every mapped line gets a signed_divmod_hints list, empty when nothing fires —
    # mirroring how the strength/overflow/divzero passes always attach their field.
    line_map = _line_map(1, 2)
    analyze_signed_divmod(line_map, "x = 1\ny = x + 2\n")
    assert line_map[1]["signed_divmod_hints"] == []
    assert line_map[2]["signed_divmod_hints"] == []


def test_analyze_risk_totals_ordered_and_zero_omitted():
    src = "a = x // y\nb = p // q\nc = z % w\n"
    summary = analyze_signed_divmod(_line_map(1, 2, 3), src)
    # floordiv-trunc counted twice, mod-sign once, ordered floordiv-trunc first.
    assert list(summary["risk_totals"].items()) == [
        (KIND_FLOORDIV_TRUNC, 2),
        (KIND_MOD_SIGN, 1),
    ]


def test_analyze_does_not_disturb_existing_fields():
    # Regression: the pass only adds signed_divmod_hints, leaving prior
    # annotations (here strength / divzero placeholders) untouched.
    line_map = {1: {"c_lines": [1], "asm_lines": [], "color": "#000",
                    "strength_hints": [{"kind": "div-var", "message": "x"}],
                    "divzero_hints": []}}
    analyze_signed_divmod(line_map, "x = a // b\n")
    assert line_map[1]["strength_hints"] == [{"kind": "div-var", "message": "x"}]
    assert line_map[1]["divzero_hints"] == []
    assert line_map[1]["signed_divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC


def test_analyze_empty_line_map():
    summary = analyze_signed_divmod({}, "x = a // b\n")
    # No mapped lines to annotate, but the source-level summary still reports it.
    assert summary["risk_totals"] == {KIND_FLOORDIV_TRUNC: 1}
    assert summary["risks"][0]["py_line"] == 1


# ─── End-to-end: /compile carries the summary + matches real asm ─────────────

def _asm_for_line(body: dict, py_line: str) -> str:
    """Join the display-asm text lines that a Python line maps to."""
    mapping = body["line_map"][py_line]
    return "\n".join(body["asm_lines"][i - 1] for i in mapping["asm_lines"])


@needs_gcc
async def test_compile_response_includes_signed_divmod_summary(client):
    r = await client.post("/compile", json={"code": "a = 20\nb = 6\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["signed_divmod_summary"] is not None
    totals = body["signed_divmod_summary"]["risk_totals"]
    assert totals.get(KIND_FLOORDIV_TRUNC) == 1
    # The flagged line carries the hint inline too.
    assert body["line_map"]["3"]["signed_divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    # Every mapped line exposes a signed_divmod_hints list (empty where none fires).
    for mapping in body["line_map"].values():
        assert "signed_divmod_hints" in mapping
        assert isinstance(mapping["signed_divmod_hints"], list)


@needs_gcc
async def test_compile_runtime_floordiv_really_emits_idiv(client):
    # Ground the floordiv-trunc hint: a runtime-divisor `//` compiles to the
    # truncating `idiv` the hint names.
    r = await client.post("/compile", json={"code": "a = 20\nb = 6\nc = a // b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["signed_divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    asm = _asm_for_line(body, "3")
    assert "idiv" in asm


@needs_gcc
async def test_compile_runtime_mod_really_emits_idiv(client):
    # The mod-sign hint names the `idiv` whose remainder (in %edx) is the C result.
    r = await client.post("/compile", json={"code": "a = 20\nb = 6\nc = a % b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["signed_divmod_hints"][0]["kind"] == KIND_MOD_SIGN
    asm = _asm_for_line(body, "3")
    assert "idiv" in asm


@needs_gcc
async def test_compile_pow2_floordiv_is_a_shift_not_idiv_but_still_flagged(client):
    # A power-of-two divisor is strength-reduced to a `sar` + sign-bias fixup (no
    # idiv) — yet it STILL diverges from Python's floor for negatives, so the hint
    # must fire here too. This is the subtle case: the asm looks like a clean
    # shift, but it truncates toward zero, not toward −∞.
    r = await client.post("/compile", json={"code": "a = 40\nb = a // 4\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["2"]["signed_divmod_hints"][0]["kind"] == KIND_FLOORDIV_TRUNC
    asm = _asm_for_line(body, "2")
    assert "sar" in asm or "shr" in asm
    assert "idiv" not in asm


@needs_gcc
async def test_compile_true_division_is_not_flagged(client):
    # `/` lowers to the same C int divide as `//` in this transpiler, but the pass
    # deliberately leaves it to the strength / divzero passes — no signed-divmod
    # hint on a `/` line.
    r = await client.post("/compile", json={"code": "a = 20\nb = 6\nc = a / b\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["line_map"]["3"]["signed_divmod_hints"] == []
    assert body["signed_divmod_summary"]["risk_totals"] == {}


@needs_gcc
async def test_compile_no_divmod_has_empty_summary(client):
    r = await client.post("/compile", json={"code": "x = 1\nprint(x)\n"})
    assert r.status_code == 200
    summary = r.json()["signed_divmod_summary"]
    assert summary["risk_totals"] == {}
    assert summary["risks"] == []


# ─── Divergence proof: compile AND run, Python vs the emitted C ──────────────

@needs_gcc_run
def test_emitted_c_floordiv_truncates_while_python_floors():
    # The heart of the lesson, grounded in an executed 32-bit binary: C's `-7 / 2`
    # (what the transpiler emits for `-7 // 2`) truncates toward zero to -3, while
    # Python's `-7 // 2` floors to -4. Same source operator, different answer.
    assert (-7 // 2) == -4                       # Python: floor toward −∞
    with tempfile.TemporaryDirectory() as d:
        exe = Path(d) / "fd"
        subprocess.run(
            ["gcc", "-m32", "-O0", "-x", "c", "-o", str(exe), "-"],
            input='#include <stdio.h>\nint main(){printf("%d", -7 / 2);return 0;}',
            capture_output=True, text=True, timeout=15, check=True,
        )
        out = subprocess.run([str(exe)], capture_output=True, text=True, timeout=10)
    assert out.stdout.strip() == "-3"            # C: truncate toward zero
    assert int(out.stdout.strip()) != (-7 // 2)  # they really diverge


@needs_gcc_run
def test_emitted_c_mod_follows_dividend_sign_while_python_follows_divisor():
    # C's `-7 % 3` takes the sign of the dividend → -1; Python's takes the sign of
    # the divisor → 2.
    assert (-7 % 3) == 2                          # Python: sign of divisor (+3)
    with tempfile.TemporaryDirectory() as d:
        exe = Path(d) / "md"
        subprocess.run(
            ["gcc", "-m32", "-O0", "-x", "c", "-o", str(exe), "-"],
            input='#include <stdio.h>\nint main(){printf("%d", -7 % 3);return 0;}',
            capture_output=True, text=True, timeout=15, check=True,
        )
        out = subprocess.run([str(exe)], capture_output=True, text=True, timeout=10)
    assert out.stdout.strip() == "-1"             # C: sign of dividend (-7)
    assert int(out.stdout.strip()) != (-7 % 3)    # they really diverge
