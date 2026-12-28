# Signed Floor-Division & Modulo Semantics Hints

> Feature branch: `feat/signed-divmod-hints`

## What it teaches

**Mission pillar 2 — train engineers to spot a correctness bug behind the
assembly.** (It also serves pillar 1: every hint points at the concrete `idiv` —
or power-of-two `sar` — the Python line became.)

The [cost](../asm-cost-analysis/README.md), [mix](../asm-instruction-mix/README.md),
[register](../register-footprint/README.md) and [memory](../asm-memory-traffic/README.md)
passes describe the **assembly** a Python line compiled to. For a divide, three
source-level passes then read that same `idiv` through three different lenses:

| pass | lens | the question it answers |
|------|------|-------------------------|
| [strength](../arith-strength-hints/README.md) | **cost** | is this a cheap shift or a costly `idiv`? |
| [divzero](../div-by-zero-hints/README.md) | **crash** | can this `idiv` fault on a zero divisor? |
| **signed-divmod** (this pass) | **correctness** | does this `//`/`%` compute the *wrong number*? |

This pass reads a `//` or `%` through the **correctness lens**:

> **Python's `//` floors toward −∞ and Python's `%` takes the sign of the
> _divisor_. The C integer division this transpiler emits truncates toward zero
> and its `%` takes the sign of the _dividend_. For negative operands the two
> silently disagree — a wrong answer with no error raised.**

This is the subtlest of the three divide lenses: the strength pass tells you a
`a // 4` is a cheap `sar`, the divzero pass tells you `a // b` can crash — but
*neither* tells you that `-7 // 4` quietly returns `-1` here where Python returns
`-2`. A reverse-engineer reading a disassembly must know that a truncating machine
divide does **not** mean Python-style floor division; porting C `/` back to Python
`//` (or vice-versa) without a sign fix-up is a classic, hard-to-see bug.

### The two kinds

| kind             | operator | Python rule            | emitted C/asm rule                 | example divergence |
|------------------|----------|------------------------|------------------------------------|--------------------|
| `floordiv-trunc` | `//`     | floor toward −∞        | truncate toward zero (`idiv`, or `sar`+sign-fix for a power-of-two divisor) | `-7 // 2` → **-4** in Python, **-3** here |
| `mod-sign`       | `%`      | sign of the **divisor** | sign of the **dividend** (`idiv` remainder in `%edx`) | `-7 % 3` → **2** in Python, **-1** here |

### What is *not* flagged (quiet-signal design)

Exactly mirroring the [strength](../arith-strength-hints/README.md) and
[overflow](../int-overflow-hints/README.md) passes:

- **Fully-constant expressions** (`7 // 2`, `-7 % 3`, `(1 + 2) // (3 * 1)`). gcc
  folds these at compile time, so no `idiv` reaches the asm pane. The folded value
  *would* diverge too, but a hint on an instruction that does not exist would be
  dishonest — the teachable case is the runtime one.
- **True division `/`** (`a / b`). Its divergence is a *type* issue — Python `/`
  yields a `float`, this transpiler truncates it to an `int` — a broader, separate
  lesson. It is deliberately left to the strength / divzero passes.
- Any non-`//`/`%` operator (`+`, `-`, `*`, `<<`, `&`, …).

A hint fires only when a `//` or `%` has **at least one non-constant operand** — a
name, call, subscript, or nested arithmetic — because only a runtime operand can
be negative at run time, which is when the divergence bites.

## How a learner uses it

1. Open the **Editor** and submit Python that divides or takes a remainder of a
   runtime value, e.g.:

   ```python
   a = -7
   b = 2
   q = a // b      # Python: -4   |   emitted C/asm: -3
   r = a % 3       # Python:  2   |   emitted C/asm: -1
   ```

2. In the **TRACE** legend, lines carrying a divergence show a compact marker
   (`⌊⌋` for `floordiv-trunc`, `%±` for `mod-sign`) and the program-wide
   **`SIGNDIV::`** chip summarises the counts. Hovering either shows the full
   explanation.

3. Click the flagged Python line to highlight the C and the exact **`idiv`** (or,
   for a power-of-two divisor, the **`sar` + sign-bias fixup**) it became in the
   ASM pane. That instruction is the one that rounds toward zero — the divergence
   you were warned about, now visible in the machine code.

The power-of-two case is the one worth dwelling on: `a // 4` compiles to a clean
`sar $2` with a small sign-bias fixup and *no* `idiv`, so it *looks* harmless — yet
it still truncates toward zero, so it still diverges from Python's floor for
negative `a`. The hint fires there precisely to catch that false sense of safety.

## How it works technically

The pass lives in [`backend/app/signed_divmod.py`](../../backend/app/signed_divmod.py)
and is pure-Python, driven entirely by the **Python AST** — it needs no assembly,
so it is stable across gcc versions.

- `hint_for_binop(node)` — classifies a single `ast.BinOp`. Returns
  `(kind, message)` for a `//`/`%` with a non-constant operand, else `None`.
  `_is_constant_expr` recurses through unary ops and nested `BinOp`s so a folded
  constant (at any nesting) is correctly treated as compile-time and left unhinted
  (shared design with `app.overflow`).
- `collect_divergences(source)` — walks the whole tree, attributes each hit to its
  source line, de-duplicates repeated hits of one kind per line, and keeps distinct
  kinds ordered (`floordiv-trunc` before `mod-sign`).
- `analyze_signed_divmod(line_map, source)` — attaches a `signed_divmod_hints` list
  to every mapped line (empty when nothing fires) and returns the program-wide
  `{ risk_totals, risks }` summary. Mutates `line_map` in place, like every other
  per-line pass.

It is wired into the pipeline in
[`backend/app/compile.py`](../../backend/app/compile.py) alongside the strength,
overflow and divzero passes, and surfaced on the API in
[`backend/app/schemas.py`](../../backend/app/schemas.py):

- **Per Python line** — `line_map[n].signed_divmod_hints`: a list of
  `{ kind, message }`, empty when the line has no flagged `//`/`%`.
- **Program-wide** — `signed_divmod_summary`: `{ risk_totals, risks }`, where
  `risk_totals` maps each kind to the number of lines carrying it (zeros omitted,
  ordered) and `risks` lists every flagged line, ordered by `(py_line, kind)`.

The frontend ([`frontend/src/api.ts`](../../frontend/src/api.ts),
[`frontend/src/pages/Editor.tsx`](../../frontend/src/pages/Editor.tsx)) renders the
`SIGNDIV::` summary chip and the per-line markers, mirroring the divzero pass.

The `pyghidra` compile method does not build a per-line Python→asm mapping, so it
returns `signed_divmod_summary: null` — the field is optional on the response.

## How to run its tests

```bash
cd backend
pip install -r requirements.txt
SECRET_KEY=test-secret-key pytest tests/test_signed_divmod.py -v
```

The suite has three layers:

1. **Pure-function unit tests** for `hint_for_binop`, `collect_divergences`, and
   `analyze_signed_divmod` — no gcc, no assembly needed.
2. **End-to-end `/compile` tests** that run the real transpiler + gcc pipeline and
   assert both that the summary reaches the API and that the asm the hint describes
   (the truncating `idiv`, or the `sar` for a power-of-two divisor) is what gcc
   actually emits. These skip automatically if gcc lacks `-m32` support.
3. **A compile-and-run divergence proof** that builds a tiny `-m32` program and
   executes it, asserting C truly yields `-3` / `-1` while Python yields `-4` / `2`
   — grounding the hint's claim in a real binary, not just a message string. This
   skips automatically if 32-bit binaries cannot be executed here.

The config loader requires `SECRET_KEY`; in a local dev DB-less run, also set
`DATABASE_URL=sqlite+aiosqlite:///:memory:` if your environment has no
PostgreSQL/asyncpg available (the test fixtures use an in-memory SQLite DB).
