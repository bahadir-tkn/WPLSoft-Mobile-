/**
 * WPLSoft "Mevcut Değer Girişi" penceresindeki değer biçimleri:
 * K (ondalık), H (onaltılık) veya B (ikilik); ön ek yazılmazsa ondalık kabul edilir.
 */
export type MonitorValueResult = { ok: true; value: number } | { ok: false; error: string };

export function parseMonitorValue(text: string, bits: 16 | 32): MonitorValueResult {
  const match = /^(?:(K?)([+-]?\d+)|H([0-9A-F]+)|B([01]+))$/.exec(text.trim().toUpperCase());
  if (!match) {
    return { ok: false, error: 'Değer K (ondalık), H (onaltılık) veya B (ikilik) biçiminde olmalıdır (örn. 150, K-20, H0E19, B1010).' };
  }
  const range = 2 ** bits;
  const min = -range / 2;
  if (match[2] !== undefined) {
    const value = Number.parseInt(match[2], 10);
    if (value < min || value > -min - 1) {
      return { ok: false, error: `${bits} bit değer ${min} ile ${-min - 1} arasında olmalıdır.` };
    }
    return { ok: true, value };
  }
  const raw = match[3] !== undefined ? Number.parseInt(match[3], 16) : Number.parseInt(match[4], 2);
  if (raw >= range) {
    return { ok: false, error: `Değer ${bits} bite sığmıyor.` };
  }
  // En yüksek bit işaret bitidir (HFFFF = -1).
  return { ok: true, value: raw >= -min ? raw - range : raw };
}

export type MonitorValueBase = 'K' | 'H' | 'B';

/** Değeri seçilen tabanda, ön ek olmadan yazar (H ve B işaretsiz ikili gösterimdir). */
export function formatMonitorValue(value: number, base: MonitorValueBase, bits: 16 | 32): string {
  if (base === 'K') return String(value);
  const unsigned = value < 0 ? value + 2 ** bits : value;
  return unsigned.toString(base === 'H' ? 16 : 2).toUpperCase();
}
