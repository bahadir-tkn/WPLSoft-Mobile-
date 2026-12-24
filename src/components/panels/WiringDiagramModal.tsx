import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Cable, Check, CheckCheck, Info, RotateCcw, X } from 'lucide-react';
import type { LadderProgram } from '../../types/plc';
import { analyzeProgramWiring, type WireColor, type WiringConnection } from '../../core/wiringAnalyzer';

interface WiringDiagramModalProps {
  isOpen: boolean;
  program: LadderProgram;
  onClose: () => void;
}

interface Pin {
  x: number;
  y: number;
}

const WIRE_STYLES: Record<WireColor, { stroke: string; swatch: string; text: string }> = {
  red: { stroke: '#DC2626', swatch: '#DC2626', text: 'text-[#B91C1C]' },
  blue: { stroke: '#1D4ED8', swatch: '#1D4ED8', text: 'text-[#1D4ED8]' },
  yellow: { stroke: '#CA8A04', swatch: '#EAB308', text: 'text-[#92400E]' },
  green: { stroke: '#15803D', swatch: '#16A34A', text: 'text-[#166534]' },
  purple: { stroke: '#7C3AED', swatch: '#7C3AED', text: 'text-[#6D28D9]' },
};

/* ------------------------------------------------------------------------ */
/* Panel geometrisi — klemens adları paneldeki etiketlerle birebir aynıdır.  */
/* ------------------------------------------------------------------------ */

const PITCH = 24;
const PSU_Y = 72;
const PSU_24_X0 = 300;
const PSU_GND_X0 = 560;
const IN_Y = 330;
const OUT_Y = 474;
const PLC_X0 = 300;
const EXT_X0 = 560;
const SW_X = 818;
const SW_Y0 = 182; // NA
const RL_Y = 566;
const RL_X0 = 792;
const RL_PITCH = 22;
const AD_X = 46;
const AD_Y0 = 486;

const PLC_IN_LABELS = ['S/S', 'X0', 'X1', 'X2', 'X3', 'X4', 'X5', 'X6', 'X7'];
const PLC_OUT_LABELS = ['UP', 'ZP', 'Y0', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'NA'];
const EXT_OUT_LABELS = ['C0', 'Y0', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'Y7'];
const SW_LABELS = ['NA', 'X7', 'X6', 'X5', 'X4', 'X3', 'X2', 'X1', 'X0'];
const RL_LABELS = ['Y0', 'Y1', 'Y2', 'Y3', 'Y4', 'Y5', 'Y6', 'Y7', 'NA'];
const RL_CONTACT_LABELS = [
  ['NO0', 'C0', 'NC0', 'NO1', 'C1', 'NC1', 'NO2', 'C2', 'NC2'],
  ['NO3', 'C3', 'NC3', 'NO4', 'C4', 'NC4', 'NO5', 'C5', 'NC5'],
  ['NO6', 'C6', 'NC6', 'NO7', 'C7', 'NC7', 'NA', 'NA', 'NA'],
];
const AD_LABELS = ['V0+', 'I0+', 'VI0-', 'V1+', 'I1+', 'VI1-', 'V2+', 'I2+', 'VI2-'];
/** Panelde dördüncü analog giriş, D/A çıkışlarıyla aynı alt bloktadır. */
const AD3_LABELS = ['V3+', 'I3+', 'VI3-', 'FE', 'VO0', 'IO0', 'VO1', 'IO1', 'AG'];
const AD_PITCH = 14;
const AD3_Y0 = 656;
const PANEL_HEIGHT = 640;
/** AD3 kullanılınca alt blok da çizilir ve şema uzar. */
const PANEL_HEIGHT_AD3 = 810;
/** LM35 sensörü (föy Deney 8 Şekil 8.14): bacak 1 = +Vs, 2 = Vout, 3 = GND. Kanal başına bir sembol. */
const LM35_LEG_PITCH = 22;
const LM35_LEG_LEN = 44;
const lm35Origin = (ch: number): Pin => ({ x: 112 + (ch % 2) * 90, y: 494 + Math.floor(ch / 2) * 72 });

function buildPins(): Record<string, Pin> {
  const pins: Record<string, Pin> = {};
  for (let i = 0; i < 9; i += 1) {
    pins[`v24-${i}`] = { x: PSU_24_X0 + i * PITCH, y: PSU_Y };
    pins[`gnd-${i}`] = { x: PSU_GND_X0 + i * PITCH, y: PSU_Y };
  }
  PLC_IN_LABELS.forEach((l, i) => {
    pins[`plcin-${l === 'S/S' ? 'SS' : l}`] = { x: PLC_X0 + i * PITCH, y: IN_Y };
  });
  PLC_OUT_LABELS.forEach((l, i) => {
    pins[`plcout-${l}`] = { x: PLC_X0 + i * PITCH, y: OUT_Y };
  });
  SW_LABELS.forEach((l, i) => {
    pins[`sw-${l}`] = { x: SW_X, y: SW_Y0 + i * PITCH };
  });
  RL_LABELS.forEach((l, i) => {
    pins[`rl-${l}`] = { x: RL_X0 + i * RL_PITCH, y: RL_Y };
  });
  AD_LABELS.forEach((l, i) => {
    pins[`ad-${l}`] = { x: AD_X, y: AD_Y0 + i * AD_PITCH };
  });
  AD3_LABELS.forEach((l, i) => {
    pins[`ad-${l}`] = { x: AD_X, y: AD3_Y0 + i * AD_PITCH };
  });
  for (let ch = 0; ch < 4; ch += 1) {
    const top = pins[`ad-V${ch}+`].y;
    pins[`src-plus-${ch}`] = { x: 150, y: top + 3 };
    pins[`src-minus-${ch}`] = { x: 150, y: top + 24 };
    // Akım girişinde V+ ile I+ arasındaki kısa köprü kablosu
    pins[`adbridge-V${ch}+`] = pins[`ad-V${ch}+`];
    pins[`adbridge-I${ch}+`] = pins[`ad-I${ch}+`];
    const o = lm35Origin(ch);
    pins[`lm35-vs-${ch}`] = { x: o.x, y: o.y };
    pins[`lm35-vout-${ch}`] = { x: o.x, y: o.y + LM35_LEG_PITCH };
    pins[`lm35-gnd-${ch}`] = { x: o.x, y: o.y + 2 * LM35_LEG_PITCH };
    // Aynı GND bacağına takılan ikinci kablo (A/D VIn-) için bacağın gövdeye yakın noktası
    pins[`lm35-gndb-${ch}`] = { x: o.x + 24, y: o.y + 2 * LM35_LEG_PITCH };
  }
  return pins;
}

const PINS = buildPins();

/** Klemens deliği (yeşil klemens bloğundaki kare) */
const Hole: React.FC<{ x: number; y: number; active?: boolean }> = ({ x, y, active }) => (
  <rect
    x={x - 6}
    y={y - 6}
    width="12"
    height="12"
    rx="1.5"
    fill={active ? '#FDE68A' : '#14532D'}
    stroke={active ? '#B45309' : '#052E16'}
    strokeWidth={active ? 2 : 1}
  />
);

const HBlock: React.FC<{ x0: number; y: number; n: number; pitch?: number; faded?: boolean; activeIdx?: Set<number> }> = ({
  x0,
  y,
  n,
  pitch = PITCH,
  faded,
  activeIdx,
}) => (
  <g opacity={faded ? 0.45 : 1}>
    <rect
      x={x0 - 13}
      y={y - 12}
      width={(n - 1) * pitch + 26}
      height="24"
      rx="3"
      fill="#22C55E"
      stroke="#15803D"
      strokeWidth="1.2"
    />
    {Array.from({ length: n }, (_, i) => (
      <Hole key={i} x={x0 + i * pitch} y={y} active={activeIdx?.has(i)} />
    ))}
  </g>
);

/** Panelin sol kenarındaki dikey analog klemens bloğu */
const AnalogBlock: React.FC<{ y0: number; labels: string[]; title: string; isActive: (label: string) => boolean }> = ({
  y0,
  labels,
  title,
  isActive,
}) => (
  <g>
    <rect
      x={AD_X - 12}
      y={y0 - 12}
      width="24"
      height={(labels.length - 1) * AD_PITCH + 24}
      rx="3"
      fill="#22C55E"
      stroke="#15803D"
    />
    {labels.map((l, i) => (
      <g key={l}>
        <Hole x={AD_X} y={y0 + i * AD_PITCH} active={isActive(l)} />
        <text x={AD_X - 16} y={y0 + i * AD_PITCH + 3} textAnchor="end" fontSize="7.5" fill="#0F172A">
          {l}
        </text>
      </g>
    ))}
    <text
      x={AD_X - 12}
      y={y0 + (labels.length - 1) * AD_PITCH + 26}
      fontSize="9"
      fontWeight="700"
      fill="#0F172A"
    >
      {title}
    </text>
  </g>
);

export const WiringDiagramModal: React.FC<WiringDiagramModalProps> = ({ isOpen, program, onClose }) => {
  const [checkedIds, setCheckedIds] = useState<Record<string, boolean>>({});
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const plan = useMemo(() => analyzeProgramWiring(program), [program]);

  const checkedCount = useMemo(
    () => plan.connections.filter((c) => Boolean(checkedIds[c.id])).length,
    [checkedIds, plan.connections]
  );

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const totalCount = plan.connections.length;
  const allChecked = totalCount > 0 && checkedCount === totalCount;
  const nextConn = plan.connections.find((c) => !checkedIds[c.id]) ?? null;
  const shownConn: WiringConnection | null =
    plan.connections.find((c) => c.id === hoveredId) ?? nextConn;

  const toggleWire = (id: string) => setCheckedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  const handleCheckAll = () => {
    const next: Record<string, boolean> = {};
    for (const c of plan.connections) next[c.id] = true;
    setCheckedIds(next);
  };

  // Hangi klemense hangi adım numarası düşüyor
  const badgeByPin = new Map<string, WiringConnection>();
  for (const c of plan.connections) {
    badgeByPin.set(c.fromPinId, c);
    badgeByPin.set(c.toPinId, c);
  }
  const isAnalogPinUsed = (label: string) => badgeByPin.has(`ad-${label}`) || badgeByPin.has(`adbridge-${label}`);
  const usesAd3 = plan.usedAnalogChannels.some((d) => d.onboard && d.index === 3);
  const panelHeight = usesAd3 ? PANEL_HEIGHT_AD3 : PANEL_HEIGHT;
  const usedIdx = (prefix: string, labels: string[], key = (l: string) => l) =>
    new Set(labels.map((l, i) => (badgeByPin.has(`${prefix}${key(l)}`) ? i : -1)).filter((i) => i >= 0));

  const badgeOffset = (pinId: string, conn: WiringConnection): Pin => {
    if (pinId.startsWith('v24-') || pinId.startsWith('gnd-')) return { x: 0, y: -24 };
    if (pinId.startsWith('plcin-')) return { x: 0, y: 25 };
    if (pinId.startsWith('plcout-')) return { x: 0, y: -25 };
    if (pinId.startsWith('sw-')) return { x: -62, y: 0 };
    if (pinId.startsWith('rl-')) return { x: 0, y: -24 };
    // A/D klemensleri sık aralıklı: numaralar üst üste binmesin diye −, + ve köprü ayrı sütunlardadır.
    if (pinId.startsWith('adbridge-')) return { x: 67, y: 0 };
    if (pinId.startsWith('ad-')) return { x: conn.fromPinId.startsWith('src-minus-') ? 46 : 26, y: 0 };
    if (pinId.startsWith('lm35-gndb-')) return { x: 0, y: 17 };
    return { x: -16, y: 0 };
  };

  const fmtEnd = (module: string, terminal: string) =>
    terminal === 'herhangi bir klemens' ? (
      <>
        <span className="font-bold">{module}</span>{' '}
        <span className="text-[#64748B] font-normal">(herhangi bir klemens)</span>
      </>
    ) : (
      <>
        <span className="text-[#475569] font-normal">{module}</span>{' '}
        <span className="font-bold">{terminal}</span>
      </>
    );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="wiring-modal-title"
      data-testid="wiring-diagram-modal"
      className="fixed inset-0 z-50 bg-[#0F172A]/55 flex items-end sm:items-center justify-center p-0 sm:p-3 lg:p-5 [@media(max-height:500px)]:p-1!"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[1320px] bg-white border border-[#BFC7D5] sm:rounded shadow-2xl flex flex-col max-h-[94dvh] [@media(max-height:500px)]:max-h-[calc(100dvh-0.5rem)] overflow-hidden">
        <div className="bg-[#0B4EA2] text-white px-4 py-2.5 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Cable className="w-4 h-4 shrink-0" aria-hidden="true" />
            <h2 id="wiring-modal-title" className="text-sm font-semibold truncate">
              Kablolama — BETİ Delta PLC Eğitim Seti
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Kablolama penceresini kapat"
            className="p-1.5 rounded hover:bg-white/15 cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="px-4 py-2 bg-[#F8FAFC] border-b border-[#CBD2DC] flex items-center gap-3 flex-wrap text-xs text-[#334155] shrink-0">
          <span className="font-semibold text-[#0F172A]">{plan.projectName}</span>
          <span className="font-mono tabular-nums">
            {plan.usedInputs.length} giriş · {plan.usedOutputs.length} çıkış
            {plan.usedAnalogChannels.length > 0 ? ` · ${plan.usedAnalogChannels.length} analog` : ''}
          </span>
          <span className="text-[#475569]">Klemens adları paneldeki yazılarla aynıdır.</span>
        </div>

        <div
          data-testid="wiring-modal-scroll-body"
          className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden wpl-scrollbar touch-pan-y bg-[#ECEEF2]"
        >
          {/* Sol: panel çizimi ve notlar */}
          <div className="shrink-0 lg:shrink lg:flex-1 lg:min-w-0 flex flex-col p-3 sm:p-4 gap-2.5 lg:overflow-y-auto wpl-scrollbar">
            {plan.modelMismatchWarning && (
              <div
                data-testid="wiring-model-mismatch"
                className="px-3 py-2 rounded border border-[#F59E0B] bg-[#FFFBEB] text-xs text-[#92400E] flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{plan.modelMismatchWarning}</span>
              </div>
            )}
            {plan.expansionDevices.length > 0 && (
              <div className="px-3 py-2 rounded border border-[#F59E0B] bg-[#FFFBEB] text-xs text-[#92400E] flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  <strong className="font-mono">{plan.expansionDevices.join(', ')}</strong> PLC&apos;nin üzerinde
                  değil, ek modüldedir (paneldeki EK MODÜL klemensleri). Bu liste yalnızca PLC üzerindeki X0–X7 ve
                  Y0–Y5 için kablo gösterir; ek modül bağlantısını föydeki şemaya göre yapın.
                </span>
              </div>
            )}

            {shownConn && (
              <div
                data-testid="wiring-current-step"
                className="px-3 py-2 rounded border border-[#0B4EA2] bg-[#EEF4FC] text-xs text-[#0F172A] flex items-center gap-2 flex-wrap"
              >
                <span
                  className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center font-mono font-bold text-white"
                  style={{ backgroundColor: WIRE_STYLES[shownConn.color].stroke }}
                >
                  {shownConn.stepNumber}
                </span>
                <span className="font-mono">
                  {fmtEnd(shownConn.fromModule, shownConn.fromTerminal)}{' '}
                  <span className="text-[#0B4EA2]">→</span> {fmtEnd(shownConn.toModule, shownConn.toTerminal)}
                </span>
                <span className="text-[#475569]">(şemada çizili kablo)</span>
              </div>
            )}

            <div className="bg-white border border-[#BFC7D5] rounded p-2 sm:p-3">
              <p className="sm:hidden text-[11px] text-[#475569] mb-1.5">Paneli görmek için şemayı yana kaydırın.</p>
              <div data-testid="wiring-svg-scroll-x" className="w-full wpl-scrollbar-x">
                <svg
                  viewBox={`0 0 1000 ${panelHeight}`}
                  role="img"
                  aria-label="BETİ Delta PLC eğitim seti paneli ve takılacak kablolar"
                  data-testid="beti-wiring-svg"
                  className="w-full min-w-[720px] h-auto select-none block"
                  fontFamily="Arial, Helvetica, sans-serif"
                >
                  <rect x="2" y="2" width="996" height={panelHeight - 4} rx="10" fill="#FAFAFA" stroke="#CBD5E1" strokeWidth="1.5" />

                  {/* SİNYALİZASYON DEVRESİ (bilgi) */}
                  <g opacity="0.55">
                    <rect x="20" y="20" width="230" height="200" rx="4" fill="#FFFFFF" stroke="#334155" />
                    <text x="135" y="40" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                      SİNYALİZASYON DEVRESİ
                    </text>
                    {[
                      ['Y1', 150, 60, '#16A34A'],
                      ['S1', 150, 80, '#EAB308'],
                      ['K1', 150, 100, '#DC2626'],
                      ['K2', 172, 122, '#DC2626'],
                      ['S2', 194, 122, '#EAB308'],
                      ['Y2', 216, 122, '#16A34A'],
                      ['K3', 150, 144, '#DC2626'],
                      ['S3', 150, 164, '#EAB308'],
                      ['Y3', 150, 184, '#16A34A'],
                      ['K4', 128, 122, '#DC2626'],
                      ['S4', 106, 122, '#EAB308'],
                      ['Y4', 84, 122, '#16A34A'],
                    ].map(([l, x, y, c]) => (
                      <g key={String(l)}>
                        <circle cx={Number(x)} cy={Number(y)} r="6" fill={String(c)} stroke="#334155" />
                        <text x={Number(x) + 9} y={Number(y) + 3} fontSize="7" fill="#334155">
                          {l}
                        </text>
                      </g>
                    ))}
                    <text x="30" y="205" fontSize="8.5" fill="#334155">
                      K=kırmızı S=sarı Y=yeşil (PLC çıkışı değil)
                    </text>
                  </g>

                  {/* +24 VOLT DC ve GROUND */}
                  <HBlock x0={PSU_24_X0} y={PSU_Y} n={9} activeIdx={usedIdx('v24-', ['0', '1', '2', '3', '4', '5', '6', '7', '8'])} />
                  <text x={PSU_24_X0 + 4 * PITCH} y={PSU_Y + 34} textAnchor="middle" fontSize="12" fontWeight="700" fill="#0F172A">
                    +24 VOLT DC
                  </text>
                  <HBlock x0={PSU_GND_X0} y={PSU_Y} n={9} activeIdx={usedIdx('gnd-', ['0', '1', '2', '3', '4', '5', '6', '7', '8'])} />
                  <text x={PSU_GND_X0 + 4 * PITCH} y={PSU_Y + 34} textAnchor="middle" fontSize="12" fontWeight="700" fill="#0F172A">
                    GROUND
                  </text>

                  {/* PLC cihazı (klemensleri panele hazır bağlı) */}
                  <g>
                    <rect x="20" y="246" width="230" height="200" rx="6" fill="#E2E8F0" stroke="#334155" />
                    <rect x="34" y="262" width="96" height="168" rx="3" fill="#F8FAFC" stroke="#94A3B8" />
                    <text x="82" y="280" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                      DVP20SX2
                    </text>
                    <text x="50" y="300" fontSize="8" fill="#334155">IN</text>
                    <text x="96" y="300" fontSize="8" fill="#334155">OUT</text>
                    {Array.from({ length: 8 }, (_, i) => (
                      <g key={`in-led-${i}`}>
                        <circle cx="50" cy={312 + i * 13} r="3.2" fill={badgeByPin.has(`plcin-X${i}`) ? '#F59E0B' : '#CBD5E1'} />
                        <text x="58" y={315 + i * 13} fontSize="7" fill="#334155">{i}</text>
                      </g>
                    ))}
                    {Array.from({ length: 6 }, (_, i) => (
                      <g key={`out-led-${i}`}>
                        <circle cx="98" cy={312 + i * 13} r="3.2" fill={badgeByPin.has(`plcout-Y${i}`) ? '#22C55E' : '#CBD5E1'} />
                        <text x="106" y={315 + i * 13} fontSize="7" fill="#334155">{i}</text>
                      </g>
                    ))}
                    <text x="140" y="290" fontSize="8.5" fill="#334155">PLC&apos;nin klemensleri</text>
                    <text x="140" y="302" fontSize="8.5" fill="#334155">panele hazır bağlı</text>
                    <text x="140" y="314" fontSize="8.5" fill="#334155">(sarı/mavi/yeşil).</text>
                    <text x="140" y="332" fontSize="8.5" fontWeight="700" fill="#0F172A">Kabloları paneldeki</text>
                    <text x="140" y="344" fontSize="8.5" fontWeight="700" fill="#0F172A">PLC GİRİŞLER ve</text>
                    <text x="140" y="356" fontSize="8.5" fontWeight="700" fill="#0F172A">ÇIKIŞLAR klemens-</text>
                    <text x="140" y="368" fontSize="8.5" fontWeight="700" fill="#0F172A">lerine takın.</text>
                  </g>

                  {/* A/D (yalnız analog kullanılınca) */}
                  {plan.needsAnalogWiring && <AnalogBlock y0={AD_Y0} labels={AD_LABELS} title="A/D" isActive={isAnalogPinUsed} />}
                  {usesAd3 && (
                    <AnalogBlock y0={AD3_Y0} labels={AD3_LABELS} title="A/D (V3+, I3+, VI3-) · D/A" isActive={isAnalogPinUsed} />
                  )}

                  {/* PLC GİRİŞLER / ÇIKIŞLAR */}
                  {PLC_IN_LABELS.map((l, i) => (
                    <text key={l} x={PLC_X0 + i * PITCH} y={IN_Y - 18} textAnchor="middle" fontSize="9" fontWeight="700" fill="#0F172A">
                      {l}
                    </text>
                  ))}
                  <HBlock x0={PLC_X0} y={IN_Y} n={9} activeIdx={usedIdx('plcin-', PLC_IN_LABELS, (l) => (l === 'S/S' ? 'SS' : l))} />
                  <text x={PLC_X0 + 4 * PITCH} y={IN_Y + 50} textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                    GİRİŞLER
                  </text>
                  <text x={PLC_X0 + 4 * PITCH} y={IN_Y + 76} textAnchor="middle" fontSize="15" fontWeight="700" fill="#0F172A">
                    PLC
                  </text>
                  <text x={PLC_X0 + 4 * PITCH} y={OUT_Y - 40} textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                    ÇIKIŞLAR
                  </text>
                  <HBlock x0={PLC_X0} y={OUT_Y} n={9} activeIdx={usedIdx('plcout-', PLC_OUT_LABELS)} />
                  {PLC_OUT_LABELS.map((l, i) => (
                    <text key={l} x={PLC_X0 + i * PITCH} y={OUT_Y + 26} textAnchor="middle" fontSize="9" fontWeight="700" fill="#0F172A">
                      {l}
                    </text>
                  ))}

                  {/* EK MODÜL (bu deneylerde kullanılmaz) */}
                  <g opacity="0.45">
                    {PLC_IN_LABELS.map((l, i) => (
                      <text key={l} x={EXT_X0 + i * PITCH} y={IN_Y - 18} textAnchor="middle" fontSize="9" fill="#0F172A">
                        {l}
                      </text>
                    ))}
                    <text x={EXT_X0 + 4 * PITCH} y={IN_Y + 50} textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                      GİRİŞLER
                    </text>
                    <text x={EXT_X0 + 4 * PITCH} y={IN_Y + 76} textAnchor="middle" fontSize="13" fontWeight="700" fill="#0F172A">
                      EK MODÜL
                    </text>
                    <text x={EXT_X0 + 4 * PITCH} y={OUT_Y - 40} textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                      ÇIKIŞLAR
                    </text>
                    {EXT_OUT_LABELS.map((l, i) => (
                      <text key={l} x={EXT_X0 + i * PITCH} y={OUT_Y + 26} textAnchor="middle" fontSize="9" fill="#0F172A">
                        {l}
                      </text>
                    ))}
                  </g>
                  <HBlock x0={EXT_X0} y={IN_Y} n={9} faded />
                  <HBlock x0={EXT_X0} y={OUT_Y} n={9} faded />

                  {/* ANAHTAR / BUTON DEVRESİ */}
                  <rect x="740" y="160" width="248" height="250" rx="4" fill="#FFFFFF" stroke="#334155" />
                  <rect x={SW_X - 12} y={SW_Y0 - 12} width="24" height={8 * PITCH + 24} rx="3" fill="#22C55E" stroke="#15803D" />
                  {SW_LABELS.map((l, i) => (
                    <g key={l}>
                      <text x={SW_X - 18} y={SW_Y0 + i * PITCH + 3} textAnchor="end" fontSize="9" fontWeight="700" fill="#0F172A">
                        {l}
                      </text>
                      <Hole x={SW_X} y={SW_Y0 + i * PITCH} active={badgeByPin.has(`sw-${l}`)} />
                    </g>
                  ))}
                  {Array.from({ length: 8 }, (_, i) => {
                    const cx = 852 + i * 17;
                    const used = badgeByPin.has(`sw-X${i}`);
                    return (
                      <g key={`sw-col-${i}`}>
                        <circle cx={cx} cy="196" r="4.5" fill="#B91C1C" stroke="#7F1D1D" />
                        <text x={cx} y="216" textAnchor="middle" fontSize="6" fill="#334155">On</text>
                        <rect x={cx - 3} y="222" width="6" height="14" rx="2" fill="#94A3B8" stroke="#475569" />
                        <text x={cx} y="246" textAnchor="middle" fontSize="6" fill="#334155">Off</text>
                        <circle cx={cx} cy="266" r="6" fill="#EF4444" stroke={used ? '#B45309' : '#7F1D1D'} strokeWidth={used ? 2 : 1} />
                        <text x={cx} y="288" textAnchor="middle" fontSize="8" fontWeight={used ? '700' : '400'} fill="#0F172A">
                          X{i}
                        </text>
                      </g>
                    );
                  })}
                  <text x="864" y="400" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                    ANAHTAR / BUTON DEVRESİ
                  </text>
                  <text x="852" y="318" fontSize="8" fill="#475569">Anahtar On ya da</text>
                  <text x="852" y="330" fontSize="8" fill="#475569">butona basınca X</text>
                  <text x="852" y="342" fontSize="8" fill="#475569">ucuna +24V gelir.</text>
                  <text x="852" y="360" fontSize="8" fill="#475569">COM klemensi yoktur,</text>
                  <text x="852" y="372" fontSize="8" fill="#475569">besleme içeriden.</text>

                  {/* RÖLE DEVRESİ */}
                  <rect x="740" y="424" width="248" height="208" rx="4" fill="#FFFFFF" stroke="#334155" />
                  {/* Röle kontak klemensleri (NO / C / NC) — bu kablolamada kullanılmaz */}
                  <g opacity="0.5" data-testid="relay-contact-blocks">
                    {RL_CONTACT_LABELS.map((labels, k) => {
                      const left = 748 + k * 80;
                      return (
                        <g key={`contacts-${k}`}>
                          <rect x={left} y="449" width="72" height="11" rx="2" fill="#22C55E" stroke="#15803D" />
                          {labels.map((l, i) => {
                            const cx = left + 4 + i * 8;
                            return (
                              <g key={`${k}-${i}`}>
                                <rect x={cx - 2.5} y="452" width="5" height="5" fill="#14532D" />
                                <text x={cx + 2} y="446" fontSize="5.5" textAnchor="start" transform={`rotate(-90 ${cx + 2} 446)`} fill="#0F172A">
                                  {l}
                                </text>
                              </g>
                            );
                          })}
                        </g>
                      );
                    })}
                    <text x="864" y="470" textAnchor="middle" fontSize="7" fill="#14532D">
                      Röle kontakları — bu kablolamada kullanılmaz
                    </text>
                  </g>
                  {Array.from({ length: 8 }, (_, i) => {
                    const used = badgeByPin.has(`rl-Y${i}`);
                    return (
                      <g key={`relay-${i}`}>
                        <circle cx={RL_X0 + i * RL_PITCH} cy="481" r="3.5" fill={used ? '#FACC15' : '#E2E8F0'} stroke="#94A3B8" />
                        <rect x={RL_X0 + i * RL_PITCH - 8} y="490" width="16" height="34" rx="2" fill="#FB923C" stroke={used ? '#B45309' : '#C2410C'} strokeWidth={used ? 2 : 1} />
                        <text x={RL_X0 + i * RL_PITCH} y="511" textAnchor="middle" fontSize="7" fill="#7C2D12">
                          {i}
                        </text>
                      </g>
                    );
                  })}
                  <HBlock x0={RL_X0} y={RL_Y} n={9} pitch={RL_PITCH} activeIdx={usedIdx('rl-', RL_LABELS)} />
                  {RL_LABELS.map((l, i) => (
                    <text key={l} x={RL_X0 + i * RL_PITCH} y={RL_Y + 24} textAnchor="middle" fontSize="8.5" fontWeight="700" fill="#0F172A">
                      {l}
                    </text>
                  ))}
                  <text x="864" y="622" textAnchor="middle" fontSize="11" fontWeight="700" fill="#0F172A">
                    RÖLE DEVRESİ
                  </text>

                  {/* LM35 sıcaklık sensörü (föy Şekil 8.10 a / 8.14) */}
                  {plan.connections
                    .filter((c) => c.id.startsWith('lm35-vs-'))
                    .map((c) => {
                      const ch = Number(c.id.slice('lm35-vs-'.length));
                      const o = lm35Origin(ch);
                      const bodyX = o.x + LM35_LEG_LEN;
                      const top = o.y - 10;
                      const bottom = o.y + 2 * LM35_LEG_PITCH + 10;
                      const r = (bottom - top) / 2;
                      const legs: Array<[string, string]> = [
                        [`lm35-vs-${ch}`, '+Vs'],
                        [`lm35-vout-${ch}`, 'Vout'],
                        [`lm35-gnd-${ch}`, 'GND'],
                      ];
                      return (
                        <g key={`lm35-${ch}`} data-testid={`wiring-lm35-${ch}`}>
                          {legs.map(([pid, name], i) => {
                            const y = o.y + i * LM35_LEG_PITCH;
                            return (
                              <g key={pid}>
                                <line x1={o.x} y1={y} x2={bodyX} y2={y} stroke="#64748B" strokeWidth="2.5" />
                                <circle cx={o.x} cy={y} r="3.5" fill={badgeByPin.has(pid) ? '#FDE68A' : '#94A3B8'} stroke="#475569" />
                                <text x={o.x + 12} y={y - 4} fontSize="7.5" fill="#334155">
                                  {name} ({i + 1})
                                </text>
                              </g>
                            );
                          })}
                          <path
                            d={`M ${bodyX} ${top} H ${bodyX + 10} A ${r} ${r} 0 0 1 ${bodyX + 10} ${bottom} H ${bodyX} Z`}
                            fill="#1F2937"
                            stroke="#0F172A"
                          />
                          <text x={bodyX + 20} y={o.y + LM35_LEG_PITCH + 3} textAnchor="middle" fontSize="9" fontWeight="700" fill="#FFFFFF">
                            LM35
                          </text>
                          <text x={bodyX + 20} y={o.y + LM35_LEG_PITCH + 14} textAnchor="middle" fontSize="7" fill="#CBD5E1">
                            AD{ch}
                          </text>
                        </g>
                      );
                    })}

                  {/* Analog kaynak uçları */}
                  {plan.connections
                    .filter((c) => c.category === 'analog' && c.fromPinId.startsWith('src-'))
                    .map((c) => {
                      const p = PINS[c.fromPinId];
                      return p ? (
                        <g key={`src-${c.id}`}>
                          <circle cx={p.x} cy={p.y} r="4" fill="#7C3AED" />
                          <text x={p.x + 8} y={p.y + 3} fontSize="8" fill="#5B21B6">
                            {c.fromTerminal}
                          </text>
                        </g>
                      ) : null;
                    })}

                  {/* Gösterilen kablo */}
                  {shownConn &&
                    (() => {
                      const a = PINS[shownConn.fromPinId];
                      const b = PINS[shownConn.toPinId];
                      if (!a || !b) return null;
                      const stroke = WIRE_STYLES[shownConn.color].stroke;
                      return (
                        <g data-testid="wiring-shown-wire">
                          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#FFFFFF" strokeWidth="8" strokeLinecap="round" />
                          <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={stroke} strokeWidth="4" strokeLinecap="round" />
                          <circle cx={a.x} cy={a.y} r="9" fill="none" stroke={stroke} strokeWidth="2.5" />
                          <circle cx={b.x} cy={b.y} r="9" fill="none" stroke={stroke} strokeWidth="2.5" />
                        </g>
                      );
                    })()}

                  {/* Adım numaraları (her iki uçta) */}
                  {plan.connections.flatMap((c) =>
                    [c.fromPinId, c.toPinId].map((pid) => {
                      const p = PINS[pid];
                      if (!p) return null;
                      const off = badgeOffset(pid, c);
                      const isChecked = Boolean(checkedIds[c.id]);
                      const isShown = shownConn?.id === c.id;
                      const stroke = WIRE_STYLES[c.color].stroke;
                      return (
                        <g
                          key={`${c.id}-${pid}`}
                          data-testid={`svg-wire-badge-${c.id}`}
                          className="cursor-pointer"
                          onClick={() => toggleWire(c.id)}
                          onMouseEnter={() => setHoveredId(c.id)}
                          onMouseLeave={() => setHoveredId(null)}
                        >
                          <circle
                            cx={p.x + off.x}
                            cy={p.y + off.y}
                            r={isShown ? 10.5 : 9}
                            fill={isChecked ? '#16A34A' : isShown ? stroke : '#FFFFFF'}
                            stroke={isChecked ? '#14532D' : stroke}
                            strokeWidth="2"
                          />
                          <text
                            x={p.x + off.x}
                            y={p.y + off.y + 3.5}
                            textAnchor="middle"
                            fontSize="10"
                            fontWeight="700"
                            fill={isChecked || isShown ? '#FFFFFF' : '#0F172A'}
                          >
                            {isChecked ? '✓' : c.stepNumber}
                          </text>
                        </g>
                      );
                    })
                  )}
                </svg>
              </div>
            </div>

            <div
              data-testid="wiring-hardware-notice"
              className="px-3 py-2 rounded border border-[#CBD2DC] bg-white text-[11px] text-[#334155] leading-relaxed space-y-1"
            >
              <div className="flex items-start gap-1.5">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#0B4EA2]" aria-hidden="true" />
                <span>{plan.hardwareNotice}</span>
              </div>
              <ul className="list-disc pl-5 space-y-0.5">
                {plan.panelNotes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </div>
          </div>

          {/* Sağ: adım adım liste */}
          <aside className="order-first lg:order-none w-full lg:w-[400px] xl:w-[430px] shrink-0 bg-white border-b lg:border-b-0 lg:border-l border-[#CBD2DC] flex flex-col lg:min-h-0">
            <div className="px-4 py-3 border-b border-[#E2E8F0] space-y-2 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-[#0F172A]">Takılacak kablolar (sırayla)</h3>
                <span
                  data-testid="wiring-progress-count"
                  className={`font-mono tabular-nums text-xs font-bold ${allChecked ? 'text-[#007A33]' : 'text-[#0B4EA2]'}`}
                >
                  {checkedCount} / {totalCount} takıldı
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#E2E8F0] overflow-hidden">
                <div
                  className="h-full bg-[#00C853] transition-all duration-200"
                  style={{ width: totalCount > 0 ? `${Math.round((checkedCount / totalCount) * 100)}%` : '0%' }}
                />
              </div>
              {totalCount > 0 && (
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11px] text-[#64748B]">Taktığınız kabloya dokunun; sıradaki şemada çizilir.</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid="wiring-check-all-btn"
                      onClick={handleCheckAll}
                      disabled={allChecked}
                      className="h-7 px-2 rounded border border-[#CBD2DC] bg-white hover:bg-[#F1F5F9] disabled:opacity-40 text-[11px] font-medium text-[#334155] flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCheck className="w-3 h-3 text-[#007A33]" aria-hidden="true" />
                      <span>Tümü</span>
                    </button>
                    <button
                      type="button"
                      data-testid="wiring-reset-checks-btn"
                      onClick={() => setCheckedIds({})}
                      disabled={checkedCount === 0}
                      className="h-7 px-2 rounded border border-[#CBD2DC] bg-white hover:bg-[#F1F5F9] disabled:opacity-40 text-[11px] font-medium text-[#334155] flex items-center gap-1 cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                      <span>Sıfırla</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto wpl-scrollbar p-3 space-y-2">
              {totalCount === 0 ? (
                <div
                  data-testid="wiring-empty-state"
                  className="rounded border border-[#CBD2DC] bg-[#F8FAFC] p-4 text-center space-y-2"
                >
                  <Cable className="w-6 h-6 text-[#94A3B8] mx-auto" aria-hidden="true" />
                  <p className="text-xs font-semibold text-[#334155]">Takılacak kablo yok</p>
                  <p className="text-[11px] text-[#64748B] leading-relaxed">
                    Devrede PLC üzerindeki bir giriş (<strong className="font-mono">X0–X7</strong>), çıkış (
                    <strong className="font-mono">Y0–Y5</strong>) ya da analog kanal (
                    <strong className="font-mono">D1110–D1113</strong>) kullanılınca gereken kablolar burada sırayla listelenir.
                  </p>
                </div>
              ) : (
                plan.connections.map((conn) => {
                  const style = WIRE_STYLES[conn.color];
                  const isChecked = Boolean(checkedIds[conn.id]);
                  const isShown = shownConn?.id === conn.id;
                  return (
                    <button
                      key={conn.id}
                      type="button"
                      data-testid={`wiring-step-${conn.id}`}
                      aria-pressed={isChecked}
                      onClick={() => toggleWire(conn.id)}
                      onMouseEnter={() => setHoveredId(conn.id)}
                      onMouseLeave={() => setHoveredId(null)}
                      className={`w-full text-left rounded border p-2.5 transition-colors cursor-pointer flex items-start gap-2.5 ${
                        isChecked
                          ? 'border-[#00C853] bg-[#F0FDF4]'
                          : isShown
                            ? 'border-[#0B4EA2] bg-[#EEF4FC]'
                            : 'border-[#CBD2DC] bg-white hover:bg-[#F8FAFC]'
                      }`}
                    >
                      <span
                        className={`mt-0.5 w-6 h-6 rounded-full shrink-0 flex items-center justify-center font-mono text-[11px] font-bold ${
                          isChecked ? 'bg-[#00C853] text-white' : 'text-white'
                        }`}
                        style={isChecked ? undefined : { backgroundColor: style.stroke }}
                        aria-hidden="true"
                      >
                        {isChecked ? <Check className="w-3.5 h-3.5 stroke-[3]" /> : conn.stepNumber}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-[13px] text-[#0F172A] leading-snug break-words">
                          {fmtEnd(conn.fromModule, conn.fromTerminal)}{' '}
                          <span className="text-[#0B4EA2]" aria-hidden="true">
                            →
                          </span>{' '}
                          {fmtEnd(conn.toModule, conn.toTerminal)}
                        </div>
                        <p className="text-[11px] text-[#475569] leading-snug">{conn.description}</p>
                        <span className={`text-[10px] font-semibold ${isChecked ? 'text-[#007A33]' : style.text}`}>
                          {isChecked ? 'Takıldı ✓' : conn.colorLabel}
                        </span>
                        {conn.optional && (
                          <span
                            data-testid={`wiring-optional-${conn.id}`}
                            className="ml-2 inline-block rounded border border-[#CBD5E1] bg-[#F1F5F9] px-1.5 text-[10px] font-semibold text-[#475569]"
                          >
                            isteğe bağlı
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="px-4 py-2.5 bg-[#F8FAFC] border-t border-[#CBD2DC] flex items-center justify-between gap-2 shrink-0">
              <span className="text-[11px] text-[#475569]">
                {allChecked
                  ? 'Tüm kablolar takıldı. Enerji vermeden önce bir kez daha kontrol edin.'
                  : 'Kabloları enerji kapalıyken takın.'}
              </span>
              <button
                type="button"
                onClick={onClose}
                className="h-9 px-4 rounded border border-[#C5CDD9] bg-white hover:bg-[#EDF2F8] text-xs font-medium text-[#334155] cursor-pointer shrink-0"
              >
                Kapat
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
};
