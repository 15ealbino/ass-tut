const BASE = '/api'

let _token: string | null = null

export function setToken(t: string) { _token = t }
export function clearToken() { _token = null }
export function hasToken() { return !!_token }

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  }
  if (_token) headers['Authorization'] = `Bearer ${_token}`
  const res = await fetch(`${BASE}${path}`, { ...options, headers })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }))
    throw new Error(err.detail ?? 'Request failed')
  }
  return res.json()
}

export interface AuthResponse { access_token: string; token_type: string }

export function register(email: string, password: string) {
  return request<AuthResponse>('/auth/register', { method: 'POST', body: JSON.stringify({ email, password }) })
}

export function login(email: string, password: string) {
  return request<AuthResponse>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) })
}

export interface LineMapping {
  c_lines: number[]
  asm_lines: number[]
  color: string
  // Cost analysis (transpile pipeline). Number of real x86 instructions this
  // Python line compiled to, plus flags for expensive mnemonics.
  asm_count?: number
  flags?: string[]
  // Instruction mix: how this line's asm splits across categories
  // (mem / compute / branch / call / stack / other). Zero categories omitted.
  category_counts?: Record<string, number>
  // Register footprint: canonical 32-bit x86 registers this line's asm touches,
  // in stable display order (includes implicit regs like edx:eax on division).
  registers?: string[]
  // Stack frame map: the distinct %ebp-relative stack slots this line's asm
  // touches (e.g. "-4(%ebp)", "8(%ebp)"), ordered by offset (locals then args).
  stack_slots?: string[]
  // Memory traffic: how many memory reads (loads) and writes (stores) this
  // line's asm performs. Only nonzero of {loads, stores} are present.
  memory_counts?: Record<string, number>
  // Arithmetic strength hints: source-level notes for this line whose arithmetic
  // the compiler strength-reduces (a power-of-two multiply/divide → shift / AND)
  // or cannot (a runtime divisor → a real idiv). Empty when nothing fires.
  strength_hints?: StrengthHint[]
  // Integer-overflow risk hints: source-level notes for this line whose
  // multiplication can silently wrap the 32-bit C `int` the transpiler emits —
  // a runtime × runtime product ("mul-overflow") or an in-place `*=` accumulator
  // inside a loop ("mul-accumulate"). Empty when nothing fires.
  overflow_hints?: OverflowHint[]
  // Division-by-zero risk hints: source-level notes for this line whose
  // divide/remainder lowers to a single `idiv` that faults on a zero divisor —
  // a constant zero ("div-zero-const", a guaranteed #DE/SIGFPE crash) or a
  // runtime divisor that may reach zero ("div-by-runtime", CWE-369). Empty when
  // nothing fires. The crash-lens complement to strength_hints' "div-var".
  divzero_hints?: DivZeroHint[]
  // Signed floor-division / modulo semantics hints: source-level notes for this
  // line whose `//` or `%` on a runtime operand diverges from the C int division
  // the transpiler emits — Python `//` floors toward −∞ while the emitted divide
  // truncates toward zero ("floordiv-trunc"), and Python `%` follows the divisor's
  // sign while C's follows the dividend's ("mod-sign"). A silent wrong answer for
  // negatives with no error raised. Empty when nothing fires. The correctness-lens
  // complement to strength_hints' cost view and divzero_hints' crash view.
  signed_divmod_hints?: SignedDivModHint[]
  // Branch-sense map: how this line's conditional jumps split by sense
  // (signed / unsigned / equality / unconditional / other). Only nonzero senses
  // are present. The signed-vs-unsigned split is the comparison-safety signal.
  // Named `*_sense*` to coexist with the branch-flow-map's `branches` field.
  branch_sense_counts?: Record<string, number>
  // Cycle-cost estimate: summed approximate relative cycle weight of this line's
  // instructions (divide ~20, multiply/call ~3-4, most staples 1). A latency-
  // oriented sharpening of asm_count — the costliest line isn't always the longest.
  cycle_estimate?: number
  // Branch flow: every branch instruction this Python line emits, in
  // occurrence order. Each entry names the mnemonic, whether it is
  // conditional, its direction relative to its source line (forward =
  // if/else branch-around, backward = loop back-edge), and the raw target.
  branches?: Branch[]
  // Addressing-mode map: how this line's asm operands split across addressing
  // modes (immediate / register / displacement / indexed / segment / direct) —
  // the mode a reverse-engineer reads first. The "indexed" (scaled base+index)
  // mode is the fingerprint of array-element access (`xs[i]`); the "segment"
  // (%gs:/%fs:) mode is the stack-canary access -fstack-protector-strong emits.
  // Counts are of operands; only nonzero modes are present.
  addressing_counts?: Record<string, number>
  // EFLAGS-effect map: how this line's instructions split by their flag role
  // ("set-cmp" = a dedicated cmp/test flag setter, "set-alu" = arithmetic that
  // sets flags as a side effect, "use" = a flag consumer like a conditional
  // jump / setcc / cmov). Surfaces the invisible EFLAGS dependency a jcc rides
  // on — the flags it reads carry in no operand. Counts are of instructions;
  // only nonzero roles are present.
  flag_effect_counts?: Record<string, number>
  // Construct map: the kind of Python statement this line is — "assign",
  // "augassign", "for", "while", "if", "funcdef", "classdef", "return", "break",
  // "continue", "call", "import", or "expr"; empty string when unclassified.
  // Derived from the Python AST; the frontend pairs the kind with the asm shape
  // it lowers to (a for → backward jump, an if → forward branch-around, …).
  construct_kind?: string
  // Immediate map: the distinct immediate operands ($5, $10, $0) this Python
  // line's asm embeds, in first-appearance order — the literal Python constant
  // traced straight to the machine-code operand it becomes. Where addressing_counts
  // only counts THAT an operand is an immediate, this shows WHICH value.
  immediates?: string[]
}

export interface StrengthHint {
  // "mul-pow2" | "div-pow2" | "div-var" — a stable label for grouping / marking.
  kind: string
  // Plain-English note tying the Python construct to the assembly it becomes.
  message: string
}

export interface StrengthSummaryEntry {
  py_line: number
  kind: string
  message: string
}

export interface StrengthSummary {
  // Program-wide arithmetic strength hints. hint_totals maps each kind to the
  // number of lines carrying it (ordered mul-pow2, div-pow2, div-var; zeros
  // omitted); hints lists every flagged line, ordered by (py_line, kind).
  hint_totals: Record<string, number>
  hints: StrengthSummaryEntry[]
}

export interface OverflowHint {
  // "mul-overflow" | "mul-accumulate" — a stable label for grouping / marking.
  kind: string
  // Plain-English note tying the Python multiplication to the 32-bit imul it
  // becomes and the silent signed-overflow wrap past INT_MAX.
  message: string
}

export interface OverflowSummaryEntry {
  py_line: number
  kind: string
  message: string
}

export interface OverflowSummary {
  // Program-wide integer-overflow risk hints. risk_totals maps each kind to the
  // number of lines carrying it (ordered mul-overflow, mul-accumulate; zeros
  // omitted); risks lists every flagged line, ordered by (py_line, kind).
  risk_totals: Record<string, number>
  risks: OverflowSummaryEntry[]
}

export interface DivZeroHint {
  // "div-zero-const" | "div-by-runtime" — a stable label for grouping / marking.
  kind: string
  // Plain-English note tying the Python divide/remainder to the single `idiv`
  // it becomes and the CPU divide-error (#DE → SIGFPE) that idiv takes on a zero
  // divisor — a hard crash where Python raises a catchable ZeroDivisionError.
  message: string
}

export interface DivZeroSummaryEntry {
  py_line: number
  kind: string
  message: string
}

export interface DivZeroSummary {
  // Program-wide division-by-zero risk hints. risk_totals maps each kind to the
  // number of lines carrying it (ordered div-zero-const, div-by-runtime; zeros
  // omitted); risks lists every flagged line, ordered by (py_line, kind).
  risk_totals: Record<string, number>
  risks: DivZeroSummaryEntry[]
}

export interface SignedDivModHint {
  // "floordiv-trunc" | "mod-sign" — a stable label for grouping / marking.
  kind: string
  // Plain-English note tying the Python `//`/`%` to the single `idiv` it becomes
  // and the silent wrong answer for negative operands (floor-vs-truncate, or the
  // remainder's sign) that Python never produces — a correctness divergence with
  // no error raised.
  message: string
}

export interface SignedDivModSummaryEntry {
  py_line: number
  kind: string
  message: string
}

export interface SignedDivModSummary {
  // Program-wide signed floor-division / modulo semantics hints. risk_totals maps
  // each kind to the number of lines carrying it (ordered floordiv-trunc,
  // mod-sign; zeros omitted); risks lists every flagged line, by (py_line, kind).
  risk_totals: Record<string, number>
  risks: SignedDivModSummaryEntry[]
}

export interface Branch {
  // One branch instruction on a Python line's asm.
  //   mnemonic     — lowercased opcode with any size suffix ("jle", "jmp")
  //   conditional  — false for jmp/jmpl, true for every j*/loop* conditional
  //   direction    — "forward" | "backward" | "self_loop" | "external" | "unknown"
  //   target       — raw operand text; ".L2", empty for a malformed line,
  //                  or "*%eax" for an indirect target
  mnemonic: string
  conditional: boolean
  direction: 'forward' | 'backward' | 'self_loop' | 'external' | 'unknown'
  target: string
}

export interface Hotspot { py_line: number; asm_count: number; flags: string[] }

export interface CostSummary {
  total_instructions: number
  hotspots: Hotspot[]
  // Program-wide instruction mix (same categories as LineMapping.category_counts).
  category_totals?: Record<string, number>
}

export interface RegisterSummary {
  // Program-wide register footprint: each canonical register mapped to the
  // number of instructions that reference it, in stable display order.
  register_totals: Record<string, number>
}

export interface StackSummary {
  // Program-wide stack frame map: each %ebp-relative slot label mapped to the
  // number of instructions that reference it, ordered by offset ascending.
  slot_totals: Record<string, number>
  // Number of distinct slots touched, and a lower-bound estimate (in bytes) of
  // the local-variable region (magnitude of the most-negative offset).
  frame_slots: number
  locals_bytes: number
}

export interface MemorySummary {
  // Program-wide memory traffic: total memory reads (loads) and writes (stores)
  // across the whole program. Both keys are always present.
  memory_totals: Record<string, number>
}

export interface BranchSenseSummary {
  // Program-wide branch-condition map: each branch sense (signed / unsigned /
  // equality / unconditional / other) mapped to the number of jumps of that
  // sense, in stable display order with zero senses omitted.
  branch_totals: Record<string, number>
}

export interface CycleHotspot { py_line: number; cycles: number }

export interface CycleSummary {
  // Program-wide cycle-cost estimate: sum of every mapped instruction's
  // approximate cycle weight, plus the Python lines ranked by estimated cost
  // (costliest first). Coarse RELATIVE teaching estimates, not cycle-accurate.
  total_cycles: number
  hotspots: CycleHotspot[]
}

export interface BranchSummary {
  // Program-wide branch flow counts. Per-line branch entries live on
  // LineMapping.branches; this summary tallies them.
  //   total          — number of branch instructions overall
  //   conditional    — count where mnemonic is not jmp/jmpl
  //   unconditional  — count of jmp/jmpl
  //   forward        — target's asm line > source's (if/else branch-around)
  //   backward       — target's asm line < source's (loop back-edge)
  //   self_loop      — target's asm line == source's
  //   external       — target label is not defined in this asm file (tail call)
  //   unknown        — indirect target (jmp *%eax) or missing operand
  total: number
  conditional: number
  unconditional: number
  forward: number
  backward: number
  self_loop: number
  external: number
  unknown: number
}

export interface AddressingSummary {
  // Program-wide addressing-mode map: each addressing mode (immediate /
  // register / displacement / indexed / segment / direct) mapped to the number
  // of operands using it, in stable display order with zero modes omitted. At
  // -O0 the "displacement" mode dominates (every local is a %ebp stack slot); an
  // "indexed" entry means a scaled array-element access appears somewhere; a
  // "segment" entry is the stack canary (-fstack-protector-strong) made visible.
  addressing_totals: Record<string, number>
}

export interface FlagSummary {
  // Program-wide EFLAGS-effect map: each flag role ("set-cmp" / "set-alu" /
  // "use") mapped to the number of instructions in that role, in stable display
  // order with zero roles omitted. In a healthy comparison-driven program
  // "set-cmp" tracks "use" (each conditional jump has a compare that feeds it);
  // "set-alu" counts arithmetic that writes flags as a side effect.
  flag_totals: Record<string, number>
}

export interface ConstructSummary {
  // Program-wide construct map: each statement kind ("assign", "for", "if",
  // "funcdef", …) mapped to the number of mapped Python lines of that kind, in
  // stable display order with zero kinds omitted. A one-glance read of the
  // program's structural shape.
  construct_totals: Record<string, number>
}

export interface ImmediateSummary {
  // Program-wide immediate map: each distinct immediate operand ($5, $10, $.LC0)
  // mapped to the number of instructions that use it, ordered literals-first then
  // by descending count. `literals` / `addresses` are the counts of DISTINCT
  // immediates of each kind — "how many different numbers the program embeds" vs
  // "how many different addresses the compiler materialised ($.LC0 string
  // literals)".
  immediate_totals: Record<string, number>
  literals: number
  addresses: number
}

export interface GlossaryEntry {
  // One distinct x86 mnemonic present in the compiled asm, with a plain-English
  // meaning. `base` is the canonical opcode family; `category` matches the
  // instruction-mix buckets (mem / compute / branch / call / stack / other).
  mnemonic: string
  base: string
  category: string
  description: string
}

export interface CompileResponse {
  python_lines: string[]
  c_code: string
  c_lines: string[]
  asm_code: string
  asm_lines: string[]
  line_map: Record<number, LineMapping>
  // Present for the transpile pipeline; absent/null for pyghidra.
  cost_summary?: CostSummary | null
  // Present for the transpile pipeline; absent/null for pyghidra.
  register_summary?: RegisterSummary | null
  // Present for the transpile pipeline; absent/null for pyghidra.
  stack_summary?: StackSummary | null
  memory_summary?: MemorySummary | null
  // Present for the transpile pipeline; absent/null for pyghidra.
  branch_sense_summary?: BranchSenseSummary | null
  cycle_summary?: CycleSummary | null
  branch_summary?: BranchSummary | null
  // Present for the transpile pipeline; absent/null for pyghidra.
  addressing_summary?: AddressingSummary | null
  // Present for the transpile pipeline; absent/null for pyghidra.
  flag_summary?: FlagSummary | null
  // Present for the transpile pipeline; absent/null for pyghidra. The actual
  // immediate constants each Python line's asm embeds.
  immediate_summary?: ImmediateSummary | null
  // Glossary of the distinct mnemonics in the compiled asm (transpile pipeline).
  asm_glossary?: GlossaryEntry[]
  // Source-level arithmetic strength hints (transpile pipeline); null/absent for
  // pyghidra, which has no per-line Python→asm mapping to hang hints off.
  strength_summary?: StrengthSummary | null
  // Source-level integer-overflow risk hints (transpile pipeline); null/absent
  // for pyghidra (no per-line Python→asm mapping to hang hints off).
  overflow_summary?: OverflowSummary | null
  // Source-level division-by-zero risk hints (transpile pipeline); null/absent
  // for pyghidra (no per-line Python→asm mapping to hang hints off).
  divzero_summary?: DivZeroSummary | null
  // Source-level signed floor-division / modulo semantics hints (transpile
  // pipeline); null/absent for pyghidra.
  signed_divmod_summary?: SignedDivModSummary | null
  // Construct map (transpile pipeline); null/absent for pyghidra.
  construct_summary?: ConstructSummary | null
}

export type CompileMethod = 'transpile' | 'pyghidra'

export function compile(code: string, method: CompileMethod = 'transpile') {
  return request<CompileResponse>('/compile', {
    method: 'POST',
    body: JSON.stringify({ code, method }),
  })
}
