/**
 * İzleme ekranlarının (merdiven rozetleri, aygıt paneli, değer girişi) ortak değer okuma ve
 * biçimlendirme işlevleri: 16 bit, 32 bit (D çifti, C200–C254) ve kayan noktalı değerler.
 */
import type { LadderProgram, SimState } from '../types/plc';
import { isWideCounter, offsetDeviceAddress } from './addressing';
import { isOutputElement, outputOperands, outputSpecOf } from './instructionSet';
import { decodeFloat32Registers, readDoubleWord } from './scanner';

export type ValueFormat = 'word' | 'dword' | 'float';

export function readDeviceBit(state: SimState, address: string): boolean {
  switch (address[0]) {
    case 'X':
      return Boolean(state.inputs[address]);
    case 'Y':
      return Boolean(state.outputs[address]);
    case 'T':
      return Boolean(state.timers[address]?.done);
    case 'C':
      return Boolean(state.counters[address]?.done);
    default:
      return Boolean(state.relays[address]);
  }
}

/** K sabiti veya D / T / C aygıtının sayısal değeri. */
export function readDeviceValue(state: SimState, operand: string, format: ValueFormat = 'word'): number {
  switch (operand[0]) {
    case 'K':
      return Number.parseInt(operand.slice(1), 10);
    case 'F':
      return Number.parseFloat(operand.slice(1));
    case 'T':
      return state.timers[operand]?.currentValue ?? 0;
    case 'C':
      return state.counters[operand]?.currentValue ?? 0;
    default:
      break;
  }
  if (format === 'dword') return readDoubleWord(state.registers, operand);
  if (format === 'float') {
    const high = offsetDeviceAddress(operand, 1);
    return decodeFloat32Registers(state.registers[operand] ?? 0, high ? (state.registers[high] ?? 0) : 0);
  }
  return state.registers[operand] ?? 0;
}

/** Kayan noktalı değeri WPLSoft izleme ekranı gibi 3 ondalıkla yazar; çok küçük / büyük değerde üslü yazım. */
export function formatFloatValue(value: number): string {
  if (value === 0) return '0.0';
  const size = Math.abs(value);
  if (size < 0.001 || size >= 1e7) return value.toExponential(3);
  return Number.isInteger(value) ? value.toFixed(1) : String(Number(value.toFixed(3)));
}

/**
 * Programda 32 bit veya kayan noktalı kullanılan registerların (çiftin ilk adresi) biçimi.
 * Aynı register iki biçimde kullanılıyorsa kayan noktalı biçim gösterilir.
 */
export function collectRegisterFormats(program: LadderProgram): Map<string, 'dword' | 'float'> {
  const formats = new Map<string, 'dword' | 'float'>();
  const note = (address: string | null, format: 'dword' | 'float') => {
    if (address?.[0] !== 'D' || formats.get(address) === 'float') return;
    formats.set(address, format);
  };
  for (const rung of program.rungs) {
    for (const row of rung.rows) {
      for (const { element: el } of row) {
        if (!isOutputElement(el)) continue;
        const spec = outputSpecOf(el);
        outputOperands(el).forEach((address, index) => {
          const { role, span, access } = spec.operands[index];
          if (role === 'float_source' || (role === 'dword_reg' && spec.kind.startsWith('FLOAT'))) {
            note(address, 'float');
          } else if (
            ['dword_source', 'dword_dest', 'dword_reg', 'preset32'].includes(role) ||
            (spec.opcode === 'MUL' && access === 'write')
          ) {
            note(address, 'dword');
          } else if (role === 'qword_reg') {
            for (let k = 0; k < span; k += 2) note(offsetDeviceAddress(address, k), 'dword');
          }
        });
      }
    }
  }
  return formats;
}

/** Değer girişinde kullanılacak bit sayısı: C200–C254 her zaman 32 bittir. */
export function defaultValueBits(address: string, formats: Map<string, 'dword' | 'float'>): 16 | 32 {
  return isWideCounter(address) || formats.get(address) === 'dword' ? 32 : 16;
}
