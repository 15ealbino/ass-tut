from pydantic import BaseModel, EmailStr, Field
from typing import Dict, List, Literal, Optional

class UserRegister(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=100)

class UserLogin(BaseModel):
    email: EmailStr
    password: str

class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"

class StrengthHint(BaseModel):
    # One arithmetic strength hint for a Python line.
    #   kind    — stable label: "mul-pow2", "div-pow2", or "div-var".
    #   message — plain-English note tying the Python construct to the assembly
    #             it becomes: a compiler strength reduction (shift / bitwise AND)
    #             for a power-of-two constant, or a real idiv for a runtime divisor.
    kind: str
    message: str


class OverflowHint(BaseModel):
    # One integer-overflow risk hint for a Python line.
    #   kind    — stable label: "mul-overflow" (a runtime × runtime product) or
    #             "mul-accumulate" (an in-place `*=` inside a loop).
    #   message — plain-English note tying the Python multiplication to the 32-bit
    #             `imul` it becomes, and the silent signed-overflow wrap past
    #             INT_MAX that Python's arbitrary-precision ints never suffer.
    kind: str
    message: str


class DivZeroHint(BaseModel):
    # One division-by-zero risk hint for a Python line.
    #   kind    — stable label: "div-zero-const" (a constant zero divisor → a
    #             guaranteed fault) or "div-by-runtime" (a runtime divisor that
    #             may reach zero).
    #   message — plain-English note tying the Python divide/remainder to the
    #             single `idiv` it becomes, and the CPU divide-error (#DE →
    #             SIGFPE) that `idiv` takes on a zero divisor — a hard crash where
    #             Python would raise a catchable ZeroDivisionError (CWE-369).
    kind: str
    message: str


class SignedDivModHint(BaseModel):
    # One signed floor-division / modulo semantics hint for a Python line.
    #   kind    — stable label: "floordiv-trunc" (a `//` whose Python floor
    #             diverges from the emitted C truncating divide) or "mod-sign" (a
    #             `%` whose Python sign-of-divisor diverges from C's
    #             sign-of-dividend remainder).
    #   message — plain-English note tying the Python `//`/`%` to the single
    #             `idiv` (or pow2 shift + sign-fix) it becomes, and the silent
    #             wrong answer for negative operands that Python never produces —
    #             a correctness divergence with no error raised.
    kind: str
    message: str


class Branch(BaseModel):
    # One branch instruction as it appears on a single Python line's asm.
    #   mnemonic     — lowercased opcode with any size suffix (e.g. "jle", "jmp")
    #   conditional  — False for the jmp/jmpl unconditional family, else True
    #   direction    — forward | backward | self_loop | external | unknown
    #                  (forward = target below the branch — the if/else skip
    #                  pattern; backward = target above — a loop back-edge;
    #                  external = target label is not defined in this file, e.g.
    #                  a tail call; unknown = indirect target like `jmp *%eax`)
    #   target       — raw operand text (typically a label like ".L2"; empty
    #                  for a malformed no-operand line; starts with "*" for
    #                  an indirect target)
    mnemonic: str
    conditional: bool
    direction: str
    target: str


class LineMapping(BaseModel):
    c_lines: List[int]
    asm_lines: List[int]
    color: str
    # Cost analysis (transpile pipeline only). Number of real x86 instructions
    # this Python line compiled to, plus flags for expensive mnemonics
    # ("div", "mul", "call"). Default to the empty/zero case so the pyghidra
    # pipeline — which does not compute per-line cost — still validates.
    asm_count: int = 0
    flags: List[str] = Field(default_factory=list)
    # Instruction mix: how this line's asm splits across categories
    # (mem / compute / branch / call / stack / other). Zero categories are
    # omitted. Empty for the pyghidra pipeline, which computes no per-line mix.
    category_counts: Dict[str, int] = Field(default_factory=dict)
    # Register footprint: the canonical 32-bit x86 registers this Python line's
    # assembly touches, in stable display order (explicit operands plus implicit
    # ones like %edx:%eax on integer division). Empty for the pyghidra pipeline,
    # which computes no per-line footprint.
    registers: List[str] = Field(default_factory=list)
    # Stack frame map: the distinct %ebp-relative stack slots this Python line's
    # assembly touches (e.g. "-4(%ebp)", "8(%ebp)"), ordered by offset ascending
    # (locals first, then incoming args). Empty for the pyghidra pipeline, which
    # computes no per-line frame map.
    stack_slots: List[str] = Field(default_factory=list)
    # Memory traffic: how many memory reads (loads) and writes (stores) this
    # Python line's assembly performs, splitting the instruction-mix "mem" bucket
    # by direction. Only nonzero of {"loads", "stores"} are present. Empty for the
    # pyghidra pipeline, which computes no per-line memory traffic.
    memory_counts: Dict[str, int] = Field(default_factory=dict)
    # Arithmetic strength hints: source-level notes for this Python line whose
    # arithmetic the compiler strength-reduces (a power-of-two multiply/divide →
    # shift / bitwise AND) or cannot (a runtime divisor → a real idiv). Empty when
    # the line has no flagged arithmetic, and empty for the pyghidra pipeline,
    # which computes no per-line hints.
    strength_hints: List[StrengthHint] = Field(default_factory=list)
    # Integer-overflow risk hints: source-level notes for this Python line whose
    # multiplication can silently overflow the 32-bit C `int` this transpiler
    # emits — a runtime × runtime product ("mul-overflow") or an in-place `*=`
    # accumulator inside a loop ("mul-accumulate"). Empty when the line has no
    # flagged multiplication, and empty for the pyghidra pipeline, which computes
    # no per-line hints.
    overflow_hints: List[OverflowHint] = Field(default_factory=list)
    # Division-by-zero risk hints: source-level notes for this Python line whose
    # divide/remainder lowers to a single `idiv` that faults on a zero divisor —
    # a constant zero ("div-zero-const", a guaranteed #DE/SIGFPE crash) or a
    # runtime divisor that may reach zero ("div-by-runtime", CWE-369). Empty when
    # the line has no flagged division, and empty for the pyghidra pipeline, which
    # computes no per-line hints. (The crash-lens complement to strength_hints'
    # "div-var", which describes the same idiv through the cost lens.)
    divzero_hints: List[DivZeroHint] = Field(default_factory=list)
    # Signed floor-division / modulo semantics hints: source-level notes for this
    # Python line whose `//` or `%` on a runtime operand diverges from the C int
    # division the transpiler emits — Python `//` floors toward −∞ while the
    # emitted divide truncates toward zero ("floordiv-trunc"), and Python `%`
    # follows the divisor's sign while C's follows the dividend's ("mod-sign"). A
    # silent wrong answer for negative operands with no error raised. Empty when
    # the line has no flagged `//`/`%`, and empty for the pyghidra pipeline, which
    # computes no per-line hints. (The correctness-lens complement to
    # strength_hints' cost view and divzero_hints' crash view of the same idiv.)
    signed_divmod_hints: List[SignedDivModHint] = Field(default_factory=list)
    # Branch-sense map: how this line's conditional jumps split by sense
    # ("signed", "unsigned", "equality", "unconditional", "other") — the
    # signed-vs-unsigned distinction that decides whether a comparison is safe.
    # Only nonzero senses are present. Empty for the pyghidra pipeline, which
    # computes no per-line branch map. (Named `*_sense*` to coexist with the
    # separate branch-flow-map's `branches` field, which classifies by direction.)
    branch_sense_counts: Dict[str, int] = Field(default_factory=dict)
    # Cycle-cost estimate: the summed approximate relative cycle weight of the
    # instructions this Python line compiled to (a divide weighs ~20, a multiply
    # or call ~3-4, most staples 1). A latency-oriented sharpening of asm_count —
    # the costliest line is not always the longest. Zero for the pyghidra
    # pipeline, which computes no per-line cycle estimate.
    cycle_estimate: int = 0
    # Branch flow: every branch instruction this Python line emits, in
    # occurrence order. Each entry names the mnemonic, whether it is
    # conditional, its direction relative to its source line (forward =
    # if/else branch-around, backward = loop back-edge), and the raw target
    # label. Empty for the pyghidra pipeline, which computes no per-line
    # branch map.
    branches: List[Branch] = Field(default_factory=list)
    # Loop-depth map: how many loops this Python line's assembly runs inside,
    # recovered from the loop back-edges (the max nesting over the line's asm).
    # 0 = straight-line code outside every loop; 2 = inside two nested loops, so
    # the line runs (outer × inner) times. The run-count multiplier the cost and
    # cycle estimates omit. 0 for the pyghidra pipeline, which computes no
    # per-line loop depth.
    loop_depth: int = 0
    # Addressing-mode map: how this line's asm operands split across addressing
    # modes ("immediate", "register", "displacement", "indexed", "segment",
    # "direct") — the mode a reverse-engineer reads first. The "indexed" (scaled
    # base+index) mode is the fingerprint of array-element access; the "segment"
    # (%gs:/%fs:) mode is the stack-canary access -fstack-protector-strong emits.
    # Counts are of operands; only nonzero modes are present. Empty for the
    # pyghidra pipeline, which computes no per-line addressing map.
    addressing_counts: Dict[str, int] = Field(default_factory=dict)
    # EFLAGS-effect map: how this line's instructions split by their flag role
    # ("set-cmp" = a dedicated cmp/test flag setter, "set-alu" = arithmetic that
    # sets flags as a side effect, "use" = a flag consumer like a conditional
    # jump / setcc / cmov). Surfaces the invisible EFLAGS dependency a jcc rides
    # on — the flags it reads carry in no operand. Counts are of instructions;
    # only nonzero roles are present. Empty for the pyghidra pipeline, which
    # computes no per-line flag map.
    flag_effect_counts: Dict[str, int] = Field(default_factory=dict)
    # Construct map: the kind of Python statement this line is — "assign",
    # "augassign", "for", "while", "if", "funcdef", "classdef", "return",
    # "break", "continue", "call", "import", or "expr". Empty string when the
    # line is not one of the named statement kinds. Derived from the Python AST
    # (needs no asm); the frontend pairs the kind with the asm shape it lowers
    # to. Empty for the pyghidra pipeline, which computes no per-line construct.
    # (Named construct_kind, not construct, to avoid shadowing pydantic
    # BaseModel's deprecated `construct` classmethod.)
    construct_kind: str = ""
    # Immediate map: the distinct immediate operands ($5, $10, $0) this Python
    # line's assembly embeds, in first-appearance order — the literal Python
    # constant traced straight to the machine-code operand it becomes. Where the
    # addressing map only counts THAT an operand is an immediate, this shows WHICH
    # value. Empty when the line embeds no immediates, and for the pyghidra
    # pipeline, which computes no per-line immediate map.
    immediates: List[str] = Field(default_factory=list)


class Hotspot(BaseModel):
    py_line: int
    asm_count: int
    flags: List[str]


class CostSummary(BaseModel):
    total_instructions: int
    hotspots: List[Hotspot]
    # Program-wide instruction mix, same categories as LineMapping.category_counts.
    category_totals: Dict[str, int] = Field(default_factory=dict)


class RegisterSummary(BaseModel):
    # Program-wide register footprint: each canonical register mapped to the
    # number of instructions that reference it, in stable display order.
    register_totals: Dict[str, int] = Field(default_factory=dict)


class StackSummary(BaseModel):
    # Program-wide stack frame map.
    #   slot_totals  — each %ebp-relative slot label mapped to the number of
    #                  instructions that reference it, ordered by offset ascending.
    #   frame_slots  — number of distinct slots touched.
    #   locals_bytes — magnitude of the most-negative offset; a LOWER-BOUND
    #                  estimate of the local-variable region (the prologue's
    #                  `sub $N, %esp` carries no .loc and alignment padding is
    #                  not counted).
    slot_totals: Dict[str, int] = Field(default_factory=dict)
    frame_slots: int = 0
    locals_bytes: int = 0


class MemorySummary(BaseModel):
    # Program-wide memory traffic: the total number of memory reads (loads) and
    # writes (stores) across the whole program. Both keys are always present.
    memory_totals: Dict[str, int] = Field(default_factory=lambda: {"loads": 0, "stores": 0})


class StrengthHintSummaryEntry(BaseModel):
    # One flagged Python line in the program-wide strength summary.
    py_line: int
    kind: str
    message: str


class StrengthSummary(BaseModel):
    # Program-wide arithmetic strength hints.
    #   hint_totals — each hint kind mapped to the number of lines carrying it,
    #                 ordered by kind (mul-pow2, div-pow2, div-var); zeros omitted.
    #   hints       — every flagged line, ordered by (py_line, kind).
    hint_totals: Dict[str, int] = Field(default_factory=dict)
    hints: List[StrengthHintSummaryEntry] = Field(default_factory=list)


class OverflowRiskEntry(BaseModel):
    # One flagged Python line in the program-wide overflow summary.
    py_line: int
    kind: str
    message: str


class OverflowSummary(BaseModel):
    # Program-wide integer-overflow risk hints.
    #   risk_totals — each risk kind mapped to the number of lines carrying it,
    #                 ordered by kind (mul-overflow, mul-accumulate); zeros omitted.
    #   risks       — every flagged line, ordered by (py_line, kind).
    risk_totals: Dict[str, int] = Field(default_factory=dict)
    risks: List[OverflowRiskEntry] = Field(default_factory=list)


class DivZeroRiskEntry(BaseModel):
    # One flagged Python line in the program-wide division-by-zero summary.
    py_line: int
    kind: str
    message: str


class DivZeroSummary(BaseModel):
    # Program-wide division-by-zero risk hints.
    #   risk_totals — each risk kind mapped to the number of lines carrying it,
    #                 ordered by kind (div-zero-const, div-by-runtime); zeros
    #                 omitted.
    #   risks       — every flagged line, ordered by (py_line, kind).
    risk_totals: Dict[str, int] = Field(default_factory=dict)
    risks: List[DivZeroRiskEntry] = Field(default_factory=list)


class SignedDivModRiskEntry(BaseModel):
    # One flagged Python line in the program-wide signed-divmod summary.
    py_line: int
    kind: str
    message: str


class SignedDivModSummary(BaseModel):
    # Program-wide signed floor-division / modulo semantics hints.
    #   risk_totals — each kind mapped to the number of lines carrying it,
    #                 ordered by kind (floordiv-trunc, mod-sign); zeros omitted.
    #   risks       — every flagged line, ordered by (py_line, kind).
    risk_totals: Dict[str, int] = Field(default_factory=dict)
    risks: List[SignedDivModRiskEntry] = Field(default_factory=list)


class BranchSenseSummary(BaseModel):
    # Program-wide branch-sense map: each branch sense
    # ("signed" / "unsigned" / "equality" / "unconditional" / "other") mapped to
    # the number of conditional/unconditional jumps of that sense, in stable
    # display order with zero senses omitted. Empty when the program has no
    # jumps at all. (Distinct from the branch-flow-map's BranchSummary, which
    # tallies jump direction — forward/backward/etc.)
    branch_totals: Dict[str, int] = Field(default_factory=dict)


class CycleHotspot(BaseModel):
    py_line: int
    cycles: int


class CycleSummary(BaseModel):
    # Program-wide cycle-cost estimate.
    #   total_cycles — sum of every mapped instruction's approximate cycle weight.
    #   hotspots     — Python lines ranked by estimated cost (costliest first),
    #                  the cycle-weighted counterpart to CostSummary.hotspots.
    # These are coarse RELATIVE teaching estimates, not cycle-accurate figures.
    total_cycles: int = 0
    hotspots: List[CycleHotspot] = Field(default_factory=list)


class BranchSummary(BaseModel):
    # Program-wide branch flow counts. Per-line branch entries live on
    # LineMapping.branches; this summary tallies them.
    #   total          — number of branch instructions overall
    #   conditional    — count where mnemonic is not jmp/jmpl
    #   unconditional  — count of jmp/jmpl
    #   forward        — target's asm line > source's (if/else branch-around)
    #   backward       — target's asm line < source's (loop back-edge)
    #   self_loop      — target's asm line == source's
    #   external       — target label is not defined in this asm file (tail call)
    #   unknown        — indirect target (`jmp *%eax`) or missing operand
    total: int = 0
    conditional: int = 0
    unconditional: int = 0
    forward: int = 0
    backward: int = 0
    self_loop: int = 0
    external: int = 0
    unknown: int = 0


class LoopHotspot(BaseModel):
    # One Python line that runs inside at least one loop.
    #   py_line    — the 1-indexed Python source line.
    #   loop_depth — how many loops the line's assembly runs inside.
    py_line: int
    loop_depth: int


class LoopSummary(BaseModel):
    # Program-wide loop-depth map, recovered from the asm back-edges.
    #   loop_count — number of loops, i.e. distinct back-edge target labels
    #                (multiple back-edges to one head — a compound or/and
    #                condition — count as one loop); one per source for/while.
    #   max_depth  — deepest loop nesting anywhere in the program (0 = no loops).
    #   hotspots   — every Python line at depth >= 1 (the lines that run
    #                repeatedly), ranked by depth descending then line number.
    # Depth is the run-count multiplier the cost/cycle estimates omit: a costly
    # line at depth 2 runs (outer × inner) times.
    loop_count: int = 0
    max_depth: int = 0
    hotspots: List[LoopHotspot] = Field(default_factory=list)


class AddressingSummary(BaseModel):
    # Program-wide addressing-mode map: each addressing mode ("immediate" /
    # "register" / "displacement" / "indexed" / "segment" / "direct") mapped to
    # the number of operands using it, in stable display order with zero modes
    # omitted. Empty only when the program has no operands at all. At -O0 the
    # "displacement" mode dominates (every local is a %ebp stack slot); an
    # "indexed" entry means a scaled array-element access appears somewhere; a
    # "segment" entry is the stack canary (-fstack-protector-strong) made visible.
    addressing_totals: Dict[str, int] = Field(default_factory=dict)


class FlagSummary(BaseModel):
    # Program-wide EFLAGS-effect map: each flag role
    # ("set-cmp" / "set-alu" / "use") mapped to the number of instructions in
    # that role, in stable display order with zero roles omitted. Empty when the
    # program has no flag traffic at all. In a healthy comparison-driven program
    # "set-cmp" tracks "use" (each conditional jump has a compare that feeds it);
    # "set-alu" counts arithmetic that writes flags as a side effect — the
    # instructions that could silently clobber a compare's flags if reordered
    # between it and its jump. (Distinct from BranchSenseSummary, which names the
    # jump's signed/unsigned sense, and BranchSummary, which names its direction.)
    flag_totals: Dict[str, int] = Field(default_factory=dict)


class ConstructSummary(BaseModel):
    # Program-wide construct map: each statement kind ("assign", "for", "if",
    # "funcdef", …) mapped to the number of MAPPED Python lines of that kind, in
    # stable display order with zero kinds omitted. A one-glance summary of the
    # program's structural shape. Empty for the pyghidra pipeline, which computes
    # no per-line construct map.
    construct_totals: Dict[str, int] = Field(default_factory=dict)


class ImmediateSummary(BaseModel):
    # Program-wide immediate map.
    #   immediate_totals — each distinct immediate operand ($5, $10, $.LC0) mapped
    #                      to the number of instructions that use it, ordered
    #                      literals-first then by descending count (then text).
    #   literals         — number of DISTINCT literal (numeric) immediates: "how
    #                      many different numbers the program embeds".
    #   addresses        — number of DISTINCT address (symbolic) immediates, e.g.
    #                      $.LC0 string-literal addresses the compiler materialised.
    immediate_totals: Dict[str, int] = Field(default_factory=dict)
    literals: int = 0
    addresses: int = 0


class GlossaryEntry(BaseModel):
    # One distinct x86 mnemonic present in the compiled asm, with a plain-English
    # meaning. `base` is the canonical opcode family (e.g. "mov"), `category` is
    # the same six-bucket classification as the instruction-mix feature.
    mnemonic: str
    base: str
    category: str
    description: str

# Compile backend selectors:
#   transpile — the AST→C→gcc pipeline (default; supports per-line mapping)
#   pyghidra  — Nuitka → native binary → Ghidra disassembly + decompiled C
CompileMethod = Literal["transpile", "pyghidra"]

class CompileRequest(BaseModel):
    # Enforce the character cap at the schema layer so oversized bodies are
    # rejected before they are fully deserialized by the application logic.
    code: str = Field(max_length=10_000)
    method: CompileMethod = "transpile"

class CompileResponse(BaseModel):
    python_lines: List[str]
    c_code: str
    c_lines: List[str]
    asm_code: str
    asm_lines: List[str]
    line_map: Dict[int, LineMapping]
    # Present for the transpile pipeline; None for pyghidra (no per-line cost).
    cost_summary: Optional[CostSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line
    # register footprint).
    register_summary: Optional[RegisterSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line frame map).
    stack_summary: Optional[StackSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line memory
    # traffic).
    memory_summary: Optional[MemorySummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line branch
    # sense map).
    branch_sense_summary: Optional[BranchSenseSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line cycle
    # estimate).
    cycle_summary: Optional[CycleSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line branch
    # map).
    branch_summary: Optional[BranchSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line loop
    # depth map).
    loop_summary: Optional[LoopSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line
    # addressing map).
    addressing_summary: Optional[AddressingSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line EFLAGS
    # map).
    flag_summary: Optional[FlagSummary] = None
    # Present for the transpile pipeline; None for pyghidra (no per-line immediate
    # map). The actual immediate constants each Python line's asm embeds.
    immediate_summary: Optional[ImmediateSummary] = None
    # Glossary of the distinct mnemonics in the compiled asm. Empty for the
    # pyghidra pipeline, which does not annotate its disassembly.
    asm_glossary: List[GlossaryEntry] = Field(default_factory=list)
    # Source-level arithmetic strength hints for the transpile pipeline; None for
    # pyghidra (no per-line Python→asm mapping to hang hints off).
    strength_summary: Optional[StrengthSummary] = None
    # Source-level integer-overflow risk hints for the transpile pipeline; None
    # for pyghidra (no per-line Python→asm mapping to hang hints off).
    overflow_summary: Optional[OverflowSummary] = None
    # Source-level division-by-zero risk hints for the transpile pipeline; None
    # for pyghidra (no per-line Python→asm mapping to hang hints off).
    divzero_summary: Optional[DivZeroSummary] = None
    # Source-level signed floor-division / modulo semantics hints for the transpile
    # pipeline; None for the pyghidra pipeline.
    signed_divmod_summary: Optional[SignedDivModSummary] = None
    # Construct map for the transpile pipeline; None for pyghidra (no per-line
    # Python→asm mapping to classify).
    construct_summary: Optional[ConstructSummary] = None
