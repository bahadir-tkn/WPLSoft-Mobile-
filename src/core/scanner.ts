import type {
  CellElement,
  CompareOperator,
  ContactKind,
  CounterRuntime,
  FloatMathOperator,
  LadderProgram,
  LadderRung,
  SimState,
  TimerRuntime,
} from '../types/plc';
import { getStepHeader } from './ast';
import {
  ALL_OCTAL_INPUTS,
  ALL_OCTAL_OUTPUTS,
  LADDER_COIL_COLUMN,
  SPECIAL_RELAYS,
  SPECIAL_RELAY_ADDRESSES,
  isLatchedDevice,
} from './plcModels';
import { isWideCounter, offsetDeviceAddress } from './addressing';
import { getHighSpeedCounter, highSpeedCountDelta, highSpeedCounterInputs } from './highSpeedCounters';
import { isOutputElement, outputDevices, type OutputElement } from './instructionSet';

/** D1067 işlem hatası kodları (kitap Çizelge 7.x, kılavuz Ek A) */
const ERROR_DIVIDE_BY_ZERO = 0x0e19;
const ERROR_OUT_OF_RANGE = 0x0e1a;
const ERROR_NEGATIVE_ROOT = 0x0e1b;

/** Kayan noktalı sayının en büyük / en küçük mutlak değeri (M1022 / M1021) */
const FLOAT32_MAX = 3.4028234663852886e38;
const FLOAT32_MIN = 1.1754943508222875e-38;

function timerNumber(address: string): number {
  const m = /^T(\d+)$/.exec(address.trim().toUpperCase());
  return m ? Number.parseInt(m[1], 10) : Number.NaN;
}

/**
 * Zamanlayıcı taban süreleri (kitap Çizelge 3.1, DVP-SX2):
 * - T0–T126, T128–T199: 100 ms
 * - T127: 1 ms
 * - T200–T245: 10 ms (T240–T245 toplamalı)
 * - T246–T249: 1 ms toplamalı
 * - T250–T255: 100 ms toplamalı
 */
export function getTimerTimeBaseMs(address: string): number {
  const num = timerNumber(address);
  if (num === 127 || (num >= 246 && num <= 249)) return 1;
  if (num >= 200 && num <= 245) return 10;
  return 100;
}

/** T240–T255: enerjisi kesilince şimdiki değerini koruyan, yalnızca RST ile sıfırlanan zamanlayıcılar */
export function isAccumulativeTimer(address: string): boolean {
  const num = timerNumber(address);
  return num >= 240 && num <= 255;
}

export function encodeFloat32Registers(value: number): [number, number] {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setFloat32(0, value, true);
  return [view.getInt16(0, true), view.getInt16(2, true)];
}

export function decodeFloat32Registers(low16: number, high16: number): number {
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  view.setInt16(0, low16, true);
  view.setInt16(2, high16, true);
  const val = view.getFloat32(0, true);
  return Number.isFinite(val) ? val : 0;
}

/**
 * RTC saatini D1313–D1319 registerlarına yazar.
 * @param fourDigitYear M1016 ON: yıl 4 haneli (2000 + yıl) gösterilir
 * @param weekdayShift TWR ile elle yazılan hafta gününün takvimden farkı (0–6)
 */
export function writeRtcRegistersFromEpoch(
  registers: Record<string, number>,
  epochMs: number,
  fourDigitYear = false,
  weekdayShift = 0
): void {
  const date = new Date(epochMs);
  registers.D1313 = date.getSeconds();
  registers.D1314 = date.getMinutes();
  registers.D1315 = date.getHours();
  registers.D1316 = date.getDate();
  registers.D1317 = date.getMonth() + 1;
  // Delta DVP: 1 = Pazartesi .. 7 = Pazar
  registers.D1318 = ((date.getDay() + 6 + weekdayShift) % 7) + 1;
  const shortYear = date.getFullYear() % 100;
  registers.D1319 = fourDigitYear ? 2000 + shortYear : shortYear;
}

/** RTC saatini elle ayarlar (WPLSoft "RTC Ayarla" penceresi): registerlar ve M1082 güncellenir. */
export function setRtcEpoch(state: SimState, epochMs: number): SimState {
  const registers = { ...state.registers };
  writeRtcRegistersFromEpoch(registers, epochMs, Boolean(state.relays.M1016));
  return {
    ...state,
    rtcEpochMs: epochMs,
    rtcWeekdayShift: 0,
    registers,
    relays: { ...state.relays, M1082: true },
  };
}

/** 32 bit değeri D, D+1 çiftinden okur (düşük kelime D'dedir). */
export function readDoubleWord(registers: Record<string, number>, address: string): number {
  const high = offsetDeviceAddress(address, 1);
  return ((high ? (registers[high] ?? 0) : 0) << 16) | ((registers[address] ?? 0) & 0xffff);
}

function storeDoubleWord(registers: Record<string, number>, address: string, value: number): void {
  registers[address] = wrapSigned16(value);
  const high = offsetDeviceAddress(address, 1);
  if (high) registers[high] = value >> 16;
}

/** 32 bit değeri D, D+1 çiftine yazılmış yeni bir register tablosu döndürür. */
export function writeDoubleWord(
  registers: Record<string, number>,
  address: string,
  value: number
): Record<string, number> {
  const next = { ...registers };
  storeDoubleWord(next, address, value | 0);
  return next;
}

export function createInitialSimState(
  initialInputs: Record<string, boolean> = {},
  initialRtcEpochMs = Date.now()
): SimState {
  const inputs: Record<string, boolean> = {};
  for (const addr of ALL_OCTAL_INPUTS) {
    inputs[addr] = Boolean(initialInputs[addr]);
  }
  const outputs: Record<string, boolean> = {};
  for (const addr of ALL_OCTAL_OUTPUTS) {
    outputs[addr] = false;
  }

  const registers: Record<string, number> = {
    // Fabrika ayarları: D1022 A/B sayıcı 4 kat, D1062 analog ortalama 2, D1115 gerilim girişi
    D1022: 4,
    D1062: 2,
    D1067: 0,
    D1110: 0,
    D1111: 0,
    D1112: 0,
    D1113: 0,
    D1115: 0,
  };
  writeRtcRegistersFromEpoch(registers, initialRtcEpochMs);

  return {
    running: false,
    scanCount: 0,
    scanTimeMs: 20,
    elapsedSimMs: 0,
    rtcEpochMs: initialRtcEpochMs,
    rtcWeekdayShift: 0,
    inputs,
    outputs,
    relays: {
      ...Object.fromEntries(Array.from(SPECIAL_RELAY_ADDRESSES, (addr) => [addr, false])),
      // STOP konumu: M1001 ve M1003 ON (kitap Çizelge 5.2)
      M1001: true,
      M1003: true,
    },
    instructionEdgeStates: {},
    timers: {},
    counters: {},
    registers,
    energizedCells: {},
    energizedWires: {},
    conductingCells: {},
  };
}

function clampSigned16(value: number): number {
  const intVal = Math.trunc(value);
  if (intVal > 32767) return 32767;
  if (intVal < -32768) return -32768;
  return intVal;
}

function wrapSigned16(value: number): number {
  return (Math.trunc(value) << 16) >> 16;
}

function floatResult(operator: FloatMathOperator, a: number, b: number): number {
  switch (operator) {
    case 'DADDR':
      return a + b;
    case 'DSUBR':
      return a - b;
    case 'DMULR':
      return a * b;
    case 'DDIVR':
      return a / b;
  }
}

function compareValues(op: CompareOperator, a: number, b: number): boolean {
  switch (op) {
    case '=':
      return a === b;
    case '>':
      return a > b;
    case '<':
      return a < b;
    case '>=':
      return a >= b;
    case '<=':
      return a <= b;
    case '<>':
      return a !== b;
  }
}

export function cellKey(rungIndex: number, rowIndex: number, colIndex: number): string {
  return `${rungIndex}-${rowIndex}-${colIndex}`;
}

export function leftWireKey(rungIndex: number, rowIndex: number, colIndex: number): string {
  return `left-${rungIndex}-${rowIndex}-${colIndex}`;
}

export function branchWireKey(rungIndex: number, rowIndex: number, colIndex: number): string {
  return `branch-${rungIndex}-${rowIndex}-${colIndex}`;
}

function computeClockPulse(
  nextElapsedMs: number,
  effectiveDeltaMs: number,
  periodMs: number,
  prevValue: boolean
): boolean {
  const halfPeriod = periodMs / 2;
  if (effectiveDeltaMs >= periodMs) {
    return !prevValue;
  }
  return Math.floor(nextElapsedMs / halfPeriod) % 2 === 1;
}

/** Bir ağın her taramada değişmeyen yapısı: hücre anahtarları, dikey bağlantılar ve çıkış satırları */
interface RungPlan {
  rungIndex: number;
  rowCount: number;
  cells: LogicCellPlan[];
  edges: { node: number; cell: number; edge: 'NP' | 'PN'; memKey: string }[];
  /** Dikey bağlantılar: [üst düğüm, alt düğüm] */
  drops: [number, number][];
  outputs: { row: number; el: OutputElement; key: string; leftKey: string }[];
  /** Her çıkıştan sonra alt satırların yeniden okunma planı (son çıkışta yoktur) */
  refresh: Map<number, RefreshPlan>;
}

interface LogicCellPlan {
  /** Hücrenin sol düğümü; sağ düğümü node + 1'dir */
  node: number;
  el: CellElement;
  key: string;
  leftKey: string;
  branchKey: string;
  contactKey: string;
  branchDown: boolean;
}

interface RefreshPlan {
  /** Çalışmış satırlara dikey bağlı düğüm grupları; değerleri korunur */
  pinnedGroups: number[][];
  isPinned: Uint8Array;
  /** Yeniden okunacak hücreler (cells dizisindeki sıra) */
  reread: number[];
}

/** Bir satırdaki düğüm sayısı: 8 lojik sütunun sol kenarları + çıkış sütununun solu */
const NODES_PER_ROW = LADDER_COIL_COLUMN + 1;

const rungPlanCache = new WeakMap<LadderRung, RungPlan>();

/**
 * Ağın yapısını çıkarır ve önbelleğe alır. Düzenleyici her değişiklikte ağın kopyasını ürettiği
 * için ağ nesnesi anahtar olarak kullanılır.
 */
function getRungPlan(rung: LadderRung, rungIndex: number): RungPlan {
  const cached = rungPlanCache.get(rung);
  if (cached && cached.rungIndex === rungIndex) return cached;

  const rowCount = rung.rows.length;
  const cells: LogicCellPlan[] = [];
  const drops: [number, number][] = [];
  const edges: RungPlan['edges'] = [];
  const outputs: RungPlan['outputs'] = [];
  rung.rows.forEach((row, r) => {
    for (let c = 0; c < LADDER_COIL_COLUMN; c += 1) {
      const el = row[c].element;
      const node = r * NODES_PER_ROW + c;
      const key = cellKey(rungIndex, r, c);
      if (el.kind === 'EDGE') edges.push({ node, cell: cells.length, edge: el.edge, memKey: `edge:${key}` });
      const branchDown = Boolean(row[c].branchDown);
      if (branchDown && r < rowCount - 1) drops.push([node + 1, node + 1 + NODES_PER_ROW]);
      cells.push({
        node,
        el,
        key,
        leftKey: leftWireKey(rungIndex, r, c),
        branchKey: branchWireKey(rungIndex, r, c),
        contactKey: `contact:${key}`,
        branchDown,
      });
    }
    const el = row[LADDER_COIL_COLUMN].element;
    if (isOutputElement(el)) {
      outputs.push({
        row: r,
        el,
        key: cellKey(rungIndex, r, LADDER_COIL_COLUMN),
        leftKey: leftWireKey(rungIndex, r, LADDER_COIL_COLUMN),
      });
    }
  });

  const refresh = new Map<number, RefreshPlan>();
  if (outputs.length > 1) {
    const groupOf = groupNodes(rowCount * NODES_PER_ROW, drops);
    for (const { row } of outputs.slice(0, -1)) {
      refresh.set(row, buildRefreshPlan(row, rowCount, cells, groupOf));
    }
  }
  const plan: RungPlan = { rungIndex, rowCount, cells, edges, drops, outputs, refresh };
  rungPlanCache.set(rung, plan);
  return plan;
}

/** Dikey bağlantılarla birleşen düğümlere ortak bir grup numarası verir. */
function groupNodes(count: number, drops: [number, number][]): number[] {
  const parent = Array.from({ length: count }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const [upper, lower] of drops) parent[find(lower)] = find(upper);
  return parent.map((_, i) => find(i));
}

/**
 * Gerçek PLC komut listesini sırayla yürütür: üstteki çıkıştan SONRA gelen kontaklar
 * (MPS/MRD/MPP dalları, "çıkıştan sonra AND") güncel değerleri okur; çıkıştan ÖNCE değerlendirilmiş
 * bağlantı noktaları (ör. alt satırdaki OR kontağının birleştiği düğüm) değişmez. Bu yüzden:
 *  1. Çalışmış satırlara dikey bağlı düğümler "sabitlenir" (değerleri korunur),
 *  2. Yalnızca bir çıkışa sabit düğümden geçmeden ulaşan hücreler yeniden okunur.
 */
function buildRefreshPlan(
  executedRow: number,
  rowCount: number,
  cells: LogicCellPlan[],
  groupOf: number[]
): RefreshPlan {
  const firstNode = (executedRow + 1) * NODES_PER_ROW;
  const nodeCount = rowCount * NODES_PER_ROW;
  const members = new Map<number, number[]>();
  for (let node = 0; node < nodeCount; node += 1) {
    const list = members.get(groupOf[node]);
    if (list) list.push(node);
    else members.set(groupOf[node], [node]);
  }
  const isPinned = new Uint8Array(nodeCount);
  const pinnedGroups: number[][] = [];
  for (const nodes of members.values()) {
    if (nodes[0] >= firstNode) continue;
    for (const node of nodes) isPinned[node] = 1;
    if (nodes[nodes.length - 1] >= firstNode) pinnedGroups.push(nodes);
  }

  // Bir çıkışa (sabit düğümden geçmeden) ulaşabilen düğümler
  const live = new Uint8Array(nodeCount);
  const pending: number[] = [];
  const markLive = (node: number) => {
    if (live[node]) return;
    live[node] = 1;
    pending.push(node);
  };
  for (let row = executedRow + 1; row < rowCount; row += 1) markLive(row * NODES_PER_ROW + LADDER_COIL_COLUMN);
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (isPinned[node]) continue;
    for (const other of members.get(groupOf[node]) ?? []) markLive(other);
    if (node % NODES_PER_ROW === 0) continue;
    const row = Math.floor(node / NODES_PER_ROW);
    const left = cells[row * LADDER_COIL_COLUMN + (node % NODES_PER_ROW) - 1];
    if (left.el.kind !== 'EMPTY' && !isPinned[left.node]) markLive(left.node);
  }

  const reread: number[] = [];
  cells.forEach((cell, index) => {
    const right = cell.node + 1;
    if (cell.node >= firstNode && live[right] && !isPinned[right]) reread.push(index);
  });
  return { pinnedGroups, isPinned, reread };
}

/**
 * Tek bir PLC tarama çevrimi yürütür:
 * 1. Özel röleler (M1000–M1003, M1011–M1014) ve RTC registerları (D1313–D1319) güncellenir.
 * 2. Ağlar yukarıdan aşağıya, her ağ soldan sağa (paralel ve MPS dalları dahil) değerlendirilir.
 * 3. Çıkış komutları sırayla çalışır; her çıkıştan sonra alt dallar güncel değerlerle yeniden okunur.
 */
export function executeScanCycle(
  program: LadderProgram,
  prevState: SimState,
  deltaMs: number,
  speedMultiplier = 1
): SimState {
  const safeDeltaMs = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
  const safeSpeed = Number.isFinite(speedMultiplier) && speedMultiplier > 0 ? speedMultiplier : 1;
  const effectiveDeltaMs = safeDeltaMs * safeSpeed;
  const isFirstScan = prevState.scanCount === 0;

  const nextElapsedSimMs = prevState.elapsedSimMs + effectiveDeltaMs;
  let effectiveRtcEpochMs = prevState.rtcEpochMs + effectiveDeltaMs;
  let rtcWeekdayShift = prevState.rtcWeekdayShift;

  const inputs: Record<string, boolean> = { ...prevState.inputs };
  const outputs: Record<string, boolean> = { ...prevState.outputs };
  const relays: Record<string, boolean> = {
    ...prevState.relays,
    M1000: true,
    M1001: false,
    M1002: isFirstScan,
    M1003: !isFirstScan,
    M1011: computeClockPulse(
      nextElapsedSimMs,
      effectiveDeltaMs,
      10,
      Boolean(prevState.relays.M1011)
    ),
    M1012: computeClockPulse(
      nextElapsedSimMs,
      effectiveDeltaMs,
      100,
      Boolean(prevState.relays.M1012)
    ),
    M1013: computeClockPulse(
      nextElapsedSimMs,
      effectiveDeltaMs,
      1000,
      Boolean(prevState.relays.M1013)
    ),
    M1014: computeClockPulse(
      nextElapsedSimMs,
      effectiveDeltaMs,
      60000,
      Boolean(prevState.relays.M1014)
    ),
    // Hata devam ediyorsa ilgili komut aynı taramada yeniden ON yapar.
    M1067: false,
  };

  const timers: Record<string, TimerRuntime> = {};
  for (const [k, v] of Object.entries(prevState.timers)) {
    timers[k] = { ...v };
  }
  const counters: Record<string, CounterRuntime> = {};
  for (const [k, v] of Object.entries(prevState.counters)) {
    counters[k] = { ...v };
  }
  const registers: Record<string, number> = { ...prevState.registers };
  const prevEdgeStates = prevState.instructionEdgeStates;
  const nextEdgeStates: Record<string, boolean> = {};
  // LDP/LDF/ANDP/... kontaklarının kendi kenar belleği, komut çalışmadığı taramalarda (pasif adım) korunur.
  for (const [k, v] of Object.entries(prevEdgeStates)) {
    if (k.startsWith('contact:')) nextEdgeStates[k] = v;
  }

  if (isFirstScan) {
    // STOP→RUN geçişinde temizlenen hata bayrakları (M1068 kilitli kalır)
    relays.M1004 = false;
    relays.M1008 = false;
    registers.D1067 = 0;
  }

  // M1017 OFF→ON: ±30 saniye düzeltme
  nextEdgeStates['rtc:M1017'] = Boolean(relays.M1017);
  if (relays.M1017 && prevEdgeStates['rtc:M1017'] === false) {
    const intoMinuteMs = ((effectiveRtcEpochMs % 60000) + 60000) % 60000;
    effectiveRtcEpochMs += (intoMinuteMs >= 30000 ? 60000 : 0) - intoMinuteMs;
    relays.M1082 = true;
  }
  const syncRtcRegisters = () =>
    writeRtcRegistersFromEpoch(registers, effectiveRtcEpochMs, Boolean(relays.M1016), rtcWeekdayShift);
  syncRtcRegisters();

  const energizedCells: Record<string, boolean> = {};
  const energizedWires: Record<string, boolean> = {};
  const conductingCells: Record<string, boolean> = {};
  // Track counters actively held in RST/ZRST during this scan (for RST priority over CNT)
  const resetActiveCounters = new Set<string>();

  const readBit = (rawAddress: string): boolean => {
    const addr = rawAddress.trim().toUpperCase();
    const prefix = addr[0];
    if (prefix === 'X') return Boolean(inputs[addr]);
    if (prefix === 'Y') return Boolean(outputs[addr]);
    if (prefix === 'M') {
      if (addr === 'M1000') return true;
      if (addr === 'M1001') return false;
      if (addr === 'M1002') return isFirstScan;
      if (addr === 'M1003') return !isFirstScan;
      return Boolean(relays[addr]);
    }
    if (prefix === 'S') return Boolean(relays[addr]);
    if (prefix === 'T') return Boolean(timers[addr]?.done);
    if (prefix === 'C') return Boolean(counters[addr]?.done);
    return false;
  };

  const writeBit = (rawAddress: string, value: boolean): void => {
    const addr = rawAddress.trim().toUpperCase();
    const prefix = addr[0];
    if (prefix === 'Y') {
      outputs[addr] = value;
    } else if (prefix === 'M' && !SPECIAL_RELAYS[addr]?.readOnly) {
      relays[addr] = value;
    } else if (prefix === 'S') {
      relays[addr] = value;
    }
  };

  const readWord = (rawOperand: string): number => {
    const op = rawOperand.trim().toUpperCase();
    const prefix = op[0];
    if (prefix === 'K') {
      const parsed = Number.parseInt(op.slice(1), 10);
      return Number.isNaN(parsed) ? 0 : clampSigned16(parsed);
    }
    if (prefix === 'D') return registers[op] ?? 0;
    if (prefix === 'T') return timers[op]?.currentValue ?? 0;
    if (prefix === 'C') return counters[op]?.currentValue ?? 0;
    return 0;
  };

  /** 32 bit operand: K sabiti, D çifti veya C200–C254 */
  const readWide = (rawOperand: string): number => {
    const op = rawOperand.trim().toUpperCase();
    if (op[0] === 'K') return Number.parseInt(op.slice(1), 10) | 0;
    if (op[0] === 'C') return counters[op]?.currentValue ?? 0;
    return readDoubleWord(registers, op);
  };

  const defaultTimer = (): TimerRuntime => ({
    currentValue: 0,
    presetValue: 0,
    accumulatedMs: 0,
    coilEnergized: false,
    done: false,
  });
  const defaultCounter = (): CounterRuntime => ({
    currentValue: 0,
    presetValue: 0,
    previousInput: false,
    done: false,
  });

  /** T / C hedefinde yalnızca şimdiki değer değişir; kontak, TMR / CNT komutu çalışınca güncellenir. */
  const writeWord = (rawAddress: string, value: number): void => {
    const addr = rawAddress.trim().toUpperCase();
    if (addr[0] === 'T') {
      timers[addr] = {
        ...(timers[addr] ?? defaultTimer()),
        currentValue: value,
        accumulatedMs: value * getTimerTimeBaseMs(addr),
      };
    } else if (addr[0] === 'C') {
      counters[addr] = { ...(counters[addr] ?? defaultCounter()), currentValue: value };
    } else {
      registers[addr] = value;
    }
  };

  const writeWide = (rawAddress: string, value: number): void => {
    const addr = rawAddress.trim().toUpperCase();
    if (addr[0] === 'C') writeWord(addr, value);
    else storeDoubleWord(registers, addr, value);
  };

  const raiseOperationError = (code: number): void => {
    relays.M1067 = true;
    relays.M1068 = true;
    registers.D1067 = code;
  };

  const setArithmeticFlags = (zero: boolean, borrow: boolean, carry: boolean): void => {
    relays.M1020 = zero;
    relays.M1021 = borrow;
    relays.M1022 = carry;
  };

  const readFloat32 = (rawOperand: string): number => {
    const op = rawOperand.trim().toUpperCase();
    if (op.startsWith('F')) {
      const parsed = Number.parseFloat(op.slice(1));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    const high = offsetDeviceAddress(op, 1);
    return decodeFloat32Registers(registers[op] ?? 0, high ? (registers[high] ?? 0) : 0);
  };

  const writeFloat32 = (destReg: string, value: number): void => {
    const dest = destReg.trim().toUpperCase();
    const [low16, high16] = encodeFloat32Registers(value);
    registers[dest] = low16;
    const high = offsetDeviceAddress(dest, 1);
    if (high) registers[high] = high16;
  };

  /** Kayan noktalı sonucu yazar; M1020 (sıfır), M1021 (alt taşma), M1022 (üst taşma) */
  const storeFloatResult = (destReg: string, result: number): void => {
    const size = Math.abs(result);
    const overflow = size > FLOAT32_MAX;
    const underflow = size > 0 && size < FLOAT32_MIN;
    writeFloat32(destReg, overflow ? Math.sign(result) * FLOAT32_MAX : underflow ? 0 : result);
    setArithmeticFlags(result === 0, underflow, overflow);
  };

  /**
   * Kontak değeri. Kenar kontakları (LDP/LDF…) gerçek PLC'deki gibi komutun KENDİ belleğiyle
   * çalışır: komutun bir önceki çalışmasında gördüğü değerle karşılaştırılır. Böylece bit,
   * programda kontaktan sonra değişse bile darbe kaçmaz.
   */
  const evalContact = (contactType: ContactKind, address: string, memKey: string): boolean => {
    const cur = readBit(address);
    let prev = false;
    if (contactType === 'RISING' || contactType === 'FALLING') {
      prev = Boolean(prevEdgeStates[memKey]);
      nextEdgeStates[memKey] = cur;
    }
    switch (contactType) {
      case 'NO':
        return cur;
      case 'NC':
        return !cur;
      case 'RISING':
        return cur && !prev;
      case 'FALLING':
        return !cur && prev;
    }
  };

  const resetSingleDevice = (addr: string) => {
    const norm = addr.trim().toUpperCase();
    const prefix = norm[0];
    if (prefix === 'Y') {
      outputs[norm] = false;
    } else if (prefix === 'M' && !SPECIAL_RELAYS[norm]?.readOnly) {
      relays[norm] = false;
    } else if (prefix === 'S') {
      relays[norm] = false;
    } else if (prefix === 'T') {
      timers[norm] = { ...defaultTimer(), presetValue: timers[norm]?.presetValue ?? 0 };
    } else if (prefix === 'C') {
      resetActiveCounters.add(norm);
      counters[norm] = { ...(counters[norm] ?? defaultCounter()), currentValue: 0, done: false };
    } else if (prefix === 'D') {
      registers[norm] = 0;
    }
  };

  /** DCNT (C200–C254): 32 bit yukarı/aşağı sayar, hedefte durmaz. Yön M1200–M1254 (ON = aşağı). */
  const runWideCounter = (
    addr: string,
    presetValue: number,
    prev: CounterRuntime,
    powered: boolean
  ): CounterRuntime => {
    const counting = { presetValue, previousInput: powered };
    if (resetActiveCounters.has(addr)) return { ...counting, currentValue: 0, done: false };
    const relay = `M${1000 + Number.parseInt(addr.slice(1), 10)}`;
    const relayOn = Boolean(relays[relay]);
    const highSpeed = getHighSpeedCounter(addr);
    let delta = 0;
    if (highSpeed) {
      const inputNow = (x: string) => Boolean(inputs[x]);
      const inputWas = (x: string) => prevEdgeStates[`hsc:${x}`] ?? inputNow(x);
      for (const x of highSpeedCounterInputs(addr)) nextEdgeStates[`hsc:${x}`] = inputNow(x);
      if (powered) {
        // C243 / C244: M1243 / M1244 ON iken sıfırlama girişi devre dışıdır.
        const resetEnabled = highSpeed.type !== 'upOnly' || !relayOn;
        if ('reset' in highSpeed && highSpeed.reset && resetEnabled && inputNow(highSpeed.reset)) {
          return { ...counting, currentValue: 0, done: false };
        }
        delta = highSpeedCountDelta(highSpeed, inputWas, inputNow, relayOn, registers.D1022 ?? 4);
      }
    } else if (powered && !prev.previousInput) {
      delta = relayOn ? -1 : 1;
    }
    if (delta === 0) return { ...counting, currentValue: prev.currentValue, done: prev.done };
    const raw = prev.currentValue + delta;
    // C243 / C244 yalnızca yukarı sayar ve üst sınırdan 0'a döner; diğerleri ±2^31 sınırında döner.
    const currentValue = highSpeed?.type === 'upOnly' && raw > 2147483647 ? 0 : raw | 0;
    return { ...counting, currentValue, done: currentValue >= presetValue };
  };

  const executeMath = (el: Extract<CellElement, { kind: 'MATH' }>): void => {
    switch (el.operator) {
      case 'ADD':
      case 'SUB': {
        const a = readWord(el.source1);
        const b = readWord(el.source2);
        const raw = el.operator === 'ADD' ? a + b : a - b;
        const result = wrapSigned16(raw);
        writeWord(el.destination, result);
        setArithmeticFlags(result === 0, raw < -32768, raw > 32767);
        return;
      }
      case 'DADD':
      case 'DSUB': {
        const a = readWide(el.source1);
        const b = readWide(el.source2);
        const raw = el.operator === 'DADD' ? a + b : a - b;
        const result = raw | 0;
        writeWide(el.destination, result);
        setArithmeticFlags(result === 0, raw < -2147483648, raw > 2147483647);
        return;
      }
      case 'MUL': {
        const product = readWord(el.source1) * readWord(el.source2);
        writeWords(el.destination, [wrapSigned16(product), product >> 16]);
        return;
      }
      case 'DMUL': {
        let product = BigInt(readWide(el.source1)) * BigInt(readWide(el.source2));
        const words: number[] = [];
        for (let k = 0; k < 4; k += 1) {
          words.push(Number(BigInt.asIntN(16, product)));
          product >>= 16n;
        }
        writeWords(el.destination, words);
        return;
      }
      case 'DIV':
      case 'DDIV': {
        const wide = el.operator === 'DDIV';
        const a = wide ? readWide(el.source1) : readWord(el.source1);
        const b = wide ? readWide(el.source2) : readWord(el.source2);
        if (b === 0) {
          raiseOperationError(ERROR_DIVIDE_BY_ZERO);
          return;
        }
        const quotient = Math.trunc(a / b) | 0;
        const remainder = (a % b) | 0;
        writeWords(
          el.destination,
          wide
            ? [wrapSigned16(quotient), quotient >> 16, wrapSigned16(remainder), remainder >> 16]
            : [wrapSigned16(quotient), remainder]
        );
      }
    }
  };

  const writeWords = (rawAddress: string, words: number[]): void => {
    const base = rawAddress.trim().toUpperCase();
    words.forEach((word, k) => {
      const addr = offsetDeviceAddress(base, k);
      if (addr) writeWord(addr, word);
    });
  };

  // Adım (STL) bağlamı: STL Sn başlığından RET'e kadar olan ağlar yalnızca Sn etkinken çalışır.
  let stepCtx: {
    address: string;
    active: boolean;
    wasActive: boolean;
    transferred: boolean;
  } | null = null;
  const finishStepBlock = () => {
    // Adım içinde başka bir adıma geçiş (SET Sx) olduysa mevcut adım kapanır.
    if (stepCtx?.transferred) {
      relays[stepCtx.address] = false;
    }
    stepCtx = null;
  };

  // Evaluate each rung top-to-bottom until END
  for (let rungIndex = 0; rungIndex < program.rungs.length; rungIndex += 1) {
    const rung = program.rungs[rungIndex];
    if (rung.isEnd) {
      finishStepBlock();
      break;
    }

    const stepHeader = getStepHeader(rung);
    if (stepHeader) {
      finishStepBlock();
      if (stepHeader.kind === 'STL') {
        const stepAddr = stepHeader.address;
        const active = readBit(stepAddr);
        const memKey = `step:${stepAddr}`;
        const wasActive = Boolean(prevEdgeStates[memKey]);
        nextEdgeStates[memKey] = active || Boolean(nextEdgeStates[memKey]);
        stepCtx = { address: stepAddr, active, wasActive, transferred: false };
        if (active) {
          energizedCells[cellKey(rungIndex, 0, 0)] = true;
          energizedWires[leftWireKey(rungIndex, 0, 0)] = true;
          conductingCells[cellKey(rungIndex, 0, 0)] = true;
        }
      }
      continue;
    }

    // Adım gövdesi: etkin değilse çalışmaz; adımın kapandığı ilk taramada bir kez
    // güçsüz çalıştırılır (OUT çıkışları ve zamanlayıcılar sıfırlansın diye).
    let railPower = true;
    if (stepCtx) {
      if (!stepCtx.active) {
        if (!stepCtx.wasActive) continue;
        railPower = false;
      }
    }

    const plan = getRungPlan(rung, rungIndex);
    const { cells, edges, drops } = plan;
    const evalCell = ({ el, contactKey }: LogicCellPlan): boolean => {
      switch (el.kind) {
        case 'HLINE':
          return true;
        case 'CONTACT':
          return evalContact(el.contactType, el.address, contactKey);
        case 'COMPARE':
          return compareValues(el.operator, readWord(el.operandA), readWord(el.operandB));
        default:
          return false;
      }
    };

    const conducts: boolean[] = cells.map(evalCell);
    const nodeCount = plan.rowCount * NODES_PER_ROW;
    const power = new Uint8Array(nodeCount);

    /** Gücü yatay hücreler ve dikey bağlantılar üzerinden kararlı hâle gelene kadar yayar. */
    const propagate = (firstCell: number, firstNode: number, isPinned: Uint8Array | null) => {
      let changed = true;
      while (changed) {
        changed = false;
        for (let i = firstCell; i < cells.length; i += 1) {
          const node = cells[i].node;
          if (power[node + 1] === 0 && conducts[i] && power[node] === 1 && !isPinned?.[node + 1]) {
            power[node + 1] = 1;
            changed = true;
          }
        }
        for (const [upper, lower] of drops) {
          if (upper >= firstNode && power[upper] !== power[lower] && !isPinned?.[upper]) {
            power[upper] = 1;
            power[lower] = 1;
            changed = true;
          }
        }
      }
    };
    const powerFromRail = () => {
      power.fill(0);
      if (railPower) for (let node = 0; node < nodeCount; node += NODES_PER_ROW) power[node] = 1;
      // NP / PN hücresinin sağ tarafı, sol taraftaki gücün kenarına göre "zorlanır".
      for (const { node, cell } of edges) if (conducts[cell]) power[node + 1] = 1;
      propagate(0, 0, null);
    };

    powerFromRail();
    // Kenar hücrelerinin çıkışı sol gücüne bağlı olduğundan, kararlı hâle gelene kadar tekrarla.
    for (let pass = 0; pass <= edges.length; pass += 1) {
      let edgeChanged = false;
      for (const { node, cell, edge, memKey } of edges) {
        const left = power[node] === 1;
        const prevLeft = Boolean(prevEdgeStates[memKey]);
        const out = edge === 'NP' ? left && !prevLeft : !left && prevLeft;
        if (conducts[cell] !== out) {
          conducts[cell] = out;
          edgeChanged = true;
        }
      }
      if (!edgeChanged) break;
      powerFromRail();
    }
    for (const { node, memKey } of edges) nextEdgeStates[memKey] = power[node] === 1;

    /** Çıkış çalıştıktan sonra alt satırların gücü güncel değerlerle yeniden hesaplanır. */
    const refreshBelow = (executedRow: number) => {
      const refresh = plan.refresh.get(executedRow);
      if (!refresh) return;
      const firstNode = (executedRow + 1) * NODES_PER_ROW;
      for (const index of refresh.reread) {
        if (cells[index].el.kind !== 'EDGE') conducts[index] = evalCell(cells[index]);
      }
      const pinnedPower = refresh.pinnedGroups.map((nodes) =>
        nodes.some((node) => node < firstNode && power[node] === 1)
      );
      for (let node = firstNode; node < nodeCount; node += 1) {
        power[node] = railPower && node % NODES_PER_ROW === 0 ? 1 : 0;
      }
      refresh.pinnedGroups.forEach((nodes, index) => {
        for (const node of nodes) if (node >= firstNode) power[node] = pinnedPower[index] ? 1 : 0;
      });
      for (const { node, cell } of edges) {
        if (node >= firstNode && conducts[cell] && !refresh.isPinned[node + 1]) power[node + 1] = 1;
      }
      propagate((executedRow + 1) * LADDER_COIL_COLUMN, firstNode, refresh.isPinned);
    };

    for (const { row, el, key: cKey, leftKey } of plan.outputs) {
      const rungPower = power[row * NODES_PER_ROW + LADDER_COIL_COLUMN] === 1;
      const prevRungPower = Boolean(prevEdgeStates[cKey]);
      const isRisingRungPower = rungPower && !prevRungPower;
      nextEdgeStates[cKey] = rungPower;

      if (rungPower) {
        energizedWires[leftKey] = true;
        energizedCells[cKey] = true;
      }

      if (el.kind === 'COIL') {
        const addr = el.address.trim().toUpperCase();
        const isStepTransfer =
          stepCtx !== null &&
          stepCtx.active &&
          addr.startsWith('S') &&
          addr !== stepCtx.address &&
          (el.coilType === 'SET' || el.coilType === 'OUT');
        const isInactiveStepJump =
          stepCtx !== null && !stepCtx.active && addr.startsWith('S') && el.coilType === 'OUT';
        if (isInactiveStepJump) {
          // Kapanan adımın sıfırlama taramasında hedef adımlara dokunulmaz.
        } else if (isStepTransfer) {
          // Adım geçişi: hedef adım açılır, bulunduğumuz adım blok sonunda kapanır.
          if (rungPower && stepCtx) {
            writeBit(addr, true);
            stepCtx.transferred = true;
          }
        } else if (el.coilType === 'OUT') {
          writeBit(addr, rungPower);
        } else if (el.coilType === 'SET') {
          if (rungPower) writeBit(addr, true);
        } else if (el.coilType === 'RST') {
          if (rungPower) resetSingleDevice(addr);
        }
      } else if (el.kind === 'TMR') {
        const addr = el.address.trim().toUpperCase();
        // Hedef K sabiti veya D registerıdır (ör. TMR T0 D500)
        const presetValue = Math.max(0, readWord(el.preset));
        const prevT = timers[addr] ?? defaultTimer();
        const accumulative = isAccumulativeTimer(addr);

        if (!rungPower) {
          // Toplamalı zamanlayıcı (T240–T255) değerini ve kontağını RST gelene kadar korur.
          timers[addr] = {
            ...(accumulative ? prevT : defaultTimer()),
            presetValue,
            coilEnergized: false,
          };
        } else {
          const timeBaseMs = getTimerTimeBaseMs(addr);
          const startMs = accumulative || prevT.coilEnergized ? prevT.accumulatedMs : 0;
          const accumulatedMs = Math.min(presetValue * timeBaseMs, startMs + effectiveDeltaMs);
          const currentValue = Math.min(presetValue, Math.floor(accumulatedMs / timeBaseMs));
          timers[addr] = {
            currentValue,
            presetValue,
            accumulatedMs,
            coilEnergized: true,
            done: currentValue >= presetValue,
          };
        }
      } else if (el.kind === 'CNT') {
        const addr = el.address.trim().toUpperCase();
        const prevC = counters[addr] ?? defaultCounter();
        if (isWideCounter(addr)) {
          counters[addr] = runWideCounter(addr, readWide(el.preset), prevC, rungPower);
        } else {
          // Hedef K sabiti veya D registerıdır (ör. CNT C0 D10)
          const presetValue = Math.max(0, readWord(el.preset));
          if (resetActiveCounters.has(addr)) {
            counters[addr] = { currentValue: 0, presetValue, previousInput: rungPower, done: false };
          } else {
            const risingEdge = rungPower && !prevC.previousInput;
            // Hedefte durur. Değer hedeften büyükse (MOV ile yazılmışsa) sonraki darbede hedefe eşitlenir.
            const currentValue = risingEdge
              ? Math.min(presetValue, prevC.currentValue + 1)
              : prevC.currentValue;
            counters[addr] = {
              currentValue,
              presetValue,
              previousInput: rungPower,
              done:
                presetValue === 0 ||
                (currentValue > presetValue ? prevC.done : currentValue >= presetValue),
            };
          }
        }
      } else if (el.kind === 'MOV') {
        if (rungPower) writeWord(el.destination, readWord(el.source));
      } else if (el.kind === 'ALT') {
        // Delta API 66: ALT giriş açıkken HER taramada tersler; ALTP yalnızca yükselen kenarda bir kez.
        if (el.pulsed ? isRisingRungPower : rungPower) {
          const target = el.target.trim().toUpperCase();
          writeBit(target, !readBit(target));
        }
      } else if (el.kind === 'ZRST') {
        if (rungPower) {
          const s1 = el.start.trim().toUpperCase();
          const s2 = el.end.trim().toUpperCase();
          const prefix = s1[0];
          if (prefix === s2[0]) {
            const radix = prefix === 'Y' ? 8 : 10;
            const startNum = Number.parseInt(s1.slice(1), radix);
            const endNum = Number.parseInt(s2.slice(1), radix);
            if (!Number.isNaN(startNum) && !Number.isNaN(endNum) && startNum <= endNum) {
              for (let idx = startNum; idx <= endNum; idx += 1) {
                resetSingleDevice(`${prefix}${idx.toString(radix)}`);
              }
            }
          }
        }
      } else if (el.kind === 'CMP') {
        if (rungPower) {
          const v1 = readWord(el.source1);
          const v2 = readWord(el.source2);
          const d0 = el.destination.trim().toUpperCase();
          const d1 = offsetDeviceAddress(d0, 1);
          const d2 = offsetDeviceAddress(d0, 2);
          writeBit(d0, v1 > v2);
          if (d1) writeBit(d1, v1 === v2);
          if (d2) writeBit(d2, v1 < v2);
        }
      } else if (el.kind === 'MATH') {
        if (rungPower) executeMath(el);
      } else if (el.kind === 'SQR') {
        if (rungPower) {
          const value = el.wide ? readWide(el.source) : readWord(el.source);
          if (value < 0) {
            raiseOperationError(ERROR_NEGATIVE_ROOT);
          } else {
            const exact = Math.sqrt(value);
            const root = Math.trunc(exact);
            if (el.wide) writeWide(el.destination, root);
            else writeWord(el.destination, root);
            relays.M1020 = root === 0;
            relays.M1021 = root !== exact;
          }
        }
      } else if (el.kind === 'FLOAT_MOV') {
        if (rungPower) {
          const val = readFloat32(el.source);
          writeFloat32(el.destination, val);
        }
      } else if (el.kind === 'FLOAT_MATH') {
        if (rungPower) {
          const v1 = readFloat32(el.source1);
          const v2 = readFloat32(el.source2);
          if (el.operator === 'DDIVR' && v2 === 0) {
            raiseOperationError(ERROR_DIVIDE_BY_ZERO);
          } else {
            storeFloatResult(el.destination, floatResult(el.operator, v1, v2));
          }
        }
      } else if (el.kind === 'FLOAT_UNARY') {
        if (rungPower) {
          if (el.operator === 'FLT') {
            storeFloatResult(el.destination, readWord(el.source));
          } else {
            const value = readFloat32(el.source);
            if (value < 0) {
              raiseOperationError(ERROR_NEGATIVE_ROOT);
            } else {
              const root = Math.sqrt(value);
              writeFloat32(el.destination, root);
              relays.M1020 = root === 0;
            }
          }
        }
      } else if (el.kind === 'INCDEC') {
        // INC / DEC bayrakları (M1020–M1022) etkilemez; sınırda başa döner.
        if (el.operator.endsWith('P') ? isRisingRungPower : rungPower) {
          const wide = el.operator.startsWith('D') && !el.operator.startsWith('DEC');
          const step = el.operator.includes('INC') ? 1 : -1;
          if (wide) writeWide(el.target, (readWide(el.target) + step) | 0);
          else writeWord(el.target, wrapSigned16(readWord(el.target) + step));
        }
      } else if (el.kind === 'TRD') {
        if (rungPower) {
          // Delta DVP API 166 TRD D: D+0=Year, D+1=DayOfWeek, D+2=Month, D+3=Day, D+4=Hour, D+5=Min, D+6=Sec
          const base = el.destination.trim().toUpperCase();
          const rtcValues = [
            registers['D1319'] ?? 0,
            registers['D1318'] ?? 1,
            registers['D1317'] ?? 1,
            registers['D1316'] ?? 1,
            registers['D1315'] ?? 0,
            registers['D1314'] ?? 0,
            registers['D1313'] ?? 0,
          ];
          for (let k = 0; k < rtcValues.length; k += 1) {
            const targetReg = offsetDeviceAddress(base, k);
            if (targetReg) {
              registers[targetReg] = rtcValues[k];
            }
          }
        }
      } else if (el.kind === 'TWR') {
        const shouldExecute = el.pulsed ? isRisingRungPower : rungPower;
        if (shouldExecute) {
          // API 167 TWR S: yıl (0–99 veya 2000–2099), hafta günü (1–7), ay, gün, saat, dakika, saniye
          let outOfRange = false;
          const field = (k: number, min: number, max: number): number => {
            const addr = offsetDeviceAddress(el.source.trim().toUpperCase(), k);
            const value = addr ? (registers[addr] ?? 0) : 0;
            if (value >= min && value <= max) return value;
            outOfRange = true;
            return min;
          };
          const rawYear = field(0, 0, 2099);
          const yearValid = rawYear <= 99 || rawYear >= 2000;
          if (!yearValid) outOfRange = true;
          const weekday = field(1, 1, 7);
          const date = new Date(
            2000 + (yearValid ? rawYear % 100 : 0),
            field(2, 1, 12) - 1,
            field(3, 1, 31),
            field(4, 0, 23),
            field(5, 0, 59),
            field(6, 0, 59)
          );
          effectiveRtcEpochMs = date.getTime();
          rtcWeekdayShift = (weekday - 1 - ((date.getDay() + 6) % 7) + 7) % 7;
          relays.M1082 = true;
          syncRtcRegisters();
          if (outOfRange) raiseOperationError(ERROR_OUT_OF_RANGE);
        }
      } else if (el.kind === 'TZCP') {
        if (rungPower) {
          const readTimeSecs = (baseReg: string): number => {
            const base = baseReg.trim().toUpperCase();
            const [h, m, sec] = [0, 1, 2].map((k) => registers[offsetDeviceAddress(base, k) ?? ''] ?? 0);
            const valid = h >= 0 && h <= 23 && m >= 0 && m <= 59 && sec >= 0 && sec <= 59;
            return valid ? h * 3600 + m * 60 + sec : Number.NaN;
          };
          const lower = readTimeSecs(el.start1);
          const upper = readTimeSecs(el.start2);
          const time = readTimeSecs(el.current);
          if (Number.isNaN(lower + upper + time)) {
            raiseOperationError(ERROR_OUT_OF_RANGE);
          } else {
            const before = time < lower && time < upper;
            const after = time > lower && time > upper;
            const base = el.destination.trim().toUpperCase();
            [before, !before && !after, after].forEach((value, k) => {
              const addr = offsetDeviceAddress(base, k);
              if (addr) writeBit(addr, value);
            });
          }
        }
      }

      refreshBelow(row);
    }

    // Güç akışı görünümü: her satır, kendi çıkışı çalıştığı andaki değerleri gösterir.
    for (let i = 0; i < cells.length; i += 1) {
      const { node, el, key, leftKey, branchKey, branchDown } = cells[i];
      const leftActive = power[node] === 1;
      const rightActive = power[node + 1] === 1;
      if (leftActive && el.kind !== 'EMPTY') energizedWires[leftKey] = true;
      if (branchDown && rightActive) energizedWires[branchKey] = true;
      if (el.kind === 'EDGE') {
        if (rightActive) energizedCells[key] = true;
      } else if (conducts[i]) {
        if (el.kind !== 'HLINE') conductingCells[key] = true;
        if (leftActive) energizedCells[key] = true;
      }
    }
  }

  return {
    running: prevState.running,
    scanCount: prevState.scanCount + 1,
    scanTimeMs: safeDeltaMs > 0 ? Math.round(safeDeltaMs) : prevState.scanTimeMs,
    elapsedSimMs: nextElapsedSimMs,
    rtcEpochMs: effectiveRtcEpochMs,
    rtcWeekdayShift,
    inputs,
    outputs,
    relays,
    instructionEdgeStates: nextEdgeStates,
    timers,
    counters,
    registers,
    energizedCells,
    energizedWires,
    conductingCells,
  };
}

/** M1011 (10 ms) kontağının her yarım darbesinin görülebilmesi için gereken tarama adımı */
const FAST_CLOCK_STEP_MS = 5;
const DEFAULT_STEP_MS = 20;

const scanStepCache = new WeakMap<LadderProgram, number>();

function scanStepMs(program: LadderProgram): number {
  let step = scanStepCache.get(program);
  if (step === undefined) {
    const usesFastClock = program.rungs.some((rung) =>
      rung.rows.some((row) => row.some(({ element }) => element.kind === 'CONTACT' && element.address === 'M1011'))
    );
    step = usesFastClock ? FAST_CLOCK_STEP_MS : DEFAULT_STEP_MS;
    scanStepCache.set(program, step);
  }
  return step;
}

/**
 * Geçen süreyi gerçek PLC'nin tarama süresine yakın parçalara bölerek yürütür. Böylece 2x / 10x
 * hızda kısa zamanlayıcılar ve M1011 gibi hızlı darbeler atlanmaz.
 * @param budgetMs Bu çağrıya ayrılan en uzun işlem süresi; aşılırsa kalan süre tek taramada işlenir.
 */
export function runScans(
  program: LadderProgram,
  state: SimState,
  deltaMs: number,
  speedMultiplier = 1,
  budgetMs = Number.POSITIVE_INFINITY
): SimState {
  const count = Math.max(1, Math.ceil((deltaMs * speedMultiplier) / scanStepMs(program) - 1e-6));
  if (count === 1) return executeScanCycle(program, state, deltaMs, speedMultiplier);
  const step = deltaMs / count;
  const deadline = Number.isFinite(budgetMs) ? performance.now() + budgetMs : Number.POSITIVE_INFINITY;
  let next = state;
  for (let i = 0; i < count; i += 1) {
    if (Number.isFinite(deadline) && performance.now() > deadline) {
      return executeScanCycle(program, next, step * (count - i), speedMultiplier);
    }
    next = executeScanCycle(program, next, step, speedMultiplier);
  }
  return next;
}

/** STOP konumunda WPLSoft'un yeşil gösterdiği kontaklar: güç akışı yoktur, yalnızca kontak durumu izlenir. */
export function stoppedContactStates(program: LadderProgram, state: SimState): Record<string, boolean> {
  const readBit = (address: string): boolean => {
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
  };
  const readWord = (operand: string): number => {
    switch (operand[0]) {
      case 'K':
        return Number.parseInt(operand.slice(1), 10);
      case 'T':
        return state.timers[operand]?.currentValue ?? 0;
      case 'C':
        return state.counters[operand]?.currentValue ?? 0;
      default:
        return state.registers[operand] ?? 0;
    }
  };
  const conducting: Record<string, boolean> = {};
  program.rungs.forEach((rung, rungIndex) =>
    rung.rows.forEach((row, rowIndex) =>
      row.forEach(({ element: el }, colIndex) => {
        const on =
          el.kind === 'CONTACT'
            ? (el.contactType === 'NO' && readBit(el.address)) || (el.contactType === 'NC' && !readBit(el.address))
            : el.kind === 'COMPARE' && compareValues(el.operator, readWord(el.operandA), readWord(el.operandB));
        if (on) conducting[cellKey(rungIndex, rowIndex, colIndex)] = true;
      })
    )
  );
  return conducting;
}

/**
 * PLC'yi STOP konumuna alır: çıkışlar kapanır, kalıcı olmayan M/S/T/C/D değerleri silinir
 * (M1033 = OFF, fabrika ayarı), özel röleler STOP değerini alır. Sonraki RUN'da M1002 yeniden darbe verir.
 */
export function enterStopState(state: SimState, program: LadderProgram): SimState {
  const latchedOnly = <T>(devices: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(devices).filter(([address]) => isLatchedDevice(address)));
  const stopped: SimState = {
    ...state,
    running: false,
    scanCount: 0,
    outputs: Object.fromEntries(Object.keys(state.outputs).map((address) => [address, false])),
    relays: { ...latchedOnly(state.relays), M1000: false, M1001: true, M1002: false, M1003: true },
    timers: latchedOnly(state.timers),
    counters: latchedOnly(state.counters),
    registers: latchedOnly(state.registers),
    instructionEdgeStates: {},
    energizedCells: {},
    energizedWires: {},
  };
  return { ...stopped, conductingCells: stoppedContactStates(program, stopped) };
}

/**
 * Extracts all unique device addresses referenced in a LadderProgram so Device Monitor can prioritize them.
 */
export function collectReferencedDevices(program: LadderProgram): {
  relays: string[];
  steps: string[];
  timers: string[];
  counters: string[];
  registers: string[];
  inputs: string[];
  outputs: string[];
} {
  const relays = new Set<string>();
  const steps = new Set<string>();
  const timers = new Set<string>();
  const counters = new Set<string>();
  const registers = new Set<string>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();

  const registerAddr = (raw: string) => {
    const norm = raw.trim().toUpperCase();
    if (norm.startsWith('M') && !SPECIAL_RELAY_ADDRESSES.has(norm)) {
      relays.add(norm);
    } else if (/^S\d+$/.test(norm)) {
      steps.add(norm);
    } else if (norm.startsWith('T')) {
      timers.add(norm);
    } else if (norm.startsWith('C')) {
      counters.add(norm);
      if (isWideCounter(norm)) {
        // Yön rölesi (M1200–M1254) ve yüksek hızlı sayıcı girişleri programda yazmasa da izlenir.
        relays.add(`M${1000 + Number.parseInt(norm.slice(1), 10)}`);
        highSpeedCounterInputs(norm).forEach((x) => inputs.add(x));
      }
    } else if (norm.startsWith('D')) {
      registers.add(norm);
    } else if (norm.startsWith('X')) {
      inputs.add(norm);
    } else if (norm.startsWith('Y')) {
      outputs.add(norm);
    }
  };

  for (const rung of program.rungs) {
    if (rung.isEnd) continue;
    for (const row of rung.rows) {
      for (const cell of row) {
        const el = cell.element;
        if (el.kind === 'CONTACT' || el.kind === 'STL') {
          registerAddr(el.address);
        } else if (el.kind === 'COMPARE') {
          registerAddr(el.operandA);
          registerAddr(el.operandB);
        } else if (isOutputElement(el)) {
          for (const { address } of outputDevices(el)) registerAddr(address);
        }
      }
    }
  }

  const sortNum = (a: string, b: string) =>
    Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10);

  return {
    relays: Array.from(relays).sort(sortNum),
    steps: Array.from(steps).sort(sortNum),
    timers: Array.from(timers).sort(sortNum),
    counters: Array.from(counters).sort(sortNum),
    registers: Array.from(registers).sort(sortNum),
    inputs: Array.from(inputs),
    outputs: Array.from(outputs),
  };
}
