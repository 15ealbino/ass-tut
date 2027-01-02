# Floor-division & modulo sign-semantics hints (`divmod-semantics`)

A source-level analysis pass that flags every Python `//` (floor division) and
`%` (modulo) whose compiled C/assembly result **differs in value** from the
Python it was transpiled from — the silent Python→C integer-division porting bug.

## What it teaches (mission pillar)

**Pillar 2 — teach engineers to spot the Python/C bug behind the assembly.**
(Also **pillar 1** — it ties a specific Python line to the exact `idiv` it
becomes.)

This app's transpiler lowers Python `//` and `%` to the C operators `/` and `%`
(see `backend/app/transpiler.py`). That looks like a faithful translation, but C
defines integer division differently from Python:

| expression | Python (`//`, `%`)        | C (`/`, `%`)              |
|------------|---------------------------|---------------------------|
| `-7 // 2`  | `-4` (floor, toward −∞)    | `-3` (truncate, toward 0) |
| `-7 % 2`   | `1`  (sign of divisor)     | `-1` (sign of dividend)   |
| `7 // -2`  | `-4`                       | `-3`                      |
| `7 % -2`   | `-1`                       | `1`                       |

So whenever the operands can have **opposite signs**, the transpiled program
silently returns a different number than the Python source — a classic,
dangerous bug when porting integer math from Python to C. (All four rows were
verified against `gcc -O0 -m32` and CPython 3.13.)

### The third lens on the same `idiv`

This pass is the **value-semantics** lens. It joins two siblings that already
examine the same `//` / `%`:

- `strength.py` — the **cost** lens (`div-var`: a runtime divisor is a real,
  costly `idiv`; `div-pow2`: a power-of-two divisor is a cheap shift).
- `divzero.py` — the **crash** lens (`div-by-runtime`: an `idiv` by zero faults
  with SIGFPE, CWE-369).

A runtime `a // b` line therefore now carries **three** hints — cost, crash, and
value — the project's established "same instruction, many lenses" design. Even
when the cost is acceptable and the divisor is provably nonzero, the *answer can
still be wrong* for negative operands, and that is what this pass surfaces.

## How a learner uses it

1. Open the editor and write a program that divides, e.g.:
   ```python
   a = get_value()
   step = a // 2
   phase = a % 3
   ```
2. Compile. In the **TRACE** legend each flagged line shows a red marker:
   - `⌊≠` — `floordiv-trunc` (a `//` whose C `/` truncates instead of flooring)
   - `%±` — `mod-sign` (a `%` whose C `%` follows the dividend's sign)
3. Hover the line (or read the `DIVMOD::` summary chip) for the full explanation
   and a concrete numeric example (`-7 // 2` is `-4` in Python but `-3` in C).
4. Click the line to highlight the C and assembly it maps to, and read the
   `idiv` (for a runtime divisor) or the strength-reduced shift/magic-multiply
   (for a constant divisor) that computes the C-truncated result.

The lesson: never assume a naive `//` / `%` port keeps Python's value for
negative operands — re-derive the floor, or guard the sign.

## How it works technically

The pass is driven entirely by the **Python AST**, not the assembly, so it is
stable across gcc versions and needs no compiler to compute its hints.

- **`backend/app/divmod_semantics.py`**
  - `risk_for_binop(node)` — classifies one `ast.BinOp`:
    - not a `FloorDiv` / `Mod` → `None` (true division `/` is out of scope; it is
      an int-vs-float lesson, not a sign/rounding one).
    - a **fully constant** `//` / `%` (`-7 // 2`) → `None`: gcc folds it to an
      immediate, so no instruction reaches the asm pane (same rule as the
      sibling passes).
    - a `//` with at least one runtime operand → `("floordiv-trunc", message)`.
    - a `%`  with at least one runtime operand → `("mod-sign", message)`.
  - `collect_divmod_risks(source)` — walks the tree, attributes each risk to its
    source line, de-dupes same-kind hits per line, orders distinct kinds
    (`floordiv-trunc` before `mod-sign`).
  - `analyze_divmod_semantics(line_map, source)` — annotates every mapped line
    with a `divmod_hints` list (empty when nothing fires) and returns
    `{risk_totals, risks}`.
- **`backend/app/compile.py`** — runs the pass after `analyze_divzero` and adds
  `divmod_summary` to the `/compile` response.
- **`backend/app/schemas.py`** — `DivModHint`, `DivModRiskEntry`, `DivModSummary`;
  `LineMapping.divmod_hints`; `CompileResponse.divmod_summary` (`Optional`,
  `None` for the pyghidra pipeline).
- **Frontend** — `frontend/src/api.ts` adds the matching types; the per-line
  marker, the `DIVMOD::` summary chip, and the tooltips live in
  `frontend/src/pages/Editor.tsx`.

### Scope (deliberately tight)

- Only `//` (`ast.FloorDiv`) and `%` (`ast.Mod`). Python true division `/`
  (`ast.Div`) is **out of scope** — Python `/` is float division but the
  transpiler emits integer `/`, a distinct int-vs-float lesson.
- `//=` / `%=` never reach a successful compile (the transpiler's augmented-
  assignment set is `+= -= *= /=` only), so no AugAssign handling is needed.
- No value-range or sign analysis is attempted: this is a "the result *can*
  diverge for negative operands" risk flag, not a proof of a live bug — the same
  quiet-signal philosophy as the sibling passes.

## How to run its tests

Tests live in `backend/tests/test_divmod_semantics.py`, in two layers:

- **Unit** (pure functions, no gcc): `risk_for_binop`, `collect_divmod_risks`,
  `analyze_divmod_semantics`.
- **End-to-end** (`@needs_gcc`): real transpiler + `gcc -S -O0 -m32` through the
  `/compile` endpoint, asserting the summary reaches the API, a flagged line
  carries the hint inline, and the asm it points at really contains an `idiv`
  (and that a power-of-two divisor is strength-reduced instead). The e2e tests
  skip automatically when gcc with `-m32` support is unavailable.

From the `backend/` directory (the app requires `SECRET_KEY` to be set):

```bash
cd backend
pip install -r requirements.txt

# Just this feature's tests:
SECRET_KEY=dev-secret pytest tests/test_divmod_semantics.py -q

# A single test by name:
SECRET_KEY=dev-secret pytest tests/test_divmod_semantics.py -q \
  -k test_compile_divmod_coexists_with_strength_and_divzero

# The whole backend suite:
SECRET_KEY=dev-secret pytest -q
```

Expected: `47 passed` for the feature file; the full suite passes with the new
tests included. If gcc with `-m32` is missing, the `@needs_gcc` e2e tests report
as skipped and the unit tests still pass.

> **Note on `-m32`:** the pipeline compiles 32-bit assembly (`gcc -S -O0 -m32`),
> which needs the 32-bit libc headers (`gcc-multilib` / `libc6-dev-i386` on
> Debian/Ubuntu). Without them gcc cannot include `<stdio.h>` for `-m32`, so the
> e2e tests skip — exactly the toolchain-less case the `@needs_gcc` guard covers.
