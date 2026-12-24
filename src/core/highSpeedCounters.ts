/**
 * Yüksek hızlı sayıcılar C233–C254 (kitap Çizelge 4.3, kılavuz Bölüm 2.12).
 *
 * Bu sayıcılar DCNT satırının darbesini değil, sabit X girişlerinin kenarlarını sayar; DCNT satırı
 * yalnızca sayıcıyı etkinleştirir. Yön/sıfırlama girişleri ve özel röleler sayıcıya göre değişir.
 */
export type HighSpeedCounterSpec =
  /** Tek giriş; yön M12xx rölesiyle seçilir (ON = aşağı) */
  | { type: 'single'; pulse: string }
  /** Yalnızca yukarı sayar; donanım sıfırlaması M12xx ON ile kapatılır */
  | { type: 'upOnly'; pulse: string; reset: string }
  /** Darbe + yön girişi (yön ON = aşağı) */
  | { type: 'direction'; pulse: string; direction: string; reset?: string }
  /** Ayrı yukarı ve aşağı sayma girişleri */
  | { type: 'upDown'; up: string; down: string; reset?: string }
  /** A/B fazlı; D1022 ile 1 / 2 / 4 kat */
  | { type: 'phase'; a: string; b: string; reset?: string };

const HIGH_SPEED_COUNTERS: Readonly<Record<string, HighSpeedCounterSpec>> = {
  C233: { type: 'phase', a: 'X4', b: 'X5' },
  C234: { type: 'phase', a: 'X6', b: 'X7' },
  C235: { type: 'single', pulse: 'X0' },
  C236: { type: 'single', pulse: 'X1' },
  C237: { type: 'single', pulse: 'X2' },
  C238: { type: 'single', pulse: 'X3' },
  C239: { type: 'single', pulse: 'X4' },
  C240: { type: 'single', pulse: 'X5' },
  C241: { type: 'single', pulse: 'X6' },
  C242: { type: 'single', pulse: 'X7' },
  C243: { type: 'upOnly', pulse: 'X0', reset: 'X1' },
  C244: { type: 'upOnly', pulse: 'X2', reset: 'X3' },
  C245: { type: 'direction', pulse: 'X0', direction: 'X1' },
  C246: { type: 'direction', pulse: 'X0', direction: 'X1', reset: 'X4' },
  C247: { type: 'upDown', up: 'X0', down: 'X1' },
  C248: { type: 'upDown', up: 'X0', down: 'X1', reset: 'X4' },
  C249: { type: 'direction', pulse: 'X2', direction: 'X3' },
  C250: { type: 'direction', pulse: 'X2', direction: 'X3', reset: 'X5' },
  C251: { type: 'phase', a: 'X0', b: 'X1' },
  C252: { type: 'phase', a: 'X0', b: 'X1', reset: 'X4' },
  C253: { type: 'phase', a: 'X2', b: 'X3' },
  C254: { type: 'phase', a: 'X2', b: 'X3', reset: 'X5' },
};

export function getHighSpeedCounter(address: string): HighSpeedCounterSpec | undefined {
  return HIGH_SPEED_COUNTERS[address];
}

/** Sayıcının kullandığı fiziksel girişler (bağlantı şeması için). */
export function highSpeedCounterInputs(address: string): string[] {
  const spec = getHighSpeedCounter(address);
  if (!spec) return [];
  return Object.entries(spec)
    .filter(([key]) => key !== 'type')
    .map(([, input]) => input as string);
}

/**
 * İki tarama arasındaki giriş değişiminden sayma miktarını hesaplar.
 * @param was Bir önceki taramadaki giriş değeri
 * @param now Bu taramadaki giriş değeri
 * @param relayDown Sayıcının M12xx yön rölesi ON (aşağı say)
 * @param multiplier D1022: A/B fazlı sayıcıda 1, 2 veya 4 kat (diğer değerler 4 kabul edilir)
 */
export function highSpeedCountDelta(
  spec: HighSpeedCounterSpec,
  was: (input: string) => boolean,
  now: (input: string) => boolean,
  relayDown: boolean,
  multiplier: number
): number {
  const rose = (input: string) => now(input) && !was(input);
  switch (spec.type) {
    case 'single':
      return rose(spec.pulse) ? (relayDown ? -1 : 1) : 0;
    case 'upOnly':
      return rose(spec.pulse) ? 1 : 0;
    case 'direction':
      return rose(spec.pulse) ? (now(spec.direction) ? -1 : 1) : 0;
    case 'upDown':
      return (rose(spec.up) ? 1 : 0) - (rose(spec.down) ? 1 : 0);
    case 'phase': {
      const aChanged = now(spec.a) !== was(spec.a);
      const bChanged = now(spec.b) !== was(spec.b);
      if (aChanged === bChanged) return 0;
      // A fazı öndeyken (A yükselir, B henüz 0) yukarı sayar.
      const forward = aChanged ? now(spec.a) !== now(spec.b) : now(spec.a) === now(spec.b);
      const step = forward ? 1 : -1;
      if (multiplier === 1) return aChanged && !now(spec.b) && now(spec.a) === forward ? step : 0;
      if (multiplier === 2) return aChanged ? step : 0;
      return step;
    }
  }
}
