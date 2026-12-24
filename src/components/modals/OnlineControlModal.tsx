import React, { useEffect, useState } from 'react';
import { Power, PowerOff, Sliders, X, Zap } from 'lucide-react';
import type { SimState } from '../../types/plc';
import { SPECIAL_RELAYS } from '../../core/plcModels';
import {
  defaultValueBits,
  formatFloatValue,
  readDeviceBit,
  readDeviceValue,
} from '../../core/deviceValues';
import { formatMonitorValue, parseMonitorValue, type MonitorValueBase } from '../../core/monitorValue';
import { getTimerTimeBaseMs } from '../../core/scanner';
import { shouldAutoFocusInput } from '../../core/clipboard';

export type OnlineTargetDescriptor =
  | {
      mode: 'bit';
      address: string;
      comment?: string;
    }
  | {
      mode: 'value';
      /** One or more editable D / T / C addresses referenced by the clicked Ladder element */
      addresses: string[];
      comment?: string;
    };

interface OnlineControlModalProps {
  target: OnlineTargetDescriptor | null;
  simState: SimState;
  registerFormats: Map<string, 'dword' | 'float'>;
  onSetInputBit: (address: string, value: boolean) => void;
  onSetRelayBit: (address: string, value: boolean) => void;
  onPulseBit: (address: string) => void;
  onSetRegisterValue: (address: string, value: number, bits: 16 | 32) => void;
  onSetTimerValue: (address: string, value: number) => void;
  onSetCounterValue: (address: string, value: number) => void;
  onNotify: (message: string) => void;
  onClose: () => void;
}

export const OnlineControlModal: React.FC<OnlineControlModalProps> = ({
  target,
  simState,
  registerFormats,
  onSetInputBit,
  onSetRelayBit,
  onPulseBit,
  onSetRegisterValue,
  onSetTimerValue,
  onSetCounterValue,
  onNotify,
  onClose,
}) => {
  const [selectedAddr, setSelectedAddr] = useState<string>('');
  const [valueInput, setValueInput] = useState<string>('0');
  const [error, setError] = useState<string | null>(null);
  const [bits, setBits] = useState<16 | 32>(16);
  const [base, setBase] = useState<MonitorValueBase>('K');

  /** Aygıtın canlı değerini seçilen gösterimle giriş kutusuna yazar. */
  const loadLiveValue = (address: string, nextBits: 16 | 32, nextBase: MonitorValueBase) => {
    const live = readDeviceValue(simState, address, nextBits === 32 ? 'dword' : 'word');
    setSelectedAddr(address);
    setBits(nextBits);
    setBase(nextBase);
    setValueInput(formatMonitorValue(live, nextBase, nextBits));
    setError(null);
  };

  useEffect(() => {
    if (!target) return;
    if (target.mode === 'value' && target.addresses.length > 0) {
      const first = target.addresses[0];
      loadLiveValue(first, defaultValueBits(first, registerFormats), 'K');
    }
    // Only reset draft when opening a new target
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, target]);

  if (!target) return null;

  if (target.mode === 'bit') {
    const addr = target.address.trim().toUpperCase();
    const isInput = addr.startsWith('X');
    const isRelay = addr.startsWith('M') || addr.startsWith('S');
    const isReadOnly =
      (!isInput && !isRelay) || (isRelay && Boolean(SPECIAL_RELAYS[addr]?.readOnly));
    const currentOn = readDeviceBit(simState, addr);

    const handleSet = (val: boolean) => {
      if (isReadOnly) return;
      if (isInput) onSetInputBit(addr, val);
      else if (isRelay) onSetRelayBit(addr, val);
      onNotify(`${addr} → ${val ? 'ON (1)' : 'OFF (0)'} olarak ayarlandı.`);
      onClose();
    };

    const handlePulse = () => {
      if (isReadOnly) return;
      onPulseBit(addr);
      onClose();
    };

    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="online-bit-ctrl-title"
        data-testid="online-control-modal"
        className="fixed inset-0 z-50 bg-[#0F172A]/40 flex items-center justify-center p-4 [@media(max-height:500px)]:p-1!"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div className="w-full max-w-sm bg-white border border-[#BFC7D5] rounded shadow-xl overflow-hidden">
          <div className="bg-[#0B4EA2] text-white px-4 py-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Zap className="w-4 h-4 shrink-0" aria-hidden="true" />
              <h2 id="online-bit-ctrl-title" className="text-sm font-semibold truncate">
                Simülasyon Kontak Kontrolü · <span className="font-mono">{addr}</span>
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Kontrol penceresini kapat"
              className="p-1 rounded hover:bg-white/15 cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="p-4 space-y-3">
            <p className="text-[11px] text-[#475569]">
              Sanal simülasyon belleğini değiştirir (gerçek PLC bağlantısı değildir).
            </p>
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded border border-[#CBD2DC] bg-[#F8FAFC]">
              <div className="min-w-0">
                <div className="font-mono text-sm font-bold text-[#0F172A]">{addr}</div>
                {target.comment && (
                  <div className="text-xs text-[#475569] truncate">{target.comment}</div>
                )}
              </div>
              <span
                data-testid="online-bit-status"
                className={`px-2 py-0.5 rounded font-mono text-xs font-bold ${
                  currentOn
                    ? 'bg-[#DCFCE7] text-[#166534] border border-[#86EFAC]'
                    : 'bg-[#E2E8F0] text-[#475569]'
                }`}
              >
                {currentOn ? 'ON (1)' : 'OFF (0)'}
              </span>
            </div>

            {isReadOnly ? (
              <p className="text-xs text-[#475569] bg-[#FFFBEB] border border-[#FDE68A] rounded p-2.5 leading-relaxed">
                <strong className="font-mono text-[#92400E]">{addr}</strong> salt okunur özel röle veya program bobini tarafından sürülen çıkış olduğu için doğrudan zorlanamaz.
              </p>
            ) : (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="online-set-on-btn"
                    onClick={() => handleSet(true)}
                    className="h-10 px-3 rounded border border-[#00963F] bg-[#00C853] hover:bg-[#00B248] text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <Power className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Set On</span>
                  </button>
                  <button
                    type="button"
                    data-testid="online-set-off-btn"
                    onClick={() => handleSet(false)}
                    className="h-10 px-3 rounded border border-[#CBD2DC] bg-white hover:bg-[#F1F5F9] text-[#1E293B] text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                  >
                    <PowerOff className="w-3.5 h-3.5 text-[#DC2626]" aria-hidden="true" />
                    <span>Set Off</span>
                  </button>
                </div>

                <button
                  type="button"
                  data-testid="online-pulse-btn"
                  onClick={handlePulse}
                  className="w-full h-10 px-3 rounded border border-[#0B4EA2] bg-[#EEF4FC] hover:bg-[#DCE9FA] text-[#0B4EA2] text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Yükselen Kenar Pals (Anlık Tetikle)</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Value editor mode for D / T / C devices
  const activeAddr = selectedAddr || target.addresses[0];
  const liveVal = readDeviceValue(simState, activeAddr, bits === 32 ? 'dword' : 'word');
  const isTimer = activeAddr.startsWith('T');
  const isCounter = activeAddr.startsWith('C');
  const isFloat = registerFormats.get(activeAddr) === 'float';
  const timerBaseMs = isTimer ? getTimerTimeBaseMs(activeAddr) : null;
  // Zamanlayıcı ve 16 bit sayıcı değerleri negatif olamaz.
  const minValue = isTimer || (isCounter && bits === 16) ? 0 : -(2 ** (bits - 1));
  const maxValue = 2 ** (bits - 1) - 1;
  const parseDraft = () => {
    const text = valueInput.trim().toUpperCase();
    // Onaltılık tabanda B bir rakamdır; diğer tabanlarda ikilik ön ekidir.
    const hasPrefix = /^[KH]/.test(text) || (base !== 'H' && text.startsWith('B'));
    return parseMonitorValue(hasPrefix ? text : `${base}${text}`, bits);
  };

  const applyNumericValue = (value: number) => {
    if (value < minValue || value > maxValue) {
      setError(`Geçerli aralık: ${minValue} .. ${maxValue}`);
      return;
    }
    if (isTimer) onSetTimerValue(activeAddr, value);
    else if (isCounter) onSetCounterValue(activeAddr, value);
    else onSetRegisterValue(activeAddr, value, bits);
    onNotify(`${activeAddr} aktif değeri ${value} olarak değiştirildi.`);
    onClose();
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseDraft();
    if (parsed.ok) applyNumericValue(parsed.value);
    else setError(parsed.error);
  };

  const editDraft = (change: (value: number) => number) => {
    const parsed = parseDraft();
    const next = Math.max(minValue, Math.min(maxValue, change(parsed.ok ? parsed.value : liveVal)));
    setValueInput(formatMonitorValue(next, base, bits));
    setError(null);
  };

  const changeBase = (nextBase: MonitorValueBase) => {
    const parsed = parseDraft();
    setValueInput(formatMonitorValue(parsed.ok ? parsed.value : liveVal, nextBase, bits));
    setBase(nextBase);
    setError(null);
  };

  const canChooseBits = activeAddr.startsWith('D');
  const segmentClass = (active: boolean) =>
    `h-7 px-2.5 rounded border font-mono text-xs font-bold cursor-pointer disabled:cursor-default disabled:opacity-60 ${
      active
        ? 'border-[#0B4EA2] bg-[#0B4EA2] text-white'
        : 'border-[#CBD2DC] bg-white text-[#334155] hover:bg-[#F1F5F9]'
    }`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="online-val-ctrl-title"
      data-testid="online-value-modal"
      className="fixed inset-0 z-50 bg-[#0F172A]/40 flex items-center justify-center p-4 [@media(max-height:500px)]:p-1!"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-sm bg-white border border-[#BFC7D5] rounded shadow-xl overflow-hidden">
        <div className="bg-[#0B4EA2] text-white px-4 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sliders className="w-4 h-4 shrink-0" aria-hidden="true" />
            <h2 id="online-val-ctrl-title" className="text-sm font-semibold truncate">
              Simülasyon Değerini Değiştir · <span className="font-mono">{activeAddr}</span>
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Değer değiştirme penceresini kapat"
            className="p-1 rounded hover:bg-white/15 cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3">
          <p className="text-[11px] text-[#475569]">
            Sanal simülasyon belleğini değiştirir (gerçek PLC bağlantısı değildir).
          </p>
          {target.addresses.length > 1 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {target.addresses.map((addr) => (
                <button
                  key={addr}
                  type="button"
                  onClick={() => loadLiveValue(addr, defaultValueBits(addr, registerFormats), base)}
                  className={`h-7 px-2.5 rounded border font-mono text-xs font-bold cursor-pointer ${
                    addr === activeAddr
                      ? 'border-[#0B4EA2] bg-[#0B4EA2] text-white'
                      : 'border-[#CBD2DC] bg-white text-[#334155] hover:bg-[#F1F5F9]'
                  }`}
                >
                  {addr}
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 px-3 py-2 rounded border border-[#CBD2DC] bg-[#F8FAFC] text-xs">
            <div>
              <span className="font-mono font-bold text-[#0F172A]">{activeAddr}</span>
              {timerBaseMs && (
                <span className="ml-1.5 font-mono text-[11px] text-[#0B4EA2]">
                  ({timerBaseMs}ms taban)
                </span>
              )}
              {target.comment && (
                <div className="text-[11px] text-[#475569]">{target.comment}</div>
              )}
            </div>
            <div className="font-mono font-bold text-[#007A33] tabular-nums text-right">
              <div data-testid="online-value-live">Şu an: {liveVal}</div>
              {isFloat && (
                <div className="text-[11px]">
                  Float: {formatFloatValue(readDeviceValue(simState, activeAddr, 'float'))}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label
                htmlFor="online-value-input"
                className="block text-xs font-semibold text-[#334155]"
              >
                Yeni Değer
              </label>
              <div className="flex items-center gap-2">
                <div role="group" aria-label="Değer genişliği" className="flex gap-1">
                  {([16, 32] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      data-testid={`online-value-bits-${option}`}
                      aria-pressed={bits === option}
                      disabled={!canChooseBits && bits !== option}
                      onClick={() => loadLiveValue(activeAddr, option, base)}
                      className={segmentClass(bits === option)}
                    >
                      {option} bit
                    </button>
                  ))}
                </div>
                <div role="group" aria-label="Sayı tabanı" className="flex gap-1">
                  {(
                    [
                      ['K', 'Ondalık'],
                      ['H', 'Onaltılık'],
                      ['B', 'İkilik'],
                    ] as const
                  ).map(([option, label]) => (
                    <button
                      key={option}
                      type="button"
                      data-testid={`online-value-base-${option}`}
                      aria-pressed={base === option}
                      title={label}
                      aria-label={label}
                      onClick={() => changeBase(option)}
                      className={segmentClass(base === option)}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <input
              id="online-value-input"
              type="text"
              inputMode={base === 'H' ? 'text' : 'numeric'}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              data-testid="online-value-input"
              value={valueInput}
              onChange={(e) => {
                setValueInput(e.target.value);
                if (error) setError(null);
              }}
              autoFocus={shouldAutoFocusInput()}
              className="w-full h-9 px-3 rounded border border-[#B8C2D1] font-mono text-sm font-bold text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0B4EA2]/30 focus:border-[#0B4EA2]"
            />
            {error && <p className="text-[11px] text-[#B91C1C] font-medium">{error}</p>}
          </div>

          <div className="grid grid-cols-6 gap-1.5">
            {(
              [
                ['-10', (v: number) => v - 10],
                ['-1', (v: number) => v - 1],
                ['0', () => 0],
                ['+1', (v: number) => v + 1],
                ['+10', (v: number) => v + 10],
                ['±', (v: number) => -v],
              ] as const
            ).map(([label, change]) => (
              <button
                key={label}
                type="button"
                aria-label={label === '±' ? 'İşareti değiştir' : undefined}
                onClick={() => editDraft(change)}
                className="h-8 rounded border border-[#CBD2DC] bg-[#F8FAFC] hover:bg-[#EDF2F8] font-mono text-xs font-semibold text-[#334155] cursor-pointer"
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="h-9 px-3.5 rounded border border-[#C5CDD9] bg-white hover:bg-[#EDF2F8] text-xs font-medium text-[#334155] cursor-pointer"
            >
              Vazgeç
            </button>
            <button
              type="submit"
              data-testid="online-value-apply-btn"
              className="h-9 px-4 rounded bg-[#0B4EA2] hover:bg-[#073878] text-white text-xs font-semibold cursor-pointer"
            >
              Değeri Uygula
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
