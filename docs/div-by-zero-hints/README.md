# Division-by-Zero Risk Hints

> Feature branch: `feat/div-by-zero-hints`

## What it teaches

**Mission pillar 2 — train engineers to spot a vulnerable Python/C bug behind the
assembly.** (It also serves pillar 1: every hint points at the concrete `idiv`
the Python line became.)

The [cost](../asm-cost-analysis/README.md), [mix](../asm-instruction-mix/README.md),
[register](../register-footprint/README.md), [stack](../stack-frame-map/README.md)
and [memory](../asm-memory-traffic/README.md) passes describe the **assembly** a
Python line compiled to. The [strength](../arith-strength-hints/README.md) pass
reads a divide through the **cost lens** (a runtime divisor is a real, costly
`idiv` — hoist it out of hot loops). The [overflow](../int-overflow-hints/README.md)
pass reads a multiply through the **overflow lens**. This pass reads a divide
through the **crash lens**:

> **Python's `//` and `%` raise a catchable `ZeroDivisionError`. The C `int`
> divide this transpiler emits lowers to a single `idiv`, and `idiv` by zero is a
> CPU divide-error (#DE) the kernel turns into `SIGFPE` — the process dies, with
> nothing to catch.**

An attacker who can steer a divisor to zero therefore holds a one-instruction
denial of service. That is **CWE-369, Divide By Zero**. The very same `//` that is
merely a recoverable exception in Python becomes an unguarded crash in the emitted
C/asm.

It reports two things, exactly mirroring the strength and overflow passes:

- **Per Python line** — a `divzero_hints` list of `{ kind, message }` objects,
  empty when the line has no flagged division.
- **Program-wide** — a `divzero_summary` of `{ risk_totals, risks }`, where
  `risk_totals` maps each kind to the number of lines carrying it (zeros omitted,
  ordered) and `risks` lists every flagged line, ordered by `(py_line, kind)`.

### The two kinds

| kind             | Python                     | why it is flagged                                                                 |
|------------------|----------------------------|-----------------------------------------------------------------------------------|
| `div-zero-const` | `a // 0`, `a % 0`          | a **constant zero** divisor → a *guaranteed* fault. gcc even warns (`-Wdiv-by-zero`) yet still emits the faulting `idiv` by a zero divisor at `-O0`. |
| `div-by-runtime` | `a // b`, `a % xs[i]`      | a **runtime** divisor that *could* be zero → an unguarded `idiv` that faults the day its divisor reaches zero. |

### Why this is its own lesson — and the surprise it corrects

A reasonable mental model says: "dividing by zero raises an error I can catch, in
any language." **That model is wrong for the compiled code**, and the ASM pane
proves it. A runtime divide compiles to a single `idiv`:

```asm
movl    -8(%ebp), %eax
cltd                        # sign-extend %eax into %edx:%eax
idivl   -4(%ebp)            # divide by the stack slot — #DE if it holds 0
```

Run `a // b` in Python with `b == 0` and you get a `ZeroDivisionError` you can
wrap in `try/except`. The transpiled C runs that `idivl`, the CPU raises a
divide-error (#DE), the kernel delivers `SIGFPE`, and the process is killed on the
spot — **no exception, no recovery, just a dead process**. Same source, different
failure mode — because one language guards division in the language runtime and
the other hands it straight to the hardware.

### Coexistence with the strength pass's `div-var`

Both passes look at the *same* `idiv`, but through different lenses, so a
runtime-divisor line carries **both** hints:

| pass        | kind on `a // b`  | lens      | the lesson                                         |
|-------------|-------------------|-----------|----------------------------------------------------|
| strength    | `div-var`         | **cost**  | `idiv` is the most expensive common integer op — hoist it out of hot loops. |
| divzero     | `div-by-runtime`  | **crash** | `idiv` by zero is a SIGFPE crash — guard the divisor. |

This mirrors how the cost / mix / memory-traffic passes each re-examine the same
instructions from a different angle — complementary signals, not a redundant one.
(Compare the branch-sense pass, which is explicitly `*_sense*`-named to coexist
with the branch-flow map.)

## How a learner uses it

1. Write Python that divides in the editor — e.g. `avg = total // n`, a remainder
   `r = x % m`, or the deliberate `b = a // 0`.
2. Compile. Flagged Python lines get a red divide-by-zero marker in the **TRACE**
   legend (`⊘` for `div-zero-const`, `÷0?` for `div-by-runtime`), and the legend
   bar shows a `DIV0:: N` chip counting the flagged lines.
3. Hover a flagged line to read the hint, then click it to highlight the exact
   `idiv` in the ASM pane. That `idiv` is the single instruction that faults — the
   concrete machine-code behind an abstract "this might crash."

The lesson: the mapping tool is not just showing you *what* the code became, it is
showing you *where a whole class of denial-of-service bugs lives* — the moment an
unguarded divisor meets the `idiv` that trusts it.

## Scope (deliberately tight)

Mirroring the strength and overflow passes' quiet-signal design, the hint stays
high-signal:

- **Only `/`, `//`, `%` are considered** — the operators that lower to a faulting
  `idiv`. (This transpiler emits all-`int` C, so `/` and `//` are both integer
  division and `%` is integer remainder.) Multiplication/addition have no
  divide-by-zero semantics and are **out of scope** — that is the overflow pass's
  lane.
- **A nonzero constant divisor (`a // 3`, `a / 4`) is never flagged** — it can
  never be zero, so there is no crash to warn about. The cost/strength-reduction
  story for those is the strength pass's job.
- **Only a literal zero divisor is caught as `div-zero-const`** (`a // 0`, and
  unary `±0`). A *folded* constant that happens to evaluate to zero
  (`a // (5 - 5)`) is treated as an ordinary nonzero constant and **not** flagged:
  like the sibling passes, this pass detects constant-ness syntactically and does
  not evaluate constant arithmetic values. Contrived in hand-written code, and
  called out here so the boundary is explicit.
- **Guard analysis is intentionally not attempted.** The pass does not try to
  prove that a preceding `if b != 0:` makes a divide safe. `div-by-runtime` is a
  "this divisor *can* be zero" risk flag, not a proof of a live bug — the same
  static-heuristic stance as the other source-level passes.
- It does not touch the `pyghidra` pipeline (no per-line Python→asm mapping to
  hang hints off).

## How it works technically

`backend/app/divzero.py` is a pure source-level AST pass — no assembly needed, so
it is stable across gcc versions.

- `risk_for_binop(node)` — pure classifier for a single `ast.BinOp`. Returns
  `None` for a non-division op; `(KIND_DIV_ZERO_CONST, message)` when the divisor
  is a literal zero; `None` for any other constant divisor (a nonzero constant
  can never be zero); `(KIND_DIV_BY_RUNTIME, message)` for a runtime divisor.
  Unit-testable without gcc.
- `collect_divzero_risks(source)` — walks the whole AST (`ast.walk`), classifies
  every `BinOp` by `risk_for_binop`, and returns
  `{ py_lineno: [ {kind, message}, … ] }`, de-duplicated per kind per line and
  ordered by kind.
- `analyze_divzero(line_map, source)` — attaches a `divzero_hints` list to every
  mapped line and returns the program-wide `{ risk_totals, risks }` summary.
  Called from `compile.py` right after the overflow pass; serialized by the
  `DivZeroSummary` / `DivZeroHint` / `DivZeroRiskEntry` models in `schemas.py` and
  surfaced on `CompileResponse.divzero_summary`.

The frontend (`frontend/src/api.ts`, `frontend/src/pages/Editor.tsx`) types the
new fields and renders the legend chip (`DIV0::`), per-line markers (`⊘` / `÷0?`),
and hover tooltips, mirroring the strength- and overflow-hint presentation.

## How to run its tests

```bash
cd backend
pip install -r requirements.txt
pytest tests/test_divzero.py
```

Two layers (mirroring `tests/test_overflow.py`):

- **Pure unit tests** for `risk_for_binop` / `collect_divzero_risks` /
  `analyze_divzero` — no gcc, no assembly. These cover the runtime-divisor and
  constant-zero fire cases, the nonzero-constant and non-division silent cases,
  the `-0`/`+0` edge, per-kind dedup, kind ordering, nesting inside
  functions/loops, and the program-wide summary.
- **End-to-end `/compile` tests** that exercise the real transpiler + gcc pipeline
  and assert both that the summary reaches the API and that the asm the hint
  describes (an `idiv`) is actually what gcc emits — including a test proving the
  `div-by-runtime` hint coexists with the strength pass's `div-var` on the same
  line without either clobbering the other. These are skipped automatically if
  `gcc` with `-m32` support is unavailable, so the suite still passes in a
  toolchain-less environment.

> Note: in this project's CI/dev image the backend runs under Python 3.13, where
> the exact pins `pydantic==2.7.1` / `asyncpg==0.29.0` have no prebuilt wheels; a
> 3.13-compatible `pydantic` (2.13.x) and `asyncpg` (≥0.30) resolve the same API.
> The 32-bit gcc toolchain the `-m32` pipeline needs is provided by
> `gcc-multilib` (`libc6-dev-i386`); without it the gcc-backed e2e tests skip.
