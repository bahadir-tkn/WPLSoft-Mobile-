import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  InputSwitchMode,
  LadderProgram,
  SimSpeedMultiplier,
  SimState,
} from '../types/plc';
import {
  ALL_OCTAL_INPUTS,
  SPECIAL_RELAYS,
} from '../core/plcModels';
import {
  createInitialSimState,
  enterStopState,
  executeScanCycle,
  getTimerTimeBaseMs,
  runScans,
  setRtcEpoch,
  stoppedContactStates,
  writeDoubleWord,
} from '../core/scanner';
import { isWideCounter } from '../core/addressing';

const SCAN_INTERVAL_MS = 20;
const MAX_DELTA_MS = 250;
/** Bir ekran adımında taramalara ayrılan en uzun süre (telefonda arayüz akıcı kalsın) */
const SCAN_BUDGET_MS = 12;
/** WPLSoft "RTC Sıfırla": 01.01.2000 00:00:00 */
const RTC_RESET_EPOCH = new Date(2000, 0, 1).getTime();

function createDefaultInputModes(): Record<string, InputSwitchMode> {
  const modes: Record<string, InputSwitchMode> = {};
  for (const addr of ALL_OCTAL_INPUTS) {
    modes[addr] = 'toggle';
  }
  return modes;
}

export function usePlcSimulator(
  program: LadderProgram,
  isOnline: boolean,
  setIsOnline: (online: boolean) => void,
  onNotify: (message: string) => void
) {
  const [simState, setSimState] = useState<SimState>(() => createInitialSimState());
  const [inputModes, setInputModes] = useState<Record<string, InputSwitchMode>>(() =>
    createDefaultInputModes()
  );
  const [speedMultiplier, setSpeedMultiplierState] = useState<SimSpeedMultiplier>(1);
  const [isMonitorOpen, setIsMonitorOpen] = useState(false);
  // STOP: program çalışmaz, çıkışlar kapalı. Duraklatma (Tek Adım): son taramanın değerleri korunur.
  const isPaused = !simState.running && simState.scanCount > 0;

  const programRef = useRef(program);
  const speedRef = useRef<SimSpeedMultiplier>(1);
  const lastTickRef = useRef<number>(0);
  const pulseTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const timersMap = pulseTimersRef.current;
    return () => {
      for (const tid of timersMap.values()) {
        window.clearTimeout(tid);
      }
      timersMap.clear();
    };
  }, []);

  useEffect(() => {
    programRef.current = program;
  }, [program]);

  const setSpeedMultiplier = useCallback(
    (nextSpeed: SimSpeedMultiplier) => {
      speedRef.current = nextSpeed;
      setSpeedMultiplierState(nextSpeed);
      onNotify(`Simülasyon zaman hızı ${nextSpeed}x olarak ayarlandı.`);
    },
    [onNotify]
  );

  // Real-time 20ms scan cycle using performance.now() delta-time for drift-free 100ms timers & RTC.
  // Automatically pauses ticks when mobile tab/PWA is backgrounded (iOS/Android battery protection).
  useEffect(() => {
    if (!isOnline || !simState.running) return;

    let timerId: number | null = null;

    const startLoop = () => {
      if (timerId !== null || document.hidden) return;
      lastTickRef.current = performance.now();
      timerId = window.setInterval(() => {
        if (document.hidden) return;
        const now = performance.now();
        const rawDelta = now - lastTickRef.current;
        lastTickRef.current = now;
        const safeDelta = Math.min(MAX_DELTA_MS, Math.max(0, rawDelta));

        setSimState((prev) => {
          if (!prev.running) return prev;
          return runScans(
            programRef.current,
            prev,
            safeDelta,
            speedRef.current,
            SCAN_BUDGET_MS
          );
        });
      }, SCAN_INTERVAL_MS);
    };

    const stopLoop = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopLoop();
      } else {
        lastTickRef.current = performance.now();
        startLoop();
      }
    };

    startLoop();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      stopLoop();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isOnline, simState.running]);

  const enterOnline = useCallback(
    (hasCompileErrors: boolean, overrideProgram?: LadderProgram): boolean => {
      if (hasCompileErrors) {
        onNotify(
          'Derleme hatası varken simülasyon başlatılamaz. Önce IL panelindeki hataları giderin.'
        );
        return false;
      }

      const targetProgram = overrideProgram ?? programRef.current;
      programRef.current = targetProgram;

      const fresh = createInitialSimState();
      // Execute initial Scan #1 (M1002 = ON, M1003 = OFF) immediately so rails and initial contacts light up on first frame
      const scannedFirst = executeScanCycle(
        targetProgram,
        { ...fresh, running: true },
        0,
        speedRef.current
      );

      lastTickRef.current = performance.now();
      setSimState({ ...scannedFirst, running: true });
      setIsOnline(true);
      setIsMonitorOpen(true);
      onNotify(
        'Sanal PLC Simülasyonu (RUN) başlatıldı — gerçek PLC bağlantısı değildir. Düzenleme kilitlendi.'
      );
      return true;
    },
    [onNotify, setIsOnline]
  );

  const exitOnline = useCallback(() => {
    for (const tid of pulseTimersRef.current.values()) {
      window.clearTimeout(tid);
    }
    pulseTimersRef.current.clear();
    setIsOnline(false);
    setIsMonitorOpen(false);
    speedRef.current = 1;
    setSpeedMultiplierState(1);
    setSimState(createInitialSimState());
    onNotify('Simülasyon durduruldu; Düzenleme Moduna dönüldü.');
  }, [onNotify, setIsOnline]);

  const setRunning = useCallback(
    (nextRunning: boolean) => {
      if (!isOnline) return;
      if (nextRunning) {
        lastTickRef.current = performance.now();
        setSimState((prev) => ({ ...prev, running: true }));
        onNotify('PLC RUN moduna alındı (20ms tarama döngüsü aktif).');
      } else {
        setSimState((prev) => enterStopState(prev, programRef.current));
        onNotify(
          'PLC STOP moduna alındı: çıkışlar kapandı, kalıcı olmayan bellek silindi. Değerleri dondurup incelemek için Tek Adım kullanın.'
        );
      }
    },
    [isOnline, onNotify]
  );

  const singleStep = useCallback(() => {
    if (!isOnline) return;
    setSimState((prev) =>
      executeScanCycle(
        programRef.current,
        { ...prev, running: false },
        SCAN_INTERVAL_MS,
        speedRef.current
      )
    );
  }, [isOnline]);

  const resetMemory = useCallback(() => {
    if (!isOnline) return;
    setSimState(enterStopState(createInitialSimState(), programRef.current));
    onNotify('PLC belleği sıfırlandı (STOP). M1002 ilk tarama palsi yeniden hazır.');
  }, [isOnline, onNotify]);

  /** Aygıt değerini değiştirir; STOP konumunda kontakların yeşil/gri durumu da yenilenir. */
  const updateDevices = useCallback((change: (state: SimState) => SimState) => {
    setSimState((prev) => {
      const next = change(prev);
      if (next === prev || next.running || next.scanCount > 0) return next;
      return { ...next, conductingCells: stoppedContactStates(programRef.current, next) };
    });
  }, []);

  const setInputBit = useCallback((address: string, value: boolean) => {
    const norm = address.trim().toUpperCase();
    updateDevices((prev) => {
      if (prev.inputs[norm] === value) return prev;
      return {
        ...prev,
        inputs: {
          ...prev.inputs,
          [norm]: value,
        },
      };
    });
  }, [updateDevices]);

  const toggleInputBit = useCallback((address: string) => {
    const norm = address.trim().toUpperCase();
    updateDevices((prev) => ({
      ...prev,
      inputs: {
        ...prev.inputs,
        [norm]: !prev.inputs[norm],
      },
    }));
  }, [updateDevices]);

  const setInputMode = useCallback((address: string, mode: InputSwitchMode) => {
    const norm = address.trim().toUpperCase();
    setInputModes((prev) => ({ ...prev, [norm]: mode }));
    if (mode === 'momentary') {
      // Ensure momentary push button starts released (OFF)
      updateDevices((prev) => ({
        ...prev,
        inputs: {
          ...prev.inputs,
          [norm]: false,
        },
      }));
    }
  }, [updateDevices]);

  const setRelayBit = useCallback((address: string, value: boolean) => {
    const norm = address.trim().toUpperCase();
    if (SPECIAL_RELAYS[norm]?.readOnly) return;
    updateDevices((prev) => ({
      ...prev,
      relays: {
        ...prev.relays,
        [norm]: value,
      },
    }));
  }, [updateDevices]);

  const toggleRelayBit = useCallback((address: string) => {
    const norm = address.trim().toUpperCase();
    if (SPECIAL_RELAYS[norm]?.readOnly) return;
    updateDevices((prev) => ({
      ...prev,
      relays: {
        ...prev.relays,
        [norm]: !prev.relays[norm],
      },
    }));
  }, [updateDevices]);

  /**
   * X / M / S bitine 0 → 1 → 0 tetik verir. RUN'da 120 ms ON kalır, duraklatmada iki taramalık
   * kenar yürütülür; STOP'ta program çalışmadığı için yalnızca bit değişir.
   */
  const pulseBit = useCallback(
    (address: string) => {
      const norm = address.trim().toUpperCase();
      const prefix = norm[0];
      if (prefix !== 'X' && prefix !== 'M' && prefix !== 'S') return;
      if (prefix === 'M' && SPECIAL_RELAYS[norm]?.readOnly) return;

      const existingTimer = pulseTimersRef.current.get(norm);
      if (existingTimer !== undefined) window.clearTimeout(existingTimer);

      const setTarget = (s: SimState, val: boolean): SimState =>
        prefix === 'X'
          ? { ...s, inputs: { ...s.inputs, [norm]: val } }
          : { ...s, relays: { ...s.relays, [norm]: val } };

      updateDevices((prev) => {
        const turnedOn = setTarget(prev, true);
        if (!prev.running && prev.scanCount === 0) return turnedOn;
        if (prev.running) {
          // Kenar ilk karede görülsün diye bit ON iken hemen bir tarama yürütülür.
          return executeScanCycle(programRef.current, turnedOn, 0, speedRef.current);
        }
        const afterOn = executeScanCycle(programRef.current, turnedOn, SCAN_INTERVAL_MS, speedRef.current);
        return executeScanCycle(programRef.current, setTarget(afterOn, false), 0, speedRef.current);
      });
      pulseTimersRef.current.set(
        norm,
        window.setTimeout(() => {
          pulseTimersRef.current.delete(norm);
          updateDevices((cur) => (cur.running || cur.scanCount === 0 ? setTarget(cur, false) : cur));
        }, 120)
      );
      onNotify(`${norm} için yükselen kenar palsi (anlık tetik) uygulandı.`);
    },
    [onNotify, updateDevices]
  );

  /** D registerına 16 bit veya D, D+1 çiftine 32 bit değer yazar. */
  const setRegisterValue = useCallback(
    (address: string, value: number, bits: 16 | 32 = 16) => {
      const norm = address.trim().toUpperCase();
      if (!Number.isFinite(value)) return;
      const limit = 2 ** (bits - 1);
      const clamped = Math.max(-limit, Math.min(limit - 1, Math.trunc(value)));
      updateDevices((prev) => ({
        ...prev,
        registers:
          bits === 32
            ? writeDoubleWord(prev.registers, norm, clamped)
            : { ...prev.registers, [norm]: clamped },
      }));
    },
    [updateDevices]
  );

  const setTimerValue = useCallback(
    (address: string, value: number) => {
      const norm = address.trim().toUpperCase();
      if (!norm.startsWith('T') || !Number.isFinite(value)) return;
      const clamped = Math.max(0, Math.min(32767, Math.trunc(value)));
      updateDevices((prev) => {
        const existing = prev.timers[norm];
        const preset = existing?.presetValue ?? 0;
        return {
          ...prev,
          timers: {
            ...prev.timers,
            [norm]: {
              currentValue: clamped,
              presetValue: preset,
              accumulatedMs: clamped * getTimerTimeBaseMs(norm),
              coilEnergized: existing?.coilEnergized ?? false,
              done: preset > 0 ? clamped >= preset : (existing?.done ?? false),
            },
          },
        };
      });
    },
    [updateDevices]
  );

  const setCounterValue = useCallback(
    (address: string, value: number) => {
      const norm = address.trim().toUpperCase();
      if (!norm.startsWith('C') || !Number.isFinite(value)) return;
      const wide = isWideCounter(norm);
      const clamped = wide
        ? Math.max(-2147483648, Math.min(2147483647, Math.trunc(value)))
        : Math.max(0, Math.min(32767, Math.trunc(value)));
      updateDevices((prev) => {
        const existing = prev.counters[norm];
        const preset = existing?.presetValue ?? 0;
        return {
          ...prev,
          counters: {
            ...prev.counters,
            [norm]: {
              currentValue: clamped,
              presetValue: preset,
              previousInput: existing?.previousInput ?? false,
              done: existing && (wide || preset > 0) ? clamped >= preset : (existing?.done ?? false),
            },
          },
        };
      });
    },
    [updateDevices]
  );

  const syncRtcNow = useCallback(() => {
    updateDevices((prev) => setRtcEpoch(prev, Date.now()));
    onNotify('SX2 RTC saati (D1313–D1319) sistem saatine eşitlendi.');
  }, [onNotify, updateDevices]);

  const shiftRtcSeconds = useCallback(
    (deltaSeconds: number) => {
      updateDevices((prev) => setRtcEpoch(prev, prev.rtcEpochMs + deltaSeconds * 1000));
    },
    [updateDevices]
  );

  /** RTC'yi elle girilen tarih ve saate ayarlar; değer verilmezse fabrika başlangıcına döndürür. */
  const setRtcTime = useCallback(
    (epochMs?: number) => {
      updateDevices((prev) => setRtcEpoch(prev, epochMs ?? RTC_RESET_EPOCH));
      onNotify(
        epochMs === undefined
          ? 'SX2 RTC saati sıfırlandı (01.01.2000 00:00:00).'
          : 'SX2 RTC saati girilen tarih ve saate ayarlandı.'
      );
    },
    [onNotify, updateDevices]
  );

  return {
    isOnline,
    simState,
    isPaused,
    inputModes,
    speedMultiplier,
    setSpeedMultiplier,
    isMonitorOpen,
    setIsMonitorOpen,
    enterOnline,
    exitOnline,
    setRunning,
    singleStep,
    resetMemory,
    setInputBit,
    toggleInputBit,
    setInputMode,
    setRelayBit,
    toggleRelayBit,
    pulseBit,
    setRegisterValue,
    setTimerValue,
    setCounterValue,
    syncRtcNow,
    shiftRtcSeconds,
    setRtcTime,
  };
}
