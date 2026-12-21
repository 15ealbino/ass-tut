"""
Division-semantics divergence hints — a source-level companion to the asm-scan passes.

Three sibling passes already read a divide from different angles:
:mod:`app.strength` through the *cost* lens (a runtime divisor is a real, costly
``idiv``), :mod:`app.overflow` reads a *multiply* through the overflow lens, and
:mod:`app.divzero` reads a divide through the *crash* lens (``idiv`` by zero
faults). This pass reads a divide through the **correctness / wrong-answer**
lens: the quotient the emitted C computes silently *disagrees* with the value
Python would produce — no crash, no wrap past INT_MAX, just a quietly wrong
number.

The root cause is a single line in ``transpiler.py``: the ``BinOp`` lowering maps
**both** Python division operators onto the *same* C operator ::

    ast.Div: "/", ast.FloorDiv: "/"

and every value the transpiler emits is a C ``int``. So the two distinct Python
operators collapse into one truncating integer divide:

  * Python ``/`` is **true division** — it returns a ``float``. ``7 / 2`` is
    ``3.5``. The transpiler emits ``int / int``, which **truncates toward zero**:
    the C (and the ``idiv`` / strength-reduced shift in the asm) computes ``3``.
    The fractional part is silently dropped — the asm result disagrees with what
    Python prints.
  * Python ``//`` is **floor division** — it rounds toward **negative infinity**.
    ``-7 // 2`` is ``-4``. C integer ``/`` truncates toward **zero**: ``-7 / 2``
    is ``-3``. For non-negative operands the two agree, so ``//`` is only a
    divergence when a negative operand is in play — and then it is off by one.

The lesson this teaches (mission pillars 1 and 2):

  * Pillar 1 — make the Python→asm mapping concrete: the hint points a learner at
    the exact divide their line became and names the rounding the hardware does.
    "Your ``total / count`` is that truncating ``idiv`` — it floors the result."
  * Pillar 2 — spot the bug behind the assembly: silent integer truncation is a
    classic correctness bug (a size/offset/average computed one short), and the
    truncate-toward-zero vs floor-toward-−∞ split is a textbook reverse-
    engineering gotcha. Reading a disassembly, you cannot recover a dropped
    fraction or an off-by-one sign-rounding from the ``idiv`` alone — you have to
    know the C semantics. This pass names that gap at the source line that caused
    it, so the learner knows to distrust the quotient.

Two kinds are flagged (ordered for a stable listing):

  * ``truediv-trunc`` — a ``/`` (Python true division) with at least one runtime
    operand. Python returns a ``float``; the emitted C truncates to an ``int``,
    dropping the fraction. The headline, always-correct case.
  * ``floordiv-neg`` — a ``//`` (Python floor division) with a statically
    *negative* operand (a negative literal or a unary-minus expression). Python
    floors toward −∞ while C truncates toward 0, so the two disagree by one
    whenever the exact quotient is non-integral and negative. Fires only on
    syntactic evidence of a negative operand, because an all-non-negative ``//``
    genuinely *agrees* with C and must stay quiet.

Scope (deliberately tight, mirroring ``strength.py`` / ``overflow.py`` /
``divzero.py``'s quiet-signal design):

  * Only ``/`` and ``//`` are considered — the two operators the transpiler
    collapses onto one truncating C divide. The remainder ``%`` *also* diverges
    in sign for negative operands (Python ``-7 % 3 == 2``; C ``-7 % 3 == -1``),
    but that is a separate teaching point and is intentionally **out of scope**
    here to keep the pass small; ``%``'s crash lens is already the ``divzero``
    pass's lane.
  * ``truediv-trunc`` fires only when **at least one operand is non-constant** —
    a genuine runtime divide that reaches a real ``idiv`` / strength-reduced
    shift in the pane. A fully constant ``7 / 2`` is folded to ``3`` by gcc at
    compile time, so no instruction reaches the asm; it is left unflagged, the
    same rule the sibling passes use for folded constants.
  * ``floordiv-neg`` does **not** require a non-constant operand: the sign
    divergence is the teaching point and it is real even for a folded
    ``-7 // 2`` (Python ``-4`` vs the C ``-3`` gcc folds to), so a syntactically
    negative operand is enough to fire, constant or not.
  * Sign / guard *inference* is intentionally NOT attempted: this pass does not
    try to prove a runtime ``//`` operand is non-negative (and therefore safe).
    ``floordiv-neg`` fires on syntactic evidence only — the same quiet-signal
    philosophy as the other source-level passes.

Coexistence with the sibling passes: a runtime divide line can carry a
``strength`` hint (cost), a ``divzero`` hint (crash) **and** a ``truncation``
hint (wrong answer) at once — three lenses on the one ``idiv``, the way the
cost / mix / memory-traffic passes each re-examine the same instructions from a
different angle.

Hints are derived from the AST, not the assembly, so they are stable across gcc
versions.
"""
import ast
from typing import Dict, List, Optional, Tuple

# ── Hint kinds ───────────────────────────────────────────────────────────────
#
# Two kinds, ordered for a stable per-line and summary listing. The message is
# the teaching payload; the kind is the stable machine-readable label the
# frontend groups / marks by.
KIND_TRUEDIV_TRUNC = "truediv-trunc"  # a / b  (Python float division → C int truncation)
KIND_FLOORDIV_NEG = "floordiv-neg"    # a // b with a negative operand (floor vs trunc)

# Stable display / serialisation order (mirrors the ordered maps in the sibling
# passes). The always-correct truediv case is listed before the sign case.
_KIND_ORDER = {KIND_TRUEDIV_TRUNC: 0, KIND_FLOORDIV_NEG: 1}

_MSG_TRUEDIV_TRUNC = (
    "Python's `/` is true division and returns a float — `7 / 2` is `3.5`. This "
    "transpiler emits a C `int` divide (see transpiler.py: both `/` and `//` map "
    "to C `/`), which truncates toward zero and drops the fraction, so the asm "
    "computes `3`. No float, no error — the quotient in the asm (a real `idiv`, "
    "or a strength-reduced shift for a power-of-two divisor) silently disagrees "
    "with what Python would print. This is the classic integer-truncation bug: an "
    "average, offset, or size computed one short."
)

_MSG_FLOORDIV_NEG = (
    "Python's `//` is floor division — it rounds toward negative infinity, so "
    "`-7 // 2` is `-4`. The C `int` divide this transpiler emits truncates toward "
    "zero instead, so `-7 / 2` is `-3` — off by one. The two agree whenever the "
    "exact quotient is non-negative (both operands same sign, or an exact "
    "division), and diverge exactly when that quotient is negative and "
    "non-integral — i.e. exactly one operand is negative and the divide leaves a "
    "remainder. This operand is written negative, so that case is in reach. "
    "Reading the `idiv` in the asm you cannot tell which rounding was intended; "
    "the emitted code always truncates toward zero, never toward −∞ like Python."
)


def _is_constant(node: ast.expr) -> bool:
    """True if ``node`` is a bare literal constant.

    Used to skip a fully-constant ``truediv`` like ``7 / 2``: gcc folds it at
    compile time, so no instruction reaches the asm pane and the ``truediv-trunc``
    hint would point at nothing. Only a genuine runtime operand (a name, call,
    subscript, or nested arithmetic) makes the divide reach a real ``idiv`` /
    shift, so that is where the hint fires.
    """
    return isinstance(node, ast.Constant)


def _is_negative_operand(node: ast.expr) -> bool:
    """True if ``node`` is *syntactically* a negative value.

    Covers the two forms a negative operand takes in a parsed tree:

    * a unary-minus expression ``-x`` / ``-7`` (``ast.UnaryOp`` with ``USub``) —
      the only form ``ast.parse`` produces for a negative literal, and the form a
      negated variable takes; and
    * a bare negative ``ast.Constant`` (``-7``) — not produced by the parser, but
      handled defensively so a hand-built or constant-folded tree is classified
      correctly too.

    This is the sign evidence ``floordiv-neg`` keys off: it is exactly when
    floor-toward-−∞ (Python ``//``) can disagree with truncate-toward-zero (C
    ``/``).
    """
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        return True
    if isinstance(node, ast.Constant) and isinstance(node.value, int) \
            and not isinstance(node.value, bool) and node.value < 0:
        return True
    return False


def hint_for_binop(node: ast.BinOp) -> Optional[Tuple[str, str]]:
    """Return ``(kind, message)`` for a single binary-operation node, or ``None``.

    Pure and side-effect free so it can be unit-tested without gcc or the AST
    walk. The rules mirror the transpiler's lowering (both ``/`` and ``//`` →
    C ``int`` ``/``, which truncates toward zero):

    * ``Div`` (``/``) with **at least one non-constant operand** → ``truediv-trunc``
      (Python float division became a truncating integer divide). A fully-constant
      ``7 / 2`` is folded by gcc and left unflagged.
    * ``FloorDiv`` (``//``) with a **syntactically negative operand** (a negative
      literal or a unary-minus expression) → ``floordiv-neg`` (Python floors toward
      −∞; C truncates toward 0 — off by one). An all-non-negative ``//`` agrees
      with C and returns ``None``.
    * Anything else (including ``%`` and multiplication/addition) → ``None``.
    """
    op = node.op
    if isinstance(op, ast.Div):
        # A fully-constant divide is folded at compile time (no instruction in
        # the pane); only a runtime divide reaches a real idiv / shift.
        if _is_constant(node.left) and _is_constant(node.right):
            return None
        return (KIND_TRUEDIV_TRUNC, _MSG_TRUEDIV_TRUNC)

    if isinstance(op, ast.FloorDiv):
        if _is_negative_operand(node.left) or _is_negative_operand(node.right):
            return (KIND_FLOORDIV_NEG, _MSG_FLOORDIV_NEG)
        return None

    return None


def collect_truncation_hints(python_source: str) -> Dict[int, List[dict]]:
    """Walk ``python_source`` and return ``{py_lineno: [ {kind, message}, ... ]}``.

    Every ``BinOp`` in the tree is classified by :func:`hint_for_binop` and, when
    it yields a hint, attributed to the operation's source line. Multiple hits of
    the *same kind* on one line are de-duplicated (``a / b + c / d`` reports a
    single ``truediv-trunc`` entry, keeping the first message) so the signal stays
    quiet; distinct kinds on one line are all kept, ordered by ``_KIND_ORDER``.

    A syntax error yields an empty map rather than raising — defensive only, since
    this runs after a successful transpile whose parse has already succeeded.
    """
    try:
        tree = ast.parse(python_source)
    except SyntaxError:
        return {}

    # line -> {kind: message}, preserving the first-seen message per (line, kind).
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


def analyze_truncation(
    line_map: Dict[int, dict],
    python_source: str,
) -> dict:
    """Annotate each ``line_map`` entry with a ``truncation_hints`` list and return
    a program-wide summary. Mutates ``line_map`` in place.

    Like :func:`app.strength.analyze_strength` and its siblings, this pass keys
    off the Python source line number (the ``line_map`` key), so it needs no
    assembly. Every mapped line receives a ``truncation_hints`` list (empty when
    the line has no flagged division), mirroring how the other passes always
    attach their field.

    The returned summary is::

        {
          "hint_totals": {kind: number_of_lines_with_that_kind, ...},  # ordered
          "hints":       [{"py_line": n, "kind": k, "message": m}, ...],
        }

    ``hint_totals`` omits zero entries and is ordered by kind; ``hints`` is
    ordered by ``(py_line, kind)``. The summary is built from every flagged line
    in the source, so a hint on a line that never reached ``line_map`` (rare) is
    still reported.
    """
    hints_by_line = collect_truncation_hints(python_source)

    # Attach the per-line list to every mapped line (empty list when none).
    for py_line, mapping in line_map.items():
        mapping["truncation_hints"] = hints_by_line.get(py_line, [])

    totals: Dict[str, int] = {}
    flat: List[dict] = []
    for py_line, hints in hints_by_line.items():
        for h in hints:
            totals[h["kind"]] = totals.get(h["kind"], 0) + 1
            flat.append({"py_line": py_line, "kind": h["kind"], "message": h["message"]})

    hint_totals = {
        kind: totals[kind]
        for kind in sorted(totals, key=lambda k: _KIND_ORDER.get(k, 99))
    }
    flat.sort(key=lambda h: (h["py_line"], _KIND_ORDER.get(h["kind"], 99)))
    return {"hint_totals": hint_totals, "hints": flat}
