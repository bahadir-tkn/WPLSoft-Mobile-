import type { LadderProgram } from '../types/plc';
import { highSpeedCounterInputs } from './highSpeedCounters';
import { isOutputElement, outputDevices } from './instructionSet';
import { PLC_MODELS, SX2_ANALOG_INPUT_CHANNELS, getAnalogInputMode } from './plcModels';

export type WireColor = 'red' | 'blue' | 'yellow' | 'green' | 'purple';

export type WiringCategory = 'power' | 'ground' | 'input' | 'output' | 'analog';

export interface UsedDeviceTerminal {
  address: string;
  label: string;
  comment?: string;
  onboard: boolean;
  /** Numeric index: octal value for X/Y (0..15), channel index 0..3 for AD0..AD3 */
  index: number;
}

export interface WiringConnection {
  id: string;
  stepNumber: number;
  category: WiringCategory;
  color: WireColor;
  colorLabel: string;
  fromModule: string;
  fromTerminal: string;
  toModule: string;
  toTerminal: string;
  deviceAddress?: string;
  deviceComment?: string;
  description: string;
  /** Programın çalışması için gerekmeyen ama föydeki standart bağlantı olan kablo (ör. çıkışsız programda UP/ZP). */
  optional?: boolean;
  /** Terminal IDs used by the SVG schematic for clean path routing & pin highlighting */
  fromPinId: string;
  toPinId: string;
}

export interface WiringPlan {
  projectName: string;
  model: LadderProgram['model'];
  usedInputs: UsedDeviceTerminal[];
  usedOutputs: UsedDeviceTerminal[];
  usedAnalogChannels: UsedDeviceTerminal[];
  expansionDevices: string[];
  connections: WiringConnection[];
  needsInputPower: boolean;
  needsOutputPower: boolean;
  needsAnalogWiring: boolean;
  modelMismatchWarning?: string;
  hardwareNotice: string;
  /** Panele özgü kısa notlar (NA klemensleri, sinyal lambası harfleri ...) */
  panelNotes: string[];
}

const BETI_PANEL_MODEL: LadderProgram['model'] = 'DVP-SX2';
const HARDWARE_VERIFICATION_NOTICE =
  'Bağlantılar SDÜ Mekatronik laboratuvarındaki BETİ Delta PLC eğitim setine ve deney föylerindeki Şekil 4\'e göredir. Kabloları paneldeki yeşil klemenslere takın; PLC\'nin kendi klemensleri panele hazır bağlıdır. Enerji vermeden önce her kabloyu bu listeyle karşılaştırın.';

const PANEL_NOTES = [
  'ANAHTAR / BUTON ve RÖLE DEVRESİ +24V beslemesini panelin içinden alır; onlar için ayrıca COM kablosu takılmaz. Föy Şekil 4\'teki "+24V → sensörlerin ortak ucu" ve "röle bobinlerinin ortak ucu → UP (+24V)" çizgileri bu iç bağlantılardır.',
  'RÖLE DEVRESİ\'nin üstündeki NO / C / NC klemensleri röle kontaklarıdır; PLC kablolamasına girmez. Föy Şekil 4\'te P3 kontağının sürdüğü motor M (R–Mp uçları) panelde yoktur.',
  '"NA" yazan klemensler boştur, hiçbir yere bağlanmaz.',
  'Bir girişi açmak için ilgili anahtarı On yapın ya da butonuna basın: X ucuna +24V gelir, PLC üzerindeki IN lambası yanar.',
  'Çıkış açılınca RÖLE DEVRESİ\'ndeki ilgili rölenin lambası yanar ve röle çeker (NO–C kontağı kapanır).',
  'SİNYALİZASYON DEVRESİ\'ndeki K, S, Y harfleri lamba rengidir (kırmızı, sarı, yeşil); PLC\'nin Y çıkışları değildir.',
];

const ANALOG_REG_TO_INDEX: Record<string, number> = {
  D1110: 0,
  D1111: 1,
  D1112: 2,
  D1113: 3,
};

function parseOctalIoAddress(raw: string): { prefix: 'X' | 'Y'; normalized: string; octalVal: number } | null {
  const norm = raw.trim().toUpperCase();
  if (!norm || (norm[0] !== 'X' && norm[0] !== 'Y')) return null;
  const digits = norm.slice(1);
  if (!/^[0-7]+$/.test(digits)) return null;
  const octalVal = Number.parseInt(digits, 8);
  if (Number.isNaN(octalVal) || octalVal < 0) return null;
  return {
    prefix: norm[0] as 'X' | 'Y',
    normalized: `${norm[0]}${octalVal.toString(8)}`,
    octalVal,
  };
}

/** Kanal açıklaması LM35 diyorsa (ör. Deney 8 "AD0 (LM35)") kaynak, LM35 sıcaklık sensörüdür. */
function isLm35Channel(ai: UsedDeviceTerminal): boolean {
  return /\bLM ?35\b/i.test(ai.comment ?? '');
}

/**
 * LM35 bağlantısı, föy Deney 8 Şekil 8.10 (a) ve Şekil 8.14 ile aynı:
 * +24v -> LM35 +Vs, LM35 Vout -> V0+, LM35 GND -> VI0- ve GND.
 * Bacak numaraları LM35 veri sayfasındaki gibidir: 1 = +Vs, 2 = Vout, 3 = GND.
 */
function pushLm35Wires(
  pushConn: (conn: Omit<WiringConnection, 'stepNumber'>) => void,
  ai: UsedDeviceTerminal
) {
  const ch = ai.index;
  pushConn({
    id: `lm35-vs-${ch}`,
    category: 'power',
    color: 'red',
    colorLabel: '+24V',
    fromModule: '+24 VOLT DC',
    fromTerminal: 'herhangi bir klemens',
    toModule: 'LM35',
    toTerminal: '+Vs (1. bacak)',
    deviceAddress: ai.address,
    deviceComment: ai.comment,
    description:
      "LM35 sıcaklık sensörünün beslemesi (föy: +24v → LM35). +24V'u Vout ya da GND bacağına takmayın; sensör bozulabilir.",
    fromPinId: `v24-${1 + ch}`,
    toPinId: `lm35-vs-${ch}`,
  });
  pushConn({
    id: `ai-vplus-${ch}`,
    category: 'analog',
    color: 'purple',
    colorLabel: 'Analog',
    fromModule: 'LM35',
    fromTerminal: 'Vout (2. bacak)',
    toModule: 'A/D',
    toTerminal: `V${ch}+`,
    deviceAddress: ai.address,
    deviceComment: ai.comment,
    description: `LM35 çıkışı: 10 mV/°C. PLC 5 mV/birim ölçer, bu yüzden ${ai.address} / 2 = sıcaklık (°C).`,
    fromPinId: `lm35-vout-${ch}`,
    toPinId: `ad-V${ch}+`,
  });
  pushConn({
    id: `ai-vminus-${ch}`,
    category: 'analog',
    color: 'purple',
    colorLabel: 'Analog',
    fromModule: 'LM35',
    fromTerminal: 'GND (3. bacak)',
    toModule: 'A/D',
    toTerminal: `VI${ch}-`,
    deviceAddress: ai.address,
    deviceComment: ai.comment,
    description: `${ai.address} kanalının − (ortak) ucu LM35'in GND bacağına bağlanır.`,
    fromPinId: `lm35-gndb-${ch}`,
    toPinId: `ad-VI${ch}-`,
  });
  pushConn({
    id: `lm35-gnd-${ch}`,
    category: 'ground',
    color: 'blue',
    colorLabel: 'GROUND (0V)',
    fromModule: 'GROUND',
    fromTerminal: 'herhangi bir klemens',
    toModule: 'LM35',
    toTerminal: 'GND (3. bacak)',
    deviceAddress: ai.address,
    deviceComment: ai.comment,
    description: `LM35'in 0V ucu. GND bacağı hem VI${ch}- klemensine hem GROUND'a bağlıdır (föy Şekil 8.14).`,
    fromPinId: `gnd-${2 + ch}`,
    toPinId: `lm35-gnd-${ch}`,
  });
}

/** Programın D1115'e sabit olarak yazdığı analog mod ayarı (MOV K12 D1115); yazılmıyorsa 0 = gerilim */
function readAnalogSetup(program: LadderProgram): number {
  let setup = 0;
  for (const cell of program.rungs.flatMap((rung) => rung.rows.flat())) {
    const el = cell.element;
    if (el.kind === 'MOV' && el.destination.trim().toUpperCase() === 'D1115') {
      const constant = /^K(\d+)$/i.exec(el.source.trim());
      if (constant) setup = Number(constant[1]);
    }
  }
  return setup;
}

/**
 * Akım girişi, kitap Şekil 8.10 (b) ile aynı: kaynağın + ucu I+ ve V+ klemenslerine birlikte,
 * − ucu VI- klemensine gider.
 */
function pushCurrentWires(
  pushConn: (conn: Omit<WiringConnection, 'stepNumber'>) => void,
  ai: UsedDeviceTerminal,
  range: string
) {
  const ch = ai.index;
  const source = `Akım kaynağı (${range})`;
  const common = {
    category: 'analog' as const,
    color: 'purple' as const,
    colorLabel: 'Analog',
    toModule: 'A/D',
    deviceAddress: ai.address,
    deviceComment: ai.comment,
  };
  pushConn({
    ...common,
    id: `ai-iplus-${ch}`,
    fromModule: source,
    fromTerminal: '+ ucu',
    toTerminal: `I${ch}+`,
    description: `${ai.comment ? `${ai.comment} (${ai.address})` : `${ai.address} kanalı`}. D1115 bu kanalı akım girişi seçiyor: ${range} sinyalin + ucu.`,
    fromPinId: `src-plus-${ch}`,
    toPinId: `ad-I${ch}+`,
  });
  pushConn({
    ...common,
    id: `ai-bridge-${ch}`,
    fromModule: 'A/D',
    fromTerminal: `I${ch}+`,
    toTerminal: `V${ch}+`,
    description: `Akım ölçümünde I${ch}+ ve V${ch}+ klemensleri kısa bir kabloyla birleştirilir (Şekil 8.10 b).`,
    fromPinId: `adbridge-I${ch}+`,
    toPinId: `adbridge-V${ch}+`,
  });
  pushConn({
    ...common,
    id: `ai-vminus-${ch}`,
    fromModule: source,
    fromTerminal: '− ucu',
    toTerminal: `VI${ch}-`,
    description: `${ai.address} kanalının − (ortak) ucu; akımın dönüş yolu.`,
    fromPinId: `src-minus-${ch}`,
    toPinId: `ad-VI${ch}-`,
  });
}

/**
 * Inspects any LadderProgram and lists the patch cables for the BETİ Delta PLC training panel
 * (DVP-20SX2, transistor outputs) used in the lab, matching the lab sheets (Şekil 4):
 * - PLC GİRİŞLER S/S -> GROUND (the switch unit feeds +24V into X0..X7 from inside the panel)
 * - PLC ÇIKIŞLAR UP -> +24 VOLT DC, ZP -> GROUND (NPN outputs)
 * - ANAHTAR / BUTON DEVRESİ Xn -> PLC GİRİŞLER Xn
 * - PLC ÇIKIŞLAR Yn -> RÖLE DEVRESİ Yn (relay coils are fed +24V inside the panel)
 * Terminal names are exactly the labels printed on the panel.
 */
export function analyzeProgramWiring(program: LadderProgram): WiringPlan {
  const inputSet = new Map<string, number>();
  const outputSet = new Map<string, number>();
  const analogSet = new Set<number>();

  const inspectAddress = (raw: string | undefined) => {
    if (!raw) return;
    const norm = raw.trim().toUpperCase();
    if (!norm) return;

    const io = parseOctalIoAddress(norm);
    if (io) {
      if (io.prefix === 'X') {
        inputSet.set(io.normalized, io.octalVal);
      } else {
        outputSet.set(io.normalized, io.octalVal);
      }
      return;
    }

    if (norm in ANALOG_REG_TO_INDEX) {
      analogSet.add(ANALOG_REG_TO_INDEX[norm]);
    }
  };

  for (const rung of program.rungs) {
    if (rung.isEnd) continue;
    for (const row of rung.rows) {
      for (const cell of row) {
        const el = cell.element;
        switch (el.kind) {
          case 'CONTACT':
            inspectAddress(el.address);
            break;
          case 'COMPARE':
            inspectAddress(el.operandA);
            inspectAddress(el.operandB);
            break;
          case 'ZRST': {
            const s1 = parseOctalIoAddress(el.start);
            const s2 = parseOctalIoAddress(el.end);
            if (s1 && s2 && s1.prefix === 'Y' && s2.prefix === 'Y' && s1.octalVal <= s2.octalVal) {
              const limit = Math.min(s2.octalVal, s1.octalVal + 32);
              for (let idx = s1.octalVal; idx <= limit; idx += 1) {
                outputSet.set(`Y${idx.toString(8)}`, idx);
              }
            }
            break;
          }
          default:
            if (!isOutputElement(el)) break;
            for (const { address } of outputDevices(el)) inspectAddress(address);
            // Yüksek hızlı sayıcılar (C233–C254) X girişlerini doğrudan sayar.
            if (el.kind === 'CNT') highSpeedCounterInputs(el.address).forEach(inspectAddress);
            break;
        }
      }
    }
  }

  const comments = program.deviceComments ?? {};
  const modelSpec = PLC_MODELS[program.model];
  const betiSpec = PLC_MODELS[BETI_PANEL_MODEL];

  const usedInputs: UsedDeviceTerminal[] = Array.from(inputSet.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([address, octalVal]) => ({
      address,
      label: comments[address] ? `${address} (${comments[address]})` : address,
      comment: comments[address],
      onboard:
        modelSpec.onboardInputs.includes(address) &&
        betiSpec.onboardInputs.includes(address),
      index: octalVal,
    }));

  const usedOutputs: UsedDeviceTerminal[] = Array.from(outputSet.entries())
    .sort((a, b) => a[1] - b[1])
    .map(([address, octalVal]) => ({
      address,
      label: comments[address] ? `${address} (${comments[address]})` : address,
      comment: comments[address],
      onboard:
        modelSpec.onboardOutputs.includes(address) &&
        betiSpec.onboardOutputs.includes(address),
      index: octalVal,
    }));

  const usedAnalogChannels: UsedDeviceTerminal[] = Array.from(analogSet.values())
    .sort((a, b) => a - b)
    .map((chIdx) => {
      const meta = SX2_ANALOG_INPUT_CHANNELS[chIdx];
      const reg = meta.register;
      const comment = comments[reg] ?? comments[meta.channel];
      return {
        address: reg,
        label: comment ? `${meta.channel} / ${reg} (${comment})` : `${meta.channel} (${reg})`,
        comment,
        onboard: modelSpec.analogInputCount > chIdx,
        index: chIdx,
      };
    });

  const onboardInputs = usedInputs.filter((d) => d.onboard);
  const onboardOutputs = usedOutputs.filter((d) => d.onboard);
  const onboardAnalogs = usedAnalogChannels.filter((d) => d.onboard);
  const expansionDevices = [
    ...usedInputs.filter((d) => !d.onboard).map((d) => d.address),
    ...usedOutputs.filter((d) => !d.onboard).map((d) => d.address),
    ...usedAnalogChannels.filter((d) => !d.onboard).map((d) => d.address),
  ];

  const needsInputPower = onboardInputs.length > 0;
  const needsOutputPower = onboardOutputs.length > 0;
  const needsAnalogWiring = onboardAnalogs.length > 0;

  const modelMismatchWarning =
    program.model !== BETI_PANEL_MODEL
      ? `Aktif program modeli ${modelSpec.label}, ancak BETİ eğitim seti paneli DVP-20SX2 donanımına göre düzenlenmiştir (${modelSpec.onboardInputCount} DI / ${modelSpec.onboardOutputCount} DO${
          modelSpec.analogInputCount === 0 ? ', dahili analog kanal yok' : ''
        }). Fiziksel klemens eşleşmesini seçili PLC modeliyle kontrol edin.`
      : undefined;

  const connections: WiringConnection[] = [];
  let step = 1;

  const pushConn = (conn: Omit<WiringConnection, 'stepNumber'>) => {
    connections.push({
      ...conn,
      stepNumber: step,
    });
    step += 1;
  };

  // 1) Ortak uçlar (föy Şekil 4): S/S -> GROUND, UP -> +24V, ZP -> GROUND
  if (needsInputPower) {
    pushConn({
      id: 'gnd-plc-ss',
      category: 'ground',
      color: 'blue',
      colorLabel: 'GROUND (0V)',
      fromModule: 'GROUND',
      fromTerminal: 'herhangi bir klemens',
      toModule: 'PLC GİRİŞLER',
      toTerminal: 'S/S',
      description:
        'Girişlerin ortak ucu. Bu kablo olmadan hiçbir giriş çalışmaz. S/S\'yi +24V\'a bağlamayın.',
      fromPinId: 'gnd-0',
      toPinId: 'plcin-SS',
    });
  }

  // UP/ZP yalnız Y çıkışlarını besler. Çıkışsız programda (ör. Deney 7) gerekmez; yine de föy Şekil 4'teki
  // standart bağlantı olduğu için listede "isteğe bağlı" olarak gösterilir.
  if (needsOutputPower || needsInputPower) {
    const optional = !needsOutputPower;
    const optionalNote =
      ' Bu programda Y çıkışı olmadığı için bu kablo çalışma için gerekmez; föydeki standart bağlantı olduğu için takmanız doğrudur ve zarar vermez.';
    pushConn({
      id: 'pwr-plc-up',
      category: 'power',
      color: 'red',
      colorLabel: '+24V',
      fromModule: '+24 VOLT DC',
      fromTerminal: 'herhangi bir klemens',
      toModule: 'PLC ÇIKIŞLAR',
      toTerminal: 'UP',
      description: `Çıkış transistörlerinin besleme ucu (+24V).${optional ? optionalNote : ''}`,
      optional,
      fromPinId: 'v24-0',
      toPinId: 'plcout-UP',
    });
    pushConn({
      id: 'gnd-plc-zp',
      category: 'ground',
      color: 'blue',
      colorLabel: 'GROUND (0V)',
      fromModule: 'GROUND',
      fromTerminal: 'herhangi bir klemens',
      toModule: 'PLC ÇIKIŞLAR',
      toTerminal: 'ZP',
      description: `Çıkışların 0V ucu. UP ile ZP'yi ters bağlamayın.${optional ? optionalNote : ''}`,
      optional,
      fromPinId: 'gnd-1',
      toPinId: 'plcout-ZP',
    });
  }

  // 2) Girişler: ANAHTAR / BUTON DEVRESİ Xn -> PLC GİRİŞLER Xn
  for (const input of onboardInputs) {
    pushConn({
      id: `in-${input.address}`,
      category: 'input',
      color: 'yellow',
      colorLabel: 'Giriş',
      fromModule: 'ANAHTAR / BUTON DEVRESİ',
      fromTerminal: input.address,
      toModule: 'PLC GİRİŞLER',
      toTerminal: input.address,
      deviceAddress: input.address,
      deviceComment: input.comment,
      description: input.comment
        ? `${input.comment}. Denemek için ${input.address} anahtarını On yapın ya da ${input.address} butonuna basın.`
        : `Denemek için ${input.address} anahtarını On yapın ya da ${input.address} butonuna basın.`,
      fromPinId: `sw-${input.address}`,
      toPinId: `plcin-${input.address}`,
    });
  }

  // 3) Çıkışlar: PLC ÇIKIŞLAR Yn -> RÖLE DEVRESİ Yn
  for (const output of onboardOutputs) {
    pushConn({
      id: `out-${output.address}`,
      category: 'output',
      color: 'green',
      colorLabel: 'Çıkış',
      fromModule: 'PLC ÇIKIŞLAR',
      fromTerminal: output.address,
      toModule: 'RÖLE DEVRESİ',
      toTerminal: output.address,
      deviceAddress: output.address,
      deviceComment: output.comment,
      description: output.comment
        ? `${output.comment}. ${output.address} açılınca RÖLE DEVRESİ'ndeki ${output.address} rölesinin lambası yanar.`
        : `${output.address} açılınca RÖLE DEVRESİ'ndeki ${output.address} rölesinin lambası yanar.`,
      fromPinId: `plcout-${output.address}`,
      toPinId: `rl-${output.address}`,
    });
  }

  // 4) Analog girişler (A/D): kaynağın + ucu -> Vn+, - ucu -> VIn-
  const analogSetup = { D1115: readAnalogSetup(program) };
  for (const ai of onboardAnalogs) {
    const ch = ai.index;
    const mode = getAnalogInputMode(analogSetup, ch);
    if (mode.unit === 'mA') {
      pushCurrentWires(pushConn, ai, mode.id === 'current4_20' ? '4–20 mA' : '0–20 mA');
      continue;
    }
    if (isLm35Channel(ai)) {
      pushLm35Wires(pushConn, ai);
      continue;
    }
    pushConn({
      id: `ai-vplus-${ch}`,
      category: 'analog',
      color: 'purple',
      colorLabel: 'Analog',
      fromModule: 'Analog kaynak (0–10V)',
      fromTerminal: '+ ucu',
      toModule: 'A/D',
      toTerminal: `V${ch}+`,
      deviceAddress: ai.address,
      deviceComment: ai.comment,
      description: ai.comment
        ? `${ai.comment} (${ai.address}). 0–10V gerilimin + ucu.`
        : `${ai.address} kanalı. 0–10V gerilimin + ucu.`,
      fromPinId: `src-plus-${ch}`,
      toPinId: `ad-V${ch}+`,
    });
    pushConn({
      id: `ai-vminus-${ch}`,
      category: 'analog',
      color: 'purple',
      colorLabel: 'Analog',
      fromModule: 'Analog kaynak (0–10V)',
      fromTerminal: '− ucu',
      toModule: 'A/D',
      toTerminal: `VI${ch}-`,
      deviceAddress: ai.address,
      deviceComment: ai.comment,
      description: `${ai.address} kanalının − (ortak) ucu.`,
      fromPinId: `src-minus-${ch}`,
      toPinId: `ad-VI${ch}-`,
    });
  }

  return {
    projectName: program.projectName,
    model: program.model,
    usedInputs,
    usedOutputs,
    usedAnalogChannels,
    expansionDevices,
    connections,
    needsInputPower,
    needsOutputPower,
    needsAnalogWiring,
    modelMismatchWarning,
    hardwareNotice: HARDWARE_VERIFICATION_NOTICE,
    panelNotes: PANEL_NOTES,
  };
}
