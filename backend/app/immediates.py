"""
Immediate-operand map — the literal constants each Python line's assembly embeds.

The sibling asm passes each answer one question about a Python line's compiled
output: the instruction mix says what KIND of work it does, the addressing map
says what MODE each operand uses, the register footprint says WHICH registers it
touches. This pass answers the most direct question a learner asks when they
first meet a disassembly: *where did my number go?* — it surfaces the actual
immediate values (`$5`, `$10`, `$0`) each Python line's instructions carry.

The addressing map already COUNTS how many operands are immediates; it never
shows WHICH. That gap is exactly the one this pass fills, and it is the single
most concrete Python -> C -> asm trace there is:

    x = 42            =>   int x = 42;        =>   movl  $42, -4(%ebp)
    for i in range(10)=>   for (... i < 10 ...)=>  cmpl  $10, -8(%ebp)

The lessons this teaches (mission pillars 1 and 2):
  * Pillar 1 (make the mapping concrete): a learner can read their own literal
    straight out of the machine code. The `42` they typed is right there as
    `$42` in the `movl` — not described, not summarised, but the literal token
    itself. Clicking a Python line and seeing its immediates makes "constants
    become immediate operands" something you verify with your own eyes rather
    than take on faith.
  * Pillar 2 (spot the tell): immediates are where a reverse-engineer reads a
    program's magic numbers — buffer sizes, loop bounds, sentinel values, the
    `$0` of an initialisation. A bound that should be `$64` showing up as `$72`,
    or a length check against the wrong constant, is a bug you find by reading
    the immediates. Surfacing them per line trains that habit on code whose
    source you already have in the pane next to it.

Classification is purely syntactic on the AT&T operand text. An immediate in
AT&T syntax always begins with `$`; it is a `literal` when the rest is a plain
number (decimal or `0x` hex, optionally signed) and an `address` otherwise — a
symbolic address constant such as `$.LC0` (the address of a string literal) or
`$some_symbol`. The split lets the summary separate "the numbers you wrote" from
"addresses the compiler materialised", which are different teaching stories.
"""
import re
from typing import Dict, List

# A numeric immediate payload (the text after the leading `$`): an optional sign
# then either a `0x…` hex run or a decimal run. Anything else after the `$`
# (`.LC0`, `main`, `_shim_dict_d_get`) is a symbolic address constant.
_LITERAL_RE = re.compile(r"^-?(?:0x[0-9a-fA-F]+|[0-9]+)$")

# Stable display order for the two immediate kinds: the numbers a learner wrote
# come first, materialised addresses second.
_KIND_ORDER = {"literal": 0, "address": 1}


def classify_immediate(immediate: str) -> str:
    """Classify one AT&T immediate operand as ``"literal"`` or ``"address"``.

    ``immediate`` is a single operand string; a leading ``$`` is optional and
    stripped defensively (so both ``"$42"`` and ``"42"`` classify the same).

    * ``literal`` — a plain numeric constant: decimal or ``0x`` hex, optionally
      signed (``$5``, ``$-1``, ``$0``, ``$0x10``). These are the values a learner
      typed in their Python source.
    * ``address`` — anything else after the ``$``: a symbolic address constant
      such as ``$.LC0`` (a string-literal address) or ``$helper`` (a symbol
      address). Not a number the learner wrote, but an address the compiler
      materialised.
    """
    op = immediate.strip()
    if op.startswith("$"):
        op = op[1:]
    return "literal" if _LITERAL_RE.match(op) else "address"


def _split_operands(operand_str: str) -> List[str]:
    """Split an AT&T operand string on top-level commas, keeping commas that sit
    inside an addressing-mode parenthesis together (so ``(%eax,%ecx,4)`` stays
    one operand).

    Mirrors the splitter used by the addressing / memory-traffic passes; kept
    local so this module stays self-contained like the other per-line analysers.
    """
    operands: List[str] = []
    depth = 0
    current: List[str] = []
    for ch in operand_str:
        if ch == "(":
            depth += 1
            current.append(ch)
        elif ch == ")":
            depth = max(0, depth - 1)
            current.append(ch)
        elif ch == "," and depth == 0:
            operands.append("".join(current).strip())
            current = []
        else:
            current.append(ch)
    tail = "".join(current).strip()
    if tail:
        operands.append(tail)
    return operands


def instruction_immediates(text: str) -> List[str]:
    """Return the immediate operands on one assembly instruction line, in source
    order.

    ``text`` is a raw display-asm line. Labels (``.L2:``), directives
    (``.cfi_*``, ``.long 5``) and any operand-less instruction (``ret``,
    ``cltd``) contribute nothing and return ``[]`` — only ``$``-prefixed operands
    of real instructions are returned. A ``.long 5`` directive is deliberately
    NOT counted: it is data emitted by the assembler, not a constant the program
    computes with, so immediates are drawn only from instruction operands.
    """
    stripped = text.strip()
    if not stripped or stripped.startswith(".") or stripped.endswith(":"):
        return []
    parts = stripped.split(None, 1)
    if len(parts) < 2:
        return []  # operand-less instruction (ret, cltd, leave, nop, …)
    return [op for op in _split_operands(parts[1]) if op.startswith("$")]


def _order_immediates(counts: Dict[str, int]) -> Dict[str, int]:
    """Return ``counts`` ordered for display: literals before addresses, then by
    descending instruction count, then by the immediate text (for a stable,
    deterministic order among ties)."""
    return {
        imm: counts[imm]
        for imm in sorted(
            counts,
            key=lambda imm: (_KIND_ORDER[classify_immediate(imm)], -counts[imm], imm),
        )
    }


def analyze_immediates(
    line_map: Dict[int, dict],
    asm_lines: List[str],
) -> dict:
    """Annotate each ``line_map`` entry with an ``immediates`` list (the distinct
    immediate operands that line's assembly uses, in first-appearance order) and
    return a program-wide summary. Mutates ``line_map`` in place.

    ``asm_lines`` is the filtered display assembly, 1-indexed by the numbers
    stored in each entry's ``asm_lines`` (same convention as ``analyze_cost`` and
    the other per-line passes). Out-of-range indices are skipped defensively.

    The summary is::

        {
          "immediate_totals": {imm: instruction_count, ...},  # ordered (see below)
          "literals":  <number of DISTINCT literal immediates>,
          "addresses": <number of DISTINCT address immediates>,
        }

    ``immediate_totals`` counts, per immediate, the number of instructions that
    use it (an immediate named twice in one instruction counts once for that
    instruction), ordered literals-first then by descending count. ``literals`` /
    ``addresses`` are the counts of DISTINCT immediates of each kind — "how many
    different numbers the program embeds" vs "how many different addresses".
    """
    totals: Dict[str, int] = {}
    for mapping in line_map.values():
        seen: List[str] = []
        seen_set: set = set()
        for asm_no in mapping.get("asm_lines", []):
            # asm_no is 1-indexed into the filtered display asm; skip strays.
            if not (1 <= asm_no <= len(asm_lines)):
                continue
            imms = instruction_immediates(asm_lines[asm_no - 1])
            # Count each instruction once per DISTINCT immediate it carries
            # (dict.fromkeys dedupes while preserving source order).
            for imm in dict.fromkeys(imms):
                totals[imm] = totals.get(imm, 0) + 1
                if imm not in seen_set:
                    seen_set.add(imm)
                    seen.append(imm)
        mapping["immediates"] = seen

    literals = sum(1 for imm in totals if classify_immediate(imm) == "literal")
    return {
        "immediate_totals": _order_immediates(totals),
        "literals": literals,
        "addresses": len(totals) - literals,
    }
