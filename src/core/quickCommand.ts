import type {
  CellElement,
  CompareOperator,
  ContactKind,
  PlcModelId,
} from '../types/plc';
import { splitCommandTokens, validateAddress } from './addressing';
import { OPCODE_ALIASES, buildOutputElement, formatOutput, getOutputSpec } from './instructionSet';

export interface QuickCommandSuccess {
  valid: true;
  element: CellElement;
  targetScope: 'logic' | 'output';
  /** True if entered as OR / ORI / ORP / ORF / OR= etc., indicating parallel branch intent */
  isParallelOr: boolean;
  summary: string;
}

export interface QuickCommandError {
  valid: false;
  error: string;
}

export type QuickCommandParseResult = QuickCommandSuccess | QuickCommandError;

const COMPARE_OPS: CompareOperator[] = ['>=', '<=', '<>', '=', '>', '<'];

function parseContactCommand(
  opcode: string
): { contactType: ContactKind; isParallelOr: boolean } | null {
  switch (opcode) {
    case 'LD':
    case 'AND':
      return { contactType: 'NO', isParallelOr: false };
    case 'LDI':
    case 'ANI':
      return { contactType: 'NC', isParallelOr: false };
    case 'LDP':
    case 'ANDP':
      return { contactType: 'RISING', isParallelOr: false };
    case 'LDF':
    case 'ANDF':
      return { contactType: 'FALLING', isParallelOr: false };
    case 'OR':
      return { contactType: 'NO', isParallelOr: true };
    case 'ORI':
      return { contactType: 'NC', isParallelOr: true };
    case 'ORP':
      return { contactType: 'RISING', isParallelOr: true };
    case 'ORF':
      return { contactType: 'FALLING', isParallelOr: true };
    default:
      return null;
  }
}

function parseCompareCommand(
  opcode: string
): { operator: CompareOperator; isParallelOr: boolean } | null {
  for (const op of COMPARE_OPS) {
    if (opcode === op) {
      return { operator: op, isParallelOr: false };
    }
  }
  for (const mode of ['LD', 'AND', 'OR'] as const) {
    if (!opcode.startsWith(mode)) continue;
    const suffix = opcode.slice(mode.length);
    if (COMPARE_OPS.includes(suffix as CompareOperator)) {
      return {
        operator: suffix as CompareOperator,
        isParallelOr: mode === 'OR',
      };
    }
  }
  return null;
}

function validateArg(
  raw: string,
  role: Parameters<typeof validateAddress>[1],
  model: PlcModelId
): { ok: true; value: string } | { ok: false; error: string } {
  const res = validateAddress(raw, role, model);
  if (!res.valid || !res.parsed) {
    return { ok: false, error: res.error ?? `Geçersiz adres: ${raw}` };
  }
  return { ok: true, value: res.parsed.normalized };
}

/**
 * Parses a single-line WPLSoft quick entry command (e.g. "LD X0", "ANI X1", "OUT Y0", "TMR T0 K50", "MOV K10 D0")
 * into a validated Ladder CellElement ready for instant placement at the active cursor.
 */
export function parseQuickCommand(
  rawInput: string,
  model: PlcModelId
): QuickCommandParseResult {
  const tokens = splitCommandTokens(rawInput.toUpperCase());
  if (tokens.length === 0) {
    return {
      valid: false,
      error: 'Komut girin (Örn: LD X0, ANI X1, OUT Y0, TMR T0 K50).',
    };
  }

  const opcode = tokens[0];
  const args = tokens.slice(1);

  // 0. NP / PN (sonuç kenarı) ve adım komutları STL Sn / RET
  if (opcode === 'NP' || opcode === 'PN') {
    if (args.length !== 0) {
      return { valid: false, error: `${opcode} komutu adres almaz (yalnızca ${opcode}).` };
    }
    return {
      valid: true,
      element: { kind: 'EDGE', edge: opcode },
      targetScope: 'logic',
      isParallelOr: false,
      summary: opcode,
    };
  }
  if (opcode === 'RET') {
    return {
      valid: true,
      element: { kind: 'RET' },
      targetScope: 'logic',
      isParallelOr: false,
      summary: 'RET',
    };
  }
  if (opcode === 'STL') {
    if (args.length !== 1) {
      return { valid: false, error: 'STL komutu bir adım rölesi gerektirir (Örn: STL S10).' };
    }
    const addr = validateArg(args[0], 'bit_contact', model);
    if (!addr.ok || !/^S\d+$/.test(addr.value)) {
      return { valid: false, error: 'STL adresi bir adım rölesi olmalıdır (Örn: STL S10).' };
    }
    return {
      valid: true,
      element: { kind: 'STL', address: addr.value },
      targetScope: 'logic',
      isParallelOr: false,
      summary: `STL ${addr.value}`,
    };
  }

  // 1. Contacts: LD / LDI / LDP / LDF / AND / ANI / ANDP / ANDF / OR / ORI / ORP / ORF
  const contactInfo = parseContactCommand(opcode);
  if (contactInfo) {
    if (args.length !== 1) {
      return { valid: false, error: `${opcode} komutu 1 bit adresi gerektirir (Örn: ${opcode} X0).` };
    }
    const addr = validateArg(args[0], 'bit_contact', model);
    if (!addr.ok) {
      return { valid: false, error: addr.error };
    }
    return {
      valid: true,
      element: {
        kind: 'CONTACT',
        contactType: contactInfo.contactType,
        address: addr.value,
      },
      targetScope: 'logic',
      isParallelOr: contactInfo.isParallelOr,
      summary: `${opcode} ${addr.value}`,
    };
  }

  // 2. Compare contacts: LD=, LD>, LD<, LD>=, LD<=, LD<>, AND=, OR=, or bare "= D0 K10"
  const compareInfo = parseCompareCommand(opcode);
  if (compareInfo) {
    if (args.length !== 2) {
      return {
        valid: false,
        error: `${opcode} komutu 2 kaynak değer gerektirir (Örn: LD>= T0 K300).`,
      };
    }
    const aRes = validateArg(args[0], 'word_source', model);
    if (!aRes.ok) {
      return { valid: false, error: `1. değer hatalı: ${aRes.error}` };
    }
    const bRes = validateArg(args[1], 'word_source', model);
    if (!bRes.ok) {
      return { valid: false, error: `2. değer hatalı: ${bRes.error}` };
    }
    return {
      valid: true,
      element: {
        kind: 'COMPARE',
        operator: compareInfo.operator,
        operandA: aRes.value,
        operandB: bRes.value,
      },
      targetScope: 'logic',
      isParallelOr: compareInfo.isParallelOr,
      summary: `${opcode} ${aRes.value} ${bRes.value}`,
    };
  }

  // 3. Çıkış komutları (OUT, TMR, MOV, ADD, TRD ...): tanımlar instructionSet tablosundadır.
  const spec = getOutputSpec(OPCODE_ALIASES[opcode] ?? opcode);
  if (spec) {
    if (args.length !== spec.operands.length) {
      return {
        valid: false,
        error: `${spec.opcode} komutu ${spec.operands.length} operand gerektirir (Örn: ${spec.example}).`,
      };
    }
    const built = buildOutputElement(spec, args, model);
    if (!built.ok) {
      const label = spec.kind === 'COIL' || !built.label ? '' : `${spec.opcode} ${built.label}: `;
      return { valid: false, error: `${label}${built.error}` };
    }
    return {
      valid: true,
      element: built.element,
      targetScope: 'output',
      isParallelOr: false,
      summary: formatOutput(built.element),
    };
  }

  return {
    valid: false,
    error: `Bilinmeyen komut "${opcode}". Örnekler: LD X0, ANI X1, OUT Y0, TMR T0 K50, MOV K10 D0, DMOVR F10.0 D10.`,
  };
}
