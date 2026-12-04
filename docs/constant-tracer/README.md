# Immediate / Constant Tracer

> Feature branch: `feat/constant-tracer`

## What it teaches

**Mission pillar 1 — make the Python → C → x86 mapping concrete** — with a
secondary **pillar 2 — train the reverse-engineering eye to read raw assembly.**

The sibling asm passes each answer one question about a Python line's compiled
output: the [instruction mix](../asm-instruction-mix/README.md) says *what kind*
of work it does, the [addressing map](../addressing-modes/README.md) says *what
mode* each operand uses, the [register footprint](../register-footprint/README.md)
says *which registers* it touches. This pass answers the most direct question a
learner asks the instant they first meet a disassembly: **where did my number
go?** — it surfaces the actual immediate **values** (`$42`, `$10`, `$0`) each
Python line's instructions carry.

The [addressing map](../addressing-modes/README.md) already *counts* how many
operands are immediates; it never shows **which**. That gap is exactly the one
this pass fills, and it is the single most concrete Python → C → asm trace there
is:

```text
x = 42              =>   int x = 42;          =>   movl  $42, -4(%ebp)
for i in range(10)  =>   for (... i < 10 ...) =>   cmpl  $10, -8(%ebp)
```

It reports two things:

- **Per Python line** — an `immediates` list of the distinct immediate operands
  that line's assembly embeds, in first-appearance order, e.g. `["$42"]` or
  `["$10", "$0"]`.
- **Program-wide** — an `immediate_summary`:
  - `immediate_totals` — each distinct immediate mapped to the number of
    instructions that use it, ordered **literals first** then by descending count,
    e.g. `{ "$0": 3, "$10": 1, "$42": 1, "$.LC0": 1 }`.
  - `literals` / `addresses` — the counts of **distinct** immediates of each kind:
    "how many different numbers the program embeds" vs "how many different
    addresses the compiler materialised".

### Why this is its own lesson

An immediate operand is where a Python literal becomes machine code with **no
transformation at all** — the `42` you typed is right there in the `movl` as
`$42`. Every other pass describes a line's assembly; this one lets you read your
own constant out of it.

- **Pillar 1 — the trace you can verify with your own eyes.** Declare `x = 42`
  and the `$42` appears on exactly that Python line's assembly. Set a loop bound
  with `range(10)` and `$10` shows up as the compare operand. The abstract claim
  "constants become immediate operands" becomes something you check, not
  something you take on faith.
- **Pillar 2 — immediates are where the magic numbers live.** A reverse-engineer
  reads a program's buffer sizes, loop bounds, sentinels, and the `$0` of an
  initialisation straight off its immediates. A bound that should be `$64`
  compiled as `$72`, or a length check against the wrong constant, is a bug you
  find by *reading the immediates* next to the source that produced them.

The **literal vs address** split matters because the two tell different stories.
A `literal` (`$5`, `$-1`, `$0x10`) is a number the learner wrote. An `address`
(`$.LC0`) is a string-literal address the compiler *materialised* — it appears,
for example, when you `print("hi")` and the format/argument string's address is
loaded as an immediate. Separating them keeps "the numbers you wrote" distinct
from "addresses the toolchain invented."

## How a learner uses it

1. Write Python in the editor and compile (the default `transpile` pipeline).
2. Inspect the `/compile` response (or a future editor read-out — see
   [Scope](#scope)): each `line_map[py]` entry now carries an `immediates` list,
   and the top-level `immediate_summary` carries the program's constant pool.
3. Experiment with the trace:

   ```python
   x = 42
   y = x + 10
   print(y)
   ```

   - The `x = 42` line's `immediates` is `["$42"]`.
   - The `y = x + 10` line's `immediates` is `["$10"]`.
   - The program-wide `immediate_totals` includes `$42`, `$10`, and the `$0` of
     `main`'s `return 0;`.

   Change `42` to `0x2a` in your head and note it is the *same* value `$42` in the
   asm; change the loop bound and watch the compare immediate follow it.

## How it works technically

The compile pipeline already builds a `line_map` of
`py_line → { c_lines, asm_lines, color }` by parsing GCC `.loc` directives, and
the cost / mix / register / addressing passes annotate each entry. The immediate
map is another **independent pass over the same already-mapped assembly** — no
extra compilation. It lives in its own module, `backend/app/immediates.py`:

1. `classify_immediate(immediate)` sorts one immediate into `literal` or
   `address`. A leading `$` is stripped defensively; the payload is a `literal`
   when it matches `_LITERAL_RE` (`^-?(?:0x[0-9a-fA-F]+|[0-9]+)$` — decimal or
   `0x` hex, optionally signed) and an `address` otherwise (`$.LC0`, `$helper`).
2. `instruction_immediates(text)` returns the `$`-prefixed operands of one
   instruction, in source order. Labels (`.L2:`), directives (leading `.`,
   including `.long 5` — assembler **data**, not a computed constant), and
   operand-less instructions (`ret`, `cltd`) contribute nothing. It reuses the
   same **top-level-comma** splitter (`_split_operands`) as the addressing /
   memory passes, so a scaled-index operand like `-8(%ebp,%eax,4)` stays intact
   and the immediate source is isolated cleanly.
3. `analyze_immediates(line_map, asm_lines)` runs alongside the other per-line
   passes, adds an `immediates` list (distinct, first-appearance order) to each
   `line_map` entry, and returns
   `{ "immediate_totals": { imm: count, … }, "literals": N, "addresses": N }`.
4. These fields are declared on `LineMapping` and a new `ImmediateSummary` in
   `backend/app/schemas.py` (defaulting to empty / `None`, so the pyghidra
   pipeline — which computes no per-line immediate map — still validates), and
   mirrored in the frontend types in `frontend/src/api.ts`.

**Counting convention:** `immediate_totals` counts, per immediate, the number of
**instructions** that use it — an immediate repeated within a single instruction
counts once for that instruction (`dict.fromkeys` de-duplicates per instruction).
As with the sibling register/addressing passes, an asm line shared by two Python
lines' mappings is counted once per Python line; at GCC's `.loc` granularity that
sharing is rare. A defensively-skipped out-of-range asm index contributes
nothing. By construction, `literals + addresses == len(immediate_totals)`.

## Scope

- **In scope:** per-line distinct immediate operand values and a program-wide
  immediate summary (with the literal/address split) in the `/compile` API
  response, for the transpile pipeline; and the matching TypeScript contract in
  `frontend/src/api.ts`.
- **Out of scope:**
  - **Editor UI rendering.** This change is a backend analysis pass plus the
    frontend *type* contract; it deliberately does **not** add a chip or tooltip
    to `frontend/src/pages/Editor.tsx`. Surfacing the immediates in the editor is
    a clean follow-up that only needs to consume the already-typed
    `immediate_summary` / `immediates` fields (the sibling
    [addressing map](../addressing-modes/README.md) shows the chip + tooltip
    pattern to copy).
  - Resolving *which* variable a constant initialises, or the width of the move
    that carries it (byte vs dword).
  - Evaluating constant **expressions** — `y = x + 10` embeds `$10`, but a
    folded expression's intermediate values are whatever gcc emits; the pass
    reports operands verbatim, it does not fold or interpret them.
  - `.long`/`.byte` data immediates (assembler-emitted data, not instruction
    operands).
  - The pyghidra pipeline; any change to the transpiler or C/asm generation, or
    to the existing per-line passes (this pass is orthogonal and purely additive).

## Running the tests

```bash
cd backend
pip install -r requirements.txt
SECRET_KEY=dev-secret pytest tests/test_immediates.py
```

The test file has two layers:

- **Unit tests** for `classify_immediate` (literal vs address, signed/hex forms,
  optional `$`, and `$5f` / `$1+2` falling to `address`), `instruction_immediates`
  (literal sources, a `$.LC0` address, no-immediate register/memory lines, the
  `leal .LC0(%ebx)` address *form* that is **not** a `$`-immediate, operand-less
  instructions, labels, `.long` data, and scaled-index operands kept intact), and
  `analyze_immediates` (per-line first-appearance order, literals-before-addresses
  and descending-count ordering, per-instruction de-dup, cross-line accumulation,
  out-of-range defensiveness, empty input, a no-immediate line, and the
  `literals + addresses == distinct` invariant). These need no toolchain.
- **End-to-end `/compile` tests** that run the real transpiler + gcc pipeline and
  assert the signal reaches the API response: `immediate_summary` is present and
  every immediate is `$`-prefixed; a Python literal (`x = 42`) is traceable to the
  `$42` immediate on its own line; a `range(10)` loop bound appears as `$10`; the
  kind counts are consistent; and a repeated `$0` accumulates. These are marked
  `needs_gcc` and **skip automatically** if `gcc` with `-m32` support is
  unavailable. A separate failure-path test asserts a `TranspileError`
  (unsupported `import os`) returns **HTTP 422** with no `immediate_summary`; it
  runs everywhere, because the transpile failure is raised before gcc is invoked.
