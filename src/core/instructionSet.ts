/**
 * Çıkış komutlarının tek tanım tablosu.
 *
 * Bir komutun operandları, adresleme kuralları, adım sayısı ve hücre elemanına karşılığı yalnızca
 * burada tanımlanır. IL ayrıştırıcı, derleyici, hızlı komut, JSON yükleme, çapraz referans ve aygıt
 * izleme bu tabloyu kullanır; yeni komut eklemek için bu tabloya satır eklemek yeterlidir.
 *
 * Adım sayıları Delta DVP programlama kılavuzundaki komut listesine göredir
 * (komut kelimesi 1 + 16 bit operand 2 / 32 bit operand 4 adım).
 */
import type { AddressRole, CellElement, IlOpcode, PlcModelId } from '../types/plc';
import { FIRST_WIDE_COUNTER, isWideCounter, offsetDeviceAddress, validateAddress, validateZrstRange } from './addressing';
import { PLC_MODELS } from './plcModels';

export type OutputElement = Extract<
  CellElement,
  | { kind: 'COIL' }
  | { kind: 'TMR' }
  | { kind: 'CNT' }
  | { kind: 'MOV' }
  | { kind: 'ALT' }
  | { kind: 'ZRST' }
  | { kind: 'CMP' }
  | { kind: 'MATH' }
  | { kind: 'SQR' }
  | { kind: 'FLOAT_MOV' }
  | { kind: 'FLOAT_MATH' }
  | { kind: 'FLOAT_UNARY' }
  | { kind: 'INCDEC' }
  | { kind: 'TRD' }
  | { kind: 'TWR' }
  | { kind: 'TZCP' }
>;

export type OutputKind = OutputElement['kind'];

export interface OperandSpec {
  /** Hücre elemanındaki alan adı */
  field: string;
  role: AddressRole;
  /** Hata iletilerinde görünen operand adı */
  label: string;
  access: 'read' | 'write';
  /** Komutun bu adresten başlayarak kullandığı ardışık aygıt sayısı */
  span: number;
}

export interface OutputInstructionSpec {
  opcode: IlOpcode;
  kind: OutputKind;
  steps: number;
  operands: readonly OperandSpec[];
  /** Aygıt açıklaması ve ana adres olarak kullanılan operandın sırası */
  primary: number;
  example: string;
  /** Dahili gerçek zaman saati (RTC) gerektirir */
  needsRtc: boolean;
  /** Komuta özgü sabit alanlar (operator, pulsed, wide, coilType) */
  fixed: Readonly<Record<string, string | boolean>>;
}

const S = (field: string, label: string, role: AddressRole, span = 1): OperandSpec => ({
  field,
  label,
  role,
  access: 'read',
  span,
});
const D = (field: string, label: string, role: AddressRole, span = 1): OperandSpec => ({
  field,
  label,
  role,
  access: 'write',
  span,
});

const SPECS = new Map<string, OutputInstructionSpec>();

function define(
  opcodes: IlOpcode | readonly IlOpcode[],
  kind: OutputKind,
  steps: number,
  operands: readonly OperandSpec[],
  exampleArgs: string,
  options: {
    primary?: number;
    needsRtc?: boolean;
    fixed?: (opcode: IlOpcode) => Record<string, string | boolean>;
  } = {}
): void {
  for (const opcode of typeof opcodes === 'string' ? [opcodes] : opcodes) {
    SPECS.set(opcode, {
      opcode,
      kind,
      steps,
      operands,
      primary: options.primary ?? operands.length - 1,
      example: `${opcode} ${exampleArgs}`,
      needsRtc: options.needsRtc ?? false,
      fixed: options.fixed?.(opcode) ?? {},
    });
  }
}

const operator = (opcode: IlOpcode) => ({ operator: opcode });
const pulsedWhenP = (opcode: IlOpcode): Record<string, boolean> =>
  opcode.endsWith('P') ? { pulsed: true } : {};

// Bobinler (OUT/SET 1 adım; RST: WPLSoft 2.52, DVP-SX2 için her hedefte 3 adım kaydeder)
define(['OUT', 'SET'], 'COIL', 1, [D('address', 'Bobin', 'bit_coil')], 'Y0', { fixed: (o) => ({ coilType: o }) });
define('RST', 'COIL', 3, [D('address', 'Bobin', 'rst_target')], 'Y0', { fixed: (o) => ({ coilType: o }) });
// Zamanlayıcı ve sayıcılar
define('TMR', 'TMR', 4, [D('address', '', 'timer'), S('preset', 'Süre', 'preset')], 'T0 K50', { primary: 0 });
define('CNT', 'CNT', 4, [D('address', '', 'counter16'), S('preset', 'Hedef', 'preset')], 'C0 K5', { primary: 0 });
define('DCNT', 'CNT', 6, [D('address', '', 'counter32'), S('preset', 'Hedef', 'preset32', 2)], 'C200 K5', { primary: 0 });
// Veri taşıma ve bit komutları
define('MOV', 'MOV', 5, [S('source', 'Kaynak', 'word_source'), D('destination', 'Hedef', 'word_dest_tc')], 'K100 D0');
define(['ALT', 'ALTP'], 'ALT', 3, [D('target', 'Hedef', 'bit_coil')], 'M0', { fixed: pulsedWhenP });
define('ZRST', 'ZRST', 5, [D('start', 'Başlangıç', 'rst_target'), D('end', 'Bitiş', 'rst_target')], 'Y0 Y5', { primary: 0 });
define('CMP', 'CMP', 7, [S('source1', 'S1', 'word_source'), S('source2', 'S2', 'word_source'), D('destination', 'Hedef', 'bit_coil', 3)], 'D0 K50 M0');
// 16 bit aritmetik (MUL: 32 bit sonuç, DIV: bölüm + kalan)
define(['ADD', 'SUB'], 'MATH', 7, [S('source1', 'S1', 'word_source'), S('source2', 'S2', 'word_source'), D('destination', 'Hedef', 'word_dest_tc')], 'D0 K10 D2', { fixed: operator });
define(['MUL', 'DIV'], 'MATH', 7, [S('source1', 'S1', 'word_source'), S('source2', 'S2', 'word_source'), D('destination', 'Hedef', 'word_dest_tc', 2)], 'D0 K10 D2', { fixed: operator });
define(['INC', 'INCP', 'DEC', 'DECP'], 'INCDEC', 3, [D('target', 'Hedef', 'word_dest_tc')], 'D0', { fixed: operator });
define('SQR', 'SQR', 5, [S('source', 'Kaynak', 'word_source'), D('destination', 'Hedef', 'word_dest')], 'K16 D0');
// 32 bit aritmetik (DMUL: 64 bit sonuç, DDIV: bölüm + kalan)
define(['DADD', 'DSUB'], 'MATH', 13, [S('source1', 'S1', 'dword_source', 2), S('source2', 'S2', 'dword_source', 2), D('destination', 'Hedef', 'dword_dest', 2)], 'D0 K100000 D2', { fixed: operator });
define(['DMUL', 'DDIV'], 'MATH', 13, [S('source1', 'S1', 'dword_source', 2), S('source2', 'S2', 'dword_source', 2), D('destination', 'Hedef', 'qword_reg', 4)], 'D0 D2 D4', { fixed: operator });
define(['DINC', 'DINCP', 'DDEC', 'DDECP'], 'INCDEC', 5, [D('target', 'Hedef', 'dword_dest', 2)], 'D0', { fixed: operator });
define('DSQR', 'SQR', 9, [S('source', 'Kaynak', 'dword_source', 2), D('destination', 'Hedef', 'dword_reg', 2)], 'D0 D2', { fixed: () => ({ wide: true }) });
// Kayan noktalı işlemler
define('DMOVR', 'FLOAT_MOV', 9, [S('source', 'Kaynak', 'float_source', 2), D('destination', 'Hedef', 'dword_reg', 2)], 'F10.000 D10');
define(['DADDR', 'DSUBR', 'DMULR', 'DDIVR'], 'FLOAT_MATH', 13, [S('source1', 'S1', 'float_source', 2), S('source2', 'S2', 'float_source', 2), D('destination', 'Hedef', 'dword_reg', 2)], 'D10 D20 D30', { fixed: operator });
define('DESQR', 'FLOAT_UNARY', 9, [S('source', 'Kaynak', 'float_source', 2), D('destination', 'Hedef', 'dword_reg', 2)], 'D30 D40', { fixed: operator });
define('FLT', 'FLOAT_UNARY', 5, [S('source', 'Kaynak', 'word_source'), D('destination', 'Hedef', 'dword_reg', 2)], 'D0 D10', { fixed: operator });
// Gerçek zaman saati
define('TRD', 'TRD', 3, [D('destination', 'Hedef', 'word_dest', 7)], 'D0', { needsRtc: true });
define(['TWR', 'TWRP'], 'TWR', 3, [S('source', 'Kaynak', 'word_dest', 7)], 'D10', { needsRtc: true, fixed: pulsedWhenP });
define('TZCP', 'TZCP', 9, [S('start1', 'S1', 'word_dest', 3), S('start2', 'S2', 'word_dest', 3), S('current', 'S (Saat)', 'word_dest', 3), D('destination', 'Hedef (D)', 'bit_coil', 3)], 'D0 D10 D20 M0');

/** Ders kitabındaki yazım hatası: TRW / TRWP, gerçek komut TWR / TWRP (API 167). */
export const OPCODE_ALIASES: Readonly<Record<string, IlOpcode>> = { TRW: 'TWR', TRWP: 'TWRP' };

export const OUTPUT_ELEMENT_KINDS: ReadonlySet<CellElement['kind']> = new Set(
  Array.from(SPECS.values(), (spec) => spec.kind)
);

export function isOutputElement(element: CellElement): element is OutputElement {
  return OUTPUT_ELEMENT_KINDS.has(element.kind);
}

export function getOutputSpec(opcode: string): OutputInstructionSpec | undefined {
  return SPECS.get(opcode);
}

/** Sayıcının komutu adresinden belirlenir: C200 ve üstü 32 bit sayıcıdır. */
export function counterOpcode(address: string): 'CNT' | 'DCNT' {
  return isWideCounter(address) ? 'DCNT' : 'CNT';
}

export function outputOpcode(el: OutputElement): IlOpcode {
  switch (el.kind) {
    case 'COIL':
      return el.coilType;
    case 'CNT':
      return counterOpcode(el.address);
    case 'ALT':
      return el.pulsed ? 'ALTP' : 'ALT';
    case 'TWR':
      return el.pulsed ? 'TWRP' : 'TWR';
    case 'SQR':
      return el.wide ? 'DSQR' : 'SQR';
    case 'FLOAT_MOV':
      return 'DMOVR';
    case 'MATH':
    case 'INCDEC':
    case 'FLOAT_MATH':
    case 'FLOAT_UNARY':
      return el.operator;
    default:
      return el.kind;
  }
}

export function outputSpecOf(el: OutputElement): OutputInstructionSpec {
  return SPECS.get(outputOpcode(el))!;
}

export function outputOperands(el: OutputElement): string[] {
  const fields = el as unknown as Record<string, string>;
  return outputSpecOf(el).operands.map((o) => fields[o.field]);
}

/** Elemanın WPLSoft komut satırı (ör. "TMR T0 K50"). */
export function formatOutput(el: OutputElement): string {
  return `${outputOpcode(el)} ${outputOperands(el).join(' ')}`;
}

export function primaryOutputAddress(el: OutputElement): string {
  return outputOperands(el)[outputSpecOf(el).primary].trim().toUpperCase();
}

export function createOutputElement(spec: OutputInstructionSpec, args: readonly string[]): OutputElement {
  const el: Record<string, string | boolean> = { kind: spec.kind, ...spec.fixed };
  spec.operands.forEach((o, i) => {
    el[o.field] = args[i];
  });
  return el as unknown as OutputElement;
}

/** Komutun okuduğu / yazdığı bütün aygıtlar (ardışık register ve bitler dahil). */
export function outputDevices(
  el: OutputElement
): { address: string; access: 'read' | 'write'; operandIndex: number; offset: number }[] {
  const list: { address: string; access: 'read' | 'write'; operandIndex: number; offset: number }[] = [];
  const operands = outputOperands(el);
  outputSpecOf(el).operands.forEach((spec, operandIndex) => {
    const base = operands[operandIndex].trim().toUpperCase();
    if (!/^[XYMSTCD]\d+$/.test(base)) return;
    // 32 bit sayıcı tek aygıttır; T/C hedefli MUL/DIV sonucu ardışık iki aygıta yazılır.
    const count = base[0] === 'C' && isWideCounter(base) ? 1 : spec.span;
    for (let offset = 0; offset < count; offset += 1) {
      const address = offsetDeviceAddress(base, offset);
      if (address) list.push({ address, access: spec.access, operandIndex, offset });
    }
  });
  return list;
}

export type OutputParseResult =
  | { ok: true; element: OutputElement; warnings: string[] }
  | { ok: false; error: string; label: string; operandIndex: number };

/**
 * Eski kayıtlarda bulunabilen 16/32 bit uyumsuzlukları (LD= C200, DMOVR ... D9999) projeyi
 * açılamaz hâle getirmemelidir; derleyici bunları hücresinde hata olarak gösterir.
 */
export function acceptsStoredOperand(raw: string, role: AddressRole, model: PlcModelId): boolean {
  const { valid, parsed } = validateAddress(raw, 'any', model);
  if (!valid || !parsed) return false;
  if (parsed.prefix === 'C') return role === 'word_source';
  return parsed.prefix === 'D' && ['float_source', 'dword_source', 'dword_dest', 'dword_reg', 'qword_reg'].includes(role);
}

/**
 * Operandları doğrular ve normalleştirilmiş hücre elemanını üretir.
 * @param lenient Kayıtlı projeler için: yalnızca aygıt biçimi denetlenir; 32 bit / aralık kuralları
 *   derleyicide hata olarak gösterilir, proje yine açılır.
 */
export function buildOutputElement(
  spec: OutputInstructionSpec,
  args: readonly string[],
  model: PlcModelId,
  lenient = false
): OutputParseResult {
  const fail = (operandIndex: number, error: string): OutputParseResult => ({
    ok: false,
    error,
    label: spec.operands[operandIndex]?.label ?? '',
    operandIndex,
  });
  const modelError = unsupportedByModel(spec.opcode, model);
  if (modelError) return fail(-1, modelError);
  if (spec.kind === 'ZRST') {
    const range = validateZrstRange(args[0], args[1], model, lenient);
    if (!range.valid || !range.startNorm || !range.endNorm) {
      return fail(-1, range.error ?? 'Geçersiz ZRST aralığı.');
    }
    return { ok: true, element: createOutputElement(spec, [range.startNorm, range.endNorm]), warnings: [] };
  }

  const normalized: string[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < spec.operands.length; i += 1) {
    const operand = spec.operands[i];
    let res = validateAddress(args[i], operand.role, model);
    if (!res.valid && lenient && acceptsStoredOperand(args[i], operand.role, model)) {
      res = validateAddress(args[i], 'any', model);
    }
    if (!res.valid || !res.parsed) return fail(i, res.error ?? `Geçersiz operand: ${args[i]}`);
    if (!lenient && operand.span > 1) {
      const last = offsetDeviceAddress(res.parsed.normalized, operand.span - 1);
      if (last && !isWideCounter(res.parsed.normalized) && !validateAddress(last, 'any', model).valid) {
        return fail(
          i,
          `${spec.opcode} ${res.parsed.normalized} adresinden başlayarak ${operand.span} aygıt kullanır; ${last} bu modelin aralığı dışındadır.`
        );
      }
    }
    if (res.warning) warnings.push(res.warning);
    normalized.push(res.parsed.normalized);
  }
  return { ok: true, element: createOutputElement(spec, normalized), warnings };
}

/** Komut seçili modelde kullanılamıyorsa nedeni, kullanılabiliyorsa null. */
export function unsupportedByModel(opcode: string, model: PlcModelId): string | null {
  const { hasRtc, counterRange, label } = PLC_MODELS[model];
  if (SPECS.get(opcode)?.needsRtc && !hasRtc) {
    return `${opcode} komutu ${label} modelinde desteklenmez (dahili RTC yalnızca DVP-SX2 modelinde mevcuttur).`;
  }
  if (opcode === 'DCNT' && counterRange.max < FIRST_WIDE_COUNTER) {
    return `DCNT komutu ${label} modelinde desteklenmez (32 bit sayıcılar C200–C254 yalnızca DVP-SX2 modelinde mevcuttur).`;
  }
  return null;
}
