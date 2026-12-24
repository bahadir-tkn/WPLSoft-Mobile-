/**
 * Ders kitabı Bölüm 1–10 kapsam testleri: komutlar, özel röle/registerlar, zamanlayıcı/sayıcı
 * türleri, RTC, analog giriş ve RUN/STOP davranışı. Beklenen değerler kitaptaki tablolardan ve
 * Delta DVP-ES2/EX2/SS2/SA2/SX2 programlama kılavuzundan alınmıştır.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { LadderProgram, SimState } from '../types/plc';
import { compileLadderToIl } from './ilCompiler';
import { parseIlToLadder } from './ilParser';
import { parseQuickCommand } from './quickCommand';
import { parseProgramJson, serializeProgramJson } from './storage';
import { validateAddress } from './addressing';
import { SPECIAL_RELAYS, getAnalogInputMode, isLatchedDevice } from './plcModels';
import { buildDvpFile } from './dvpExport';
import {
  collectReferencedDevices,
  createInitialSimState,
  decodeFloat32Registers,
  encodeFloat32Registers,
  enterStopState,
  executeScanCycle,
  getTimerTimeBaseMs,
  readDoubleWord,
  runScans,
  setRtcEpoch,
  writeDoubleWord,
} from './scanner';
import { formatMonitorValue, parseMonitorValue } from './monitorValue';
import { BOOK_FIGURES } from './fixtures/bookExamples';
import { analyzeProgramWiring } from './wiringAnalyzer';
import { collectRegisterFormats, formatFloatValue, readDeviceValue } from './deviceValues';

function load(lines: string[]): LadderProgram {
  const il = [...lines, 'END'].join('\n');
  const parsed = parseIlToLadder(il, 'DVP-SX2', 'Kapsam');
  assert.equal(parsed.success, true, `${il}\n${JSON.stringify(parsed.errors)}`);
  const compiled = compileLadderToIl(parsed.program!);
  assert.equal(compiled.hasErrors, false, JSON.stringify(compiled.diagnostics));
  assert.equal(compiled.rawIlText, il, 'IL gidiş-dönüş');
  return parsed.program!;
}

function scan(program: LadderProgram, state: SimState, patch: Partial<Record<string, boolean>> = {}, ms = 20): SimState {
  const inputs = { ...state.inputs };
  for (const [k, v] of Object.entries(patch)) inputs[k] = Boolean(v);
  return executeScanCycle(program, { ...state, inputs }, ms);
}

/** Girişe bir darbe verir (ON taraması + OFF taraması). */
function pulse(program: LadderProgram, state: SimState, input: string): SimState {
  return scan(program, scan(program, state, { [input]: true }), { [input]: false });
}

function withRegisters(state: SimState, regs: Record<string, number>): SimState {
  return { ...state, registers: { ...state.registers, ...regs } };
}

// ---------------------------------------------------------------------------
// Bölüm 3: Zamanlayıcılar
// ---------------------------------------------------------------------------

test('Bölüm 3: zamanlayıcı taban süreleri (T127 = 1 ms)', () => {
  const expected: Record<string, number> = {
    T0: 100, T126: 100, T127: 1, T128: 100, T199: 100, T200: 10, T239: 10,
    T240: 10, T245: 10, T246: 1, T249: 1, T250: 100, T255: 100,
  };
  for (const [addr, ms] of Object.entries(expected)) assert.equal(getTimerTimeBaseMs(addr), ms, addr);
});

test('Bölüm 3: toplamalı zamanlayıcılar (T240–T255) enerji kesilince değerini korur, RST ile sıfırlanır', () => {
  for (const [addr, preset] of [['T240', 'K100'], ['T246', 'K1000'], ['T250', 'K10']] as const) {
    const p = load(['LD X0', `TMR ${addr} ${preset}`, `LD ${addr}`, 'OUT Y0', 'LD X1', `RST ${addr}`]);
    let s = scan(p, createInitialSimState(), { X0: true }, 600);
    const half = s.timers[addr].currentValue;
    assert.ok(half > 0);
    s = scan(p, s, { X0: false }, 5000);
    assert.equal(s.timers[addr].currentValue, half, `${addr} X0 kesilince değer korunmalı`);
    assert.equal(s.outputs.Y0, false);
    s = scan(p, s, { X0: true }, 400);
    assert.equal(s.timers[addr].done, true, `${addr} toplam 1 sn sonunda dolmalı`);
    assert.equal(s.outputs.Y0, true);
    s = scan(p, s, { X0: false }, 20);
    assert.equal(s.timers[addr].done, true, `${addr} kontağı RST gelene kadar kapalı kalmalı`);
    s = scan(p, s, { X1: true }, 20);
    assert.equal(s.timers[addr].currentValue, 0);
    assert.equal(s.timers[addr].done, false);
  }
});

test('Bölüm 3: genel zamanlayıcı (T0) enerji kesilince sıfırlanmaya devam eder', () => {
  const p = load(['LD X0', 'TMR T0 K10']);
  let s = scan(p, createInitialSimState(), { X0: true }, 600);
  assert.equal(s.timers.T0.currentValue, 6);
  s = scan(p, s, { X0: false }, 20);
  assert.equal(s.timers.T0.currentValue, 0);
});

// ---------------------------------------------------------------------------
// Bölüm 4: Sayıcılar
// ---------------------------------------------------------------------------

test('Bölüm 4: CNT yalnızca C0–C199, DCNT yalnızca C200–C254 kabul eder', () => {
  const errorOf = (line: string) => parseIlToLadder(`LD X0\n${line}\nEND`, 'DVP-SX2').errors[0]?.message ?? '';
  assert.match(errorOf('CNT C200 K5'), /DCNT/);
  assert.match(errorOf('DCNT C0 K5'), /CNT/);
  assert.equal(errorOf('DCNT C200 K-5'), '');
  assert.equal(errorOf('DCNT C254 K2147483647'), '');
  assert.match(errorOf('DCNT C200 K2147483648'), /2147483647/);
  assert.notEqual(errorOf('CNT C0 K40000'), '');
});

test('Bölüm 4: DCNT C200 yukarı/aşağı sayar, M1200 yönü belirler, hedefte durmaz', () => {
  // Kılavuzdaki örnek: hedef K-5, M1200 ON iken aşağı sayar.
  const p = load([
    'LD X0', 'OUT M1200', 'LD X1', 'RST C200', 'LD X2', 'DCNT C200 K-5', 'LD C200', 'OUT Y0',
  ]);
  let s = scan(p, createInitialSimState());
  for (let i = 0; i < 5; i += 1) s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, 5);
  s = scan(p, s, { X0: true });
  for (let i = 0; i < 12; i += 1) s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, -7);
  assert.equal(s.outputs.Y0, false, '-7 < -5 iken kontak açık');
  s = scan(p, s, { X0: false });
  s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, -6);
  assert.equal(s.outputs.Y0, false);
  s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, -5);
  assert.equal(s.outputs.Y0, true, '-6 dan -5 e geçişte kontak kapanır');
  s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, -4, 'hedefe ulaşınca saymaya devam eder');
  s = pulse(p, s, 'X1');
  assert.equal(s.counters.C200.currentValue, 0);
});

test('Bölüm 4: DCNT 32 bit sınırında başa döner', () => {
  const p = load(['LD X2', 'DCNT C200 K10']);
  let s = scan(p, createInitialSimState());
  s = { ...s, counters: { ...s.counters, C200: { ...s.counters.C200, currentValue: 2147483647 } } };
  s = pulse(p, s, 'X2');
  assert.equal(s.counters.C200.currentValue, -2147483648);
});

test('Bölüm 4: yüksek hızlı sayıcılar X girişlerini DCNT enerjili iken sayar', () => {
  // C235: X0 yukarı/aşağı (yön M1235)
  const p = load(['LD X7', 'OUT M1235', 'LD X6', 'DCNT C235 K3', 'LD C235', 'OUT Y0']);
  let s = scan(p, createInitialSimState());
  s = pulse(p, s, 'X0');
  assert.equal(s.counters.C235?.currentValue ?? 0, 0, 'DCNT enerjisiz iken saymaz');
  s = scan(p, s, { X6: true });
  for (let i = 0; i < 4; i += 1) s = pulse(p, s, 'X0');
  assert.equal(s.counters.C235.currentValue, 4);
  assert.equal(s.outputs.Y0, true);
  s = scan(p, s, { X7: true });
  for (let i = 0; i < 2; i += 1) s = pulse(p, s, 'X0');
  assert.equal(s.counters.C235.currentValue, 2);
  assert.equal(s.outputs.Y0, false);

  // C247: X0 yukarı, X1 aşağı sayar
  const p2 = load(['LD M1000', 'DCNT C247 K5']);
  let u = scan(p2, createInitialSimState());
  for (let i = 0; i < 3; i += 1) u = pulse(p2, u, 'X0');
  u = pulse(p2, u, 'X1');
  assert.equal(u.counters.C247.currentValue, 2);

  // C246: X0 darbe, X1 yön (ON = aşağı), X4 sıfırlama
  const p3 = load(['LD M1000', 'DCNT C246 K5']);
  let d = scan(p3, createInitialSimState());
  for (let i = 0; i < 3; i += 1) d = pulse(p3, d, 'X0');
  d = scan(p3, d, { X1: true });
  d = pulse(p3, d, 'X0');
  assert.equal(d.counters.C246.currentValue, 2);
  d = scan(p3, d, { X4: true });
  assert.equal(d.counters.C246.currentValue, 0);
});

test('Bölüm 4: C251 A/B fazlı sayıcı D1022 ile 1x / 2x / 4x sayar', () => {
  const p = load(['LD M1000', 'DCNT C251 K100']);
  const cycle: [boolean, boolean][] = [[true, false], [true, true], [false, true], [false, false]];
  for (const [mode, perCycle] of [[1, 1], [2, 2], [4, 4]] as const) {
    let s = withRegisters(createInitialSimState(), { D1022: mode });
    s = scan(p, s);
    for (let i = 0; i < 3; i += 1) for (const [a, b] of cycle) s = scan(p, s, { X0: a, X1: b });
    assert.equal(s.counters.C251.currentValue, 3 * perCycle, `D1022=${mode} ileri`);
    for (let i = 0; i < 3; i += 1) {
      for (const [a, b] of [...cycle].reverse().slice(1).concat([[false, false]])) s = scan(p, s, { X0: a, X1: b });
    }
    assert.equal(s.counters.C251.currentValue, 0, `D1022=${mode} geri`);
  }
  assert.equal(createInitialSimState().registers.D1022, 4, 'fabrika ayarı 4 kat');
});

test('Bölüm 4: C200–C254 16 bit komutlarda kullanılamaz', () => {
  for (const line of ['LD= C200 K5\nOUT Y0', 'LD X0\nMOV C200 D0', 'LD X0\nADD C200 K1 D0', 'LD X0\nCMP C200 K1 M0']) {
    const res = parseIlToLadder(`${line}\nEND`, 'DVP-SX2');
    assert.equal(res.success, false, line);
    assert.match(res.errors[0].message, /32 bit/, line);
  }
});

test('Bölüm 4: sayıcıya hedeften büyük değer yazılırsa kontak bir sonraki darbede kapanır, değer hedefe eşitlenir', () => {
  const p = load(['LD X0', 'CNT C0 K5', 'LD X1', 'MOV K9 C0', 'LD C0', 'OUT Y0']);
  let s = scan(p, createInitialSimState());
  s = pulse(p, s, 'X1');
  assert.equal(s.counters.C0.currentValue, 9);
  assert.equal(s.outputs.Y0, false);
  s = pulse(p, s, 'X0');
  assert.equal(s.counters.C0.currentValue, 5);
  assert.equal(s.outputs.Y0, true);
});

// ---------------------------------------------------------------------------
// Bölüm 5: Özel röleler, RUN / STOP
// ---------------------------------------------------------------------------

const FIG_5_4 = ['LD M1000', 'OUT M1', 'LDI M1001', 'OUT M2', 'LD M1002', 'OUT M3', 'SET M4', 'LDI M1003', 'SET M5', 'LD M1003', 'OUT M6'];

test('Bölüm 5 (Şekil 5.3): STOP konumunda M1000=0, M1001=1, M1002=0, M1003=1', () => {
  for (const state of [createInitialSimState(), enterStopState(scan(load(FIG_5_4), createInitialSimState()), load(FIG_5_4))]) {
    assert.equal(state.running, false);
    assert.equal(state.relays.M1000, false);
    assert.equal(state.relays.M1001, true);
    assert.equal(state.relays.M1002, false);
    assert.equal(state.relays.M1003, true);
  }
  // STOP ekranında yalnızca M1003 açık kontağı iletimdedir (yeşil).
  const p = load(FIG_5_4);
  const stopped = enterStopState(scan(p, createInitialSimState()), p);
  assert.deepEqual(Object.keys(stopped.conductingCells ?? {}), ['4-0-0']);
  assert.deepEqual(stopped.energizedCells, {});
});

test('Bölüm 5 (Şekil 5.4): RUN konumunda M1–M6', () => {
  const p = load(FIG_5_4);
  const first = scan(p, createInitialSimState());
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((i) => Boolean(first.relays[`M${i}`])), [true, true, true, true, true, false]);
  const second = scan(p, first);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((i) => Boolean(second.relays[`M${i}`])), [true, true, false, true, true, true]);
});

test('Bölüm 5: RUN→STOP çıkışları kapatır, kalıcı olmayan belleği siler, kalıcı belleği korur', () => {
  const p = load([
    'LD X0', 'SET Y0', 'SET M0', 'SET M512', 'SET M2048', 'SET S20', 'SET S200',
    'MOV K7 D0', 'MOV K8 D408', 'MOV K9 D2000', 'MOV K12 D1115',
    'CNT C0 K1', 'CNT C112 K1', 'TMR T250 K100',
  ]);
  let s = scan(p, createInitialSimState(), { X0: true }, 500);
  s = { ...s, running: true };
  const stopped = enterStopState(s, p);
  assert.equal(stopped.scanCount, 0);
  assert.equal(stopped.outputs.Y0, false);
  assert.equal(Boolean(stopped.relays.M0), false);
  assert.equal(Boolean(stopped.relays.S200), false);
  assert.equal(stopped.registers.D0 ?? 0, 0);
  assert.equal(stopped.counters.C0?.currentValue ?? 0, 0);
  assert.equal(stopped.timers.T250?.currentValue ?? 0, 0);
  assert.equal(stopped.relays.M512, true);
  assert.equal(stopped.relays.M2048, true);
  assert.equal(stopped.relays.S20, true);
  assert.equal(stopped.registers.D408, 8);
  assert.equal(stopped.registers.D2000, 9);
  assert.equal(stopped.registers.D1115, 12);
  assert.equal(stopped.counters.C112.currentValue, 1);
  assert.equal(stopped.inputs.X0, true, 'fiziksel giriş değişmez');
  // Yeniden RUN: ilk tarama darbesi tekrar oluşur.
  assert.equal(scan(p, stopped).relays.M1002, true);
});

test('Bölüm 5: STOP→RUN hata bayraklarını temizler (M1067, D1067, M1004, M1008)', () => {
  const p = load(['LD X0', 'DIV K1 K0 D0']);
  let s = scan(p, createInitialSimState(), { X0: true });
  assert.equal(s.relays.M1067, true);
  assert.equal(s.registers.D1067, 0x0e19);
  const stopped = enterStopState(s, p);
  assert.equal(stopped.registers.D1067, 0x0e19, 'STOP iken hata kodu okunabilir');
  assert.equal(stopped.relays.M1068, true);
  s = scan(p, stopped, { X0: false });
  assert.equal(s.registers.D1067, 0);
  assert.equal(s.relays.M1067, false);
  assert.equal(s.relays.M1068, true, 'M1068 kilitli kalır');
});

test('Bölüm 5 (Çizelge 5.2): özel röleler tanımlı', () => {
  for (const addr of ['M1000', 'M1001', 'M1002', 'M1003', 'M1004', 'M1008', 'M1009', 'M1010', 'M1011', 'M1012', 'M1013', 'M1014', 'M1016', 'M1017', 'M1020', 'M1021', 'M1022', 'M1067', 'M1068', 'M1076', 'M1082']) {
    assert.ok(SPECIAL_RELAYS[addr], addr);
    assert.equal(validateAddress(addr, 'bit_contact', 'DVP-SX2').valid, true, addr);
  }
  assert.equal(SPECIAL_RELAYS.M1010.readOnly, false);
  assert.equal(SPECIAL_RELAYS.M1004.readOnly, true);
});

test('Bölüm 5 (Şekil 5.9): M1011–M1014 darbeleri doğru sıklıkta sayılır (ara tarama)', () => {
  const p = load([
    'LD X0', 'MPS', 'AND M1011', 'INCP D200', 'MRD', 'AND M1012', 'INCP D201', 'MRD', 'AND M1013', 'INCP D202', 'MPP', 'AND M1014', 'INCP D203',
  ]);
  for (const speed of [1, 2, 10]) {
    let s: SimState = { ...createInitialSimState({ X0: true }), running: true };
    const totalMs = 120_000;
    for (let t = 0; t < totalMs; t += 20 * speed) s = runScans(p, s, 20, speed);
    const near = (reg: string, want: number, tol: number) =>
      assert.ok(Math.abs((s.registers[reg] ?? 0) - want) <= tol, `${speed}x ${reg}=${s.registers[reg]} beklenen ${want}`);
    near('D200', 12000, 1);
    near('D201', 1200, 1);
    near('D202', 120, 1);
    near('D203', 2, 0);
  }
});

test('Ara taramalar zamanı değiştirmez ve kısa olayları 10x hızda kaçırmaz', () => {
  const p = load(['LDI T0', 'TMR T0 K1', 'LD T0', 'CNT C0 K1000']);
  let s: SimState = { ...createInitialSimState(), running: true };
  for (let i = 0; i < 50; i += 1) s = runScans(p, s, 20, 10);
  assert.equal(Math.round(s.elapsedSimMs), 10_000);
  // Her çevrim: 100 ms + 1 tarama (≤ 20 ms)
  assert.ok(s.counters.C0.currentValue >= 80, `C0=${s.counters.C0.currentValue}`);
});

// ---------------------------------------------------------------------------
// Bölüm 6–7: Veri işleme, aritmetik, bayraklar
// ---------------------------------------------------------------------------

test('Bölüm 6–7: MOV / ADD / INC hedefi T ve C (C0–C199) olabilir', () => {
  const p = load(['LD X0', 'MOV K7 C0', 'ADD C0 K3 C1', 'INC C1', 'MOV K25 T0', 'SUB T0 K5 D0']);
  const s = scan(p, createInitialSimState(), { X0: true });
  assert.equal(s.counters.C0.currentValue, 7);
  assert.equal(s.counters.C1.currentValue, 11);
  assert.equal(s.timers.T0.currentValue, 25);
  assert.equal(s.registers.D0, 20);
});

test('Bölüm 7: MOV ile T değerine yazılınca zamanlayıcı oradan devam eder', () => {
  const p = load(['LD X0', 'TMR T0 K50', 'LDP X1', 'MOV K40 T0']);
  let s = scan(p, createInitialSimState(), { X0: true }, 100);
  s = scan(p, s, { X1: true }, 100);
  assert.equal(s.timers.T0.currentValue, 40);
  s = scan(p, s, {}, 500);
  assert.equal(s.timers.T0.currentValue, 45);
});

test('Bölüm 7: DADD / DSUB 32 bit çalışır ve M1020 / M1021 / M1022 bayraklarını etkiler', () => {
  const p = load(['LD X0', 'DADD D0 K100000 D10', 'LD X1', 'DSUB D0 K100000 D20']);
  const s0 = withRegisters(createInitialSimState(), writeDoubleWord({}, 'D0', 70000));
  let s = scan(p, s0, { X0: true });
  assert.equal(readDoubleWord(s.registers, 'D10'), 170000);
  assert.deepEqual([s.relays.M1020, s.relays.M1021, s.relays.M1022], [false, false, false]);
  s = scan(p, { ...s, registers: writeDoubleWord(s.registers, 'D0', 2147483647) });
  assert.equal(readDoubleWord(s.registers, 'D10'), -2147383649);
  assert.equal(s.relays.M1022, true, 'elde');
  s = scan(p, { ...s, registers: writeDoubleWord(s.registers, 'D0', 100000) }, { X0: false, X1: true });
  assert.equal(readDoubleWord(s.registers, 'D20'), 0);
  assert.equal(s.relays.M1020, true, 'sıfır');
  s = scan(p, { ...s, registers: writeDoubleWord(s.registers, 'D0', -2147483648) });
  assert.equal(s.relays.M1021, true, 'borç');
});

test('Bölüm 7: DMUL 64 bit sonucu D..D+3 registerlarına, DDIV bölüm ve kalanı D..D+3 registerlarına yazar', () => {
  const p = load(['LD X0', 'DMUL D0 D2 D10', 'DDIV D0 D2 D20']);
  const a = 2_000_000_011;
  const b = -1_234_567;
  let s = createInitialSimState();
  s = { ...s, registers: writeDoubleWord(writeDoubleWord(s.registers, 'D0', a), 'D2', b) };
  s = scan(p, s, { X0: true });
  let product = 0n;
  for (let i = 3; i >= 0; i -= 1) product = (product << 16n) | BigInt((s.registers[`D${10 + i}`] ?? 0) & 0xffff);
  assert.equal(BigInt.asIntN(64, product), BigInt(a) * BigInt(b));
  assert.equal(readDoubleWord(s.registers, 'D20'), Math.trunc(a / b));
  assert.equal(readDoubleWord(s.registers, 'D22'), a % b);
  assert.equal(s.relays.M1067, false);
});

test('Bölüm 7: DINC / DDEC ve INC / DEC bayrakları değiştirmez, sınırda başa döner', () => {
  const p = load(['LD X1', 'ADD K0 K0 D50', 'LDP X0', 'INC D0', 'DEC D1', 'DINC D2', 'DDEC D4']);
  let s = withRegisters(createInitialSimState(), { D0: 32767, D1: -32768 });
  s = { ...s, registers: writeDoubleWord(writeDoubleWord(s.registers, 'D2', 2147483647), 'D4', -2147483648) };
  s = scan(p, s, { X1: true });
  s = scan(p, s, { X1: false, X0: true });
  assert.equal(s.registers.D0, -32768);
  assert.equal(s.registers.D1, 32767);
  assert.equal(readDoubleWord(s.registers, 'D2'), -2147483648);
  assert.equal(readDoubleWord(s.registers, 'D4'), 2147483647);
  assert.deepEqual([s.relays.M1020, s.relays.M1021, s.relays.M1022], [true, false, false], 'ADD sonucundaki M1020 korunur');
});

test('Bölüm 7: INCP / DECP / DINCP / DDECP yalnızca yükselen kenarda çalışır', () => {
  const p = load(['LD X0', 'INCP D0', 'DECP D1', 'DINCP D2', 'DDECP D4']);
  let s = scan(p, createInitialSimState(), { X0: true });
  s = scan(p, scan(p, s));
  assert.equal(s.registers.D0, 1);
  assert.equal(s.registers.D1, -1);
  assert.equal(readDoubleWord(s.registers, 'D2'), 1);
  assert.equal(readDoubleWord(s.registers, 'D4'), -1);
});

test('Bölüm 7: MUL / DIV M1020 bayrağını değiştirmez', () => {
  const p = load(['LD X1', 'ADD K1 K1 D50', 'LD X0', 'MUL K0 K5 D0', 'DIV K0 K5 D2']);
  let s = scan(p, createInitialSimState(), { X1: true });
  s = scan(p, s, { X1: false, X0: true });
  assert.equal(s.registers.D0, 0);
  assert.equal(s.relays.M1020, false);
});

test('Bölüm 7: sıfıra bölme (DIV, DDIV, DDIVR) çalışmaz; M1067 = M1068 = 1, D1067 = 0E19', () => {
  for (const line of ['DIV D0 D2 D10', 'DDIV D0 D2 D10', 'DDIVR D0 F0 D10']) {
    const p = load(['LD X0', line]);
    const s = scan(p, withRegisters(createInitialSimState(), { D0: 5, D10: 99 }), { X0: true });
    assert.equal(s.registers.D10, 99, `${line}: hedef değişmemeli`);
    assert.equal(s.relays.M1067, true, line);
    assert.equal(s.relays.M1068, true, line);
    assert.equal(s.registers.D1067, 0x0e19, line);
  }
});

test('Bölüm 7: SQR / DSQR ondalığı atar (M1021), sıfırda M1020, negatifte çalışmaz', () => {
  const p = load(['LD X0', 'SQR D0 D10', 'LD X1', 'DSQR D2 D12']);
  let s = scan(p, withRegisters(createInitialSimState(), { D0: 16 }), { X0: true });
  assert.deepEqual([s.registers.D10, s.relays.M1020, s.relays.M1021], [4, false, false]);
  s = scan(p, withRegisters(s, { D0: 17 }));
  assert.deepEqual([s.registers.D10, s.relays.M1021], [4, true]);
  s = scan(p, withRegisters(s, { D0: 0 }));
  assert.deepEqual([s.registers.D10, s.relays.M1020, s.relays.M1021], [0, true, false]);
  s = scan(p, withRegisters(s, { D0: -4, D10: 77 }));
  assert.equal(s.registers.D10, 77, 'negatif sayıda komut çalışmaz');
  assert.equal(s.relays.M1067, true);
  assert.equal(s.registers.D1067, 0x0e1b);
  s = scan(p, { ...s, registers: writeDoubleWord(s.registers, 'D2', 1_000_000) }, { X0: false, X1: true });
  assert.equal(readDoubleWord(s.registers, 'D12'), 1000);
});

test('Bölüm 7: kayan noktalı işlem bayrakları (M1020 sıfır, M1022 taşma) ve DESQR negatif hatası', () => {
  const p = load(['LD X0', 'DMULR D0 D2 D10', 'LD X1', 'DESQR D0 D10']);
  const put = (state: SimState, reg: string, v: number) => {
    const n = Number(reg.slice(1));
    const [lo, hi] = encodeFloat32Registers(v);
    return withRegisters(state, { [`D${n}`]: lo, [`D${n + 1}`]: hi });
  };
  let s = put(put(createInitialSimState(), 'D0', 3e38), 'D2', 10);
  s = scan(p, s, { X0: true });
  assert.equal(s.relays.M1022, true);
  assert.equal(s.relays.M1067, false, 'taşma hata değildir, M1022 bayrağıdır');
  s = scan(p, put(s, 'D0', 0));
  assert.equal(s.relays.M1020, true);
  assert.equal(s.relays.M1022, false);
  s = scan(p, put(s, 'D0', -1), { X0: false, X1: true });
  assert.equal(s.relays.M1067, true);
  assert.equal(s.registers.D1067, 0x0e1b);
});

test('Bölüm 7 (Şekil 7.13): DMOVR F10,000 / F16,000 virgüllü yazım kabul edilir, sonuç F12.649', () => {
  const lines = ['LD M0', 'DMOVR F10,000 D10', 'LD M0', 'DMOVR F16,000 D20', 'LD M0', 'DMULR D10 D20 D30', 'LD M0', 'DESQR D30 D40', 'END'];
  const parsed = parseIlToLadder(lines.join('\n'), 'DVP-SX2');
  assert.equal(parsed.success, true, JSON.stringify(parsed.errors));
  assert.match(compileLadderToIl(parsed.program!).rawIlText, /DMOVR F10\.000 D10/);
  let s = createInitialSimState();
  s = executeScanCycle(parsed.program!, { ...s, relays: { ...s.relays, M0: true } }, 20);
  assert.equal(decodeFloat32Registers(s.registers.D40, s.registers.D41).toFixed(3), '12.649');

  const quick = parseQuickCommand('DMOVR F10,000 D10', 'DVP-SX2');
  assert.equal(quick.valid && quick.summary, 'DMOVR F10.000 D10');
  const list = parseQuickCommand('DADDR F1,5, D20, D30', 'DVP-SX2');
  assert.equal(list.valid && list.summary, 'DADDR F1.5 D20 D30');
  assert.equal(parseQuickCommand('ADD D0,D1,D2', 'DVP-SX2').valid, true);
});

test('Yeni komutlar: hızlı komut, JSON kaydı ve aygıt listesi', () => {
  const lines = [
    'LD X0', 'DADD D0 C200 D10', 'DSUB K-100000 D2 D12', 'DMUL D0 D2 D20', 'DDIV D0 D2 D30', 'DSQR D0 D40',
    'DINC D50', 'DINCP D52', 'DDEC D54', 'DDECP C201', 'DCNT C200 D60', 'MOV K5 C3',
  ];
  for (const cmd of lines.slice(1)) {
    const res = parseQuickCommand(cmd, 'DVP-SX2');
    assert.equal(res.valid, true, `${cmd}: ${res.valid ? '' : res.error}`);
    if (res.valid) assert.equal(res.summary, cmd);
  }
  const p = load(lines);
  const restored = parseProgramJson(serializeProgramJson(p));
  assert.equal(restored.success, true, restored.error);
  assert.equal(compileLadderToIl(restored.program!).rawIlText, compileLadderToIl(p).rawIlText);
  const used = collectReferencedDevices(p);
  for (const reg of ['D1', 'D3', 'D11', 'D23', 'D33', 'D41', 'D51', 'D61']) assert.ok(used.registers.includes(reg), reg);
  assert.ok(used.counters.includes('C200') && used.counters.includes('C201'));
});

test('32 bit sınırlar: D9999 çift registerı, K aralığı', () => {
  const errorOf = (line: string) => parseIlToLadder(`LD X0\n${line}\nEND`, 'DVP-SX2').errors[0]?.message ?? '';
  assert.notEqual(errorOf('DADD D9999 K1 D0'), '');
  assert.notEqual(errorOf('DMUL D0 D2 D9997'), '');
  assert.equal(errorOf('DMUL D0 D2 D9996'), '');
  assert.notEqual(errorOf('DADD D0 K2147483648 D2'), '');
  assert.notEqual(errorOf('ADD D0 K40000 D2'), '');
  assert.notEqual(errorOf('DADD D0 C5 D2'), '');
  assert.notEqual(errorOf('TRD D9995'), '');
});

test('Adım sayıları kılavuzdaki komut tablosuyla aynı', () => {
  const steps = (line: string) => compileLadderToIl(load(['LD X0', line])).stepCount - 2;
  const expected: Record<string, number> = {
    'DADD D0 D2 D4': 13, 'DMUL D0 D2 D4': 13, 'DDIV D0 D2 D4': 13, 'DSUB D0 D2 D4': 13,
    'DINC D0': 5, 'DDECP D0': 5, 'DSQR D0 D2': 9, 'DCNT C200 K5': 6,
    'ADD D0 D1 D2': 7, 'INC D0': 3, 'SQR D0 D2': 5, 'TRD D0': 3, 'TWR D0': 3, 'TZCP D0 D3 D6 M0': 9,
  };
  for (const [line, n] of Object.entries(expected)) assert.equal(steps(line), n, line);
});

test('.dvp: kodlaması doğrulanmamış 32 bit komutlar için dosya üretilmez, açık hata verilir', () => {
  const p = load(['LD X0', 'DADD D0 D2 D4']);
  const res = buildDvpFile(p, compileLadderToIl(p));
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /DADD/);
});

// ---------------------------------------------------------------------------
// Bölüm 8: Analog giriş
// ---------------------------------------------------------------------------

test('Bölüm 8: D1115 bitleri analog giriş türünü ve aralığını belirler', () => {
  // Gerilim: ±10 V = ±2000
  assert.deepEqual(
    [getAnalogInputMode({ D1115: 0 }, 0)].map((m) => [m.id, m.min, m.max, m.toPhysical(2000)]),
    [['voltage', -2000, 2000, 10]]
  );
  // K12 (b2, b3 = 1): CH0 ve CH1 gerilim, CH2 ve CH3 akım (±20 mA)
  assert.deepEqual([0, 1, 2, 3].map((ch) => getAnalogInputMode({ D1115: 12 }, ch).id), ['voltage', 'voltage', 'current', 'current']);
  assert.equal(getAnalogInputMode({ D1115: 12 }, 2).toPhysical(-1000), -10);
  // b0 = 1 ve b8 = 1: CH0 4–20 mA = 0..2000
  const loop = getAnalogInputMode({ D1115: 0x101 }, 0);
  assert.deepEqual([loop.id, loop.min, loop.max, loop.toPhysical(0), loop.toPhysical(2000)], ['current4_20', 0, 2000, 4, 20]);
  const init = createInitialSimState();
  assert.equal(init.registers.D1115, 0);
  assert.equal(init.registers.D1062, 2);
});

// ---------------------------------------------------------------------------
// Bölüm 9: Gerçek zaman saati
// ---------------------------------------------------------------------------

const epoch = (y: number, mo: number, d: number, h: number, mi: number, s: number) => new Date(y, mo - 1, d, h, mi, s).getTime();

test('Bölüm 9: M1016 = 1 iken yıl 4 haneli okunur (D1319 ve TRD)', () => {
  const p = load(['LD X0', 'OUT M1016', 'LD M1000', 'TRD D100']);
  let s = scan(p, createInitialSimState({}, epoch(2020, 11, 26, 20, 26, 29)));
  assert.deepEqual([100, 101, 102, 103, 104, 105, 106].map((n) => s.registers[`D${n}`]), [20, 4, 11, 26, 20, 26, 29]);
  s = scan(p, scan(p, s, { X0: true }));
  assert.equal(s.registers.D1319, 2020);
  assert.equal(s.registers.D100, 2020);
});

test('Bölüm 9: TWR / TWRP 2 ve 4 haneli yılı kabul eder, hatalı değerde 0E1A verir', () => {
  const p = load(['LDP X0', 'TWR D0']);
  const base = createInitialSimState({}, epoch(2024, 1, 1, 0, 0, 0));
  for (const [year, want] of [[20, 20], [2031, 31]]) {
    const s = scan(p, withRegisters(base, { D0: year, D1: 2, D2: 10, D3: 20, D4: 11, D5: 26, D6: 29 }), { X0: true }, 0);
    assert.deepEqual([1319, 1317, 1316, 1315, 1314, 1313].map((n) => s.registers[`D${n}`]), [want, 10, 20, 11, 26, 29]);
    assert.equal(s.relays.M1082, true, 'saat değişti bayrağı');
    assert.equal(s.relays.M1067, false);
  }
  const bad = scan(p, withRegisters(base, { D0: 20, D1: 2, D2: 13, D3: 20, D4: 25, D5: 26, D6: 29 }), { X0: true }, 0);
  assert.equal(bad.relays.M1067, true);
  assert.equal(bad.registers.D1067, 0x0e1a);
  assert.deepEqual([bad.registers.D1317, bad.registers.D1315], [1, 0], 'aralık dışı değer yerine en küçük geçerli değer yazılır');
});

test('Bölüm 9: M1017 yükselen kenarda ±30 sn düzeltme yapar', () => {
  const p = load(['LD X0', 'OUT M1017']);
  for (const [sec, want] of [[12, [26, 0]], [45, [27, 0]]] as const) {
    let s = scan(p, createInitialSimState({}, epoch(2020, 11, 26, 20, 26, sec)), {}, 0);
    s = scan(p, s, { X0: true }, 0);
    s = scan(p, s, {}, 0);
    assert.deepEqual([s.registers.D1314, s.registers.D1313], want);
    s = scan(p, s, {}, 5000);
    assert.equal(s.registers.D1313, 5, 'tetik açık kalsa da yalnızca bir kez düzeltir');
  }
});

test('Bölüm 9: TZCP aralık karşılaştırması ve hatalı saat', () => {
  const p = load(['LD X0', 'TZCP D0 D20 D10 M10']);
  const base = withRegisters(createInitialSimState(), { D0: 8, D1: 0, D2: 0, D20: 17, D21: 30, D22: 0 });
  const at = (h: number, m: number, sec: number) => {
    const s = scan(p, withRegisters(base, { D10: h, D11: m, D12: sec }), { X0: true });
    return ['M10', 'M11', 'M12'].map((a) => Boolean(s.relays[a]));
  };
  assert.deepEqual(at(7, 59, 59), [true, false, false]);
  assert.deepEqual(at(8, 0, 0), [false, true, false]);
  assert.deepEqual(at(17, 30, 0), [false, true, false]);
  assert.deepEqual(at(17, 30, 1), [false, false, true]);
  const err = scan(p, withRegisters(base, { D10: 24, D11: 0, D12: 0 }), { X0: true });
  assert.equal(err.registers.D1067, 0x0e1a);
  assert.deepEqual(['M10', 'M11', 'M12'].map((a) => Boolean(err.relays[a])), [false, false, false]);
});

test('Bölüm 9 (Şekil 9.1): RTC elle ayarlanınca M1082 = 1 olur ve M1016 yıl biçimi korunur', () => {
  const s0 = createInitialSimState();
  const s = setRtcEpoch({ ...s0, relays: { ...s0.relays, M1016: true } }, epoch(2020, 10, 26, 8, 0, 0));
  assert.equal(s.registers.D1319, 2020);
  assert.equal(s.registers.D1315, 8);
  assert.equal(s.relays.M1082, true);
});

// ---------------------------------------------------------------------------
// Bölüm 7: "Mevcut Değer Girişi" penceresi (16 / 32 bit, K / H / B)
// ---------------------------------------------------------------------------

test('Mevcut değer girişi K, H ve B biçimlerini 16 ve 32 bit kabul eder', () => {
  const ok = (text: string, bits: 16 | 32) => {
    const r = parseMonitorValue(text, bits);
    assert.equal(r.ok, true, `${text}: ${r.ok ? '' : r.error}`);
    return r.ok ? r.value : NaN;
  };
  assert.equal(ok('150', 16), 150);
  assert.equal(ok('K-150', 16), -150);
  assert.equal(ok('hFF', 16), 255);
  assert.equal(ok('HFFFF', 16), -1);
  assert.equal(ok('B1010', 16), 10);
  assert.equal(ok('K100000', 32), 100000);
  assert.equal(ok('HFFFFFFFF', 32), -1);
  for (const [text, bits] of [['40000', 16], ['H1FFFF', 16], ['K2147483648', 32], ['', 16], ['K', 16], ['12a', 16], ['B102', 16], ['1.5', 16]] as const) {
    assert.equal(parseMonitorValue(text, bits).ok, false, text);
  }
});

test('Bölüm 7: M1068 hata düzelince kilitli kalır, RST M1068 ile silinir', () => {
  const p = load(['LD X0', 'DIV K5 K0 D0', 'LD X1', 'RST M1068']);
  let s = createInitialSimState();
  s = executeScanCycle(p, { ...s, inputs: { ...s.inputs, X0: true } }, 20);
  s = executeScanCycle(p, { ...s, inputs: { ...s.inputs, X0: false } }, 20);
  assert.deepEqual([s.relays.M1067, s.relays.M1068], [false, true]);
  s = executeScanCycle(p, { ...s, inputs: { ...s.inputs, X1: true } }, 20);
  assert.equal(s.relays.M1068, false);
});

test('Değer girişi: K / H / B gösterimi yazılıp geri okunduğunda aynı değeri verir', () => {
  for (const bits of [16, 32] as const) {
    const limit = 2 ** (bits - 1);
    for (const value of [0, 1, -1, 1234, -20, limit - 1, -limit]) {
      for (const base of ['K', 'H', 'B'] as const) {
        const text = formatMonitorValue(value, base, bits);
        assert.deepEqual(parseMonitorValue(`${base}${text}`, bits), { ok: true, value }, `${base}${text}`);
      }
    }
  }
  assert.equal(formatMonitorValue(0x0e19, 'H', 16), 'E19');
});

test('İzleme: 32 bit ve float registerlar programdaki kullanımına göre biçimlenir', () => {
  const p = load(['LD M0', 'DMOVR F10.000 D10', 'DADD K70000 K1 D20', 'MUL K300 K300 D30', 'MOV K5 D40']);
  const formats = collectRegisterFormats(p);
  assert.deepEqual([...formats.entries()], [['D10', 'float'], ['D20', 'dword'], ['D30', 'dword']]);
  let s = createInitialSimState();
  s = executeScanCycle(p, { ...s, relays: { ...s.relays, M0: true } }, 20);
  assert.equal(formatFloatValue(readDeviceValue(s, 'D10', 'float')), '10.0');
  assert.equal(readDeviceValue(s, 'D20', 'dword'), 70001);
  assert.equal(readDeviceValue(s, 'D30', 'dword'), 90000);
  assert.deepEqual([12.649110794, 0, 1.5e-7, 25.5].map(formatFloatValue), ['12.649', '0.0', '1.500e-7', '25.5']);
});

/** Komutu bir tarama çalıştırır (X0 ON) ve sonucu döndürür. */
function runOnce(line: string, registers: Record<string, number> = {}): SimState {
  const program = load(['LD X0', line]);
  const s = createInitialSimState();
  return executeScanCycle(
    program,
    { ...s, inputs: { ...s.inputs, X0: true }, registers: { ...s.registers, ...registers } },
    20
  );
}

test('Bölüm 7 (Çizelge 7.x): M1021 borç yalnızca alt taşmada, M1022 elde yalnızca üst taşmada ON olur', () => {
  const flags = (line: string) => {
    const { M1020, M1021, M1022 } = runOnce(line).relays;
    return [M1020, M1021, M1022];
  };
  assert.deepEqual(flags('ADD K32767 K1 D0'), [false, false, true]);
  assert.deepEqual(flags('SUB K-32768 K1 D0'), [false, true, false]);
  assert.deepEqual(flags('SUB K5 K5 D0'), [true, false, false]);
  assert.deepEqual(flags('DADD K2147483647 K1 D0'), [false, false, true]);
  assert.deepEqual(flags('DSUB K-2147483648 K1 D0'), [false, true, false]);
});

test('Bölüm 7: DMUL ve DDIV negatif sayılarda bütün kelimeleri işaretli yazar', () => {
  const words = (s: SimState) => [0, 1, 2, 3].map((k) => s.registers[`D${k}`]);
  // -100000 x 3 = -300000 (64 bit): FFFF FFFF FFFB 6C20
  assert.deepEqual(words(runOnce('DMUL K-100000 K3 D0')), [0x6c20, -5, -1, -1]);
  // -200007 / 100000 = -2, kalan -7
  assert.deepEqual(words(runOnce('DDIV K-200007 K100000 D0')), [-2, -1, -7, -1]);
});

test('Bölüm 9: TWR ile yazılan hafta günü takvimle uyuşmasa da korunur ve gece yarısı ilerler', () => {
  // 26.10.2020 Pazartesidir (1); tabloya Salı (2) yazılıyor (Şekil 9.9)
  const table = { D100: 20, D101: 2, D102: 10, D103: 26, D104: 23, D105: 59, D106: 59 };
  const s = runOnce('TWRP D100', table);
  assert.deepEqual([s.registers.D1316, s.registers.D1318], [26, 2]);
  const next = executeScanCycle(load(['LD X0', 'TWRP D100']), s, 1500);
  assert.deepEqual([next.registers.D1316, next.registers.D1315, next.registers.D1318], [27, 0, 3]);
});

test('Bölüm 4: ZRST uzun aralığın tamamını sıfırlar', () => {
  const s = runOnce('ZRST D0 D2000', { D0: 1, D513: 2, D999: 3, D2000: 4 });
  assert.deepEqual(['D0', 'D513', 'D999', 'D2000'].map((d) => s.registers[d]), [0, 0, 0, 0]);
});

test('Bölüm 5: kalıcı bellek sınırları kılavuzdaki bellek haritasına uyar', () => {
  const edges: [string, boolean][] = [
    ['M511', false], ['M512', true], ['M767', true], ['M768', false], ['M2047', false], ['M2048', true],
    ['S127', true], ['S128', false], ['S911', false], ['S912', true],
    ['C111', false], ['C112', true], ['C127', true], ['C128', false], ['C223', false], ['C224', true],
    ['D407', false], ['D408', true], ['D599', true], ['D600', false], ['D2000', true], ['D3919', true], ['D3920', false],
    ['T0', false], ['T250', false], ['D1115', true], ['M1068', true],
  ];
  for (const [address, latched] of edges) assert.equal(isLatchedDevice(address), latched, address);
});

test('Bölüm 10 (Şekil 10.17): tasnif programı bütün adımları sırayla dolaşır ve başa döner', () => {
  const program = parseIlToLadder(BOOK_FIGURES['Şekil 10.17'], 'DVP-SX2').program!;
  let s = createInitialSimState();
  /** Sensörleri ayarlar, süre kadar bekler ve [etkin adımlar, açık çıkışlar] döndürür */
  const go = (inputs: string[], ms = 100): string => {
    const on = Object.fromEntries(inputs.map((x) => [x, true]));
    for (let t = 0; t < ms; t += 50) s = executeScanCycle(program, { ...s, inputs: on }, 50);
    const steps = Object.keys(s.relays).filter((k) => /^S\d+$/.test(k) && s.relays[k]).sort();
    const outs = Object.keys(s.outputs).filter((k) => s.outputs[k]).sort();
    return `${steps.join(' ')}: ${outs.join(' ')}`;
  };
  assert.equal(go(['X22'], 2000), 'S0: ', 'depo boşken bekler');
  assert.equal(go([], 1200), 'S10: Y20');
  assert.equal(go(['X20']), 'S11: ');
  assert.equal(go([], 1600), 'S12: Y21');
  assert.equal(go(['X23']), 'S13: Y23');
  assert.equal(go(['X25']), 'S14: Y22');
  assert.equal(go(['X24']), 'S15: Y24');
  assert.equal(go([], 700), 'S16: Y20');
  assert.equal(go(['X20']), 'S17: Y21');
  assert.equal(go(['X23']), 'S18: Y26');
  assert.equal(go(['X26']), 'S19: Y0');
  assert.equal(go([], 2100), 'S20: Y0 Y25 Y4');
  assert.equal(go([], 2100), 'S21: Y27');
  // Renk/metal sensörüne göre ayrılma: X3=1, X4=0 -> S24; optik sayıcı X5 -> S13'e dönüş
  assert.equal(go(['X27', 'X3']), 'S24: Y1 Y3 Y4');
  assert.equal(go(['X5']), 'S13: Y23');
});

test('Bölüm 10 (Şekil 10.17): S22 seçimli dallanması ve S26 üzerinden S0 dönüşü', () => {
  const program = parseIlToLadder(BOOK_FIGURES['Şekil 10.17'], 'DVP-SX2').program!;
  const from = (step: string, ...scans: string[][]): string => {
    let s = createInitialSimState();
    s = executeScanCycle(program, s, 50); // M1002: S0 kurulur
    s = { ...s, relays: { ...s.relays, S0: false, [step]: true } };
    for (const inputs of scans) {
      s = executeScanCycle(program, { ...s, inputs: Object.fromEntries(inputs.map((x) => [x, true])) }, 50);
    }
    const steps = Object.keys(s.relays).filter((k) => /^S\d+$/.test(k) && s.relays[k]);
    const outs = Object.keys(s.outputs).filter((k) => s.outputs[k]).sort();
    return `${steps.join(' ')}: ${outs.join(' ')}`;
  };
  assert.equal(from('S22', [], []), 'S23: Y1 Y2 Y4');
  assert.equal(from('S22', ['X3', 'X4'], ['X3', 'X4']), 'S25: Y1 Y4');
  assert.equal(from('S23', [], ['X5'], []), 'S13: Y23');
  assert.equal(from('S26', ['X22']), 'S26: Y22');
  assert.equal(from('S26', ['X22'], ['X22', 'X24'], ['X22']), 'S0: ');
});

test('Bölüm 8 (Şekil 8.10): D1115 akım modundaki kanalda V+ ve I+ köprülenir, gerilim modunda köprü yoktur', () => {
  const wires = (d1115: string, register: string) =>
    analyzeProgramWiring(load(['LD M1002', d1115, 'LD M1000', `MOV ${register} D100`]))
      .connections.filter((c) => c.category === 'analog')
      .map((c) => `${c.fromModule} ${c.fromTerminal} -> ${c.toModule} ${c.toTerminal}`);
  const current = [
    'Akım kaynağı (0–20 mA) + ucu -> A/D I2+',
    'A/D I2+ -> A/D V2+',
    'Akım kaynağı (0–20 mA) − ucu -> A/D VI2-',
  ];
  // K12: AD0 ve AD1 gerilim, AD2 ve AD3 akım (Şekil 8.9)
  assert.deepEqual(wires('MOV K12 D1115', 'D1112'), current);
  assert.deepEqual(wires('MOV K12 D1115', 'D1110'), [
    'Analog kaynak (0–10V) + ucu -> A/D V0+',
    'Analog kaynak (0–10V) − ucu -> A/D VI0-',
  ]);
  // Bit 8 de ON ise 4–20 mA (Şekil 8.8)
  assert.equal(wires('MOV K257 D1115', 'D1110')[0], 'Akım kaynağı (4–20 mA) + ucu -> A/D I0+');
});

test('Eski sürümde kaydedilmiş, artık geçersiz sayılan ZRST aralığı projeyi açılmaz yapmaz; derleme hatası gösterilir', () => {
  const p = load(['LD X0', 'ZRST C0 C10', 'LD X1', 'OUT Y0']);
  const json = serializeProgramJson(p).replace('"C10"', '"C210"');
  const restored = parseProgramJson(json);
  assert.equal(restored.success, true, JSON.stringify(restored));
  const compiled = compileLadderToIl(restored.program!);
  assert.match(compiled.diagnostics.map((d) => d.message).join('\n'), /16 bit .* 32 bit .* birlikte kullanılamaz/);
  // Yeni girişte aynı aralık yine reddedilir
  assert.equal(parseIlToLadder('LD X0\nZRST C0 C210\nEND', 'DVP-SX2').success, false);
});
