"""
Signed floor-division & modulo semantics hints — a source-level companion to the
asm-scan passes.

Where :mod:`app.strength` teaches *which arithmetic the compiler rewrites* (cost)
and :mod:`app.divzero` teaches *when a divide faults* (a crash), this pass teaches
a quieter, nastier thing: a **silent correctness divergence** the Python→C→asm
pipeline introduces for negative operands.

The teachable fact (mission pillar 2 — spot the *bug behind the assembly*):

  * **Floor division.** Python's ``//`` floors toward −∞. The C integer division
    this transpiler emits (``transpiler.py`` maps both ``/`` and ``//`` to C ``/``)
    *truncates toward zero* — that is what the ``idiv`` does, and what the
    ``sar`` + sign-bias fixup gcc emits for a power-of-two divisor at ``-O0``
    reproduces. They agree for non-negative operands but diverge once either side
    is negative::

        -7 // 2  ==  -4   in Python   (floor)
        -7  / 2  ==  -3   in C / here (truncate toward zero)

  * **Modulo.** Python's ``%`` result takes the sign of the **divisor**; C's ``%``
    (the remainder ``idiv`` leaves in ``%edx``) takes the sign of the **dividend**.
    The transpiler emits the C form, so::

        -7 % 3  ==  2    in Python   (sign of divisor, +3)
        -7 % 3  == -1    in C / here (sign of dividend, -7)

Both anchor the learner to the concrete ``idiv`` / shift their line became
(pillar 1 — a Python→asm anchor) and expose the bug that anchor hides (pillar 2 —
a wrong answer with *no error raised*, unlike the ``ZeroDivisionError`` the
divzero pass covers).

Scope (deliberately tight, mirroring ``strength.py`` / ``overflow.py``'s
quiet-signal design):

  * Only ``//`` (``FloorDiv``) and ``%`` (``Mod``) are flagged — the two operators
    whose *rounding/sign* rule differs between Python and C. True division ``/``
    also diverges (Python ``/`` yields a float; this transpiler truncates it to an
    ``int``), but that is a *type* divergence, a broader and separate lesson, and
    is intentionally left out of scope here.
  * A hint fires only when **at least one operand is a non-constant** runtime value
    — a name, call, subscript, or nested arithmetic — because that is the only way
    a negative operand (and therefore the divergence) can arise at run time. A
    fully constant expression (``7 // 2``, ``-7 % 3``) is folded by gcc at compile
    time: no ``idiv`` reaches the asm pane, so (like the strength / overflow
    passes) there is nothing to point at and no hint is emitted. The folded
    constant would *also* diverge, but teaching it on an instruction that does not
    exist would be dishonest; the runtime case is the one a learner must learn to
    spot in a disassembly.

Hints are derived from the AST, not the assembly, so they are stable across gcc
versions and never fire on a folded constant expression.
"""
import ast
from typing import Dict, List, Optional, Tuple

# ── Divergence kinds ──────────────────────────────────────────────────────────
#
# Two kinds, ordered for a stable per-line and summary listing. The message is
# the teaching payload; the kind is the stable machine-readable label the
# frontend groups / marks by.
KIND_FLOORDIV_TRUNC = "floordiv-trunc"  # // : Python floors (−∞) vs C truncates (→0)
KIND_MOD_SIGN = "mod-sign"              # %  : Python sign-of-divisor vs C sign-of-dividend

# Stable display / serialisation order (mirrors the ordered maps in app.strength /
# app.overflow / app.divzero).
_KIND_ORDER = {KIND_FLOORDIV_TRUNC: 0, KIND_MOD_SIGN: 1}

_MSG_FLOORDIV_TRUNC = (
    "Python's `//` floors toward −∞, but this transpiler lowers it to C integer "
    "division, which truncates toward zero — that is what the `idiv` does, and "
    "what the `sar` + sign-bias fixup gcc emits for a power-of-two divisor at -O0 "
    "reproduces. The two agree for non-negative operands but DIVERGE once either "
    "side is negative: `-7 // 2` is -4 in Python (floor) but -3 here (truncate), "
    "with no error raised. When you read the truncating divide in the asm, "
    "remember Python would have rounded the other way."
)

_MSG_MOD_SIGN = (
    "Python's `%` result takes the sign of the DIVISOR, but C's `%` — the "
    "remainder the `idiv` on this line leaves in `%edx` — takes the sign of the "
    "DIVIDEND, and this transpiler emits the C form. They agree for non-negative "
    "operands but DIVERGE when a sign is negative: `-7 % 3` is 2 in Python but -1 "
    "here, and `7 % -3` is -2 in Python but 1 here — a wrong answer with no error "
    "raised. The `idiv` produces the C remainder, not Python's."
)


def _is_constant_expr(node: ast.expr) -> bool:
    """True if ``node`` is known at compile time: a literal, a unary op on a
    constant expression, or an arithmetic combination of constant expressions.

    Mirrors :func:`app.overflow._is_constant_expr`. A bare ``ast.Constant`` (``4``)
    is constant; so is a unary ``+``/``-``/``~`` on one (``-4``), and a *nested*
    all-constant expression (``6 // 2``, ``10 % 4``) that the parser leaves as a
    ``BinOp`` rather than folding. Recursing into ``BinOp`` operands lets a mixed
    expression like ``n // (2 * 1)`` be read as the runtime-operand divide it
    really is, while a fully folded ``(-7) % (1 + 2)`` is correctly treated as
    constant and left un-hinted (gcc folds it; no `idiv` reaches the asm).
    """
    if isinstance(node, ast.Constant):
        return True
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd, ast.Invert)):
        return _is_constant_expr(node.operand)
    if isinstance(node, ast.BinOp):
        return _is_constant_expr(node.left) and _is_constant_expr(node.right)
    return False


def hint_for_binop(node: ast.BinOp) -> Optional[Tuple[str, str]]:
    """Return ``(kind, message)`` for a single binary-operation node, or ``None``.

    Pure and side-effect free so it can be unit-tested without gcc or the AST
    walk. The rules mirror the Python-vs-C rounding/sign divergence:

    * ``FloorDiv`` (``//``) with **at least one non-constant operand** →
      ``floordiv-trunc`` (Python floors, the emitted C divide truncates).
    * ``Mod`` (``%``) with **at least one non-constant operand** → ``mod-sign``
      (Python's remainder follows the divisor's sign, C's follows the dividend's).
    * Either operator with **both operands constant** → ``None``: gcc folds it at
      compile time, so no ``idiv`` reaches the asm and there is nothing to anchor a
      hint to (the folded value would diverge too, but the instruction does not
      exist to point at).
    * Any other operator (``+``, ``-``, ``*``, ``/`` true-division, ...) → ``None``.

    ``/`` (``ast.Div``) is deliberately excluded: its divergence is a *type* issue
    (Python float vs the transpiler's truncated int), a separate lesson from the
    floor-vs-truncate / sign rule this pass teaches.
    """
    op = node.op
    if not isinstance(op, (ast.FloorDiv, ast.Mod)):
        return None
    # Both operands constant → folded at compile time, no runtime idiv to anchor to.
    if _is_constant_expr(node.left) and _is_constant_expr(node.right):
        return None
    if isinstance(op, ast.FloorDiv):
        return (KIND_FLOORDIV_TRUNC, _MSG_FLOORDIV_TRUNC)
    return (KIND_MOD_SIGN, _MSG_MOD_SIGN)


def collect_divergences(python_source: str) -> Dict[int, List[dict]]:
    """Walk ``python_source`` and return ``{py_lineno: [ {kind, message}, ... ]}``.

    Every ``BinOp`` in the tree is classified by :func:`hint_for_binop` and, when
    it yields a hint, attributed to the operation's source line. Multiple hits of
    the *same kind* on one line are de-duplicated (``a // b + c // d`` reports a
    single ``floordiv-trunc`` entry, keeping the first message) so the signal
    stays quiet; distinct kinds on one line are all kept, ordered by
    ``_KIND_ORDER`` (``floordiv-trunc`` before ``mod-sign``).

    A syntax error yields an empty map rather than raising — defensive only, since
    this runs after a successful transpile whose parse has already succeeded.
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
        hint = hint_for_binop(node)
        if hint is None:
            continue
        kind, message = hint
        line = getattr(node, "lineno", None)
        if line is None:
            continue
        per_line.setdefault(line, {}).setdefault(kind, message)

    result: Dict[int, List[dict]] = {}
    for line, kinds in per_line.items():
        ordered = sorted(kinds.items(), key=lambda kv: _KIND_ORDER.get(kv[0], 99))
        result[line] = [{"kind": k, "message": m} for k, m in ordered]
    return result


def analyze_signed_divmod(
    line_map: Dict[int, dict],
    python_source: str,
) -> dict:
    """Annotate each ``line_map`` entry with a ``signed_divmod_hints`` list and
    return a program-wide summary. Mutates ``line_map`` in place.

    Like :func:`app.strength.analyze_strength` / :func:`app.divzero.analyze_divzero`,
    this pass keys off the Python source line number (the ``line_map`` key), so it
    needs no assembly. Every mapped line receives a ``signed_divmod_hints`` list
    (empty when the line has no flagged ``//`` / ``%``), mirroring how the other
    passes always attach their field.

    The returned summary is::

        {
          "risk_totals": {kind: number_of_lines_with_that_kind, ...},  # ordered
          "risks":       [{"py_line": n, "kind": k, "message": m}, ...],
        }

    ``risk_totals`` omits zero entries and is ordered by kind
    (``floordiv-trunc``, ``mod-sign``); ``risks`` is ordered by ``(py_line, kind)``.
    The summary is built from every flagged line in the source, so a divergence on
    a line that never reached ``line_map`` (rare) is still reported.
    """
    divergences_by_line = collect_divergences(python_source)

    # Attach the per-line list to every mapped line (empty list when none).
    for py_line, mapping in line_map.items():
        mapping["signed_divmod_hints"] = divergences_by_line.get(py_line, [])

    totals: Dict[str, int] = {}
    flat: List[dict] = []
    for py_line, divergences in divergences_by_line.items():
        for d in divergences:
            totals[d["kind"]] = totals.get(d["kind"], 0) + 1
            flat.append({"py_line": py_line, "kind": d["kind"], "message": d["message"]})

    risk_totals = {
        kind: totals[kind]
        for kind in sorted(totals, key=lambda k: _KIND_ORDER.get(k, 99))
    }
    flat.sort(key=lambda d: (d["py_line"], _KIND_ORDER.get(d["kind"], 99)))
    return {"risk_totals": risk_totals, "risks": flat}
