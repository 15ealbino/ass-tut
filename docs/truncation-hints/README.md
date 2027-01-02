# Division-semantics (truncation) hints

A source-level analyzer that flags Python divides whose compiled x86 computes a
**quietly wrong answer** — a number that silently disagrees with what Python
would print. It is the "wrong-answer" lens in a family of four passes that each
read a divide from a different angle.

| Pass | Module | Lens | Flags |
|------|--------|------|-------|
| strength   | `app/strength.py` | **cost**        | a runtime divisor is a real, costly `idiv` |
| divzero    | `app/divzero.py`  | **crash**       | `idiv` by a zero divisor faults with SIGFPE |
| overflow   | `app/overflow.py` | **wrap**        | a 32-bit `imul` wraps past `INT_MAX` |
| **truncation** | **`app/truncation.py`** | **wrong answer** | a divide computes a quotient that disagrees with Python |

## Which mission pillar this serves

Both:

- **Pillar 2 — spot the bug behind the assembly.** Silent integer truncation is a
  classic correctness bug (an average, offset, or size computed one short), and
  the *truncate-toward-zero* vs *floor-toward-−∞* split is a textbook
  reverse-engineering gotcha. Reading a disassembly you **cannot** recover a
  dropped fraction or an off-by-one sign-rounding from the `idiv` alone — you have
  to know the C semantics. This pass names that gap at the source line that caused
  it.
- **Pillar 1 — make the Python→asm mapping concrete.** The hint points the learner
  at the exact divide their line became and names the rounding the hardware does:
  *"your `total / count` is that truncating `idiv` — it floors the result."*

## The bug it teaches

One line in `transpiler.py` is the root cause. Its `BinOp` lowering maps **both**
Python division operators onto the **same** C operator, and every value it emits
is a C `int`:

```python
ast.Div: "/", ast.FloorDiv: "/"
```

So two distinct Python operators collapse into one truncating integer divide:

| Python | Python result | Transpiled C (`int / int`) | Diverges? |
|--------|---------------|-----------------------------|-----------|
| `7 / 2`   | `3.5` (float, **true division**)     | `3` (truncates toward 0)  | **Yes** — fraction dropped |
| `-7 // 2` | `-4` (**floor division**, toward −∞) | `-3` (truncates toward 0) | **Yes** — off by one |
| `7 // 2`  | `3`                                  | `3`                       | No — non-negative floor == trunc |

No crash, no `INT_MAX` wrap — just a wrong number.

## What a learner does with it

1. Log in and open the editor (the default `transpile` pipeline).
2. Type a program with a divide, e.g.:

   ```python
   total = 7
   count = 2
   average = total / count      # Python: 3.5  — asm computes 3
   ```

3. In the **TRACE** legend under the panes:
   - A summary chip **`TRUNC:: <n>`** appears whenever any line is flagged. Hover it
     for the plain-English explanation of the float→int / floor-vs-trunc collapse.
   - Each flagged Python line shows a compact marker: **`⌊⌋`** for `truediv-trunc`
     (a `/` whose fraction is dropped) or **`±1`** for `floordiv-neg` (a `//` with a
     negative operand, off by one). Hover the line for the full hint message.
4. Click the flagged line to highlight the divide it became in the **C** and
   **ASM** panes — a real `idiv`, or a strength-reduced shift (`sar`/`shr`) for a
   power-of-two divisor. Either way the result is truncated toward zero, not the
   float or floor Python would give.

A runtime-divisor line carries **three** hints at once — a strength `div-var`
(cost), a divzero `div-by-runtime` (crash), and a truncation `truediv-trunc`
(wrong answer) — three lenses on the one `idiv`.

## The two kinds

| Kind | Fires on | Why |
|------|----------|-----|
| `truediv-trunc` | a `/` with **at least one runtime operand** (`a / b`, `a / 2`, `10 / b`) | Python `/` returns a float; the emitted C truncates to an `int`, dropping the fraction. The headline, always-correct case. |
| `floordiv-neg`  | a `//` with a **syntactically negative operand** (`-a // b`, `a // -2`) | Python `//` floors toward −∞; C `/` truncates toward 0. They agree for same-sign operands and diverge exactly when the quotient is negative and non-integral. |

### Scope (deliberately tight, mirroring the sibling passes)

- Only `/` and `//` are considered — the two operators the transpiler collapses
  onto one truncating C divide.
- **Out of scope:** the remainder `%`. Its sign *also* diverges for negative
  operands (Python `-7 % 3 == 2`; C `-7 % 3 == -1`), but that is a separate
  teaching point kept out to keep this pass small; `%`'s crash lens is already the
  `divzero` pass's lane.
- `truediv-trunc` skips a **fully-constant** `/` (`7 / 2`): gcc folds it at compile
  time, so no instruction reaches the asm pane — the same rule the sibling passes
  use for folded constants.
- `floordiv-neg` fires on **syntactic evidence only** — a negative literal or a
  unary-minus expression. It does **not** attempt to prove a runtime `//` operand's
  sign, matching the "no sign/guard inference" stance of the other source-level
  passes. An all-non-negative `//` genuinely agrees with C, so staying quiet there
  is correct, not a miss.

Hints are derived from the Python AST, not the assembly, so they are stable across
gcc versions.

## How it works technically

`app/truncation.py` follows the exact shape of `strength.py` / `overflow.py` /
`divzero.py`:

- `hint_for_binop(node)` — pure classifier for a single `ast.BinOp`; returns
  `(kind, message)` or `None`. Unit-testable with no gcc.
- `collect_truncation_hints(source)` — walks the AST, attributes each hint to its
  source line, de-duplicates same-kind hits per line, orders distinct kinds.
- `analyze_truncation(line_map, source)` — annotates every mapped line with a
  `truncation_hints` list (empty when nothing fires) and returns the program-wide
  summary `{"hint_totals": {...}, "hints": [...]}`.

It is wired into the pipeline in `app/compile.py` (called after `analyze_divzero`,
keyed off the Python source — no assembly needed) and surfaced through:

- `schemas.py` — `TruncationHint`, `TruncationSummary`, the `truncation_hints`
  field on `LineMapping`, and the `truncation_summary` field on `CompileResponse`
  (`None` for the pyghidra pipeline, which has no per-line mapping).
- `frontend/src/api.ts` — matching TypeScript types.
- `frontend/src/pages/Editor.tsx` — the `TRUNC::` summary chip and the per-line
  `⌊⌋` / `±1` markers in the TRACE legend.

## Running the tests

```bash
cd backend
pip install -r requirements.txt
SECRET_KEY=test-secret-key pytest tests/test_truncation.py
```

The suite has two layers:

- **Unit tests** (`hint_for_binop`, `collect_truncation_hints`,
  `analyze_truncation`) — pure, source-driven, need no gcc. These always run.
- **End-to-end `/compile` tests** — exercise the real transpiler + gcc pipeline
  and assert both that `truncation_summary` reaches the API and that the asm the
  hint describes (a truncating `idiv`, or a strength-reduced shift for a
  power-of-two divisor) is actually what gcc emits. These are **skipped
  automatically** when gcc with 32-bit (`-m32`) support is unavailable, so the
  suite still passes in a toolchain-less environment.
