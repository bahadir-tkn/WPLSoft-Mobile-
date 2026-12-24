import type { FunctionToolDefinition, PlcModelId, PlcModelSpec, SpecialRelayInfo } from '../types/plc';

export const DEFAULT_PLC_MODEL: PlcModelId = 'DVP-SX2';

export const LADDER_TOTAL_COLUMNS = 9;
export const LADDER_COIL_COLUMN = LADDER_TOTAL_COLUMNS - 1;
export const DEFAULT_EMPTY_RUNG_COUNT = 6;

const OCTAL_IO_INDICES = [
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
  '17',
] as const;

export const ALL_OCTAL_INPUTS: string[] = OCTAL_IO_INDICES.map((idx) => `X${idx}`);
export const ALL_OCTAL_OUTPUTS: string[] = OCTAL_IO_INDICES.map((idx) => `Y${idx}`);

export const SX2_ANALOG_INPUT_CHANNELS = [
  { channel: 'AD0', register: 'D1110', label: 'AD0 (CH1)' },
  { channel: 'AD1', register: 'D1111', label: 'AD1 (CH2)' },
  { channel: 'AD2', register: 'D1112', label: 'AD2 (CH3)' },
  { channel: 'AD3', register: 'D1113', label: 'AD3 (CH4)' },
] as const;

/** Analog girişin D1115 ile seçilen çalışma türü */
export interface AnalogInputMode {
  id: 'voltage' | 'current' | 'current4_20';
  label: string;
  unit: 'V' | 'mA';
  min: number;
  max: number;
  /** Sayısal değerin karşılığı olan gerilim (V) veya akım (mA) */
  toPhysical: (digital: number) => number;
}

const VOLTAGE_INPUT: AnalogInputMode = {
  id: 'voltage',
  label: 'Gerilim ±10 V',
  unit: 'V',
  min: -2000,
  max: 2000,
  toPhysical: (d) => d / 200,
};
const CURRENT_INPUT: AnalogInputMode = {
  id: 'current',
  label: 'Akım ±20 mA',
  unit: 'mA',
  min: -2000,
  max: 2000,
  toPhysical: (d) => d / 100,
};
const CURRENT_LOOP_INPUT: AnalogInputMode = {
  id: 'current4_20',
  label: 'Akım 4–20 mA',
  unit: 'mA',
  min: 0,
  max: 2000,
  toPhysical: (d) => 4 + (d * 16) / 2000,
};

/**
 * D1115 (kitap Bölüm 8): bit 0–3 kanalın gerilim (0) / akım (1) seçimi,
 * bit 8–11 akım aralığı (0: ±20 mA, 1: 4–20 mA).
 */
export function getAnalogInputMode(registers: Record<string, number>, channelIndex: number): AnalogInputMode {
  const setup = registers.D1115 ?? 0;
  if (((setup >> channelIndex) & 1) === 0) return VOLTAGE_INPUT;
  return ((setup >> (8 + channelIndex)) & 1) === 1 ? CURRENT_LOOP_INPUT : CURRENT_INPUT;
}

export const SX2_RTC_REGISTERS = [
  { register: 'D1313', label: 'Saniye', range: '0–59' },
  { register: 'D1314', label: 'Dakika', range: '0–59' },
  { register: 'D1315', label: 'Saat', range: '0–23' },
  { register: 'D1316', label: 'Gün', range: '1–31' },
  { register: 'D1317', label: 'Ay', range: '1–12' },
  { register: 'D1318', label: 'Haftanın Günü', range: '1–7' },
  { register: 'D1319', label: 'Yıl', range: '00–99 (M1016 = 1: 20xx)' },
] as const;

export const SPECIAL_RELAYS: Record<string, SpecialRelayInfo> = {
  M1000: {
    address: 'M1000',
    name: 'Sürekli ON (RUN)',
    description: 'PLC RUN modundayken her tarama döngüsünde sürekli ON (1) kalır.',
    readOnly: true,
    category: 'system',
  },
  M1001: {
    address: 'M1001',
    name: 'Sürekli OFF (RUN NC)',
    description: 'PLC RUN modundayken sürekli OFF (0) kalır.',
    readOnly: true,
    category: 'system',
  },
  M1002: {
    address: 'M1002',
    name: 'İlk Tarama Palsi ON',
    description: 'STOP -> RUN geçişinde yalnızca ilk tarama döngüsü boyunca ON (1) olur.',
    readOnly: true,
    category: 'system',
  },
  M1003: {
    address: 'M1003',
    name: 'İlk Tarama OFF',
    description: 'PLC RUN sonrası ilk taramada OFF (0), sonraki tüm taramalarda ON (1) olur.',
    readOnly: true,
    category: 'system',
  },
  M1004: {
    address: 'M1004',
    name: 'Program Yazım Hatası',
    description: 'Programda yazım (sözdizimi) hatası varsa ON olur. Simülatör hatalı programı çalıştırmaz, bu yüzden OFF kalır.',
    readOnly: true,
    category: 'flag',
  },
  M1008: {
    address: 'M1008',
    name: 'Tarama Süresi Aşımı',
    description: 'Tarama süresi izleme zamanını (WDT, D1000) aşarsa ON olur.',
    readOnly: true,
    category: 'flag',
  },
  M1009: {
    address: 'M1009',
    name: '24 V Besleme Hatası',
    description: '24 V DC besleme düşük olduğunda ON olur.',
    readOnly: true,
    category: 'flag',
  },
  M1010: {
    address: 'M1010',
    name: 'PLSY Y0 Çalışma Modu',
    description: 'ON iken PLSY Y0 darbe çıkışı sürekli çalışır (yazılabilir özel röle).',
    readOnly: false,
    category: 'system',
  },
  M1011: {
    address: 'M1011',
    name: '10ms Clock Palsi',
    description: '10 ms periyotlu (5ms ON / 5ms OFF) saat palsi üretir.',
    readOnly: true,
    category: 'clock',
  },
  M1012: {
    address: 'M1012',
    name: '100ms Clock Palsi',
    description: '100 ms periyotlu (50ms ON / 50ms OFF) saat palsi üretir.',
    readOnly: true,
    category: 'clock',
  },
  M1013: {
    address: 'M1013',
    name: '1 sn Clock Palsi',
    description: '1 saniye periyotlu (0.5sn ON / 0.5sn OFF) saat palsi üretir.',
    readOnly: true,
    category: 'clock',
  },
  M1014: {
    address: 'M1014',
    name: '1 dk Clock Palsi',
    description: '60 saniye periyotlu (30sn ON / 30sn OFF) saat palsi üretir.',
    readOnly: true,
    category: 'clock',
  },
  M1020: {
    address: 'M1020',
    name: 'Sıfır Bayrağı (Zero)',
    description: 'ADD / SUB, SQR veya kayan noktalı işlemin sonucu 0 olduğunda ON olur (INC / DEC etkilemez).',
    readOnly: true,
    category: 'flag',
  },
  M1021: {
    address: 'M1021',
    name: 'Borç Bayrağı (Borrow)',
    description: 'Aritmetik işlemde alt taşma (16 bit: < -32768, 32 bit: < -2147483648) veya SQR sonucunda ondalık atıldığında ON olur.',
    readOnly: true,
    category: 'flag',
  },
  M1022: {
    address: 'M1022',
    name: 'Elde Bayrağı (Carry)',
    description: 'Aritmetik işlemde üst taşma (16 bit: > 32767, 32 bit: > 2147483647) oluştuğunda ON olur.',
    readOnly: true,
    category: 'flag',
  },
  M1016: {
    address: 'M1016',
    name: 'RTC 4 Haneli Yıl',
    description: 'OFF: D1319 yılı 2 haneli (00–99) gösterir. ON: yıl 4 haneli (2000 + yıl) gösterilir.',
    readOnly: false,
    category: 'system',
  },
  M1017: {
    address: 'M1017',
    name: 'RTC ±30sn Düzeltme',
    description: 'OFF→ON olduğunda saniye 0–29 ise 0 yapılır; 30–59 ise dakika 1 artar ve saniye 0 olur.',
    readOnly: false,
    category: 'system',
  },
  M1067: {
    address: 'M1067',
    name: 'İşlem Hatası Bayrağı',
    description: 'Sıfıra bölme, negatif karekök veya aralık dışı saat değeri gibi işlem hatalarında ON olur; hata kodu D1067 registerındadır.',
    readOnly: true,
    category: 'flag',
  },
  M1068: {
    address: 'M1068',
    name: 'İşlem Hatası Kilidi',
    description: 'İşlem hatası oluştuğunda ON olur ve hata düzelse de ON kalır. RST M1068 ile silinir (STOP→RUN geçişinde silinmez).',
    readOnly: false,
    category: 'flag',
  },
  M1076: {
    address: 'M1076',
    name: 'RTC Arızası',
    description: 'Gerçek zaman saati arızalı veya pili bitmişse ON olur.',
    readOnly: true,
    category: 'flag',
  },
  M1082: {
    address: 'M1082',
    name: 'RTC Değiştirildi',
    description: 'Gerçek zaman saati değiştirildiğinde ON olur.',
    readOnly: false,
    category: 'flag',
  },
};

export const SPECIAL_RELAY_ADDRESSES = new Set<string>(Object.keys(SPECIAL_RELAYS));

/**
 * Kalıcı (pil/EEPROM destekli) aygıt aralıkları: STOP konumunda değerlerini korurlar
 * (kılavuz Bölüm 2.1–2.3 bellek haritası). Diğer genel aygıtlar RUN→STOP geçişinde silinir.
 */
const LATCHED_RANGES: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  M: [[512, 767], [2048, 4095]],
  S: [[0, 127], [912, 1023]],
  C: [[112, 127], [224, 254]],
  // D1000–D1999 özel registerlardır; geçişte değişmez.
  D: [[408, 599], [1000, 1999], [2000, 3919]],
  T: [],
};

export function isLatchedDevice(address: string): boolean {
  const num = Number.parseInt(address.slice(1), 10);
  // M1000–M1999 özel röleleri de geçişte değişmez.
  if (address[0] === 'M' && num >= 1000 && num <= 1999) return true;
  return (LATCHED_RANGES[address[0]] ?? []).some(([from, to]) => num >= from && num <= to);
}

export const PLC_MODELS: Record<PlcModelId, PlcModelSpec> = {
  'DVP-SX2': {
    id: 'DVP-SX2',
    series: 'DVP-SX2 Analog & RTC Slim Serisi (Laboratuvar · Önerilen)',
    label: 'DVP-SX2',
    recommended: true,
    summary: '8 DI (X0–X7) · 6 DO (Y0–Y5) · 4 AI (D1110–D1113) · 2 AO · RTC (D1313–D1319) · 16k Step',
    programCapacitySteps: 16000,
    onboardInputCount: 8,
    onboardOutputCount: 6,
    analogInputCount: 4,
    analogOutputCount: 2,
    hasRtc: true,
    maxOctalIo: 0o377,
    onboardInputs: ALL_OCTAL_INPUTS.slice(0, 8),
    onboardOutputs: ALL_OCTAL_OUTPUTS.slice(0, 6),
    allInputs: [...ALL_OCTAL_INPUTS],
    allOutputs: [...ALL_OCTAL_OUTPUTS],
    relayRange: { min: 0, max: 4095 },
    stepRange: { min: 0, max: 1023 },
    timerRange: { min: 0, max: 255, timeBaseMs: 100 },
    counterRange: { min: 0, max: 254 },
    registerRange: { min: 0, max: 9999 },
  },
  'DVP-14SS2': {
    id: 'DVP-14SS2',
    series: 'DVP-SS2 Slim Serisi',
    label: 'DVP-14SS2',
    summary: '8 Dijital Giriş (X0–X7) · 6 Dijital Çıkış (Y0–Y5) · 8k Step',
    programCapacitySteps: 8000,
    onboardInputCount: 8,
    onboardOutputCount: 6,
    analogInputCount: 0,
    analogOutputCount: 0,
    hasRtc: false,
    maxOctalIo: 0o17,
    onboardInputs: ALL_OCTAL_INPUTS.slice(0, 8),
    onboardOutputs: ALL_OCTAL_OUTPUTS.slice(0, 6),
    allInputs: [...ALL_OCTAL_INPUTS],
    allOutputs: [...ALL_OCTAL_OUTPUTS],
    relayRange: { min: 0, max: 999 },
    stepRange: { min: 0, max: 1023 },
    timerRange: { min: 0, max: 127, timeBaseMs: 100 },
    counterRange: { min: 0, max: 127 },
    registerRange: { min: 0, max: 999 },
  },
  'DVP-12SA2': {
    id: 'DVP-12SA2',
    series: 'DVP-SA2 Gelişmiş Slim Serisi',
    label: 'DVP-12SA2',
    summary: '8 Dijital Giriş (X0–X7) · 4 Dijital Çıkış (Y0–Y3) · 16k Step',
    programCapacitySteps: 16000,
    onboardInputCount: 8,
    onboardOutputCount: 4,
    analogInputCount: 0,
    analogOutputCount: 0,
    hasRtc: false,
    maxOctalIo: 0o17,
    onboardInputs: ALL_OCTAL_INPUTS.slice(0, 8),
    onboardOutputs: ALL_OCTAL_OUTPUTS.slice(0, 4),
    allInputs: [...ALL_OCTAL_INPUTS],
    allOutputs: [...ALL_OCTAL_OUTPUTS],
    relayRange: { min: 0, max: 999 },
    stepRange: { min: 0, max: 1023 },
    timerRange: { min: 0, max: 127, timeBaseMs: 100 },
    counterRange: { min: 0, max: 127 },
    registerRange: { min: 0, max: 999 },
  },
};

export const PLC_MODEL_LIST: PlcModelSpec[] = [
  PLC_MODELS['DVP-SX2'],
  PLC_MODELS['DVP-14SS2'],
  PLC_MODELS['DVP-12SA2'],
];

export const FUNCTION_TOOLBAR_ITEMS: FunctionToolDefinition[] = [
  {
    id: 'F1',
    shortcut: 'F1',
    label: 'Normalde Açık Kontak',
    shortLabel: 'NO Kontak',
    mnemonic: 'LD / AND',
    description: 'Normalde açık (NO) giriş/röle/zamanlayıcı/sayıcı kontağı (-| |-).',
    columnScope: 'logic',
  },
  {
    id: 'F2',
    shortcut: 'F2',
    label: 'Normalde Kapalı Kontak',
    shortLabel: 'NC Kontak',
    mnemonic: 'LDI / ANI',
    description: 'Normalde kapalı (NC) kontak (-|/|-).',
    columnScope: 'logic',
  },
  {
    id: 'F3',
    shortcut: 'F3',
    label: 'Yükselen Kenar Kontağı',
    shortLabel: 'Yükselen',
    mnemonic: 'LDP / ANDP',
    description: '0 -> 1 geçişinde tek tarama boyunca iletime geçen yükselen kenar kontağı (-|↑|-).',
    columnScope: 'logic',
  },
  {
    id: 'F4',
    shortcut: 'F4',
    label: 'Düşen Kenar Kontağı',
    shortLabel: 'Düşen',
    mnemonic: 'LDF / ANDF',
    description: '1 -> 0 geçişinde tek tarama boyunca iletime geçen düşen kenar kontağı (-|↓|-).',
    columnScope: 'logic',
  },
  {
    id: 'F5',
    shortcut: 'F5',
    label: 'Karşılaştırma Kontağı',
    shortLabel: 'Karşılaştır',
    mnemonic: 'LD= .. <>',
    description: 'D registerları / T / C / K sabitleri için (=, >, <, >=, <=, <>) karşılaştırma kontağı.',
    columnScope: 'logic',
  },
  {
    id: 'F6',
    shortcut: 'F6',
    label: 'Uygulama Komutu',
    shortLabel: 'Uygulama',
    mnemonic: 'TMR/MOV/FLOAT/RTC',
    description: 'TMR, CNT/DCNT, MOV, ALT/ALTP, ZRST, CMP, ADD..DIV, DADD..DDIV, INC/DEC, DINC/DDEC, SQR/DSQR, DMOVR, DADDR..DDIVR, DESQR, FLT, TRD, TWR ve TZCP komutları.',
    columnScope: 'output',
  },
  {
    id: 'F7',
    shortcut: 'F7',
    label: 'Çıkış Bobini',
    shortLabel: 'Bobin OUT',
    mnemonic: 'OUT',
    description: 'Çıkış (Y) veya yardımcı röle (M) bobini (-( )-).',
    columnScope: 'output',
  },
  {
    id: 'F8',
    shortcut: 'F8',
    label: 'Mühürle / Sıfırla',
    shortLabel: 'SET / RST',
    mnemonic: 'SET / RST',
    description: 'Kalıcı set (SET) veya röle/zamanlayıcı/sayıcı sıfırlama (RST) komutu.',
    columnScope: 'output',
  },
  {
    id: 'F9',
    shortcut: 'F9',
    label: 'Yatay Hat',
    shortLabel: 'Yatay Hat',
    mnemonic: 'H-LINE',
    description: 'Seçili hücreye yatay bağlantı çizgisi (───) yerleştirir.',
    columnScope: 'logic',
  },
  {
    id: 'F10',
    shortcut: 'F10',
    label: 'Dikey Paralel Kol',
    shortLabel: 'Paralel Kol',
    mnemonic: 'OR / MPS',
    description: 'Seçili hücrenin solundan alt satıra dikey paralel kol çizer (OR / ORB veya MPS/MRD/MPP çoklu çıkış).',
    columnScope: 'logic',
  },
  {
    id: 'F11',
    shortcut: 'F11',
    label: 'Yeni Satır Ekle',
    shortLabel: 'Satır Ekle',
    mnemonic: '+RUNG',
    description: 'Seçili satırın altına yeni bir boş Ladder ağı (Network) ekler.',
    columnScope: 'rung',
  },
  {
    id: 'F12',
    shortcut: 'F12',
    label: 'Hücreyi Temizle',
    shortLabel: 'Sil',
    mnemonic: 'DEL',
    description: 'Seçili hücredeki sembolü ve bağlantı durumunu temizler.',
    columnScope: 'any',
  },
];
