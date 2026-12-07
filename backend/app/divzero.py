"""
Division-by-zero risk hints — a source-level companion to the asm-scan passes.

Where :mod:`app.strength` reads a divide through the *cost* lens (a runtime
divisor is a real ``idiv``, the single most expensive common integer
instruction, so hoist it out of hot loops) and :mod:`app.overflow` reads a
multiply through the *overflow* lens, this pass reads a divide through the
**correctness / crash** lens: a divide or remainder whose divisor can be zero
at run time.

The teachable, dangerous fact (mission pillar 2 — spot the *bug behind the
assembly*):

  * Python's ``a // b`` and ``a % b`` raise a catchable ``ZeroDivisionError``
    when ``b`` is ``0`` — a clean, recoverable exception.
  * The C ``int`` divide this transpiler emits lowers to a single ``idiv``
    instruction, and an ``idiv`` by zero is a CPU **divide-error (#DE)** — a
    hardware fault the kernel turns into ``SIGFPE``, killing the process on the
    spot. There is no exception to catch: the program simply dies. An attacker
    who can steer a divisor to zero therefore has a one-instruction
    denial-of-service (CWE-369, "Divide By Zero").

So the very same ``//`` that is merely an exception in Python becomes an
unguarded crash in the emitted C/asm — a concrete Python→asm divergence that
points the learner straight at the ``idiv`` the line compiled to (pillar 1) and
names the fault it can take (pillar 2).

Two kinds are flagged (ordered for a stable listing):

  * ``div-zero-const`` — the divisor is a compile-time constant equal to ``0``
    (``a // 0``, ``a % 0``). A **guaranteed** fault: gcc itself warns
    (``-Wdiv-by-zero``) and still emits the faulting ``idiv`` by a zero divisor
    at ``-O0``. Rare in hand-written code, but unambiguous, so it is flagged
    loudly.
  * ``div-by-runtime`` — the divisor is a runtime value (a variable, subscript,
    call, or nested arithmetic) that *could* be zero. The common, realistic
    case: an unguarded ``idiv`` that faults the day its divisor reaches zero.

Scope (deliberately tight, mirroring ``strength.py`` / ``overflow.py``):

  * Only ``/`` ``//`` ``%`` are considered — the operators that lower to a
    faulting ``idiv``. (This transpiler emits all-``int`` C, so ``/`` and ``//``
    are both integer division and ``%`` is integer remainder; see
    ``transpiler.py``.) Multiplication / addition have no divide-by-zero
    semantics and are out of scope — that is the ``overflow`` pass's lane.
  * A **nonzero** constant divisor (``a // 3``, ``a / 4``) can never be zero and
    is never flagged — that leaves the cost/strength-reduction story to
    ``strength.py``.
  * Guard analysis is intentionally NOT attempted: this pass does not try to
    prove that a preceding ``if b != 0:`` makes a divide safe. ``div-by-runtime``
    is a "this divisor *can* be zero" risk flag, not a proof of a live bug — the
    same quiet-signal philosophy as the other source-level passes.

Coexistence with ``strength.py``'s ``div-var``: both describe the same ``idiv``,
but through different lenses — ``div-var`` is the *cost* lens ("expensive, hoist
it out of loops"), this pass's ``div-by-runtime`` is the *crash* lens ("faults
with SIGFPE if the divisor is zero, guard it"). A runtime-divisor line therefore
carries both hints, the way the cost / mix / memory-traffic passes each
re-examine the same instructions from a different angle.

Risks are derived from the AST, not the assembly, so they are stable across gcc
versions and never fire on a folded constant expression (``6 // 2``), where no
instruction reaches the pane at all.
"""
import ast
from typing import Dict, List, Optional, Tuple

# ── Risk kinds ───────────────────────────────────────────────────────────────
#
# Two kinds, ordered for a stable per-line and summary listing. The message is
# the teaching payload; the kind is the stable machine-readable label the
# frontend groups / marks by.
KIND_DIV_ZERO_CONST = "div-zero-const"  # a // 0  (constant zero divisor → certain fault)
KIND_DIV_BY_RUNTIME = "div-by-runtime"  # a // b  (runtime divisor → may be zero)

# Stable display / serialisation order (mirrors the ordered maps in app.overflow
# and app.strength). The guaranteed fault is listed before the possible one.
_KIND_ORDER = {KIND_DIV_ZERO_CONST: 0, KIND_DIV_BY_RUNTIME: 1}

_MSG_DIV_ZERO_CONST = (
    "Dividing by a constant zero is a guaranteed crash. Python's `//` and `%` "
    "raise a catchable ZeroDivisionError, but this transpiler emits a C `int` "
    "divide, which lowers to a single `idiv`. An `idiv` by zero is a CPU "
    "divide-error (#DE) that the kernel turns into SIGFPE — the process dies on "
    "the spot, with no exception to catch. gcc even warns (-Wdiv-by-zero) yet "
    "still emits the faulting `idiv $0` at -O0. Look at the `idiv` on this line: "
    "it traps the instant it runs."
)

_MSG_DIV_BY_RUNTIME = (
    "Dividing or taking a remainder by a runtime value compiles to a single "
    "`idiv`. If that divisor is ever zero, the `idiv` raises a CPU divide-error "
    "(#DE) which the kernel delivers as SIGFPE, killing the process — a "
    "one-instruction denial of service (CWE-369). Python would raise a catchable "
    "ZeroDivisionError instead; the emitted C/asm just crashes. Guard the divisor "
    "(`if b != 0:`) before the `idiv` on this line, unless you can prove it is "
    "never zero."
)


def _is_zero_constant(node: ast.expr) -> bool:
    """True if ``node`` is a compile-time integer constant equal to zero.

    Covers the bare literal ``0`` and a unary ``+0`` / ``-0`` on it. Booleans
    are excluded even though ``False`` is an ``int`` subclass equal to zero:
    ``a // False`` is contrived and reads better left unflagged. A non-constant
    expression (a name, call, subscript, or arithmetic) is not a zero constant,
    so it falls through to the ``div-by-runtime`` path in :func:`risk_for_binop`.
    """
    if isinstance(node, ast.Constant):
        value = node.value
        return isinstance(value, int) and not isinstance(value, bool) and value == 0
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        return _is_zero_constant(node.operand)
    return False


def _is_constant_expr(node: ast.expr) -> bool:
    """True if ``node`` is known at compile time: a literal, a unary op on a
    constant expression, or an arithmetic combination of constant expressions.

    Mirrors ``overflow._is_constant_expr``. Used to tell a genuinely *runtime*
    divisor (a name, call, subscript, or any expression involving one) from a
    fully constant divisor that gcc folds. A nonzero constant divisor (``a // 3``,
    or a nested-but-constant ``a // (2 * 3)``) is deliberately left unflagged:
    it can never be zero, so there is no crash to warn about. Only the
    *zero*-valued constant divisor is caught earlier by :func:`risk_for_binop`
    via :func:`_is_zero_constant`.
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

    * Not a ``Div`` / ``FloorDiv`` / ``Mod`` → ``None`` (only division-family
      operators lower to a faulting ``idiv``).
    * Divisor is a compile-time constant **zero** (``a // 0``, ``a % 0``) →
      ``div-zero-const`` (a guaranteed fault).
    * Divisor is any other **constant** (``a // 3``, ``a / 4``, a folded
      ``a // (2 * 3)``) → ``None``: a nonzero constant can never be zero, so
      there is no crash — the cost story is ``strength.py``'s lane.
    * Divisor is a **runtime** value (a name, call, subscript, or expression
      involving one) → ``div-by-runtime`` (it *may* be zero at run time).
    """
    if not isinstance(node.op, (ast.Div, ast.FloorDiv, ast.Mod)):
        return None
    divisor = node.right
    if _is_zero_constant(divisor):
        return (KIND_DIV_ZERO_CONST, _MSG_DIV_ZERO_CONST)
    if _is_constant_expr(divisor):
        # A nonzero constant divisor can never be zero — nothing to warn about.
        return None
    return (KIND_DIV_BY_RUNTIME, _MSG_DIV_BY_RUNTIME)


def collect_divzero_risks(python_source: str) -> Dict[int, List[dict]]:
    """Walk ``python_source`` and return ``{py_lineno: [ {kind, message}, ... ]}``.

    Every ``BinOp`` in the tree is classified by :func:`risk_for_binop` and, when
    it yields a risk, attributed to the operation's source line. Multiple hits of
    the *same kind* on one line are de-duplicated (``a // b + c % d`` reports a
    single ``div-by-runtime`` entry, keeping the first message) so the signal
    stays quiet; distinct kinds on one line are all kept, ordered by
    ``_KIND_ORDER``.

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


def analyze_divzero(
    line_map: Dict[int, dict],
    python_source: str,
) -> dict:
    """Annotate each ``line_map`` entry with a ``divzero_hints`` list and return
    a program-wide summary. Mutates ``line_map`` in place.

    Like :func:`app.overflow.analyze_overflow` and
    :func:`app.strength.analyze_strength`, this pass keys off the Python source
    line number (the ``line_map`` key), so it needs no assembly. Every mapped
    line receives a ``divzero_hints`` list (empty when the line has no flagged
    division), mirroring how the other passes always attach their field.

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
    risks_by_line = collect_divzero_risks(python_source)

    # Attach the per-line list to every mapped line (empty list when none).
    for py_line, mapping in line_map.items():
        mapping["divzero_hints"] = risks_by_line.get(py_line, [])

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
