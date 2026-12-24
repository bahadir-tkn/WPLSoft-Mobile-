import React, { useMemo, useState } from 'react';
import {
  Check,
  Edit3,
  MessageSquarePlus,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CellElement,
  CompileResult,
  CursorPosition,
  LadderCellData,
  LadderProgram,
  SimState,
} from '../../types/plc';
import { LADDER_COIL_COLUMN } from '../../core/plcModels';
import { isWideCounter, offsetDeviceAddress } from '../../core/addressing';
import { formatFloatValue, readDeviceBit, readDeviceValue } from '../../core/deviceValues';
import { isOutputElement, primaryOutputAddress } from '../../core/instructionSet';
import { extractPrimaryAddress } from '../../core/ladderOperations';
import {
  branchWireKey,
  cellKey,
  leftWireKey,
} from '../../core/scanner';
import type { ZoomDensity } from '../layout/OnlineSimBar';
import { LadderCell } from './LadderCell';

interface LadderGridProps {
  program: LadderProgram;
  compileResult: CompileResult;
  cursor: CursorPosition;
  selectedCell: LadderCellData | null;
  isOnline: boolean;
  simState: SimState | null;
  zoomDensity: ZoomDensity;
  compactMode?: boolean;
  showQuickCmd?: boolean;
  onChangeZoom: (zoom: ZoomDensity) => void;
  onToggleQuickCmd?: () => void;
  onSelectCell: (pos: CursorPosition) => void;
  onActivateCell: (pos: CursorPosition) => void;
  onOnlineCellClick: (pos: CursorPosition) => void;
  onEditSelectedCell: () => void;
  onDeleteRung: (rungIndex: number) => void;
  onSetRungComment: (rungIndex: number, comment: string) => void;
}

function getElementComment(
  el: CellElement,
  deviceComments: Record<string, string>
): string | undefined {
  const primary = extractPrimaryAddress(el);
  if (primary === null || el.kind === 'STL') return undefined;
  return deviceComments[primary] ?? ('comment' in el ? el.comment : undefined);
}

/** Çevrimiçi izlemede hücrenin altında görünen canlı değer (WPLSoft izleme modu gibi). */
function getLiveValueBadge(
  el: CellElement,
  simState: SimState | null
): string | undefined {
  if (!simState) return undefined;

  if (el.kind === 'COMPARE') {
    const operand = el.operandA.trim().toUpperCase();
    return operand[0] === 'K' ? undefined : `${operand}=${readDeviceValue(simState, operand)}`;
  }
  if (!isOutputElement(el)) return undefined;

  const primary = primaryOutputAddress(el);
  const clock = (base: string) =>
    [4, 5, 6]
      .map((k) => String(readDeviceValue(simState, offsetDeviceAddress(base, k) ?? base)).padStart(2, '0'))
      .join(':');

  switch (el.kind) {
    case 'TMR':
    case 'CNT': {
      const rt = el.kind === 'TMR' ? simState.timers[primary] : simState.counters[primary];
      const format = isWideCounter(primary) ? 'dword' : 'word';
      const preset = rt?.presetValue ?? readDeviceValue(simState, el.preset.trim().toUpperCase(), format);
      return `${rt?.currentValue ?? 0}/${preset}`;
    }
    case 'ALT':
      return `${primary}=${readDeviceBit(simState, primary) ? 'ON' : 'OFF'}`;
    case 'CMP':
    case 'TZCP': {
      const symbols = el.kind === 'CMP' ? ['>', '=', '<'] : ['<', '=', '>'];
      const active = [0, 1, 2]
        .map((k) => offsetDeviceAddress(primary, k))
        .findIndex((address) => address !== null && readDeviceBit(simState, address));
      return active < 0
        ? `${primary}..OFF`
        : `${offsetDeviceAddress(primary, active)}(${symbols[active]})=ON`;
    }
    case 'MATH': {
      const wide = el.operator[0] === 'D' && el.operator !== 'DIV';
      const value = readDeviceValue(simState, primary, wide || el.operator === 'MUL' ? 'dword' : 'word');
      if (el.operator !== 'DIV' && el.operator !== 'DDIV') return `${primary}=${value}`;
      const remainder = offsetDeviceAddress(primary, wide ? 2 : 1);
      return `${primary}=${value} · r=${
        remainder ? readDeviceValue(simState, remainder, wide ? 'dword' : 'word') : 0
      }`;
    }
    case 'INCDEC': {
      const wide = el.operator.startsWith('DINC') || el.operator.startsWith('DDEC');
      return `${primary}=${readDeviceValue(simState, primary, wide ? 'dword' : 'word')}`;
    }
    case 'MOV':
      return `${primary}=${readDeviceValue(simState, primary)}`;
    case 'SQR':
      return `${primary}=${readDeviceValue(simState, primary, el.wide ? 'dword' : 'word')}`;
    case 'FLOAT_MOV':
    case 'FLOAT_MATH':
    case 'FLOAT_UNARY':
      return `${primary}=${formatFloatValue(readDeviceValue(simState, primary, 'float'))}`;
    case 'TRD':
    case 'TWR':
      return clock(primary);
    default:
      return undefined;
  }
}

export const LadderGrid: React.FC<LadderGridProps> = ({
  program,
  compileResult,
  cursor,
  selectedCell,
  isOnline,
  simState,
  zoomDensity,
  compactMode = false,
  showQuickCmd = false,
  onChangeZoom,
  onToggleQuickCmd,
  onSelectCell,
  onActivateCell,
  onOnlineCellClick,
  onEditSelectedCell,
  onDeleteRung,
  onSetRungComment,
}) => {
  const [editingSegmentRung, setEditingSegmentRung] = useState<number | null>(null);
  const [segmentDraft, setSegmentDraft] = useState('');

  const editableRungCount = program.rungs.filter((r) => !r.isEnd).length;
  const isCoilCol = cursor.colIndex === LADDER_COIL_COLUMN;
  const isSelectedEditable =
    !isOnline &&
    selectedCell !== null &&
    selectedCell.element.kind !== 'EMPTY' &&
    selectedCell.element.kind !== 'HLINE' &&
    selectedCell.element.kind !== 'END';

  const leftRailActive = isOnline && Boolean(simState && simState.scanCount > 0);

  // Map each rungIndex to its authentic starting IL Step number (e.g. 0, 5, 12...)
  const rungStartStepMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const inst of compileResult.instructions) {
      if (!map.has(inst.rungIndex)) {
        map.set(inst.rungIndex, inst.stepAddress);
      }
    }
    return map;
  }, [compileResult.instructions]);

  // Map cell coordinates to diagnostic severity for crisp red/amber error highlighting
  const cellDiagnosticMap = useMemo(() => {
    const map = new Map<string, 'error' | 'warning'>();
    for (const diag of compileResult.diagnostics) {
      if (
        diag.rungIndex !== undefined &&
        diag.rowIndex !== undefined &&
        diag.colIndex !== undefined
      ) {
        const key = `${diag.rungIndex}:${diag.rowIndex}:${diag.colIndex}`;
        const existing = map.get(key);
        if (!existing || diag.severity === 'error') {
          map.set(key, diag.severity);
        }
      }
    }
    return map;
  }, [compileResult.diagnostics]);

  const gridMinWidthClass =
    zoomDensity === 'compact'
      ? 'min-w-[650px]'
      : zoomDensity === 'large'
        ? 'min-w-[1100px]'
        : 'min-w-[900px]';

  const gutterWidthClass = zoomDensity === 'compact' ? 'w-[42px]' : 'w-[52px]';

  const startSegmentEdit = (rungIndex: number) => {
    if (isOnline) return;
    const rung = program.rungs[rungIndex];
    if (!rung || rung.isEnd) return;
    setEditingSegmentRung(rungIndex);
    setSegmentDraft(rung.comment ?? '');
  };

  const commitSegmentEdit = () => {
    if (editingSegmentRung === null) return;
    onSetRungComment(editingSegmentRung, segmentDraft);
    setEditingSegmentRung(null);
    setSegmentDraft('');
  };

  const cancelSegmentEdit = () => {
    setEditingSegmentRung(null);
    setSegmentDraft('');
  };

  return (
    <main className="isolate flex-1 flex flex-col min-h-0 min-w-0 bg-[#E9EDF3]">
      {/* Slim Desktop-Only Edit Utility Strip (Hidden in Simulation & Compact Touch Modes to maximize diagram height) */}
      {!isOnline && !compactMode && (
        <div
          data-testid="ladder-context-strip"
          className="shrink-0 bg-[#F4F6F9] border-b border-[#CBD2DC] px-3 py-1 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 text-xs text-[#475569] min-w-0 font-mono">
            <span className="font-semibold text-[#0F172A] whitespace-nowrap">
              Ağ {String(cursor.rungIndex).padStart(3, '0')}
            </span>
            <span aria-hidden="true" className="text-[#94A3B8]">
              ·
            </span>
            <span className="whitespace-nowrap">
              Step {rungStartStepMap.get(cursor.rungIndex) ?? '—'}
            </span>
            <span aria-hidden="true" className="text-[#94A3B8]">
              ·
            </span>
            <span className="whitespace-nowrap">
              {isCoilCol ? 'Çıkış Sütunu' : `Lojik (${cursor.rowIndex}:${cursor.colIndex})`}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isSelectedEditable && (
              <button
                type="button"
                onClick={onEditSelectedCell}
                className="h-7 px-2.5 rounded border border-[#0B4EA2] bg-[#EEF4FC] hover:bg-[#DCE9FA] text-xs font-semibold text-[#0B4EA2] flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Düzenle</span>
              </button>
            )}

            <button
              type="button"
              data-testid="edit-segment-comment-btn"
              onClick={() => startSegmentEdit(cursor.rungIndex)}
              title="Seçili ağın üstüne kırmızı WPLSoft Segment Başlığı ekle"
              className="h-7 px-2.5 rounded border border-[#B8C2D1] bg-white hover:bg-[#FEF2F2] hover:border-[#DC2626]/50 text-xs font-medium text-[#334155] hover:text-[#B91C1C] flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <MessageSquarePlus className="w-3.5 h-3.5 text-[#DC2626]" aria-hidden="true" />
              <span>Segment Başlığı</span>
            </button>

            <button
              type="button"
              data-testid="context-delete-rung-btn"
              onClick={() => onDeleteRung(cursor.rungIndex)}
              disabled={editableRungCount <= 1}
              title={
                editableRungCount <= 1
                  ? 'En az 1 çalışma satırı bulunmalıdır'
                  : 'Seçili satırı sil'
              }
              className="h-7 px-2 rounded border border-[#B8C2D1] bg-white hover:bg-[#FEF2F2] hover:border-[#DC2626]/50 text-xs font-medium text-[#475569] hover:text-[#DC2626] disabled:opacity-35 disabled:pointer-events-none flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Satır Sil</span>
            </button>

            {onToggleQuickCmd && (
              <button
                type="button"
                data-testid="desktop-toggle-quick-cmd-btn"
                aria-pressed={showQuickCmd}
                onClick={onToggleQuickCmd}
                title="Hızlı Komut Satırını Aç/Kapat (LD X0, OUT Y0...)"
                className={`h-7 px-2 rounded border text-xs font-medium flex items-center gap-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  showQuickCmd
                    ? 'border-[#0B4EA2] bg-[#EEF4FC] text-[#0B4EA2]'
                    : 'border-[#B8C2D1] bg-white text-[#475569] hover:bg-[#EDF2F8]'
                }`}
              >
                <Terminal className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">Komut</span>
              </button>
            )}

            {/* Ladder Zoom Presets (75% / 100% / 125%) */}
            <div
              role="group"
              aria-label="Ladder görünüm yakınlaştırma"
              className="flex items-center bg-[#E2E8F0] p-0.5 rounded border border-[#CBD2DC] shrink-0"
            >
              {(
                [
                  { id: 'compact', label: '75%' },
                  { id: 'normal', label: '100%' },
                  { id: 'large', label: '125%' },
                ] as const
              ).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`zoom-${preset.id}-btn`}
                  aria-pressed={zoomDensity === preset.id}
                  onClick={() => onChangeZoom(preset.id)}
                  className={`h-6 px-1.5 rounded-[3px] font-mono text-[10px] font-bold transition-colors cursor-pointer ${
                    zoomDensity === preset.id
                      ? 'bg-[#0B4EA2] text-white'
                      : 'text-[#334155] hover:bg-white/70'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Scrollable Authentic PC WPLSoft Ladder Worksheet Canvas */}
      <div
        data-testid="ladder-scroll-container"
        className={`flex-1 overflow-auto touch-pan-x touch-pan-y wpl-scrollbar ${
          compactMode ? 'p-1' : 'p-2 sm:p-3'
        }`}
      >
        <div
          className={`${gridMinWidthClass} max-w-[1620px] mx-auto bg-white border border-[#BFC7D5] shadow-[0_1px_2px_rgba(15,23,42,0.06)]`}
          data-testid="ladder-grid"
        >
          {/* Ladder Rungs */}
          <div role="grid" aria-label="Delta PLC Ladder Diyagram Izgarası">
            {program.rungs.map((rung, rungIndex) => {
              const isEnd = Boolean(rung.isEnd);
              const isRungActive = !isEnd && !isOnline && cursor.rungIndex === rungIndex;
              const startStep = rungStartStepMap.get(rungIndex);
              const isEditingThisSegment = editingSegmentRung === rungIndex;
              const hasSegmentComment = !isEnd && Boolean(rung.comment?.trim());

              return (
                <div key={rung.id} className="flex flex-col">
                  {/* Authentic PC WPLSoft Red Segment Header Banner */}
                  {(hasSegmentComment || isEditingThisSegment) && (
                    <div
                      data-testid={`segment-header-${rungIndex}`}
                      className="flex items-stretch bg-[#FFFBFB] border-b border-[#E2E8F0]"
                    >
                      <div
                        className={`${gutterWidthClass} shrink-0 border-r border-[#CBD2DC] bg-[#F6F8FA] flex items-center justify-center font-mono text-[10px] font-semibold text-[#DC2626] select-none`}
                      >
                        SEG
                      </div>
                      <div
                        className={`w-[4px] shrink-0 ${
                          leftRailActive ? 'bg-[#00C853]' : 'bg-[#1E293B]'
                        }`}
                        aria-hidden="true"
                      />
                      <div className="flex-1 px-3 py-1.5 flex items-center justify-between gap-2">
                        {isEditingThisSegment ? (
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              commitSegmentEdit();
                            }}
                            className="flex-1 flex items-center gap-1.5"
                          >
                            <input
                              type="text"
                              data-testid={`segment-input-${rungIndex}`}
                              value={segmentDraft}
                              onChange={(e) => setSegmentDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  cancelSegmentEdit();
                                }
                              }}
                              placeholder="Segment açıklaması (Örn: Start-Stop Mühürleme Devresi)"
                              maxLength={120}
                              autoFocus
                              className="flex-1 h-7 px-2 rounded border border-[#DC2626]/50 bg-white text-xs font-semibold text-[#DC2626] focus:outline-none focus:ring-2 focus:ring-[#DC2626]/25"
                            />
                            <button
                              type="submit"
                              aria-label="Segment açıklamasını kaydet"
                              className="h-7 px-2 rounded bg-[#DC2626] hover:bg-[#B91C1C] text-white text-xs font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Kaydet</span>
                            </button>
                            {compactMode && editableRungCount > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  cancelSegmentEdit();
                                  onDeleteRung(rungIndex);
                                }}
                                aria-label="Bu satırı sil"
                                title="Bu satırı sil"
                                className="h-7 px-2 rounded border border-[#FECACA] bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#B91C1C] text-xs font-semibold flex items-center gap-1 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Satır Sil</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={cancelSegmentEdit}
                              aria-label="Segment düzenlemesini iptal et"
                              className="h-7 w-7 rounded border border-[#CBD2DC] bg-white hover:bg-[#F1F5F9] text-[#475569] flex items-center justify-center cursor-pointer"
                            >
                              <X className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </form>
                        ) : (
                          <button
                            type="button"
                            disabled={isOnline}
                            onClick={() => startSegmentEdit(rungIndex)}
                            title={isOnline ? undefined : 'Segment başlığını düzenlemek için tıklayın'}
                            className={`text-left text-xs font-bold text-[#DC2626] leading-snug tracking-tight ${
                              isOnline ? 'cursor-default' : 'hover:underline cursor-pointer'
                            }`}
                          >
                            {rung.comment}
                          </button>
                        )}
                      </div>
                      <div className="w-[4px] shrink-0 bg-[#1E293B]" aria-hidden="true" />
                    </div>
                  )}

                  {/* Rung Main Row */}
                  <div
                    role="row"
                    data-testid={isEnd ? 'rung-end' : `rung-${rungIndex}`}
                    className={`flex items-stretch ${
                      isRungActive ? 'bg-[#F8FBFF]' : 'bg-white'
                    }`}
                  >
                    {/* Left IL Step Number Gutter (Authentic WPLSoft Step Addressing) */}
                    <button
                      type="button"
                      disabled={isEnd || isOnline}
                      onClick={() => {
                        if (!isEnd && !isOnline) startSegmentEdit(rungIndex);
                      }}
                      title={
                        isEnd
                          ? 'Program sonu (END)'
                          : isOnline
                            ? `IL Adım ${startStep ?? '—'}`
                            : 'Segment açıklaması ekle/düzenle veya satırı yönet'
                      }
                      data-testid={isEnd ? 'step-gutter-end' : `step-gutter-${rungIndex}`}
                      className={`${gutterWidthClass} shrink-0 border-r border-b border-[#CBD2DC] flex flex-col items-center justify-center font-mono text-xs select-none transition-colors ${
                        isEnd
                          ? 'bg-[#EEF4FC] text-[#0B4EA2] font-bold cursor-default'
                          : isRungActive
                            ? 'bg-[#E6F0FC] text-[#0B4EA2] font-bold cursor-pointer hover:bg-[#DCE9FA]'
                            : isOnline
                              ? 'bg-[#F6F8FA] text-[#475569] cursor-default'
                              : 'bg-[#F6F8FA] text-[#475569] hover:text-[#0B4EA2] hover:bg-[#EDF2F8] cursor-pointer'
                      }`}
                    >
                      <span>
                        {startStep !== undefined ? String(startStep) : isEnd ? 'END' : '·'}
                      </span>
                      {isEnd && (
                        <span className="text-[9px] text-[#0B4EA2] font-bold">END</span>
                      )}
                      {!isEnd && rung.rows.length > 1 && (
                        <span className="text-[9px] text-[#64748B] font-normal">
                          {rung.rows.length} kol
                        </span>
                      )}
                    </button>

                    {/* Left Power Rail */}
                    <div
                      className={`w-[4px] shrink-0 transition-colors ${
                        !isEnd && leftRailActive ? 'bg-[#00C853]' : 'bg-[#1E293B]'
                      }`}
                      aria-hidden="true"
                    />

                    {/* Rung Sub-rows */}
                    <div className="flex-1 flex flex-col">
                      {rung.rows.map((rowCells, rowIndex) => (
                        <div key={rowIndex} className="flex items-stretch">
                          {rowCells.map((cell, colIndex) => {
                            const hasBranchUp =
                              rowIndex > 0 &&
                              Boolean(rung.rows[rowIndex - 1]?.[colIndex]?.branchDown);
                            const cKey = cellKey(rungIndex, rowIndex, colIndex);
                            const lKey = leftWireKey(rungIndex, rowIndex, colIndex);
                            const bKey = branchWireKey(rungIndex, rowIndex, colIndex);
                            const bUpKey =
                              rowIndex > 0
                                ? branchWireKey(rungIndex, rowIndex - 1, colIndex)
                                : '';

                            const cellEnergized =
                              isOnline && Boolean(simState?.energizedCells[cKey]);
                            const cellConducting =
                              isOnline && Boolean(simState?.conductingCells?.[cKey]);
                            const leftEnergized =
                              isOnline && Boolean(simState?.energizedWires[lKey]);
                            const branchEnergized =
                              isOnline && Boolean(simState?.energizedWires[bKey]);
                            const branchUpEnergized =
                              isOnline &&
                              hasBranchUp &&
                              Boolean(simState?.energizedWires[bUpKey]);

                            return (
                              <LadderCell
                                key={colIndex}
                                cell={cell}
                                rungIndex={rungIndex}
                                rowIndex={rowIndex}
                                colIndex={colIndex}
                                isCoilColumn={colIndex === LADDER_COIL_COLUMN}
                                isSelected={
                                  !isEnd &&
                                  !isOnline &&
                                  cursor.rungIndex === rungIndex &&
                                  cursor.rowIndex === rowIndex &&
                                  cursor.colIndex === colIndex
                                }
                                isEndRung={isEnd}
                                isOnline={isOnline}
                                branchUp={hasBranchUp}
                                deviceComment={getElementComment(
                                  cell.element,
                                  program.deviceComments
                                )}
                                liveValueBadge={
                                  isOnline
                                    ? getLiveValueBadge(cell.element, simState)
                                    : undefined
                                }
                                energized={cellEnergized}
                                contactConducting={cellConducting}
                                leftWireEnergized={leftEnergized}
                                branchEnergized={branchEnergized}
                                branchUpEnergized={branchUpEnergized}
                                diagnosticSeverity={
                                  !isEnd
                                    ? cellDiagnosticMap.get(
                                        `${rungIndex}:${rowIndex}:${colIndex}`
                                      )
                                    : undefined
                                }
                                zoomDensity={zoomDensity}
                                onSelect={onSelectCell}
                                onActivate={onActivateCell}
                                onOnlineClick={onOnlineCellClick}
                              />
                            );
                          })}
                        </div>
                      ))}
                    </div>

                    {/* Right Power Rail */}
                    <div className="w-[4px] shrink-0 bg-[#1E293B]" aria-hidden="true" />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </main>
  );
};
