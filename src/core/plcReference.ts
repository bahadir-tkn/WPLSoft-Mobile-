/**
 * Bağımsız IL yorumlayıcısı (yalnızca testler için).
 *
 * Gerçek Delta DVP PLC'nin komut listesini nasıl çalıştırdığını adım adım taklit eder:
 * komutlar yukarıdan aşağıya tek tek yürütülür, kontaklar okunduğu anda değerlendirilir,
 * LDP/LDF/ANDP/ANDF/ORP/ORF ve NP/PN kendi komutlarına ait kenar belleği kullanır.
 *
 * Merdiven simülatörü (scanner.ts) ızgara üzerinde güç akışıyla çalışır; bu dosya onunla
 * aynı sonuçları verip vermediğini karşılaştırmak için vardır. Uygulama kodunda kullanılmaz.
 */
import { offsetDeviceAddress } from './addressing';

export interface RefInstruction {
  opcode: string;
  operands: string[];
}

export interface RefTimer {
  accumulatedMs: number;
  currentValue: number;
  energized: boolean;
  done: boolean;
}

export interface RefCounter {
  currentValue: number;
  previousInput: boolean;
  done: boolean;
}

export interface RefState {
  scanCount: number;
  bits: Record<string, boolean>;
  timers: Record<string, RefTimer>;
  counters: Record<string, RefCounter>;
  registers: Record<string, number>;
  /** Komut sırasına göre kenar belleği (LDP/ANDP/ORP…, NP/PN, ALTP/INCP/DECP) */
  edgeMemory: Record<number, boolean>;
}

export function createRefState(): RefState {
  return {
    scanCount: 0,
    bits: {},
    timers: {},
    counters: {},
    // Fabrika ayarları: A/B sayıcı 4 kat, analog ortalama 2
    registers: { D1022: 4, D1062: 2 },
    edgeMemory: {},
  };
}

export function parseRefIl(il: string): RefInstruction[] {
  return il
    .split('\n')
    // Kitap ondalık sayıları virgülle basar (F10,000)
    .map((l) => l.replace(/\/\/.*$/, '').replace(/\bF(-?\d+),(\d+)/g, 'F$1.$2').trim())
    .filter((l) => l && !l.startsWith(';'))
    .map((l) => {
      const [opcode, ...operands] = l.split(/\s+/);
      return { opcode: opcode.toUpperCase(), operands };
    });
}

const wrap16 = (v: number) => ((((v + 32768) % 65536) + 65536) % 65536) - 32768;
const clamp16 = (v: number) => Math.max(-32768, Math.min(32767, v));

/** Kılavuzdaki zamanlayıcı tablosu: numara aralığı, taban süre (ms), toplamalı mı */
const TIMER_TABLE: [from: number, to: number, baseMs: number, accumulative: boolean][] = [
  [0, 126, 100, false],
  [127, 127, 1, false],
  [128, 199, 100, false],
  [200, 239, 10, false],
  [240, 245, 10, true],
  [246, 249, 1, true],
  [250, 255, 100, true],
];
const timerRow = (addr: string) => {
  const n = Number(addr.slice(1));
  return TIMER_TABLE.find(([from, to]) => n >= from && n <= to)!;
};

export class UnsupportedInstructionError extends Error {}

/**
 * Bir tarama çevrimi yürütür.
 * @param special Her taramada dışarıdan verilen özel röle/registre değerleri (M1013 saat darbesi, D1313… RTC).
 */
export function runRefScan(
  program: RefInstruction[],
  prev: RefState,
  inputs: Record<string, boolean>,
  deltaMs: number,
  special: { relays?: Record<string, boolean>; registers?: Record<string, number> } = {}
): RefState {
  const s: RefState = {
    scanCount: prev.scanCount + 1,
    bits: { ...prev.bits },
    timers: Object.fromEntries(Object.entries(prev.timers).map(([k, v]) => [k, { ...v }])),
    counters: Object.fromEntries(Object.entries(prev.counters).map(([k, v]) => [k, { ...v }])),
    registers: { ...prev.registers, ...(special.registers ?? {}) },
    edgeMemory: { ...prev.edgeMemory },
  };
  const firstScan = prev.scanCount === 0;
  if (firstScan) s.registers.D1067 = 0;
  s.bits.M1067 = false;
  for (const [k, v] of Object.entries(inputs)) s.bits[k] = v;
  for (const [k, v] of Object.entries(special.relays ?? {})) s.bits[k] = v;
  s.bits.M1000 = true;
  s.bits.M1001 = false;
  s.bits.M1002 = firstScan;
  s.bits.M1003 = !firstScan;
  const resetCounters = new Set<string>();

  const readBit = (a: string): boolean => {
    const addr = a.toUpperCase();
    if (addr[0] === 'T') return Boolean(s.timers[addr]?.done);
    if (addr[0] === 'C') return Boolean(s.counters[addr]?.done);
    return Boolean(s.bits[addr]);
  };
  const writeBit = (a: string, v: boolean) => {
    const addr = a.toUpperCase();
    if (addr[0] === 'X') return;
    if (addr[0] === 'M' && Number(addr.slice(1)) >= 1000 && addr !== 'M1068' && !/^M12\d\d$/.test(addr)) return;
    s.bits[addr] = v;
  };
  const readWord = (op: string): number => {
    const o = op.toUpperCase();
    if (o[0] === 'K') return clamp16(Number.parseInt(o.slice(1), 10) || 0);
    if (o[0] === 'D') return s.registers[o] ?? 0;
    if (o[0] === 'T') return s.timers[o]?.currentValue ?? 0;
    if (o[0] === 'C') return s.counters[o]?.currentValue ?? 0;
    throw new UnsupportedInstructionError(`word ${op}`);
  };
  const view = new DataView(new ArrayBuffer(8));
  /** D aygıtından başlayan n kelimeyi (düşük kelime önce) bayt belleğine yükler. */
  const loadWords = (a: string, n: number) => {
    const base = Number(a.slice(1));
    for (let k = 0; k < n; k += 1) view.setInt16(k * 2, s.registers[`D${base + k}`] ?? 0, true);
  };
  const storeWords = (a: string, n: number) => {
    const base = Number(a.slice(1));
    for (let k = 0; k < n; k += 1) s.registers[`D${base + k}`] = view.getInt16(k * 2, true);
  };
  const readDouble = (op: string): bigint => {
    const o = op.toUpperCase();
    if (o[0] === 'K') return BigInt(o.slice(1));
    if (o[0] === 'C') return BigInt(s.counters[o]?.currentValue ?? 0);
    loadWords(o, 2);
    return BigInt(view.getInt32(0, true));
  };
  const setCounterValue = (o: string, v: number) => {
    s.counters[o] = { ...(s.counters[o] ?? { previousInput: false, done: false }), currentValue: v };
  };
  const writeDouble = (op: string, v: bigint) => {
    const o = op.toUpperCase();
    view.setBigInt64(0, BigInt.asIntN(32, v), true);
    if (o[0] === 'C') setCounterValue(o, view.getInt32(0, true));
    else storeWords(o, 2);
  };
  const writeWord = (op: string, v: number) => {
    const o = op.toUpperCase();
    if (o[0] === 'C') setCounterValue(o, v);
    else if (o[0] === 'T') {
      s.timers[o] = {
        ...(s.timers[o] ?? { energized: false, done: false }),
        currentValue: v,
        accumulatedMs: v * timerRow(o)[2],
      };
    } else s.registers[o] = v;
  };
  const readFloat = (op: string): number => {
    const o = op.toUpperCase();
    if (o[0] === 'F') return Number(o.slice(1));
    loadWords(o, 2);
    return view.getFloat32(0, true);
  };
  const writeFloat = (op: string, v: number) => {
    view.setFloat32(0, v, true);
    storeWords(op.toUpperCase(), 2);
  };
  const flags = (zero: boolean, borrow: boolean, carry: boolean) => {
    s.bits.M1020 = zero;
    s.bits.M1021 = borrow;
    s.bits.M1022 = carry;
  };
  const operationError = (code: number) => {
    s.bits.M1067 = true;
    s.bits.M1068 = true;
    s.registers.D1067 = code;
  };
  const resetDevice = (a: string) => {
    const addr = a.toUpperCase();
    if (addr[0] === 'T') s.timers[addr] = { accumulatedMs: 0, currentValue: 0, energized: false, done: false };
    else if (addr[0] === 'C') {
      resetCounters.add(addr);
      const prevIn = s.counters[addr]?.previousInput ?? false;
      s.counters[addr] = { currentValue: 0, previousInput: prevIn, done: false };
    } else if (addr[0] === 'D') s.registers[addr] = 0;
    else writeBit(addr, false);
  };
  const cmp = (op: string, a: number, b: number) => {
    switch (op) {
      case '=': return a === b;
      case '>': return a > b;
      case '<': return a < b;
      case '>=': return a >= b;
      case '<=': return a <= b;
      case '<>': return a !== b;
    }
    throw new UnsupportedInstructionError(op);
  };

  let acc = false;
  const blockStack: boolean[] = [];
  const mpsStack: boolean[] = [];

  const contactValue = (idx: number, kind: string, addr: string): boolean => {
    const cur = readBit(addr);
    if (kind === '' ) return cur;
    if (kind === 'I') return !cur;
    const mem = Boolean(s.edgeMemory[idx]);
    s.edgeMemory[idx] = cur;
    if (kind === 'P') return cur && !mem;
    return !cur && mem; // F
  };
  const pulseOf = (idx: number, power: boolean) => {
    const mem = Boolean(s.edgeMemory[idx]);
    s.edgeMemory[idx] = power;
    return power && !mem;
  };

  for (let i = 0; i < program.length; i += 1) {
    const { opcode: op, operands: o } = program[i];
    if (op === 'END') break;
    let m: RegExpMatchArray | null;
    if ((m = op.match(/^(LD|AND|OR)(=|>=|<=|<>|>|<)$/))) {
      const v = cmp(m[2], readWord(o[0]), readWord(o[1]));
      if (m[1] === 'LD') { blockStack.push(acc); acc = v; }
      else if (m[1] === 'AND') acc = acc && v;
      else acc = acc || v;
      continue;
    }
    if ((m = op.match(/^(LD|AND|AN|OR)(I|P|F)?$/)) && op !== 'AN') {
      const base = m[1] === 'AN' ? 'AND' : m[1];
      const kind = m[1] === 'AN' ? 'I' : (m[2] ?? '');
      const v = contactValue(i, kind, o[0]);
      if (base === 'LD') { blockStack.push(acc); acc = v; }
      else if (base === 'AND') acc = acc && v;
      else acc = acc || v;
      continue;
    }
    switch (op) {
      case 'ANB': acc = (blockStack.pop() ?? false) && acc; break;
      case 'ORB': acc = (blockStack.pop() ?? false) || acc; break;
      case 'MPS': mpsStack.push(acc); break;
      case 'MRD': acc = mpsStack[mpsStack.length - 1] ?? false; break;
      case 'MPP': acc = mpsStack.pop() ?? false; break;
      case 'NP': { const mem = Boolean(s.edgeMemory[i]); s.edgeMemory[i] = acc; acc = acc && !mem; break; }
      case 'PN': { const mem = Boolean(s.edgeMemory[i]); s.edgeMemory[i] = acc; acc = !acc && mem; break; }
      case 'OUT': writeBit(o[0], acc); break;
      case 'SET': if (acc) writeBit(o[0], true); break;
      case 'RST': if (acc) resetDevice(o[0]); break;
      case 'ZRST': {
        if (!acc) break;
        const p = o[0][0].toUpperCase();
        const radix = p === 'Y' || p === 'X' ? 8 : 10;
        const a = Number.parseInt(o[0].slice(1), radix);
        const b = Number.parseInt(o[1].slice(1), radix);
        for (let n = a; n <= b; n += 1) resetDevice(`${p}${n.toString(radix)}`);
        break;
      }
      case 'TMR': {
        const addr = o[0].toUpperCase();
        const preset = Math.max(0, readWord(o[1]));
        const [, , base, accumulative] = timerRow(addr);
        const zero: RefTimer = { accumulatedMs: 0, currentValue: 0, energized: false, done: false };
        const t = s.timers[addr] ?? zero;
        if (!acc) s.timers[addr] = accumulative ? { ...t, energized: false } : zero;
        else {
          const startMs = accumulative || t.energized ? t.accumulatedMs : 0;
          const accMs = Math.min(preset * base, startMs + deltaMs);
          const cur = Math.min(preset, Math.floor(accMs / base));
          s.timers[addr] = { accumulatedMs: accMs, currentValue: cur, energized: true, done: cur >= preset };
        }
        break;
      }
      case 'DCNT': {
        const addr = o[0].toUpperCase();
        if (Number(addr.slice(1)) > 232) throw new UnsupportedInstructionError(`DCNT ${addr}`);
        const preset = Number(readDouble(o[1]));
        const c = s.counters[addr] ?? { currentValue: 0, previousInput: false, done: false };
        if (resetCounters.has(addr)) s.counters[addr] = { currentValue: 0, previousInput: acc, done: false };
        else if (acc && !c.previousInput) {
          const down = Boolean(s.bits[`M1${addr.slice(1)}`]);
          view.setInt32(0, c.currentValue + (down ? -1 : 1), true);
          const cur = view.getInt32(0, true);
          s.counters[addr] = { currentValue: cur, previousInput: true, done: cur >= preset };
        } else s.counters[addr] = { ...c, previousInput: acc };
        break;
      }
      case 'CNT': {
        const addr = o[0].toUpperCase();
        const preset = Math.max(0, readWord(o[1]));
        const c = s.counters[addr] ?? { currentValue: 0, previousInput: false, done: false };
        if (resetCounters.has(addr)) {
          s.counters[addr] = { currentValue: 0, previousInput: acc, done: false };
        } else {
          let cur = c.currentValue;
          let done = c.done;
          const edge = acc && !c.previousInput;
          // Değer hedefin üstündeyse kontak ve değer ancak sonraki sayma darbesinde düzelir.
          if (edge) cur = cur < preset ? cur + 1 : preset;
          if (cur <= preset) done = cur === preset;
          if (preset === 0) done = true;
          s.counters[addr] = { currentValue: cur, previousInput: acc, done };
        }
        break;
      }
      case 'MOV': if (acc) writeWord(o[1], readWord(o[0])); break;
      case 'ALT': if (acc) writeBit(o[0], !readBit(o[0])); break;
      case 'ALTP': if (pulseOf(i, acc)) writeBit(o[0], !readBit(o[0])); break;
      case 'INC': case 'DEC': case 'INCP': case 'DECP': {
        const run = op.endsWith('P') ? pulseOf(i, acc) : acc;
        if (run) writeWord(o[0], wrap16(readWord(o[0]) + (op.startsWith('INC') ? 1 : -1)));
        break;
      }
      case 'DINC': case 'DDEC': case 'DINCP': case 'DDECP': {
        const run = op.endsWith('P') ? pulseOf(i, acc) : acc;
        if (run) writeDouble(o[0], readDouble(o[0]) + (op.startsWith('DINC') ? 1n : -1n));
        break;
      }
      case 'ADD': case 'SUB': {
        if (!acc) break;
        const raw = op === 'ADD' ? readWord(o[0]) + readWord(o[1]) : readWord(o[0]) - readWord(o[1]);
        writeWord(o[2], wrap16(raw));
        flags(wrap16(raw) === 0, raw < -32768, raw > 32767);
        break;
      }
      case 'DADD': case 'DSUB': {
        if (!acc) break;
        const b = readDouble(o[1]);
        const raw = readDouble(o[0]) + (op === 'DADD' ? b : -b);
        writeDouble(o[2], raw);
        flags(BigInt.asIntN(32, raw) === 0n, raw < -(2n ** 31n), raw >= 2n ** 31n);
        break;
      }
      case 'MUL': case 'DMUL': {
        if (!acc) break;
        if (op === 'MUL') {
          view.setInt32(0, readWord(o[0]) * readWord(o[1]), true);
          const [low, high] = [view.getInt16(0, true), view.getInt16(2, true)];
          writeWord(o[2], low);
          writeWord(offsetDeviceAddress(o[2].toUpperCase(), 1)!, high);
        } else {
          const product = readDouble(o[0]) * readDouble(o[1]);
          view.setBigInt64(0, product, true);
          storeWords(o[2].toUpperCase(), 4);
        }
        break;
      }
      case 'DIV': case 'DDIV': {
        if (!acc) break;
        const wide = op === 'DDIV';
        const a = wide ? readDouble(o[0]) : BigInt(readWord(o[0]));
        const b = wide ? readDouble(o[1]) : BigInt(readWord(o[1]));
        if (b === 0n) { operationError(0x0e19); break; }
        const next = (k: number) => offsetDeviceAddress(o[2].toUpperCase(), k)!;
        if (wide) {
          writeDouble(o[2], a / b);
          writeDouble(next(2), a % b);
        } else {
          writeWord(o[2], wrap16(Number(a / b)));
          writeWord(next(1), Number(a % b));
        }
        break;
      }
      case 'SQR': case 'DSQR': {
        if (!acc) break;
        const v = op === 'DSQR' ? readDouble(o[0]) : BigInt(readWord(o[0]));
        if (v < 0n) { operationError(0x0e1b); break; }
        let root = 0n;
        for (let bit = 1n << 16n; bit > 0n; bit >>= 1n) if ((root + bit) * (root + bit) <= v) root += bit;
        if (op === 'DSQR') writeDouble(o[1], root);
        else writeWord(o[1], Number(root));
        s.bits.M1020 = root === 0n;
        s.bits.M1021 = root * root !== v;
        break;
      }
      case 'DMOVR': if (acc) writeFloat(o[1], readFloat(o[0])); break;
      case 'FLT': {
        if (!acc) break;
        const v = readWord(o[0]);
        writeFloat(o[1], v);
        flags(v === 0, false, false);
        break;
      }
      case 'DESQR': {
        if (!acc) break;
        const v = readFloat(o[0]);
        if (v < 0) { operationError(0x0e1b); break; }
        writeFloat(o[1], Math.sqrt(v));
        s.bits.M1020 = v === 0;
        break;
      }
      case 'DADDR': case 'DSUBR': case 'DMULR': case 'DDIVR': {
        if (!acc) break;
        const a = readFloat(o[0]);
        const b = readFloat(o[1]);
        if (op === 'DDIVR' && b === 0) { operationError(0x0e19); break; }
        const v = op === 'DADDR' ? a + b : op === 'DSUBR' ? a - b : op === 'DMULR' ? a * b : a / b;
        const tooBig = Math.abs(v) > 3.4028234663852886e38;
        const tooSmall = v !== 0 && Math.abs(v) < 2 ** -126;
        writeFloat(o[2], tooBig ? Math.sign(v) * 3.4028234663852886e38 : tooSmall ? 0 : v);
        flags(v === 0, tooSmall, tooBig);
        break;
      }
      case 'TRD': {
        if (!acc) break;
        // D1319 yıl, D1318 hafta günü, D1317 ay, D1316 gün, D1315 saat, D1314 dakika, D1313 saniye
        for (let k = 0; k < 7; k += 1) {
          s.registers[offsetDeviceAddress(o[0].toUpperCase(), k)!] = s.registers[`D${1319 - k}`] ?? 0;
        }
        break;
      }
      case 'TZCP': {
        if (!acc) break;
        const hms = (a: string) => {
          const base = Number(a.slice(1));
          return [0, 1, 2].map((k) => s.registers[`D${base + k}`] ?? 0);
        };
        const [low, high, now] = [hms(o[0]), hms(o[1]), hms(o[2])];
        const ok = [low, high, now].every(
          ([h, min, sec]) => h >= 0 && h < 24 && min >= 0 && min < 60 && sec >= 0 && sec < 60
        );
        if (!ok) { operationError(0x0e1a); break; }
        const order = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
        const before = order(now, low) < 0 && order(now, high) < 0;
        const after = order(now, low) > 0 && order(now, high) > 0;
        const d = o[3].toUpperCase();
        writeBit(d, before);
        writeBit(offsetDeviceAddress(d, 1)!, !before && !after);
        writeBit(offsetDeviceAddress(d, 2)!, after);
        break;
      }
      case 'CMP': {
        if (!acc) break;
        const a = readWord(o[0]);
        const b = readWord(o[1]);
        const d0 = o[2].toUpperCase();
        writeBit(d0, a > b);
        const d1 = offsetDeviceAddress(d0, 1);
        const d2 = offsetDeviceAddress(d0, 2);
        if (d1) writeBit(d1, a === b);
        if (d2) writeBit(d2, a < b);
        break;
      }
      default:
        throw new UnsupportedInstructionError(op);
    }
  }
  return s;
}
