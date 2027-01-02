"""
Floor-division & modulo sign-semantics hints — a source-level companion to the
asm-scan passes, and the third lens on the same `//` / `%` that
:mod:`app.strength` and :mod:`app.divzero` already examine.

Where :mod:`app.strength` reads a divide through the *cost* lens (a runtime
divisor is a real, costly ``idiv``; a power-of-two divisor is a cheap shift) and
:mod:`app.divzero` reads it through the *crash* lens (an ``idiv`` by zero faults
with SIGFPE), this pass reads it through the **value-semantics** lens: even when
the divisor is nonzero and the cost is acceptable, the compiled program can
return a *different number* than the Python it was transpiled from.

The teachable, dangerous fact (mission pillar 2 — spot the *bug behind the
assembly*):

  * ``transpiler.py`` lowers Python ``//`` (floor division) and ``%`` (modulo) to
    the C operators ``/`` and ``%`` (see ``transpiler.py`` expression lowering).
  * But C integer division is defined differently from Python's:
      - Python ``//`` **floors** toward negative infinity; C ``/`` **truncates**
        toward zero. ``-7 // 2`` is ``-4`` in Python but ``-3`` in the emitted
        C/asm.
      - Python ``%`` takes the sign of the **divisor**; C ``%`` takes the sign of
        the **dividend**. ``-7 % 2`` is ``1`` in Python but ``-1`` in the emitted
        C/asm.
  * So for operands of opposite sign the transpiled program silently disagrees
    with the Python it came from — a classic, dangerous Python→C porting bug that
    this transpiler itself introduces. (Verified against ``gcc -O0 -m32`` and
    CPython: ``-7 // 2 == -4`` / ``-7 / 2 == -3``; ``-7 % 2 == 1`` / ``-7 % 2 ==
    -1`` in C.)

So the very same ``//`` / ``%`` that looks like a faithful translation produces a
different value in the compiled asm, and the hint points the learner straight at
the ``idiv`` the line became (pillar 1: concrete Python→asm mapping) and names
the divergence to distrust (pillar 2).

Two kinds are flagged (ordered for a stable listing):

  * ``floordiv-trunc`` — a ``//`` whose emitted C ``/`` truncates toward zero
    instead of flooring. The quotient is read out of ``%eax`` after the ``idiv``
    (or, for a power-of-two divisor, the ``sar`` + sign-bias fixup the strength
    pass describes — which already implements C truncation, not Python's floor).
  * ``mod-sign`` — a ``%`` whose emitted C ``%`` takes the sign of the dividend
    instead of the divisor. The remainder is read out of ``%edx`` after the same
    ``idiv``.

Coexistence with the sibling passes: a runtime ``a // b`` line now carries three
hints — ``strength.div-var`` (cost), ``divzero.div-by-runtime`` (crash), and this
pass's ``floordiv-trunc`` (value) — the established "same instruction, many
lenses" design. A power-of-two divide (``a // 2``) carries ``strength.div-pow2``
(it is a cheap shift) *and* this pass's ``floordiv-trunc`` (that shift still
truncates, so it still disagrees with Python's floor for a negative dividend).

Scope (deliberately tight, mirroring ``strength.py`` / ``divzero.py`` /
``overflow.py``):

  * Only ``//`` (``ast.FloorDiv``) and ``%`` (``ast.Mod``) are considered — the
    two operators whose *integer* Python semantics differ from C's. Python true
    division ``/`` (``ast.Div``) is **out of scope**: Python ``/`` is float
    division but the transpiler emits integer ``/``, which is an int-vs-float
    lesson distinct from the sign/rounding lesson here.
  * A **fully constant** expression (``-7 // 2``, ``6 % 4``) is folded by gcc, so
    no ``idiv`` reaches the asm pane; it is left unflagged, exactly like the
    sibling passes. A hint fires only when at least one operand is a genuine
    runtime value.
  * Sign/value-range analysis is intentionally NOT attempted: this pass does not
    try to prove that the operands are always non-negative (which would make the
    result match Python). ``floordiv-trunc`` / ``mod-sign`` is a "this line's
    result *can* diverge from Python for negative operands" risk flag, not a proof
    of a live bug — the same quiet-signal philosophy as the other source-level
    passes.

Hints are derived from the AST, not the assembly, so they are stable across gcc
versions and never fire on a folded constant expression where no instruction
reaches the pane at all.
"""
import ast
from typing import Dict, List, Optional, Tuple

# ── Risk kinds ───────────────────────────────────────────────────────────────
#
# Two kinds, ordered for a stable per-line and summary listing. The message is
# the teaching payload; the kind is the stable machine-readable label the
# frontend groups / marks by.
KIND_FLOORDIV_TRUNC = "floordiv-trunc"  # a // b  (C `/` truncates toward zero, not floor)
KIND_MOD_SIGN = "mod-sign"              # a % b   (C `%` sign follows dividend, not divisor)

# Stable display / serialisation order (mirrors the ordered maps in the sibling
# passes). Floor division is listed before modulo.
_KIND_ORDER = {KIND_FLOORDIV_TRUNC: 0, KIND_MOD_SIGN: 1}

_MSG_FLOORDIV_TRUNC = (
    "Python's `//` floors toward negative infinity, but this transpiler emits a "
    "C `int` divide (`/`), which truncates toward zero. For operands of opposite "
    "sign the two disagree: `-7 // 2` is -4 in Python but -3 in the compiled "
    "C/asm. A runtime divisor compiles to an `idiv` (quotient in %eax); a constant "
    "divisor is strength-reduced to a shift or a magic-number multiply — either "
    "way the result is C truncation, not Python's floor. Re-derive the floor if a "
    "negative operand is possible."
)

_MSG_MOD_SIGN = (
    "Python's `%` result takes the sign of the divisor, but this transpiler emits "
    "a C `int` remainder (`%`), which takes the sign of the dividend. For operands "
    "of opposite sign the two disagree: `-7 % 2` is 1 in Python but -1 in the "
    "compiled C/asm. A runtime divisor computes the remainder with an `idiv` "
    "(result in %edx); a constant divisor is strength-reduced (shifts + bitwise "
    "AND, or a magic-number multiply) — either way the sign follows the dividend, "
    "not the divisor. Don't assume the C `%` behaves like Python's for negatives."
)


def _is_constant_expr(node: ast.expr) -> bool:
    """True if ``node`` is known at compile time: a literal, a unary op on a
    constant expression, or an arithmetic combination of constant expressions.

    Mirrors ``divzero._is_constant_expr`` / ``overflow._is_constant_expr``. Used
    to tell a genuinely *runtime* operation (one whose operands involve a name,
    call, or subscript) from a fully constant one that gcc folds to an immediate
    — no ``idiv`` reaches the asm pane for the folded case, so there is nothing to
    point the hint at, exactly like the sibling passes.
    """
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd, ast.Invert)):
        return _is_constant_expr(node.operand)
    if isinstance(node, ast.BinOp):
        return _is_constant_expr(node.left) and _is_constant_expr(node.right)
    return False


def risk_for_binop(node: ast.BinOp) -> Optional[Tuple[str, str]]:
    """Return ``(kind, message)`` for a single binary-operation node, or ``None``.

    Pure and side-effect free so it can be unit-tested without gcc or the AST
    walk. The rules:

    * Not a ``FloorDiv`` / ``Mod`` → ``None`` (``Div``/``Mult``/``Add``/``Sub``
      are out of scope; true division is an int-vs-float lesson, not this one).
    * A **fully constant** ``//`` / ``%`` (``-7 // 2``, ``6 % 4``) → ``None``: gcc
      folds it, so no ``idiv`` reaches the pane — nothing to point at.
    * A ``//`` with at least one runtime operand → ``floordiv-trunc``.
    * A ``%`` with at least one runtime operand → ``mod-sign``.
    """
    if not isinstance(node.op, (ast.FloorDiv, ast.Mod)):
        return None
    if _is_constant_expr(node):
        # Folded at compile time — no instruction reaches the asm pane.
        return None
    if isinstance(node.op, ast.FloorDiv):
        return (KIND_FLOORDIV_TRUNC, _MSG_FLOORDIV_TRUNC)
    return (KIND_MOD_SIGN, _MSG_MOD_SIGN)


def collect_divmod_risks(python_source: str) -> Dict[int, List[dict]]:
    """Walk ``python_source`` and return ``{py_lineno: [ {kind, message}, ... ]}``.

    Every ``BinOp`` in the tree is classified by :func:`risk_for_binop` and, when
    it yields a risk, attributed to the operation's source line. Multiple hits of
    the *same kind* on one line are de-duplicated (``a // b + c // d`` reports a
    single ``floordiv-trunc`` entry, keeping the first message) so the signal
    stays quiet; distinct kinds on one line are both kept, ordered by
    ``_KIND_ORDER`` (floor division before modulo).

    A syntax error yields an empty map rather than raising — defensive only,
    since this runs after a successful transpile, whose parse has already
    succeeded.
    """
    try:
        tree = ast.parse(python_source)
    except SyntaxError:
        return {}

    # line -> {kind: message}, preserving first-seen message per (line, kind).
    per_line: Dict[int, Dict[str, str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.BinOp):
            continue
        risk = risk_for_binop(node)
        if risk is None:
            continue
        kind, message = risk
        line = getattr(node, "lineno", None)
        if line is None:
            continue
        per_line.setdefault(line, {}).setdefault(kind, message)

    result: Dict[int, List[dict]] = {}
    for line, kinds in per_line.items():
        ordered = sorted(kinds.items(), key=lambda kv: _KIND_ORDER.get(kv[0], 99))
        result[line] = [{"kind": k, "message": m} for k, m in ordered]
    return result


def analyze_divmod_semantics(
    line_map: Dict[int, dict],
    python_source: str,
) -> dict:
    """Annotate each ``line_map`` entry with a ``divmod_hints`` list and return a
    program-wide summary. Mutates ``line_map`` in place.

    Like :func:`app.divzero.analyze_divzero`, :func:`app.overflow.analyze_overflow`
    and :func:`app.strength.analyze_strength`, this pass keys off the Python source
    line number (the ``line_map`` key), so it needs no assembly. Every mapped line
    receives a ``divmod_hints`` list (empty when the line has no flagged ``//`` /
    ``%``), mirroring how the other passes always attach their field.

    The returned summary is::

        {
          "risk_totals": {kind: number_of_lines_with_that_kind, ...},  # ordered
          "risks":       [{"py_line": n, "kind": k, "message": m}, ...],
        }

    ``risk_totals`` omits zero entries and is ordered by kind; ``risks`` is
    ordered by ``(py_line, kind)``. The summary is built from every flagged line
    in the source, so a risk on a line that never reached ``line_map`` (rare) is
    still reported.
    """
    risks_by_line = collect_divmod_risks(python_source)

    # Attach the per-line list to every mapped line (empty list when none).
    for py_line, mapping in line_map.items():
        mapping["divmod_hints"] = risks_by_line.get(py_line, [])

    totals: Dict[str, int] = {}
    flat: List[dict] = []
    for py_line, risks in risks_by_line.items():
        for r in risks:
            totals[r["kind"]] = totals.get(r["kind"], 0) + 1
            flat.append({"py_line": py_line, "kind": r["kind"], "message": r["message"]})

    risk_totals = {
        kind: totals[kind]
        for kind in sorted(totals, key=lambda k: _KIND_ORDER.get(k, 99))
    }
    flat.sort(key=lambda r: (r["py_line"], _KIND_ORDER.get(r["kind"], 99)))
    return {"risk_totals": risk_totals, "risks": flat}
