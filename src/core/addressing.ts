import type { AddressRole, DevicePrefix, PlcModelId } from '../types/plc';
import { PLC_MODELS, SPECIAL_RELAYS } from './plcModels';

export interface ParsedAddress {
  raw: string;
  normalized: string;
  prefix: DevicePrefix;
  numericText: string;
  /** Decimal value (for X/Y this is the base-10 value of the octal index, e.g. X10 -> 8) */
  numericValue: number;
  isOctal: boolean;
  isSpecialRelay: boolean;
}

export interface AddressValidationResult {
  valid: boolean;
  parsed?: ParsedAddress;
  error?: string;
  warning?: string;
  ioZone?: 'onboard' | 'expansion' | 'internal' | 'special' | 'constant';
}

const VALID_PREFIXES = new Set<string>(['X', 'Y', 'M', 'S', 'T', 'C', 'D', 'K', 'F']);

/** 32 bit sayıcıların (DCNT) ilk numarası */
export const FIRST_WIDE_COUNTER = 200;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

/** Bit aygıtları (X, Y, M, S) yalnızca bu rollerde kullanılabilir; diğer roller kelime (word) bekler. */
const BIT_DEVICE_ROLES = new Set<AddressRole>(['any', 'bit_contact', 'bit_coil', 'rst_target']);
const TIMER_ROLES = new Set<AddressRole>(['any', 'bit_contact', 'rst_target', 'timer', 'word_source', 'word_dest_tc']);
const COUNTER_ROLES = new Set<AddressRole>([
  'any',
  'bit_contact',
  'rst_target',
  'counter',
  'counter16',
  'counter32',
  'word_source',
  'word_dest_tc',
  'dword_source',
  'dword_dest',
]);
const CONSTANT_ROLES = new Set<AddressRole>(['any', 'preset', 'preset32', 'word_source', 'dword_source']);
/** D registerının tek başına kullanılamadığı roller */
const NON_REGISTER_ROLES = new Set<AddressRole>([
  'bit_contact',
  'bit_coil',
  'timer',
  'counter',
  'counter16',
  'counter32',
]);
/** Çift / dörtlü register kullanan roller ve kapladıkları register sayısı */
const REGISTER_SPAN: Partial<Record<AddressRole, number>> = {
  float_source: 2,
  preset32: 2,
  dword_source: 2,
  dword_dest: 2,
  dword_reg: 2,
  qword_reg: 4,
};

/** C200–C254: DCNT ile kullanılan 32 bit yukarı/aşağı sayıcılar */
export function isWideCounter(address: string): boolean {
  const m = /^C(\d+)$/.exec(address.trim().toUpperCase());
  return m !== null && Number.parseInt(m[1], 10) >= FIRST_WIDE_COUNTER;
}

/**
 * Converts a decimal index (0..15) into Delta octal notation string ('0'..'7', '10'..'17').
 */
export function decimalToOctalText(decimalIndex: number): string {
  if (!Number.isInteger(decimalIndex) || decimalIndex < 0) {
    throw new RangeError(`Geçersiz sekizlik indeks: ${decimalIndex}`);
  }
  return decimalIndex.toString(8);
}

/**
 * Returns the next Delta octal address (e.g., X7 -> X10, Y16 -> Y17).
 * When modelId is omitted, defaults to the 16-point 0o17 limit for compatibility;
 * when provided, respects PLC_MODELS[modelId].maxOctalIo.
 */
export function nextOctalAddress(address: string, modelId?: PlcModelId): string | null {
  const effectiveModel: PlcModelId = modelId ?? 'DVP-14SS2';
  const result = validateAddress(address, 'any', effectiveModel);
  if (!result.valid || !result.parsed || !result.parsed.isOctal) {
    return null;
  }
  const limit = modelId ? PLC_MODELS[modelId].maxOctalIo : 0o17;
  const nextDec = result.parsed.numericValue + 1;
  if (nextDec > limit) {
    return null;
  }
  return `${result.parsed.prefix}${decimalToOctalText(nextDec)}`;
}

/**
 * Enumerates valid Delta octal addresses from X0/Y0 to X17/Y17.
 */
export function enumerateOctalAddresses(prefix: 'X' | 'Y', maxOctal = 0o17): string[] {
  const list: string[] = [];
  for (let i = 0; i <= maxOctal; i += 1) {
    list.push(`${prefix}${decimalToOctalText(i)}`);
  }
  return list;
}

/**
 * Offsets a normalized Delta device address (e.g. offsetAddress('D10', 1) -> 'D11', offsetAddress('Y7', 1) -> 'Y10').
 */
export function offsetDeviceAddress(address: string, offset: number): string | null {
  const trimmed = address.trim().toUpperCase();
  const prefix = trimmed[0];
  const rest = trimmed.slice(1);
  if (!prefix || !/^\d+$/.test(rest)) return null;

  if (prefix === 'X' || prefix === 'Y') {
    if (/[89]/.test(rest)) return null;
    const base = Number.parseInt(rest, 8);
    const next = base + offset;
    if (Number.isNaN(next) || next < 0) return null;
    return `${prefix}${next.toString(8)}`;
  }

  if (prefix === 'M' || prefix === 'S' || prefix === 'T' || prefix === 'C' || prefix === 'D') {
    const base = Number.parseInt(rest, 10);
    const next = base + offset;
    if (Number.isNaN(next) || next < 0) return null;
    return `${prefix}${next}`;
  }

  return null;
}

/**
 * Validates a ZRST S1 S2 zone reset pair (same writable prefix Y/M/S/T/C/D and S1 <= S2).
 * `allowMixedCounters` is only for loading older saved projects; the compiler still reports the range.
 */
export function validateZrstRange(
  startInput: string,
  endInput: string,
  modelId: PlcModelId = 'DVP-SX2',
  allowMixedCounters = false
): { valid: boolean; startNorm?: string; endNorm?: string; error?: string } {
  const resStart = validateAddress(startInput, 'rst_target', modelId);
  if (!resStart.valid || !resStart.parsed) {
    return { valid: false, error: `ZRST Başlangıç (S1): ${resStart.error}` };
  }
  const resEnd = validateAddress(endInput, 'rst_target', modelId);
  if (!resEnd.valid || !resEnd.parsed) {
    return { valid: false, error: `ZRST Bitiş (S2): ${resEnd.error}` };
  }
  if (resStart.parsed.prefix !== resEnd.parsed.prefix) {
    return {
      valid: false,
      error: `ZRST başlangıç (${resStart.parsed.normalized}) ve bitiş (${resEnd.parsed.normalized}) aygıt tipleri aynı olmalıdır.`,
    };
  }
  if (
    !allowMixedCounters &&
    resStart.parsed.prefix === 'C' &&
    isWideCounter(resStart.parsed.normalized) !== isWideCounter(resEnd.parsed.normalized)
  ) {
    return {
      valid: false,
      error: 'ZRST aralığında 16 bit (C0 – C199) ve 32 bit (C200 – C254) sayıcılar birlikte kullanılamaz.',
    };
  }
  if (resStart.parsed.numericValue > resEnd.parsed.numericValue) {
    return {
      valid: false,
      error: `ZRST başlangıç adresi (${resStart.parsed.normalized}), bitiş adresinden (${resEnd.parsed.normalized}) büyük olamaz.`,
    };
  }
  return {
    valid: true,
    startNorm: resStart.parsed.normalized,
    endNorm: resEnd.parsed.normalized,
  };
}

/**
 * Validates and normalizes a Delta DVP device address or K constant according to Delta octal & range rules.
 */
export function validateAddress(
  input: string,
  role: AddressRole = 'any',
  modelId: PlcModelId = 'DVP-14SS2'
): AddressValidationResult {
  const trimmed = input.trim().toUpperCase();
  if (!trimmed) {
    return {
      valid: false,
      error: 'Aygıt adresi boş bırakılamaz (örn. X0, Y0, M0, T0, C0, D0).',
    };
  }

  const prefix = trimmed[0];
  const rest = trimmed.slice(1);

  if (!VALID_PREFIXES.has(prefix)) {
    return {
      valid: false,
      error: `Geçersiz aygıt ön eki "${prefix}". Desteklenen ön ekler: X, Y, M, S, T, C, D, K, F.`,
    };
  }

  if (!rest) {
    return {
      valid: false,
      error: `"${prefix}" ön ekinden sonra geçerli bir adres numarası girilmelidir.`,
    };
  }

  const typedPrefix = prefix as DevicePrefix;
  const spec = PLC_MODELS[modelId];

  // Handle F 32-bit IEEE-754 floating-point constants (e.g. F10.000, F-2.5)
  if (typedPrefix === 'F') {
    // Kitaptaki yazım: F10,000 (ondalık virgül) = F10.000
    const floatText = rest.replace(',', '.');
    if (!/^-?\d+(\.\d+)?$/.test(floatText)) {
      return {
        valid: false,
        error: 'F kayan noktalı sabiti geçerli bir ondalık sayı olmalıdır (örn. F10.000 veya F-2.5).',
      };
    }
    const floatValue = Number.parseFloat(floatText);
    if (!Number.isFinite(floatValue)) {
      return {
        valid: false,
        error: 'F sabiti geçerli ve sonlu bir sayı olmalıdır.',
      };
    }
    if (role !== 'float_source' && role !== 'any') {
      return {
        valid: false,
        error: `F kayan noktalı sabiti (${trimmed}) yalnızca 32-bit float komutlarında (DMOVR, DADDR, DSUBR, DMULR, DDIVR, DESQR) kaynak olarak kullanılabilir.`,
      };
    }
    return {
      valid: true,
      ioZone: 'constant',
      parsed: {
        raw: input,
        normalized: `F${floatText}`,
        prefix: 'F',
        numericText: floatText,
        numericValue: floatValue,
        isOctal: false,
        isSpecialRelay: false,
      },
    };
  }

  // Handle K constants
  if (typedPrefix === 'K') {
    if (!/^-?\d+$/.test(rest)) {
      return {
        valid: false,
        error: 'K sabiti geçerli bir tam sayı olmalıdır (örn. K50 veya K-10).',
      };
    }
    const value = Number.parseInt(rest, 10);
    if (!CONSTANT_ROLES.has(role)) {
      return {
        valid: false,
        error:
          role === 'float_source'
            ? `32-bit kayan nokta komutlarında K sabiti yerine F sabiti (örn. F10.000) veya D register çifti kullanın.`
            : `K sabiti (${trimmed}) bu alan için kullanılamaz.`,
      };
    }
    if (role === 'preset') {
      if (value < 0 || value > 32767) {
        return {
          valid: false,
          error: 'Zamanlayıcı / Sayıcı K sabiti 0 ile 32767 arasında olmalıdır.',
        };
      }
    } else if (role === 'preset32' || role === 'dword_source') {
      if (value < INT32_MIN || value > INT32_MAX) {
        return {
          valid: false,
          error: `32-bit K sabiti ${INT32_MIN} ile ${INT32_MAX} arasında olmalıdır.`,
        };
      }
    } else if (value < -32768 || value > 32767) {
      return {
        valid: false,
        error: '16-bit K sabiti -32768 ile 32767 arasında olmalıdır.',
      };
    }

    return {
      valid: true,
      ioZone: 'constant',
      parsed: {
        raw: input,
        normalized: `K${value}`,
        prefix: 'K',
        numericText: String(value),
        numericValue: value,
        isOctal: false,
        isSpecialRelay: false,
      },
    };
  }

  // Non-K devices require unsigned digits
  if (!/^\d+$/.test(rest)) {
    return {
      valid: false,
      error: `"${trimmed}" adresinde geçersiz karakter bulunuyor. Yalnızca rakam kullanın.`,
    };
  }

  // Handle Octal X / Y inputs and outputs
  if (typedPrefix === 'X' || typedPrefix === 'Y') {
    if (/[89]/.test(rest)) {
      return {
        valid: false,
        error: `Delta PLC ${typedPrefix} adresleri sekizlik (octal) sistemdedir; 8 ve 9 rakamları kullanılamaz (${typedPrefix}7'den sonra ${typedPrefix}10 gelir).`,
      };
    }

    const octalValue = Number.parseInt(rest, 8);
    const maxOctal = spec.maxOctalIo;
    const maxOctalText = decimalToOctalText(maxOctal);
    if (Number.isNaN(octalValue) || octalValue < 0 || octalValue > maxOctal) {
      return {
        valid: false,
        error: `${typedPrefix} adresi ${spec.label} için sekizlik aralıkta ${typedPrefix}0 – ${typedPrefix}${maxOctalText} arasında olmalıdır.`,
      };
    }

    const canonicalNumber = decimalToOctalText(octalValue);
    const normalized = `${typedPrefix}${canonicalNumber}`;

    if ((role === 'bit_coil' || role === 'rst_target') && typedPrefix === 'X') {
      return {
        valid: false,
        error: `Fiziksel giriş (${normalized}) bobin (OUT/SET/RST) olarak sürülemez.`,
      };
    }
    if (!BIT_DEVICE_ROLES.has(role)) {
      return {
        valid: false,
        error: `${normalized} bu komut parametresi için uygun değildir.`,
      };
    }

    const isOnboard =
      typedPrefix === 'X'
        ? spec.onboardInputs.includes(normalized)
        : spec.onboardOutputs.includes(normalized);

    return {
      valid: true,
      ioZone: isOnboard ? 'onboard' : 'expansion',
      warning: isOnboard
        ? undefined
        : `${normalized}, ${spec.label} üzerinde genişleme (expansion) I/O modülü adresidir.`,
      parsed: {
        raw: input,
        normalized,
        prefix: typedPrefix,
        numericText: canonicalNumber,
        numericValue: octalValue,
        isOctal: true,
        isSpecialRelay: false,
      },
    };
  }

  // Decimal device parsing for M, T, C, D
  const decValue = Number.parseInt(rest, 10);

  if (typedPrefix === 'M') {
    const normalized = `M${decValue}`;
    const special = SPECIAL_RELAYS[normalized];
    const inStandardRange = decValue >= spec.relayRange.min && decValue <= spec.relayRange.max;

    if (!inStandardRange && !special) {
      return {
        valid: false,
        error: `Yardımcı röle adresi ${spec.label} için M${spec.relayRange.min} – M${spec.relayRange.max} aralığında veya özel röle (ör. M1000–M1022, M1067, M1068) olmalıdır.`,
      };
    }

    if (special && special.readOnly && (role === 'bit_coil' || role === 'rst_target')) {
      return {
        valid: false,
        error: `${normalized} (${special.name}) salt okunur özel röledir; bobin olarak sürülemez.`,
      };
    }

    if (!BIT_DEVICE_ROLES.has(role)) {
      return {
        valid: false,
        error: `${normalized} bu parametre alanı için uygun değildir.`,
      };
    }

    return {
      valid: true,
      ioZone: special ? 'special' : 'internal',
      parsed: {
        raw: input,
        normalized,
        prefix: 'M',
        numericText: String(decValue),
        numericValue: decValue,
        isOctal: false,
        isSpecialRelay: Boolean(special),
      },
    };
  }

  if (typedPrefix === 'S') {
    if (decValue < spec.stepRange.min || decValue > spec.stepRange.max) {
      return {
        valid: false,
        error: `Adım rölesi S${spec.stepRange.min} – S${spec.stepRange.max} aralığında olmalıdır.`,
      };
    }
    const normalized = `S${decValue}`;
    if (!BIT_DEVICE_ROLES.has(role)) {
      return {
        valid: false,
        error: `${normalized} adım rölesidir (bit); bu parametre alanı için uygun değildir.`,
      };
    }
    return {
      valid: true,
      ioZone: 'internal',
      parsed: {
        raw: input,
        normalized,
        prefix: 'S',
        numericText: String(decValue),
        numericValue: decValue,
        isOctal: false,
        isSpecialRelay: false,
      },
    };
  }

  if (typedPrefix === 'T') {
    if (decValue < spec.timerRange.min || decValue > spec.timerRange.max) {
      return {
        valid: false,
        error: `Zamanlayıcı adresi T${spec.timerRange.min} – T${spec.timerRange.max} aralığında olmalıdır.`,
      };
    }
    const normalized = `T${decValue}`;
    if (!TIMER_ROLES.has(role)) {
      return {
        valid: false,
        error: `${normalized} bu alan için kullanılamaz.`,
      };
    }
    return {
      valid: true,
      ioZone: 'internal',
      parsed: {
        raw: input,
        normalized,
        prefix: 'T',
        numericText: String(decValue),
        numericValue: decValue,
        isOctal: false,
        isSpecialRelay: false,
      },
    };
  }

  if (typedPrefix === 'C') {
    if (decValue < spec.counterRange.min || decValue > spec.counterRange.max) {
      return {
        valid: false,
        error: `Sayıcı adresi C${spec.counterRange.min} – C${spec.counterRange.max} aralığında olmalıdır.`,
      };
    }
    const normalized = `C${decValue}`;
    if (!COUNTER_ROLES.has(role)) {
      return {
        valid: false,
        error: `${normalized} bu alan için kullanılamaz.`,
      };
    }
    const wide = decValue >= FIRST_WIDE_COUNTER;
    if (wide && (role === 'counter16' || role === 'word_source' || role === 'word_dest_tc')) {
      return {
        valid: false,
        error:
          role === 'counter16'
            ? `${normalized} 32 bit sayıcıdır; CNT yerine DCNT komutunu kullanın (CNT: C0 – C199).`
            : `${normalized} 32 bit sayıcıdır (C200 – C254); 16 bit komutlarda kullanılamaz. 32 bit komut (DADD, DSUB, DINC…) kullanın.`,
      };
    }
    if (!wide && (role === 'counter32' || role === 'dword_source' || role === 'dword_dest')) {
      return {
        valid: false,
        error:
          role === 'counter32'
            ? `${normalized} 16 bit sayıcıdır; DCNT yerine CNT komutunu kullanın (DCNT: C200 – C254).`
            : `${normalized} 16 bit sayıcıdır; 32 bit komutlarda D register çifti veya C200 – C254 kullanın.`,
      };
    }
    return {
      valid: true,
      ioZone: 'internal',
      parsed: {
        raw: input,
        normalized,
        prefix: 'C',
        numericText: String(decValue),
        numericValue: decValue,
        isOctal: false,
        isSpecialRelay: false,
      },
    };
  }

  // D registers
  if (decValue < spec.registerRange.min || decValue > spec.registerRange.max) {
    return {
      valid: false,
      error: `Veri registerı D${spec.registerRange.min} – D${spec.registerRange.max} aralığında olmalıdır.`,
    };
  }
  const normalized = `D${decValue}`;
  if (NON_REGISTER_ROLES.has(role)) {
    return {
      valid: false,
      error: `${normalized} veri registerıdır; bit kontağı/bobini yerine karşılaştırma (LD=..LD<>) veya MOV ile kullanılmalıdır.`,
    };
  }
  const span = REGISTER_SPAN[role] ?? 1;
  if (decValue + span - 1 > spec.registerRange.max) {
    return {
      valid: false,
      error: `${normalized} bu komutta ${span} ardışık register kullanır (${normalized} – D${decValue + span - 1}); D${spec.registerRange.max} sınırını aşıyor.`,
    };
  }

  return {
    valid: true,
    ioZone: 'internal',
    parsed: {
      raw: input,
      normalized,
      prefix: 'D',
      numericText: String(decValue),
      numericValue: decValue,
      isOctal: false,
      isSpecialRelay: false,
    },
  };
}

/**
 * Komut satırını parçalara ayırır; operandlar boşluk veya virgülle ayrılabilir.
 * Kitaptaki ondalık virgüllü yazım (F10,000) tek operand olarak korunur.
 */
export function splitCommandTokens(text: string): string[] {
  return text
    .replace(/(\bF-?\d+),(?=\d)/gi, '$1.')
    .split(/[\s,]+/)
    .filter(Boolean);
}
