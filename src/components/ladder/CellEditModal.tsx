import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Trash2, X, XCircle } from 'lucide-react';
import type {
  AddressRole,
  CellElement,
  CoilKind,
  CompareOperator,
  ContactKind,
  IlOpcode,
  PlcModelId,
  PlcModelSpec,
} from '../../types/plc';
import { PLC_MODELS } from '../../core/plcModels';
import { FIRST_WIDE_COUNTER, validateAddress } from '../../core/addressing';
import {
  buildOutputElement,
  getOutputSpec,
  isOutputElement,
  outputOpcode,
  outputOperands,
  unsupportedByModel,
} from '../../core/instructionSet';
import { extractPrimaryAddress } from '../../core/ladderOperations';

interface CellEditModalProps {
  element: CellElement;
  isNewPlacement: boolean;
  model: PlcModelId;
  deviceComments: Record<string, string>;
  /** comment === undefined → kullanıcı açıklamaya dokunmadı, mevcut etiketler değiştirilmez. */
  onSave: (element: CellElement, comment: string | undefined) => void;
  /** STL / RET yalnızca boş bir ağın ilk hücresine yerleştirilebilir. */
  canPlaceStepHeader?: boolean;
  onDelete: () => void;
  onCancel: () => void;
}

const COMPARE_OPERATORS: CompareOperator[] = ['=', '>', '<', '>=', '<=', '<>'];

const CONTACT_TYPES: { id: ContactKind; label: string; glyph: string }[] = [
  { id: 'NO', label: 'NO (LD/AND)', glyph: '-| |-' },
  { id: 'NC', label: 'NC (LDI/ANI)', glyph: '-|/|-' },
  { id: 'RISING', label: 'Yükselen (LDP)', glyph: '-|↑|-' },
  { id: 'FALLING', label: 'Düşen (LDF)', glyph: '-|↓|-' },
];

type ContactExtraMode = 'NP' | 'PN' | 'STL' | 'RET';

const CONTACT_EXTRA_TYPES: { id: ContactExtraMode; label: string; glyph: string }[] = [
  { id: 'NP', label: 'Sonuç ↑ (NP)', glyph: '─↑─' },
  { id: 'PN', label: 'Sonuç ↓ (PN)', glyph: '─↓─' },
  { id: 'STL', label: 'Adım (STL)', glyph: '─<S>─' },
  { id: 'RET', label: 'Adım sonu (RET)', glyph: 'RET' },
];

const COIL_TYPES: { id: CoilKind; label: string }[] = [
  { id: 'OUT', label: 'OUT (Bobin)' },
  { id: 'SET', label: 'SET (Mühürle)' },
  { id: 'RST', label: 'RST (Sıfırla)' },
];

const APP_CMD_GROUPS: { label: string; items: IlOpcode[] }[] = [
  { label: 'Temel', items: ['TMR', 'CNT', 'DCNT', 'MOV', 'ZRST', 'ALTP', 'ALT'] },
  {
    label: 'Karşılaştırma & 16 Bit Aritmetik',
    items: ['CMP', 'ADD', 'SUB', 'MUL', 'DIV', 'SQR', 'INC', 'INCP', 'DEC', 'DECP'],
  },
  {
    label: '32 Bit Aritmetik',
    items: ['DADD', 'DSUB', 'DMUL', 'DDIV', 'DSQR', 'DINC', 'DINCP', 'DDEC', 'DDECP'],
  },
  {
    label: 'Kayan Noktalı (Float)',
    items: ['DMOVR', 'DADDR', 'DSUBR', 'DMULR', 'DDIVR', 'DESQR', 'FLT'],
  },
  { label: 'Gerçek Zaman Saati (RTC)', items: ['TRD', 'TWR', 'TWRP', 'TZCP'] },
];

interface AppCmdForm {
  /** Operand sırasıyla alan başlıkları */
  labels: string[];
  /** Komut seçildiğinde alanlara yazılan başlangıç değerleri */
  defaults: string[];
  hint: string;
}

/** Komutun düzenleme formundaki alan başlıkları, başlangıç değerleri ve kısa açıklaması. */
function getAppCmdForm(opcode: IlOpcode, spec: PlcModelSpec): AppCmdForm {
  const flags = 'M1020 (sıfır), M1021 (borç) ve M1022 (elde) güncellenir.';
  switch (opcode) {
    case 'TMR':
      return {
        labels: [`Zamanlayıcı (T0 – T${spec.timerRange.max})`, 'Süre Hedefi (K50 veya D500)'],
        defaults: ['T0', 'K50'],
        hint:
          spec.timerRange.max >= 255
            ? 'T0–T199: 100 ms (T127: 1 ms), T200–T245: 10 ms, T246–T249: 1 ms, T250–T255: 100 ms. T240–T255 toplamalıdır; yalnızca RST ile sıfırlanır.'
            : '',
      };
    case 'CNT':
      return {
        labels: [
          `Sayıcı (C0 – C${Math.min(FIRST_WIDE_COUNTER - 1, spec.counterRange.max)})`,
          'Sayma Hedefi (K5 veya D10)',
        ],
        defaults: ['C0', 'K5'],
        hint: '',
      };
    case 'DCNT':
      return {
        labels: [`32 Bit Sayıcı (C200 – C${spec.counterRange.max})`, 'Sayma Hedefi (K veya D, D+1)'],
        defaults: ['C200', 'K5'],
        hint: 'DCNT: yukarı/aşağı sayar. C200–C232 yönü M1200–M1232 ile seçilir (ON = aşağı). C233–C254 yüksek hızlı sayıcıdır ve X girişlerini doğrudan sayar.',
      };
    case 'MOV':
      return {
        labels: ['Kaynak (S: K / D / T / C)', 'Hedef (D / T / C)'],
        defaults: ['K100', 'D0'],
        hint: '',
      };
    case 'ALT':
    case 'ALTP':
      return {
        labels: ['Flip-Flop Hedef Biti (Y / M)'],
        defaults: ['Y0'],
        hint:
          opcode === 'ALTP'
            ? 'ALTP: girişin her yükselen kenarında hedef biti bir kez tersler (tek butonla aç/kapa).'
            : 'ALT: giriş açık kaldığı sürece her taramada tersler. Tek butonla aç/kapa için ALTP veya LDP kontak kullanın.',
      };
    case 'ZRST':
      return {
        labels: ['Başlangıç Aygıtı (S1)', 'Bitiş Aygıtı (S2)'],
        defaults: ['Y0', 'Y5'],
        hint: 'S1–S2 arasındaki aynı tip tüm aygıtları toplu sıfırlar (örn. Y0..Y5, C0..C1).',
      };
    case 'CMP':
      return {
        labels: ['1. Değer (S1)', '2. Değer (S2)', 'Sonuç Başlangıç Biti (D: Y / M)'],
        defaults: [spec.analogInputCount > 0 ? 'D1110' : 'D0', 'K500', 'M0'],
        hint: 'S1>S2 → D, S1=S2 → D+1, S1<S2 → D+2 bitlerini aktif eder.',
      };
    case 'ADD':
    case 'SUB':
      return {
        labels: ['1. Terim (S1)', '2. Terim (S2)', 'Sonuç (D / T / C)'],
        defaults: ['D0', 'D2', 'D10'],
        hint: `${opcode}: 16 bit sonuç hedefe yazılır. ${flags}`,
      };
    case 'MUL':
      return {
        labels: ['1. Terim (S1)', '2. Terim (S2)', '32 Bit Sonuç (D, D+1)'],
        defaults: ['D0', 'D2', 'D10'],
        hint: 'MUL: 32 bit sonuç D (düşük) ve D+1 (yüksek) registerlarına yazılır.',
      };
    case 'DIV':
      return {
        labels: ['Bölünen (S1)', 'Bölen (S2)', 'Bölüm (D), Kalan (D+1)'],
        defaults: ['D0', 'K5', 'D10'],
        hint: 'DIV: bölüm D, kalan D+1 registerına yazılır. Bölen 0 ise çalışmaz: M1067 = M1068 = 1, D1067 = 0E19.',
      };
    case 'DADD':
    case 'DSUB':
      return {
        labels: ['1. Terim (S1, S1+1)', '2. Terim (S2, S2+1)', 'Sonuç (D, D+1)'],
        defaults: ['D0', 'D2', 'D10'],
        hint: `${opcode}: 32 bit işlem yapar; her değer iki register kullanır. ${flags}`,
      };
    case 'DMUL':
      return {
        labels: ['1. Terim (S1, S1+1)', '2. Terim (S2, S2+1)', '64 Bit Sonuç (D .. D+3)'],
        defaults: ['D0', 'D2', 'D10'],
        hint: 'DMUL: 64 bit sonuç D, D+1, D+2 ve D+3 registerlarına yazılır.',
      };
    case 'DDIV':
      return {
        labels: ['Bölünen (S1, S1+1)', 'Bölen (S2, S2+1)', 'Bölüm (D, D+1), Kalan (D+2, D+3)'],
        defaults: ['D0', 'D2', 'D10'],
        hint: 'DDIV: 32 bit bölüm D, D+1; kalan D+2, D+3 registerlarına yazılır. Bölen 0 ise çalışmaz (D1067 = 0E19).',
      };
    case 'INC':
    case 'INCP':
    case 'DEC':
    case 'DECP':
    case 'DINC':
    case 'DINCP':
    case 'DDEC':
    case 'DDECP': {
      const wide = opcode.startsWith('DINC') || opcode.startsWith('DDEC');
      const action = opcode.includes('INC') ? 'artırır' : 'azaltır';
      return {
        labels: [wide ? '32 Bit Hedef (D, D+1 / C200+)' : 'Hedef (D / T / C)'],
        defaults: ['D0'],
        hint: opcode.endsWith('P')
          ? `${opcode}: yalnızca yükselen kenarda hedefi 1 ${action}.`
          : `${opcode}: hat enerjiliyken her taramada hedefi 1 ${action}.`,
      };
    }
    case 'SQR':
    case 'DSQR':
      return {
        labels:
          opcode === 'SQR'
            ? ['Kaynak (S: K / D / T / C)', 'Karekök Hedefi (D)']
            : ['Kaynak (S, S+1)', 'Karekök Hedefi (D, D+1)'],
        defaults: ['D0', 'D2'],
        hint: `${opcode}: tam sayı karekökü yazar; ondalık atılırsa M1021, sonuç 0 ise M1020 ON olur.`,
      };
    case 'DMOVR':
      return {
        labels: ['Float Kaynak (S: F10.0 / D)', '32 Bit Hedef (D, D+1)'],
        defaults: ['F10.000', 'D10'],
        hint: 'DMOVR: kayan noktalı sabiti (F) veya register çiftini (D, D+1) taşır. F10,000 yazımı da kabul edilir.',
      };
    case 'DADDR':
    case 'DSUBR':
    case 'DMULR':
    case 'DDIVR':
      return {
        labels: ['1. Float Terim (S1: F / D)', '2. Float Terim (S2: F / D)', '32 Bit Sonuç (D, D+1)'],
        defaults: ['D10', 'D20', 'D30'],
        hint: `${opcode}: 32 bit kayan noktalı işlem yapar, sonucu D, D+1 çiftine yazar.`,
      };
    case 'DESQR':
      return {
        labels: ['Float Kaynak (S: F / D, D+1)', '32 Bit Sonuç (D, D+1)'],
        defaults: ['D30', 'D40'],
        hint: 'DESQR: kayan noktalı karekök (√S) sonucunu D, D+1 çiftine yazar.',
      };
    case 'FLT':
      return {
        labels: ['Tam Sayı Kaynak (S: K / D)', '32 Bit Float Hedef (D, D+1)'],
        defaults: ['D0', 'D10'],
        hint: 'FLT: 16 bit tam sayıyı 32 bit kayan noktalı sayıya dönüştürür.',
      };
    case 'TRD':
      return {
        labels: ['RTC Hedef Başlangıç (D .. D+6)'],
        defaults: ['D20'],
        hint: 'TRD: RTC değerini 7 registera okur (Yıl, Hafta Günü, Ay, Gün, Saat, Dakika, Saniye).',
      };
    case 'TWR':
    case 'TWRP':
      return {
        labels: ['RTC Kaynak Başlangıç (S .. S+6)'],
        defaults: ['D20'],
        hint: `${opcode}: S..S+6 (Yıl, Hafta Günü, Ay, Gün, Saat, Dakika, Saniye) değerlerini RTC'ye yazar.`,
      };
    case 'TZCP':
      return {
        labels: [
          'Alt Zaman (S1: D..D+2)',
          'Üst Zaman (S2: D..D+2)',
          'Mevcut Zaman (S: D..D+2)',
          'Çıkış Başlangıç (D: M / Y)',
        ],
        defaults: ['D10', 'D20', 'D0', 'M0'],
        hint: 'TZCP: Saat, Dakika, Saniye değerlerini kıyaslar: S<S1 → D, S1≤S≤S2 → D+1, S>S2 → D+2.',
      };
    default:
      return { labels: [], defaults: [], hint: '' };
  }
}

type QuickPickGroup = {
  id: string;
  label: string;
  items: { value: string; sub?: string; highlight?: boolean }[];
};

function buildQuickPickGroups(
  role: AddressRole,
  model: PlcModelId,
  stepOnly = false
): QuickPickGroup[] {
  const spec = PLC_MODELS[model];
  const isSx2 = model === 'DVP-SX2';

  const xGroup: QuickPickGroup = {
    id: 'X',
    label: 'Giriş (X)',
    items: spec.allInputs.map((addr) => ({
      value: addr,
      highlight: spec.onboardInputs.includes(addr),
    })),
  };

  const yGroup: QuickPickGroup = {
    id: 'Y',
    label: 'Çıkış (Y)',
    items: spec.allOutputs.map((addr) => ({
      value: addr,
      highlight: spec.onboardOutputs.includes(addr),
    })),
  };

  const mContactGroup: QuickPickGroup = {
    id: 'M',
    label: 'Röle (M)',
    items: [
      { value: 'M0' },
      { value: 'M1' },
      { value: 'M2' },
      { value: 'M3' },
      { value: 'M4' },
      { value: 'M10' },
      { value: 'M1000', sub: 'ON', highlight: true },
      { value: 'M1001', sub: 'OFF', highlight: true },
      { value: 'M1002', sub: '1.Pals', highlight: true },
      { value: 'M1003', sub: '1.OFF', highlight: true },
      { value: 'M1011', sub: '10ms', highlight: true },
      { value: 'M1012', sub: '100ms', highlight: true },
      { value: 'M1013', sub: '1sn', highlight: true },
      { value: 'M1014', sub: '1dk', highlight: true },
      { value: 'M1020', sub: 'Sıfır', highlight: true },
      { value: 'M1021', sub: 'Borç', highlight: true },
      { value: 'M1022', sub: 'Elde', highlight: true },
      { value: 'M1067', sub: 'Hata', highlight: true },
    ],
  };

  const mCoilGroup: QuickPickGroup = {
    id: 'M',
    label: 'Röle (M)',
    items: [
      ...['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M10', 'M11', 'M12', 'M20'].map(
        (v): QuickPickGroup['items'][number] => ({ value: v })
      ),
      ...(isSx2
        ? [
            { value: 'M1016', sub: '4h yıl', highlight: true },
            { value: 'M1017', sub: '±30sn', highlight: true },
            { value: 'M1200', sub: 'C200 yön', highlight: true },
          ]
        : []),
      { value: 'M1068', sub: 'Hata kil.', highlight: true },
    ],
  };

  const sGroup: QuickPickGroup = {
    id: 'S',
    label: 'Adım (S)',
    items: ['S0', 'S10', 'S11', 'S12', 'S13', 'S14', 'S15', 'S20', 'S21', 'S22'].map((v) => ({
      value: v,
    })),
  };

  const tGroup: QuickPickGroup = {
    id: 'T',
    label: 'Zamanlayıcı (T)',
    items: ['T0', 'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'].map((v) => ({ value: v })),
  };

  const cGroup: QuickPickGroup = {
    id: 'C',
    label: 'Sayıcı (C)',
    items: ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'].map((v) => ({ value: v })),
  };

  const wideCounterGroup: QuickPickGroup = {
    id: 'C',
    label: 'Sayıcı (C)',
    items: [
      { value: 'C200' },
      { value: 'C201' },
      { value: 'C202' },
      { value: 'C235', sub: 'X0', highlight: true },
      { value: 'C236', sub: 'X1', highlight: true },
      { value: 'C243', sub: 'X0 / R X1', highlight: true },
      { value: 'C245', sub: 'X0 / X1 yön', highlight: true },
      { value: 'C247', sub: 'X0 ↑ X1 ↓', highlight: true },
      { value: 'C251', sub: 'A/B X0-X1', highlight: true },
      { value: 'C253', sub: 'A/B X2-X3', highlight: true },
    ],
  };

  const dGroup: QuickPickGroup = {
    id: 'D',
    label: 'Register (D)',
    items: [
      { value: 'D0' },
      { value: 'D1' },
      { value: 'D2' },
      { value: 'D10' },
      { value: 'D20' },
      { value: 'D100' },
      { value: 'D500' },
      ...(isSx2
        ? [
            { value: 'D1110', sub: 'AD0', highlight: true },
            { value: 'D1111', sub: 'AD1', highlight: true },
            { value: 'D1112', sub: 'AD2', highlight: true },
            { value: 'D1113', sub: 'AD3', highlight: true },
            { value: 'D1313', sub: 'RTC Sn', highlight: true },
            { value: 'D1315', sub: 'RTC Sa', highlight: true },
          ]
        : [{ value: 'D3' }, { value: 'D4' }, { value: 'D5' }]),
    ],
  };

  const dDestGroup: QuickPickGroup = {
    id: 'D',
    label: 'Hedef (D)',
    items: [
      ...['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D10', 'D20', 'D50', 'D100', 'D200', 'D500'].map(
        (v): QuickPickGroup['items'][number] => ({ value: v })
      ),
      ...(isSx2 && role === 'word_dest_tc'
        ? [
            { value: 'D1062', sub: 'AD ort.', highlight: true },
            { value: 'D1115', sub: 'AD mod', highlight: true },
          ]
        : []),
    ],
  };

  const kPresetGroup: QuickPickGroup = {
    id: 'K',
    label: 'Sabit (K)',
    items: [
      { value: 'K3', sub: '3 / 0.3s' },
      { value: 'K5', sub: '5 / 0.5s' },
      { value: 'K10', sub: '1.0s' },
      { value: 'K20', sub: '2.0s' },
      { value: 'K30', sub: '3.0s' },
      { value: 'K50', sub: '5.0s' },
      { value: 'K100', sub: '10.0s' },
      { value: 'K200', sub: '20.0s' },
    ],
  };

  const kWordGroup: QuickPickGroup = {
    id: 'K',
    label: 'Sabit (K)',
    items: ['K0', 'K1', 'K5', 'K10', 'K50', 'K100', 'K500', 'K1000'].map((v) => ({
      value: v,
    })),
  };

  const kWideGroup: QuickPickGroup = {
    id: 'K',
    label: 'Sabit (K)',
    items: ['K0', 'K1', 'K5', 'K100', 'K1000', 'K100000'].map((v) => ({ value: v })),
  };

  const fConstGroup: QuickPickGroup = {
    id: 'F',
    label: 'Ondalık (F)',
    items: ['F0.0', 'F1.0', 'F2.5', 'F10.000', 'F16.000', 'F100.0'].map((v) => ({
      value: v,
    })),
  };

  switch (role) {
    case 'bit_contact':
      return stepOnly ? [sGroup] : [xGroup, yGroup, mContactGroup, sGroup, tGroup, cGroup];
    case 'bit_coil':
      return [yGroup, mCoilGroup, sGroup];
    case 'rst_target':
      return [yGroup, mCoilGroup, sGroup, tGroup, cGroup, dDestGroup];
    case 'timer':
      return [tGroup];
    case 'counter16':
      return [cGroup];
    case 'counter32':
      return [wideCounterGroup];
    case 'preset':
      return [kPresetGroup, dDestGroup];
    case 'preset32':
      return [kWideGroup, dDestGroup];
    case 'word_source':
      return [dGroup, kWordGroup, tGroup, cGroup];
    case 'word_dest':
    case 'dword_reg':
    case 'qword_reg':
      return [dDestGroup];
    case 'word_dest_tc':
      return [dDestGroup, tGroup, cGroup];
    case 'dword_source':
      return [dGroup, kWideGroup, wideCounterGroup];
    case 'dword_dest':
      return [dDestGroup, wideCounterGroup];
    case 'float_source':
      return [fConstGroup, dGroup];
    default:
      return [xGroup, yGroup, mCoilGroup];
  }
}

interface QuickPickPanelProps {
  role: AddressRole;
  model: PlcModelId;
  selectedValue: string;
  onPick: (value: string) => void;
  stepOnly?: boolean;
}

const QuickPickPanel: React.FC<QuickPickPanelProps> = ({
  role,
  model,
  selectedValue,
  onPick,
  stepOnly = false,
}) => {
  const groups = useMemo(
    () => buildQuickPickGroups(role, model, stepOnly),
    [role, model, stepOnly]
  );
  const [activeGroupId, setActiveGroupId] = useState(groups[0]?.id ?? 'X');

  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? groups[0];
  if (!activeGroup) return null;

  const normalizedSel = selectedValue.trim().toUpperCase();

  return (
    <div className="bg-[#F8FAFC] border border-[#DDE3EC] rounded p-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[11px] font-semibold text-[#475569]">
          Hızlı Adres Seçici ({model})
        </span>
        {groups.length > 1 && (
          <div className="flex items-center gap-1 flex-wrap">
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => setActiveGroupId(g.id)}
                className={`h-7 px-2 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                  activeGroup.id === g.id
                    ? 'bg-[#0B4EA2] text-white'
                    : 'bg-white border border-[#CBD2DC] text-[#334155] hover:bg-[#EDF4FC]'
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
        {activeGroup.items.map((item) => {
          const isCurrent = normalizedSel === item.value;
          return (
            <button
              key={item.value}
              type="button"
              onClick={() => onPick(item.value)}
              className={`min-h-[38px] px-1.5 py-1 rounded border font-mono text-xs font-semibold flex flex-col items-center justify-center leading-tight transition-colors cursor-pointer ${
                isCurrent
                  ? 'bg-[#0B4EA2] text-white border-[#0B4EA2]'
                  : item.highlight
                    ? 'bg-[#EEF4FC] text-[#0B4EA2] border-[#BBD2F3] hover:bg-[#DCE9FA]'
                    : 'bg-white text-[#1E293B] border-[#CBD2DC] hover:border-[#0B4EA2] hover:text-[#0B4EA2]'
              }`}
            >
              <span>{item.value}</span>
              {item.sub && (
                <span
                  className={`text-[9px] font-sans font-normal ${
                    isCurrent ? 'text-white/85' : 'text-[#64748B]'
                  }`}
                >
                  {item.sub}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

const FIELD_IDS = ['primary', 'secondary', 'tertiary', 'quaternary'] as const;

function getInitialFields(
  element: CellElement,
  deviceComments: Record<string, string>,
  isNewPlacement: boolean
) {
  let inputs: string[] = ['X0'];
  if (isOutputElement(element)) inputs = outputOperands(element);
  else if (element.kind === 'CONTACT' || element.kind === 'STL') inputs = [element.address];
  else if (element.kind === 'COMPARE') inputs = [element.operandA, element.operandB];
  const commentKey = extractPrimaryAddress(element) ?? '';

  // Açıklama alanı asla otomatik doldurulmaz: yeni yerleştirilen elemanda boş başlar,
  // mevcut bir elemanı düzenlerken yalnızca o elemana daha önce yazılmış açıklama gösterilir.
  const initialComment = isNewPlacement
    ? ''
    : deviceComments[commentKey] ?? ('comment' in element ? element.comment ?? '' : '');

  return {
    contactType: element.kind === 'CONTACT' ? element.contactType : ('NO' as ContactKind),
    coilType: element.kind === 'COIL' ? element.coilType : ('OUT' as CoilKind),
    appCmd: isOutputElement(element) ? outputOpcode(element) : ('TMR' as IlOpcode),
    compareOp: element.kind === 'COMPARE' ? element.operator : ('=' as CompareOperator),
    inputs,
    initialComment,
    commentKey,
    extraMode: (element.kind === 'EDGE'
      ? element.edge
      : element.kind === 'STL' || element.kind === 'RET'
        ? element.kind
        : null) as ContactExtraMode | null,
  };
}

export const CellEditModal: React.FC<CellEditModalProps> = ({
  element,
  isNewPlacement,
  model,
  deviceComments,
  onSave: onSaveProp,
  onDelete,
  onCancel,
  canPlaceStepHeader = false,
}) => {
  const initial = useMemo(
    () => getInitialFields(element, deviceComments, isNewPlacement),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  const [contactType, setContactType] = useState<ContactKind>(initial.contactType);
  const [extraMode, setExtraMode] = useState<ContactExtraMode | null>(initial.extraMode);
  const [coilType, setCoilType] = useState<CoilKind>(initial.coilType);
  const [appCmd, setAppCmd] = useState<IlOpcode>(initial.appCmd);
  const [compareOp, setCompareOp] = useState<CompareOperator>(initial.compareOp);

  // Alan değerleri operand sırasındadır (S1, S2, S, D).
  const [inputs, setInputs] = useState<string[]>(initial.inputs);
  const [activeField, setActiveField] = useState(0);
  const [comment, setComment] = useState(initial.initialComment);
  const [commentTouched, setCommentTouched] = useState(false);

  const spec = PLC_MODELS[model];

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  const isCoil = element.kind === 'COIL';
  const isAppCmd = !isCoil && isOutputElement(element);
  const isCompare = element.kind === 'COMPARE';
  const isContact =
    element.kind === 'CONTACT' ||
    element.kind === 'EDGE' ||
    element.kind === 'STL' ||
    element.kind === 'RET';
  // NP / PN / RET adres almaz.
  const noAddress = isContact && (extraMode === 'NP' || extraMode === 'PN' || extraMode === 'RET');
  const isStepHeaderMode = isContact && (extraMode === 'STL' || extraMode === 'RET');

  const setInput = (index: number, value: string) =>
    setInputs((prev) => {
      const next = [...prev];
      next[index] = value.toUpperCase();
      return next;
    });

  let fields: { label: string; role: AddressRole }[];
  let helperHint = '';
  if (isContact) {
    fields = [
      {
        role: 'bit_contact',
        label: extraMode === 'STL' ? 'Adım Rölesi (S0 – S1023)' : 'Kontak Adresi (X, Y, M, S, T, C)',
      },
    ];
    if (extraMode === 'NP') {
      helperHint =
        'NP: solundaki kontakların sonucu 0→1 olduğunda yalnızca bir tarama boyunca iletir (diyagramda ↑).';
    } else if (extraMode === 'PN') {
      helperHint =
        'PN: solundaki kontakların sonucu 1→0 olduğunda yalnızca bir tarama boyunca iletir (diyagramda ↓).';
    } else if (extraMode === 'STL') {
      helperHint =
        'STL: adım başlığıdır. Altındaki ağlar bu adım etkinken çalışır; SET S.. ile sonraki adıma geçilir. Adımların sonuna RET koyun.';
    } else if (extraMode === 'RET') {
      helperHint = 'RET: STL adım bloklarını kapatır; sonraki ağlar normal çalışır.';
    }
  } else if (isCoil) {
    fields = [
      coilType === 'RST'
        ? { role: 'rst_target', label: 'Sıfırlanacak Aygıt (Y, M, S, T, C, D)' }
        : { role: 'bit_coil', label: 'Bobin Adresi (Y, M, S)' },
    ];
  } else if (isCompare) {
    fields = [
      { role: 'word_source', label: '1. Değer (S1: D / K / T / C)' },
      { role: 'word_source', label: '2. Değer (S2: D / K / T / C)' },
    ];
  } else {
    const form = getAppCmdForm(appCmd, spec);
    fields = (getOutputSpec(appCmd)?.operands ?? []).map((operand, index) => ({
      role: operand.role,
      label: form.labels[index],
    }));
    helperHint = form.hint;
  }

  const validations = noAddress
    ? []
    : fields.map(({ role }, index) => {
        const result = validateAddress(inputs[index] ?? '', role, model);
        return isContact && extraMode === 'STL' && result.valid && result.parsed?.prefix !== 'S'
          ? { valid: false, error: 'STL adresi bir adım rölesi olmalıdır (örn. S0, S10).' }
          : result;
      });
  // Komutun bütünü: ardışık register aralığı ve ZRST sırası gibi tek alana bağlı olmayan kurallar
  const appCmdSpec = isAppCmd ? getOutputSpec(appCmd) : undefined;
  const appCmdBuild = appCmdSpec ? buildOutputElement(appCmdSpec, inputs, model) : null;

  const firstError =
    (isStepHeaderMode && !canPlaceStepHeader
      ? 'STL ve RET yalnızca boş bir ağın ilk hücresine yerleştirilebilir. Önce F11 ile yeni bir ağ ekleyin.'
      : null) ??
    (isAppCmd ? unsupportedByModel(appCmd, model) : null) ??
    validations.find((result) => !result.valid)?.error ??
    (appCmdBuild && !appCmdBuild.ok ? appCmdBuild.error : null);
  const isFormValid = !firstError && validations.every((result) => result.valid);
  const warnings = validations.map((result) => result.warning).filter((text) => text !== undefined);

  const handleSwitchAppCmd = (nextCmd: IlOpcode) => {
    setAppCmd(nextCmd);
    setInputs(getAppCmdForm(nextCmd, spec).defaults);
    setActiveField(0);
    setComment('');
    setCommentTouched(false);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isFormValid) return;

    const [first, second] = validations.map((result) => result.parsed?.normalized ?? '');
    const cleanComment = comment.trim() || undefined;
    const originalElementComment = 'comment' in element ? element.comment : undefined;

    // Kullanıcı açıklama alanına dokunmadıysa hiçbir açıklama otomatik yazılmaz/taşınmaz.
    const onSave = (next: CellElement, rawComment: string) => {
      if (commentTouched) {
        onSaveProp(next, rawComment);
        return;
      }
      const sameAddress =
        !isNewPlacement && extractPrimaryAddress(next) === initial.commentKey.toUpperCase();
      const keptComment = sameAddress ? originalElementComment : undefined;
      onSaveProp({ ...next, comment: keptComment } as CellElement, undefined);
    };

    if (isContact && (extraMode === 'NP' || extraMode === 'PN')) {
      onSaveProp({ kind: 'EDGE', edge: extraMode }, undefined);
    } else if (isContact && extraMode === 'RET') {
      onSaveProp({ kind: 'RET' }, undefined);
    } else if (isContact && extraMode === 'STL') {
      onSave({ kind: 'STL', address: first, comment: cleanComment }, comment);
    } else if (isContact) {
      onSave(
        { kind: 'CONTACT', contactType, address: first, comment: cleanComment },
        comment
      );
    } else if (isCoil) {
      onSave(
        { kind: 'COIL', coilType, address: first, comment: cleanComment },
        comment
      );
    } else if (isCompare) {
      onSave(
        {
          kind: 'COMPARE',
          operator: compareOp,
          operandA: first,
          operandB: second,
          comment: cleanComment,
        },
        comment
      );
    } else if (appCmdBuild?.ok) {
      onSave({ ...appCmdBuild.element, comment: cleanComment }, comment);
    }
  };

  const activeIndex = Math.min(activeField, fields.length - 1);

  const handleQuickPick = (val: string) => {
    setInput(activeIndex, val);
    if (activeIndex + 1 < fields.length) setActiveField(activeIndex + 1);
  };

  const modalTitle = isContact
    ? extraMode === 'STL' || extraMode === 'RET'
      ? 'Adım (STL / RET) Düzenle'
      : extraMode
        ? 'Sonuç Kenarı (NP / PN) Düzenle'
        : 'Kontak Düzenle'
    : isCoil
      ? 'Çıkış / Mühür Bobini Düzenle'
      : isCompare
        ? 'Karşılaştırma Kontağı Düzenle'
        : `Uygulama Komutu Düzenle (${appCmd})`;

  const gridColsClass = [
    '',
    '',
    'grid grid-cols-1 sm:grid-cols-2 gap-2.5',
    'grid grid-cols-1 sm:grid-cols-3 gap-2.5',
    'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5',
  ][fields.length];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="cell-edit-modal-title"
      className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-end sm:items-center justify-center p-0 sm:p-4 [@media(max-height:500px)]:p-1!"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <form
        onSubmit={handleSubmit}
        className="bg-white border border-[#BFC7D5] rounded-t-xl sm:rounded-md shadow-xl w-full max-w-xl max-h-[92dvh] [@media(max-height:500px)]:max-h-[calc(100dvh-0.5rem)] flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 py-3 bg-[#F4F6F9] border-b border-[#CBD2DC] flex items-center justify-between gap-2 shrink-0">
          <h2 id="cell-edit-modal-title" className="text-sm font-bold text-[#0F172A]">
            {modalTitle}
          </h2>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Düzenleme penceresini kapat"
            className="w-8 h-8 rounded flex items-center justify-center text-[#475569] hover:bg-[#E2E8F0] hover:text-[#0F172A] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 p-4 overflow-y-auto wpl-scrollbar touch-pan-y space-y-3.5 text-xs">
          {/* Sub-type switcher */}
          {isContact && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              {CONTACT_TYPES.map((ct) => (
                <button
                  key={ct.id}
                  type="button"
                  onClick={() => {
                    setContactType(ct.id);
                    if (extraMode === 'STL' && /^S\d+$/.test((inputs[0] ?? '').trim())) {
                      setInput(0, 'X0');
                    }
                    setExtraMode(null);
                  }}
                  className={`min-h-[42px] px-2 py-1 rounded border text-center transition-colors cursor-pointer ${
                    !extraMode && contactType === ct.id
                      ? 'bg-[#EEF4FC] border-[#0B4EA2] text-[#0B4EA2] font-bold'
                      : 'bg-white border-[#CBD2DC] text-[#334155] hover:bg-[#F8FAFC]'
                  }`}
                >
                  <div className="font-mono text-xs">{ct.glyph}</div>
                  <div className="text-[10px]">{ct.label}</div>
                </button>
              ))}
              {CONTACT_EXTRA_TYPES.map((xt) => (
                <button
                  key={xt.id}
                  type="button"
                  data-testid={`contact-extra-${xt.id}`}
                  onClick={() => {
                    setExtraMode(xt.id);
                    if (xt.id === 'STL' && !/^S\d+$/.test((inputs[0] ?? '').trim())) {
                      setInput(0, 'S0');
                    }
                  }}
                  className={`min-h-[42px] px-2 py-1 rounded border text-center transition-colors cursor-pointer ${
                    extraMode === xt.id
                      ? 'bg-[#F5F3FF] border-[#7C3AED] text-[#6D28D9] font-bold'
                      : 'bg-white border-[#DDD6FE] text-[#4C1D95] hover:bg-[#FAF5FF]'
                  }`}
                >
                  <div className="font-mono text-xs">{xt.glyph}</div>
                  <div className="text-[10px]">{xt.label}</div>
                </button>
              ))}
            </div>
          )}

          {isCoil && (
            <div className="grid grid-cols-3 gap-1.5">
              {COIL_TYPES.map((ct) => (
                <button
                  key={ct.id}
                  type="button"
                  onClick={() => setCoilType(ct.id)}
                  className={`min-h-[40px] px-2 py-1.5 rounded border text-xs font-semibold transition-colors cursor-pointer ${
                    coilType === ct.id
                      ? 'bg-[#EEF4FC] border-[#0B4EA2] text-[#0B4EA2]'
                      : 'bg-white border-[#CBD2DC] text-[#334155] hover:bg-[#F8FAFC]'
                  }`}
                >
                  {ct.label}
                </button>
              ))}
            </div>
          )}

          {isAppCmd && (
            <div className="space-y-2">
              {APP_CMD_GROUPS.map((grp) => (
                <div key={grp.label} className="space-y-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-[#64748B]">
                    {grp.label}
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {grp.items.map((cmd) => {
                      const modelError = unsupportedByModel(cmd, model);
                      return (
                        <button
                          key={cmd}
                          type="button"
                          disabled={modelError !== null}
                          data-testid={`app-cmd-${cmd}`}
                          title={modelError ?? cmd}
                          onClick={() => handleSwitchAppCmd(cmd)}
                          className={`min-h-[34px] px-1 py-1 rounded border text-xs font-mono font-bold transition-colors ${
                            modelError
                              ? 'bg-[#F1F5F9] border-[#E2E8F0] text-[#94A3B8] cursor-not-allowed'
                              : appCmd === cmd
                                ? 'bg-[#0B4EA2] border-[#0B4EA2] text-white cursor-pointer'
                                : 'bg-white border-[#CBD2DC] text-[#334155] hover:bg-[#EDF4FC] hover:border-[#0B4EA2] cursor-pointer'
                          }`}
                        >
                          {cmd}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {isCompare && (
            <div>
              <span className="block text-[11px] font-medium text-[#475569] mb-1">
                Karşılaştırma Operatörü
              </span>
              <div className="grid grid-cols-6 gap-1.5">
                {COMPARE_OPERATORS.map((op) => (
                  <button
                    key={op}
                    type="button"
                    onClick={() => setCompareOp(op)}
                    className={`h-9 rounded border font-mono text-xs font-bold transition-colors cursor-pointer ${
                      compareOp === op
                        ? 'bg-[#0B4EA2] text-white border-[#0B4EA2]'
                        : 'bg-white border-[#CBD2DC] text-[#1E293B] hover:border-[#0B4EA2]'
                    }`}
                  >
                    {op}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Address Input Fields */}
          {!noAddress && (
          <div className={gridColsClass}>
            {fields.map((field, index) => {
              const inputId = `cell-${FIELD_IDS[index]}-input`;
              const invalid =
                !validations[index].valid ||
                (appCmdBuild !== null &&
                  !appCmdBuild.ok &&
                  (appCmdBuild.operandIndex === index ||
                    (appCmd === 'ZRST' && index === 1)));
              return (
                <div key={inputId}>
                  <label
                    htmlFor={inputId}
                    className="block text-[11px] font-medium text-[#475569] mb-1"
                  >
                    {field.label}
                  </label>
                  <input
                    id={inputId}
                    type="text"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="characters"
                    spellCheck={false}
                    enterKeyHint="done"
                    value={inputs[index] ?? ''}
                    onFocus={() => setActiveField(index)}
                    onChange={(e) => setInput(index, e.target.value)}
                    className={`w-full h-10 px-3 rounded border font-mono text-sm font-semibold text-[#0F172A] focus:outline-none focus:ring-2 ${
                      invalid
                        ? 'border-[#DC2626] focus:ring-[#DC2626]/30 bg-[#FEF2F2]/40'
                        : activeIndex === index
                          ? 'border-[#0B4EA2] focus:ring-[#0B4EA2]/25 bg-white'
                          : 'border-[#B8C2D1] focus:ring-[#0B4EA2]/25 bg-white'
                    }`}
                  />
                </div>
              );
            })}
          </div>
          )}

          {helperHint && (
            <p className="text-[11px] text-[#475569] bg-[#F1F5F9] border border-[#DDE3EC] rounded px-2.5 py-1.5">
              {helperHint}
            </p>
          )}

          {/* Live Validation Feedback */}
          {firstError && (
            <div className="flex items-start gap-2 text-[#B91C1C] bg-[#FEF2F2] border border-[#FECACA] rounded p-2.5">
              <XCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{firstError}</span>
            </div>
          )}

          {!firstError && warnings.length > 0 && (
            <div className="flex items-start gap-2 text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded p-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{warnings[0]}</span>
            </div>
          )}

          {/* Quick-Pick Chips */}
          {!noAddress && (
            <QuickPickPanel
              key={extraMode === 'STL' ? 'steps' : 'all'}
              role={fields[activeIndex].role}
              model={model}
              selectedValue={inputs[activeIndex] ?? ''}
              onPick={handleQuickPick}
              stepOnly={isContact && extraMode === 'STL'}
            />
          )}

          {/* Optional Device Comment */}
          {!noAddress && (
          <div>
            <label
              htmlFor="cell-comment-input"
              className="block text-[11px] font-medium text-[#475569] mb-1"
            >
              Aygıt Açıklaması / Etiketi (İsteğe Bağlı)
            </label>
            <input
              id="cell-comment-input"
              type="text"
              maxLength={24}
              value={comment}
              onChange={(e) => {
                setCommentTouched(true);
                setComment(e.target.value);
              }}
              placeholder="Örn. Start, Stop, Motor"
              className="w-full h-9 px-3 rounded border border-[#B8C2D1] bg-white text-xs text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0B4EA2]/25 focus:border-[#0B4EA2]"
            />
          </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-4 py-3 wpl-safe-bottom bg-[#F4F6F9] border-t border-[#CBD2DC] flex items-center justify-between gap-2">
          <div>
            {!isNewPlacement && (
              <button
                type="button"
                onClick={onDelete}
                className="h-9 px-3 rounded border border-[#FECACA] bg-white text-[#B91C1C] hover:bg-[#FEF2F2] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Sil</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="h-9 px-3.5 rounded border border-[#C5CDD9] bg-white text-[#334155] hover:bg-[#EDF2F8] text-xs font-medium cursor-pointer"
            >
              İptal
            </button>
            <button
              type="submit"
              disabled={!isFormValid}
              className="h-9 px-4 rounded bg-[#0B4EA2] text-white hover:bg-[#073878] disabled:opacity-45 disabled:pointer-events-none text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Uygula</span>
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
