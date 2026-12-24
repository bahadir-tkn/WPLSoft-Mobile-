import type {
  CellElement,
  CompareOperator,
  ContactKind,
  LadderCellData,
  LadderProgram,
  LadderRung,
  PlcModelId,
} from '../types/plc';
import { splitCommandTokens, validateAddress } from './addressing';
import { OPCODE_ALIASES, buildOutputElement, getOutputSpec } from './instructionSet';
import { createBlankProgram, createEmptyCell, createEmptyRow, createEndRung } from './gridFactory';
import { LADDER_COIL_COLUMN, LADDER_TOTAL_COLUMNS } from './plcModels';
import { alignOutputBranchesLeft } from './ladderLayout';

export const MAX_IL_INPUT_BYTES = 512 * 1024; // 512 KB hard cap
export const MAX_IL_LINES = 5000;

export interface IlParseError {
  lineNumber: number;
  rawLine: string;
  message: string;
}

export interface IlParseResult {
  success: boolean;
  program?: LadderProgram;
  errors: IlParseError[];
  warnings: string[];
  parsedRungCount: number;
}

type LogicNode =
  | { type: 'ATOM'; element: CellElement }
  | { type: 'SERIES'; children: LogicNode[] }
  | { type: 'PARALLEL'; children: LogicNode[] };

interface MeasuredNode {
  node: LogicNode;
  width: number;
  height: number;
}

interface MpsFrame {
  prefix: LogicNode;
  branchStack: LogicNode[];
  branchHasOutput: boolean;
  sawMpp: boolean;
  /**
   * Dalın ilk bloğu LD/LDI/LD= ile başladı (MPS/MRD/MPP sonrası "LD X2 / OR X3 / ANB" biçimi).
   * Gerçek PLC'de bu LD, ortak koşulu blok yığınına iter; ardından gelen ANB ikisini seri bağlar.
   */
  branchStartsWithLd?: boolean;
}

/** Çıkıştan sonra gelen LD ile kapatılan ağın, olası bir ANB için geri açılabilecek durumu. */
interface ResumableRung {
  rungCount: number;
  errorCount: number;
  stack: LogicNode[];
  pendingOutputs: CellElement[];
  continuationPrefix: LogicNode | null;
  leafBranches: MpsLeafBranch[];
}

interface MpsLeafBranch {
  factors: LogicNode[];
  output: CellElement;
}

const COMPARE_OPS: CompareOperator[] = ['>=', '<=', '<>', '=', '>', '<'];

function parseContactOpcode(
  opcode: string
): { mode: 'LD' | 'AND' | 'OR'; contactType: ContactKind } | null {
  switch (opcode) {
    case 'LD':
      return { mode: 'LD', contactType: 'NO' };
    case 'LDI':
      return { mode: 'LD', contactType: 'NC' };
    case 'LDP':
      return { mode: 'LD', contactType: 'RISING' };
    case 'LDF':
      return { mode: 'LD', contactType: 'FALLING' };
    case 'AND':
      return { mode: 'AND', contactType: 'NO' };
    case 'ANI':
      return { mode: 'AND', contactType: 'NC' };
    case 'ANDP':
      return { mode: 'AND', contactType: 'RISING' };
    case 'ANDF':
      return { mode: 'AND', contactType: 'FALLING' };
    case 'OR':
      return { mode: 'OR', contactType: 'NO' };
    case 'ORI':
      return { mode: 'OR', contactType: 'NC' };
    case 'ORP':
      return { mode: 'OR', contactType: 'RISING' };
    case 'ORF':
      return { mode: 'OR', contactType: 'FALLING' };
    default:
      return null;
  }
}

function parseCompareOpcode(
  opcode: string
): { mode: 'LD' | 'AND' | 'OR'; operator: CompareOperator } | null {
  for (const mode of ['LD', 'AND', 'OR'] as const) {
    if (!opcode.startsWith(mode)) continue;
    const suffix = opcode.slice(mode.length);
    if (COMPARE_OPS.includes(suffix as CompareOperator)) {
      return { mode, operator: suffix as CompareOperator };
    }
  }
  return null;
}

function makeSeries(left: LogicNode, right: LogicNode): LogicNode {
  const children: LogicNode[] = [];
  if (left.type === 'SERIES') children.push(...left.children);
  else children.push(left);
  if (right.type === 'SERIES') children.push(...right.children);
  else children.push(right);
  return { type: 'SERIES', children };
}

function makeParallel(left: LogicNode, right: LogicNode): LogicNode {
  const children: LogicNode[] = [];
  if (left.type === 'PARALLEL') children.push(...left.children);
  else children.push(left);
  if (right.type === 'PARALLEL') children.push(...right.children);
  else children.push(right);
  return { type: 'PARALLEL', children };
}

function measureNode(node: LogicNode): MeasuredNode {
  if (node.type === 'ATOM') {
    return { node, width: 1, height: 1 };
  }
  if (node.type === 'SERIES') {
    const measured = node.children.map(measureNode);
    const width = measured.reduce((sum, m) => sum + m.width, 0);
    const height = Math.max(1, ...measured.map((m) => m.height));
    return { node, width, height };
  }
  // PARALLEL
  const measured = node.children.map(measureNode);
  const width = Math.max(1, ...measured.map((m) => m.width));
  const height = measured.reduce((sum, m) => sum + m.height, 0);
  return { node, width, height };
}

function renderNodeIntoGrid(
  rows: LadderCellData[][],
  node: LogicNode,
  startRow: number,
  startCol: number,
  allocatedWidth: number
): void {
  if (node.type === 'ATOM') {
    rows[startRow][startCol] = {
      ...rows[startRow][startCol],
      element: node.element,
    };
    for (let c = startCol + 1; c < startCol + allocatedWidth; c += 1) {
      if (rows[startRow][c].element.kind === 'EMPTY') {
        rows[startRow][c] = { ...rows[startRow][c], element: { kind: 'HLINE' } };
      }
    }
    return;
  }

  if (node.type === 'SERIES') {
    const measured = node.children.map(measureNode);
    let colCursor = startCol;
    for (let i = 0; i < measured.length; i += 1) {
      const m = measured[i];
      const isLast = i === measured.length - 1;
      const childAlloc = isLast
        ? startCol + allocatedWidth - colCursor
        : m.width;
      renderNodeIntoGrid(rows, m.node, startRow, colCursor, childAlloc);
      colCursor += childAlloc;
    }
    return;
  }

  // PARALLEL
  const measured = node.children.map(measureNode);
  const branchStartRows: number[] = [];
  let rowCursor = startRow;

  for (const m of measured) {
    branchStartRows.push(rowCursor);
    renderNodeIntoGrid(rows, m.node, rowCursor, startCol, allocatedWidth);
    rowCursor += m.height;
  }

  const lastBranchRow = branchStartRows[branchStartRows.length - 1];
  const rightCol = startCol + allocatedWidth - 1;

  // Connect right outputs of all parallel branches vertically
  for (let r = startRow; r < lastBranchRow; r += 1) {
    rows[r][rightCol] = { ...rows[r][rightCol], branchDown: true };
  }

  // If parallel block is mid-rung (startCol > 0), connect left inputs via preceding column branchDown
  if (startCol > 0) {
    for (let r = startRow; r < lastBranchRow; r += 1) {
      rows[r][startCol - 1] = { ...rows[r][startCol - 1], branchDown: true };
    }
  }
}

function buildRungFromAst(
  rungIndex: number,
  logic: LogicNode | null,
  outputs: CellElement[]
): { rung?: LadderRung; error?: string } {
  const measured = logic ? measureNode(logic) : { width: 0, height: 1 };
  if (measured.width > LADDER_COIL_COLUMN) {
    return {
      error: `Ağ ${String(rungIndex).padStart(3, '0')} içindeki seri eleman genişliği (${measured.width}) maksimum 8 sütunu aşıyor.`,
    };
  }

  const totalRows = Math.max(measured.height, outputs.length, 1);
  const rows: LadderCellData[][] = Array.from({ length: totalRows }, () =>
    createEmptyRow(LADDER_TOTAL_COLUMNS)
  );

  if (logic) {
    renderNodeIntoGrid(rows, logic, 0, 0, measured.width);
  }

  // Bridge row 0 from logic width to coil column with HLINE
  for (let c = measured.width; c < LADDER_COIL_COLUMN; c += 1) {
    if (rows[0][c].element.kind === 'EMPTY') {
      rows[0][c] = { ...rows[0][c], element: { kind: 'HLINE' } };
    }
  }

  // Place outputs in coil column (col 8)
  for (let i = 0; i < outputs.length; i += 1) {
    rows[i][LADDER_COIL_COLUMN] = {
      ...rows[i][LADDER_COIL_COLUMN],
      element: outputs[i],
    };
    if (i > 0) {
      rows[i - 1][LADDER_COIL_COLUMN - 1] = {
        ...rows[i - 1][LADDER_COIL_COLUMN - 1],
        branchDown: true,
      };
    }
  }

  const cleanRows = rows.map((row) =>
    row.map((cell) => ({
      branchDown: cell.branchDown,
      element: cell.element ? { ...cell.element } : createEmptyCell().element,
    }))
  );

  return {
    rung: {
      id: `rung-il-${rungIndex}-${Date.now().toString(36)}`,
      rows: cleanRows,
    },
  };
}

function flattenSeriesNodes(node: LogicNode): LogicNode[] {
  if (node.type === 'SERIES') {
    const out: LogicNode[] = [];
    for (const child of node.children) {
      out.push(...flattenSeriesNodes(child));
    }
    return out;
  }
  return [node];
}

function logicNodeSignature(node: LogicNode): string {
  if (node.type === 'ATOM') {
    const el = node.element;
    switch (el.kind) {
      case 'CONTACT':
        return `C:${el.contactType}:${el.address}`;
      case 'COMPARE':
        return `K:${el.operator}:${el.operandA}:${el.operandB}`;
      case 'EDGE':
        return `E:${el.edge}`;
      default:
        return el.kind;
    }
  }
  if (node.type === 'SERIES') {
    return `S(${node.children.map(logicNodeSignature).join('&')})`;
  }
  return `P(${node.children.map(logicNodeSignature).join('|')})`;
}

type MpsLayoutNode =
  | { kind: 'LEAF'; output: CellElement; width: 0; height: 1 }
  | {
      kind: 'BRANCH';
      sharedNodes: LogicNode[];
      segWidth: number;
      sharedHeight: number;
      children: MpsLayoutNode[];
      width: number;
      height: number;
    };

function buildMpsLayoutTree(
  leaves: MpsLeafBranch[],
  offset: number
): MpsLayoutNode {
  if (leaves.length === 1 && leaves[0].factors.length === offset) {
    return { kind: 'LEAF', output: leaves[0].output, width: 0, height: 1 };
  }

  let commonEnd = leaves[0].factors.length;
  for (let i = 1; i < leaves.length; i += 1) {
    let k = offset;
    const maxLen = Math.min(commonEnd, leaves[i].factors.length);
    while (
      k < maxLen &&
      logicNodeSignature(leaves[0].factors[k]) === logicNodeSignature(leaves[i].factors[k])
    ) {
      k += 1;
    }
    commonEnd = Math.min(commonEnd, k);
  }

  const sharedNodes = leaves[0].factors.slice(offset, commonEnd);
  let segWidth = 0;
  let sharedHeight = 1;
  for (const n of sharedNodes) {
    const m = measureNode(n);
    segWidth += m.width;
    sharedHeight = Math.max(sharedHeight, m.height);
  }

  const children: MpsLayoutNode[] = [];
  let idx = 0;
  while (idx < leaves.length) {
    if (leaves[idx].factors.length === commonEnd) {
      children.push({ kind: 'LEAF', output: leaves[idx].output, width: 0, height: 1 });
      idx += 1;
      continue;
    }
    const sig = logicNodeSignature(leaves[idx].factors[commonEnd]);
    let endIdx = idx + 1;
    while (
      endIdx < leaves.length &&
      leaves[endIdx].factors.length > commonEnd &&
      logicNodeSignature(leaves[endIdx].factors[commonEnd]) === sig
    ) {
      endIdx += 1;
    }
    children.push(buildMpsLayoutTree(leaves.slice(idx, endIdx), commonEnd));
    idx = endIdx;
  }

  const childrenTotalHeight = children.reduce((sum, ch) => sum + ch.height, 0);
  const maxChildWidth = children.reduce((max, ch) => Math.max(max, ch.width), 0);

  return {
    kind: 'BRANCH',
    sharedNodes,
    segWidth,
    sharedHeight,
    children,
    width: segWidth + maxChildWidth,
    height: Math.max(sharedHeight, childrenTotalHeight, 1),
  };
}

function renderMpsLayoutTree(
  rows: LadderCellData[][],
  node: MpsLayoutNode,
  startRow: number,
  startCol: number
): void {
  if (node.kind === 'LEAF') {
    for (let c = startCol; c < LADDER_COIL_COLUMN; c += 1) {
      if (rows[startRow][c].element.kind === 'EMPTY') {
        rows[startRow][c] = { ...rows[startRow][c], element: { kind: 'HLINE' } };
      }
    }
    rows[startRow][LADDER_COIL_COLUMN] = {
      ...rows[startRow][LADDER_COIL_COLUMN],
      element: node.output,
    };
    return;
  }

  let colCursor = startCol;
  for (const sn of node.sharedNodes) {
    const m = measureNode(sn);
    renderNodeIntoGrid(rows, sn, startRow, colCursor, m.width);
    colCursor += m.width;
  }

  const nextCol = startCol + node.segWidth;
  const splitCol = nextCol - 1;
  let rowCursor = startRow;
  let splitDownToRow = startRow;

  for (let ci = 0; ci < node.children.length; ci += 1) {
    const child = node.children[ci];
    if (child.kind === 'LEAF') {
      if (ci > 0 && node.children[ci - 1].kind === 'LEAF') {
        rows[rowCursor - 1][LADDER_COIL_COLUMN - 1] = {
          ...rows[rowCursor - 1][LADDER_COIL_COLUMN - 1],
          branchDown: true,
        };
        rows[rowCursor][LADDER_COIL_COLUMN] = {
          ...rows[rowCursor][LADDER_COIL_COLUMN],
          element: child.output,
        };
      } else {
        renderMpsLayoutTree(rows, child, rowCursor, nextCol);
        splitDownToRow = rowCursor;
      }
    } else {
      renderMpsLayoutTree(rows, child, rowCursor, nextCol);
      splitDownToRow = rowCursor;
    }
    rowCursor += child.height;
  }

  if (splitCol >= 0) {
    for (let r = startRow; r < splitDownToRow; r += 1) {
      rows[r][splitCol] = { ...rows[r][splitCol], branchDown: true };
    }
  }
}

function buildMpsRungFromLeafBranches(
  rungIndex: number,
  leaves: MpsLeafBranch[]
): { rung?: LadderRung; error?: string } {
  if (leaves.length === 0) {
    return {
      error: `Ağ ${String(rungIndex).padStart(3, '0')} MPS/MRD/MPP bloğunda çıkış bulunamadı.`,
    };
  }

  const tree = buildMpsLayoutTree(leaves, 0);
  if (tree.width > LADDER_COIL_COLUMN) {
    return {
      error: `Ağ ${String(rungIndex).padStart(3, '0')} MPS dal genişliği (${tree.width}) maksimum 8 sütunu aşıyor.`,
    };
  }

  const rows: LadderCellData[][] = Array.from({ length: tree.height }, () =>
    createEmptyRow(LADDER_TOTAL_COLUMNS)
  );

  renderMpsLayoutTree(rows, tree, 0, 0);

  const cleanRows = rows.map((row) =>
    row.map((cell) => ({
      branchDown: cell.branchDown,
      element: cell.element ? { ...cell.element } : createEmptyCell().element,
    }))
  );

  return {
    rung: {
      id: `rung-il-mps-${rungIndex}-${Date.now().toString(36)}`,
      rows: cleanRows,
    },
  };
}

/**
 * Cleans a raw PC WPLSoft / text IL line:
 * - Strips inline comments (// or ;)
 * - Strips optional leading step/line numbers (e.g. "0000 LD X0", "12: OUT Y0", "0\tLD X0")
 */
export function cleanIlLine(raw: string): string {
  const withoutComments = raw.replace(/(\/\/|;).*$/, '').trim();
  if (!withoutComments) return '';
  return withoutComments.replace(/^\d+\s*[:.)-]?\s+/, '').trim();
}

/**
 * Bir komut satırındaki açıklamanın hangi aygıta ait olduğunu bulur.
 * Düzenleyicideki kuralla aynıdır: kontak/bobin/TMR/CNT için ilk operand,
 * sonuç yazan komutlar (MOV, CMP, ADD...) için hedef operand.
 */
export function commentTargetForInstruction(opcode: string, tokens: string[]): string | null {
  const idx = 1 + (getOutputSpec(opcode.toUpperCase())?.primary ?? 0);
  const raw = tokens[idx]?.toUpperCase();
  return raw && /^[XYMSTCD]\d{1,5}$/.test(raw) ? raw : null;
}

/**
 * Parses Delta WPLSoft Instruction List (IL) text into a complete LadderProgram.
 */
export function parseIlToLadder(
  rawIlText: string,
  model: PlcModelId,
  projectName = 'IL_Ice_Aktarim',
  existingComments: Record<string, string> = {}
): IlParseResult {
  if (typeof rawIlText !== 'string') {
    return {
      success: false,
      errors: [{ lineNumber: 1, rawLine: '', message: 'IL giriş metni geçersiz.' }],
      warnings: [],
      parsedRungCount: 0,
    };
  }
  const utf8Bytes = new TextEncoder().encode(rawIlText).length;
  if (utf8Bytes > MAX_IL_INPUT_BYTES) {
    return {
      success: false,
      errors: [
        {
          lineNumber: 1,
          rawLine: '',
          message: `IL kodu izin verilen maksimum boyutu (${Math.round(
            MAX_IL_INPUT_BYTES / 1024
          )} KB) aşıyor.`,
        },
      ],
      warnings: [],
      parsedRungCount: 0,
    };
  }
  const lines = rawIlText.split(/\r?\n/);
  if (lines.length > MAX_IL_LINES) {
    return {
      success: false,
      errors: [
        {
          lineNumber: 1,
          rawLine: '',
          message: `IL kodu izin verilen maksimum satır sayısını (${lines.length} > ${MAX_IL_LINES}) aşıyor.`,
        },
      ],
      warnings: [],
      parsedRungCount: 0,
    };
  }
  const errors: IlParseError[] = [];
  const warnings: string[] = [];

  const rungs: LadderRung[] = [];
  const stack: LogicNode[] = [];
  let pendingOutputs: CellElement[] = [];
  const mpsStack: MpsFrame[] = [];
  let leafBranches: MpsLeafBranch[] = [];
  let inOutputPhase = false;
  // WPLSoft "çıkıştan sonra devam" biçimi: OUT/SET... komutlarından sonra gelen AND/ANI/ANDP/AND=...
  // aynı ağın çıkış dalına yeni bir koşul ekler (ör. TMR T0 K200 / SET Y0 / AND T0 / RST Y0).
  // Bu durumda ağ, MPS ile aynı dal yapısıyla (leafBranches) kurulur.
  let continuationPrefix: LogicNode | null = null;
  // WPLSoft, çıkışlardan sonra paralel blok + çıkış içeren ağı "LD M0 / MOV ... / LD X2 / ... / ORB / ANB / OUT Y0"
  // olarak yazar: çıkıştan sonraki LD önce yeni ağ sanılır, ANB gelince önceki ağın devamı olduğu anlaşılır.
  let resumableRung: ResumableRung | null = null;
  const takeResumableRung = (): ResumableRung | null => {
    const snap = resumableRung;
    resumableRung = null;
    return snap;
  };
  let sawEnd = false;
  let pendingRungComment: string | undefined;
  // Satır sonu açıklamaları (ör. "LD X0 // Start") aygıt açıklaması olarak alınır.
  const inlineComments: Record<string, string> = {};

  const combineTopFrameLogic = (): LogicNode => {
    const top = mpsStack[mpsStack.length - 1];
    if (top.branchStack.length === 0) return top.prefix;
    const extra =
      top.branchStack.length === 1
        ? top.branchStack[0]
        : top.branchStack.reduce((acc, cur) => makeSeries(acc, cur));
    return makeSeries(top.prefix, extra);
  };

  const attachPendingComment = (rung: LadderRung): LadderRung => {
    if (!pendingRungComment) return rung;
    const comment = pendingRungComment;
    pendingRungComment = undefined;
    return { ...rung, comment };
  };

  const flushRung = (lineNumber: number, rawLine: string) => {
    resumableRung = null;
    if (continuationPrefix && mpsStack.length === 0) {
      const built = buildMpsRungFromLeafBranches(rungs.length, leafBranches);
      if (built.error) {
        errors.push({ lineNumber, rawLine, message: built.error });
      } else if (built.rung) {
        rungs.push(attachPendingComment(built.rung));
      }
      continuationPrefix = null;
      leafBranches = [];
      pendingOutputs = [];
      inOutputPhase = false;
      stack.length = 0;
      return;
    }
    if (mpsStack.length > 0) {
      if (mpsStack.some((frame) => !frame.sawMpp)) {
        warnings.push(
          `Satır ${lineNumber}: MPS bloğu MPP ile kapatılmadan sonlandı; otomatik kapatıldı.`
        );
      }
      const built = buildMpsRungFromLeafBranches(rungs.length, leafBranches);
      if (built.error) {
        errors.push({ lineNumber, rawLine, message: built.error });
      } else if (built.rung) {
        rungs.push(attachPendingComment(built.rung));
      }
      mpsStack.length = 0;
      leafBranches = [];
      pendingOutputs = [];
      inOutputPhase = false;
      stack.length = 0;
      return;
    }

    if (pendingOutputs.length === 0 && stack.length === 0) return;

    if (pendingOutputs.length === 0) {
      errors.push({
        lineNumber,
        rawLine,
        message: 'Çıkış bobini veya uygulama komutu olmadan yeni ağ başlatıldı.',
      });
      stack.length = 0;
      return;
    }

    if (stack.length > 1) {
      warnings.push(
        `Satır ${lineNumber}: Yığında birleştirilmemiş blok vardı; otomatik ANB uygulandı.`
      );
      while (stack.length > 1) {
        const right = stack.pop()!;
        const left = stack.pop()!;
        stack.push(makeSeries(left, right));
      }
    }

    const logic = stack.pop() ?? null;
    const built = buildRungFromAst(rungs.length, logic, pendingOutputs);
    if (built.error) {
      errors.push({ lineNumber, rawLine, message: built.error });
    } else if (built.rung) {
      rungs.push(attachPendingComment(built.rung));
    }

    pendingOutputs = [];
    inOutputPhase = false;
  };

  const pushOutputElement = (el: CellElement) => {
    resumableRung = null;
    if (continuationPrefix && mpsStack.length === 0) {
      leafBranches.push({ factors: flattenSeriesNodes(continuationPrefix), output: el });
      inOutputPhase = true;
      return;
    }
    if (mpsStack.length > 0) {
      const logic = combineTopFrameLogic();
      leafBranches.push({
        factors: flattenSeriesNodes(logic),
        output: el,
      });
      for (const frame of mpsStack) {
        frame.branchHasOutput = true;
      }
      inOutputPhase = true;
    } else {
      inOutputPhase = true;
      pendingOutputs.push(el);
    }
  };

  const applyLogicAtom = (
    mode: 'LD' | 'AND' | 'OR',
    atom: LogicNode,
    opcode: string,
    lineNumber: number,
    rawLine: string
  ) => {
    if (mpsStack.length > 0) {
      const allSawMppWithOutputs =
        inOutputPhase &&
        mpsStack.every((frame) => frame.sawMpp && frame.branchHasOutput);
      if (mode === 'LD' && allSawMppWithOutputs) {
        flushRung(lineNumber, rawLine);
        stack.push(atom);
        return;
      }

      const topFrame = mpsStack[mpsStack.length - 1];
      if (mode === 'LD') {
        if (topFrame.branchStack.length === 0) topFrame.branchStartsWithLd = true;
        topFrame.branchStack.push(atom);
        return;
      }
      if (mode === 'AND') {
        if (topFrame.branchStack.length === 0) {
          topFrame.branchStack.push(atom);
        } else {
          const prev = topFrame.branchStack.pop()!;
          topFrame.branchStack.push(makeSeries(prev, atom));
        }
        return;
      }
      // OR inside branch
      if (topFrame.branchStack.length === 0) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu MPS dalında önce bir kontak/LD gerektirir.`,
        });
        return;
      }
      const prev = topFrame.branchStack.pop()!;
      topFrame.branchStack.push(makeParallel(prev, atom));
      return;
    }

    if (mode === 'AND' && (inOutputPhase || continuationPrefix)) {
      // Çıkıştan sonra gelen AND: o ana kadarki çıkışlar mevcut koşulda kalır,
      // sonraki çıkışlar (önceki koşul AND yeni kontak) dalına bağlanır.
      if (!continuationPrefix) {
        while (stack.length > 1) {
          const right = stack.pop()!;
          const left = stack.pop()!;
          stack.push(makeSeries(left, right));
        }
        const base = stack.pop();
        if (!base) {
          errors.push({
            lineNumber,
            rawLine,
            message: `${opcode} komutundan önce LD/LDI bulunmalıdır.`,
          });
          return;
        }
        for (const out of pendingOutputs) {
          leafBranches.push({ factors: flattenSeriesNodes(base), output: out });
        }
        pendingOutputs = [];
        continuationPrefix = base;
      }
      continuationPrefix = makeSeries(continuationPrefix, atom);
      inOutputPhase = false;
      return;
    }

    if (mode === 'LD' && (inOutputPhase || continuationPrefix)) {
      const snapshot: ResumableRung = {
        rungCount: rungs.length,
        errorCount: errors.length,
        stack: [...stack],
        pendingOutputs: [...pendingOutputs],
        continuationPrefix,
        leafBranches: [...leafBranches],
      };
      flushRung(lineNumber, rawLine);
      if (
        errors.length === snapshot.errorCount &&
        rungs.length === snapshot.rungCount + 1 &&
        (snapshot.stack.length > 0 || snapshot.continuationPrefix)
      ) {
        resumableRung = snapshot;
      }
    } else if (mode === 'OR' && (inOutputPhase || continuationPrefix)) {
      errors.push({
        lineNumber,
        rawLine,
        message: `${opcode} komutu çıkıştan sonra kullanılamaz; yeni ağ LD/LDI ile başlamalıdır.`,
      });
      return;
    }

    if (mode === 'LD') {
      stack.push(atom);
    } else if (mode === 'AND') {
      if (stack.length === 0) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutundan önce LD/LDI bulunmalıdır.`,
        });
        return;
      }
      stack.push(makeSeries(stack.pop()!, atom));
    } else {
      if (stack.length === 0) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutundan önce LD/LDI bulunmalıdır.`,
        });
        return;
      }
      stack.push(makeParallel(stack.pop()!, atom));
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const rawLine = lines[i];
    const trimmedRaw = rawLine.trim();
    const cleaned = cleanIlLine(rawLine);
    if (!cleaned) {
      // Preserve standalone comment lines as Segment Comment for the next rung
      if (trimmedRaw.startsWith('//') || trimmedRaw.startsWith(';')) {
        const commentBody = trimmedRaw.replace(/^(\/\/|;)+\s*/, '').trim();
        if (commentBody) {
          if (mpsStack.length > 0 || continuationPrefix || inOutputPhase || pendingOutputs.length > 0) {
            flushRung(lineNumber, rawLine);
          }
          pendingRungComment = pendingRungComment
            ? `${pendingRungComment} · ${commentBody}`
            : commentBody;
        }
      }
      continue;
    }

    const tokens = splitCommandTokens(cleaned);
    if (tokens.length === 0) continue;

    const opcode = tokens[0].toUpperCase();

    const inlineMatch = /(?:\/\/|;)\s*(.+)$/.exec(rawLine);
    if (inlineMatch) {
      const target = commentTargetForInstruction(opcode, tokens);
      const text = inlineMatch[1].trim().slice(0, 64);
      if (target && text) inlineComments[target] = text;
    }

    if (opcode === 'END') {
      if (mpsStack.length > 0 || continuationPrefix || inOutputPhase || pendingOutputs.length > 0 || stack.length > 0) {
        flushRung(lineNumber, rawLine);
      }
      sawEnd = true;
      break;
    }

    if (opcode === 'NOP') continue;

    // Multi-output stack instructions: MPS / MRD / MPP (supports nested MPS blocks)
    if (opcode === 'MPS') {
      resumableRung = null;
      if (continuationPrefix && mpsStack.length === 0) {
        mpsStack.push({
          prefix: continuationPrefix,
          branchStack: [],
          branchHasOutput: false,
          sawMpp: false,
        });
        continuationPrefix = null;
        inOutputPhase = false;
        continue;
      }
      if (mpsStack.length > 0) {
        mpsStack.push({
          prefix: combineTopFrameLogic(),
          branchStack: [],
          branchHasOutput: false,
          sawMpp: false,
        });
        inOutputPhase = false;
        continue;
      }
      if (stack.length === 0) {
        errors.push({
          lineNumber,
          rawLine,
          message: 'MPS komutundan önce en az bir LD/LDI kontak bloğu bulunmalıdır.',
        });
        continue;
      }
      while (stack.length > 1) {
        const right = stack.pop()!;
        const left = stack.pop()!;
        stack.push(makeSeries(left, right));
      }
      const mpsPrefix = stack.pop()!;
      // MPS'ten önce aynı koşula yazılmış çıkışlar (ör. LD M1 / TMR T0 K100 / MPS ...)
      // kaybolmasın: bunlar ortak koşulun ilk dalları olur.
      const hadOutputsBeforeMps = pendingOutputs.length > 0;
      for (const out of pendingOutputs) {
        leafBranches.push({ factors: flattenSeriesNodes(mpsPrefix), output: out });
      }
      pendingOutputs = [];
      mpsStack.push({
        prefix: mpsPrefix,
        branchStack: [],
        branchHasOutput: hadOutputsBeforeMps,
        sawMpp: false,
      });
      inOutputPhase = false;
      continue;
    }

    if (opcode === 'MRD' || opcode === 'MPP') {
      if (mpsStack.length === 0) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu yalnızca MPS komutundan sonra kullanılabilir.`,
        });
        continue;
      }
      while (
        mpsStack.length > 1 &&
        mpsStack[mpsStack.length - 1].sawMpp &&
        mpsStack[mpsStack.length - 1].branchHasOutput
      ) {
        mpsStack.pop();
        mpsStack[mpsStack.length - 1].branchHasOutput = true;
      }
      const topFrame = mpsStack[mpsStack.length - 1];
      if (topFrame.sawMpp) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu MPP sonrasında tekrar kullanılamaz.`,
        });
        continue;
      }
      topFrame.branchStack = [];
      topFrame.branchStartsWithLd = false;
      topFrame.branchHasOutput = false;
      if (opcode === 'MPP') {
        topFrame.sawMpp = true;
      }
      inOutputPhase = false;
      continue;
    }

    // NP / PN: o ana kadarki seri bağlantının sonucunun yükselen / düşen kenarı
    if (opcode === 'NP' || opcode === 'PN') {
      applyLogicAtom(
        'AND',
        { type: 'ATOM', element: { kind: 'EDGE', edge: opcode } },
        opcode,
        lineNumber,
        rawLine
      );
      continue;
    }

    // Adım (step ladder) komutları: STL Sn ... RET
    if (opcode === 'STL' || opcode === 'RET') {
      if (mpsStack.length > 0 || continuationPrefix || inOutputPhase || pendingOutputs.length > 0 || stack.length > 0) {
        flushRung(lineNumber, rawLine);
      }
      let headerElement: CellElement;
      if (opcode === 'STL') {
        const addrToken = tokens[1];
        const check = addrToken ? validateAddress(addrToken, 'bit_contact', model) : null;
        if (!check || !check.valid || !check.parsed || check.parsed.prefix !== 'S') {
          errors.push({
            lineNumber,
            rawLine,
            message: 'STL komutu bir adım rölesi gerektirir (örn. STL S10).',
          });
          continue;
        }
        headerElement = { kind: 'STL', address: check.parsed.normalized };
      } else {
        headerElement = { kind: 'RET' };
      }
      const headerRow = createEmptyRow(LADDER_TOTAL_COLUMNS);
      headerRow[0] = { ...headerRow[0], element: headerElement };
      rungs.push(
        attachPendingComment({
          id: `rung-il-${opcode.toLowerCase()}-${rungs.length}-${Date.now().toString(36)}`,
          rows: [headerRow],
        })
      );
      continue;
    }

    // Block combinators: ORB / ANB
    if (opcode === 'ORB' || opcode === 'ANB') {
      const targetStack =
        mpsStack.length > 0 ? mpsStack[mpsStack.length - 1].branchStack : stack;
      if (mpsStack.length === 0 && inOutputPhase) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu çıkış bobinlerinden sonra kullanılamaz.`,
        });
        continue;
      }
      if (opcode === 'ANB' && targetStack.length === 1) {
        // MPS/MRD/MPP dalı: "MPP / LD X2 / OR X3 / ANB / OUT Y0" -> ortak koşul AND (X2 | X3).
        // Dal mantığı çıkışta zaten ortak koşulla seri birleştirilir; ANB yalnız LD ile başlayan
        // bloğu ortak koşula bağlar.
        if (mpsStack.length > 0) {
          const topFrame = mpsStack[mpsStack.length - 1];
          if (topFrame.branchStartsWithLd) {
            topFrame.branchStartsWithLd = false;
            continue;
          }
        } else {
          // Çıkışlardan sonra gelen LD bloğu: önceki ağ geri açılır ve blok onun koşuluna seri eklenir
          // (ör. LD M0 / MOV D1110 D100 / LD X2 / AND< D100 K30 / ... / ANB / OUT Y0).
          const snap = takeResumableRung();
          if (!snap) {
            errors.push({
              lineNumber,
              rawLine,
              message: `${opcode} komutu için yığında en az 2 lojik blok bulunmalıdır.`,
            });
            continue;
          }
          const block = stack.pop()!;
          const reopened = rungs.pop();
          if (reopened?.comment) {
            pendingRungComment = pendingRungComment
              ? `${reopened.comment} · ${pendingRungComment}`
              : reopened.comment;
          }
          stack.length = 0;
          stack.push(...snap.stack);
          pendingOutputs = snap.pendingOutputs;
          leafBranches = snap.leafBranches;
          continuationPrefix = snap.continuationPrefix;
          if (!continuationPrefix) {
            while (stack.length > 1) {
              const right = stack.pop()!;
              const left = stack.pop()!;
              stack.push(makeSeries(left, right));
            }
            const base = stack.pop()!;
            for (const out of pendingOutputs) {
              leafBranches.push({ factors: flattenSeriesNodes(base), output: out });
            }
            pendingOutputs = [];
            continuationPrefix = base;
          }
          continuationPrefix = makeSeries(continuationPrefix, block);
          inOutputPhase = false;
          continue;
        }
      }
      if (targetStack.length < 2) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu için yığında en az 2 lojik blok bulunmalıdır.`,
        });
        continue;
      }
      const right = targetStack.pop()!;
      const left = targetStack.pop()!;
      targetStack.push(opcode === 'ORB' ? makeParallel(left, right) : makeSeries(left, right));
      continue;
    }

    // Contact instructions (LD/LDI/LDP/LDF, AND/ANI/ANDP/ANDF, OR/ORI/ORP/ORF)
    const contactSpec = parseContactOpcode(opcode);
    if (contactSpec) {
      const addrToken = tokens[1];
      if (!addrToken) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} komutu için aygıt adresi eksik (örn. ${opcode} X0).`,
        });
        continue;
      }
      const check = validateAddress(addrToken, 'bit_contact', model);
      if (!check.valid || !check.parsed) {
        errors.push({
          lineNumber,
          rawLine,
          message: check.error ?? `Geçersiz kontak adresi: ${addrToken}`,
        });
        continue;
      }
      if (check.warning) warnings.push(`Satır ${lineNumber}: ${check.warning}`);

      const atom: LogicNode = {
        type: 'ATOM',
        element: {
          kind: 'CONTACT',
          contactType: contactSpec.contactType,
          address: check.parsed.normalized,
        },
      };
      applyLogicAtom(contactSpec.mode, atom, opcode, lineNumber, rawLine);
      continue;
    }

    // Compare instructions (LD=, AND>, OR<=, etc.)
    const compareSpec = parseCompareOpcode(opcode);
    if (compareSpec) {
      const opAToken = tokens[1];
      const opBToken = tokens[2];
      if (!opAToken || !opBToken) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${opcode} için 2 operand gerekir (örn. ${opcode} D0 K10).`,
        });
        continue;
      }
      const checkA = validateAddress(opAToken, 'word_source', model);
      const checkB = validateAddress(opBToken, 'word_source', model);
      if (!checkA.valid || !checkA.parsed) {
        errors.push({
          lineNumber,
          rawLine,
          message: checkA.error ?? `Geçersiz 1. operand: ${opAToken}`,
        });
        continue;
      }
      if (!checkB.valid || !checkB.parsed) {
        errors.push({
          lineNumber,
          rawLine,
          message: checkB.error ?? `Geçersiz 2. operand: ${opBToken}`,
        });
        continue;
      }

      const atom: LogicNode = {
        type: 'ATOM',
        element: {
          kind: 'COMPARE',
          operator: compareSpec.operator,
          operandA: checkA.parsed.normalized,
          operandB: checkB.parsed.normalized,
        },
      };
      applyLogicAtom(compareSpec.mode, atom, opcode, lineNumber, rawLine);
      continue;
    }

    // Çıkış komutları (OUT, TMR, MOV, ADD, TRD ...): tanımlar instructionSet tablosundadır.
    const outputSpec = getOutputSpec(OPCODE_ALIASES[opcode] ?? opcode);
    if (outputSpec) {
      if (opcode in OPCODE_ALIASES) {
        warnings.push(
          `Satır ${lineNumber}: "${opcode}" yazımı Delta kitap kısaltması olarak "${outputSpec.opcode}" (API 167) komutuna dönüştürüldü.`
        );
      }
      const args = tokens.slice(1, 1 + outputSpec.operands.length);
      if (args.length < outputSpec.operands.length) {
        errors.push({
          lineNumber,
          rawLine,
          message: `${outputSpec.opcode} komutu için ${outputSpec.operands.length} operand gerekir (örn. ${outputSpec.example}).`,
        });
        continue;
      }
      const built = buildOutputElement(outputSpec, args, model);
      if (!built.ok) {
        errors.push({ lineNumber, rawLine, message: built.error });
        continue;
      }
      for (const w of built.warnings) warnings.push(`Satır ${lineNumber}: ${w}`);
      pushOutputElement(built.element);
      continue;
    }

    errors.push({
      lineNumber,
      rawLine,
      message: `Tanınmayan veya desteklenmeyen Delta IL komutu: "${opcode}"`,
    });
  }

  // Flush final pending rung if END was omitted
  if (mpsStack.length > 0 || continuationPrefix || inOutputPhase || pendingOutputs.length > 0 || stack.length > 0) {
    flushRung(lines.length, lines[lines.length - 1] ?? '');
  }

  if (!sawEnd && rungs.length > 0) {
    warnings.push('Giriş metninde END komutu yoktu; program sonuna END otomatik eklendi.');
  }

  if (errors.length > 0) {
    return {
      success: false,
      errors,
      warnings,
      parsedRungCount: rungs.length,
    };
  }

  if (rungs.length === 0) {
    const blank = createBlankProgram(model, projectName, 4);
    return {
      success: true,
      program: {
        ...blank,
        deviceComments: { ...existingComments, ...inlineComments },
      },
      errors: [],
      warnings,
      parsedRungCount: 0,
    };
  }

  // Çıkış dallarını WPLSoft / föy çizimindeki gibi kontağın hemen sağından bağla (yalnızca görünüm).
  const finalRungs: LadderRung[] = [...rungs.map((r) => alignOutputBranchesLeft(r, model)), createEndRung()];
  const now = new Date().toISOString();

  return {
    success: true,
    program: {
      version: '1.0',
      projectName,
      model,
      columns: LADDER_TOTAL_COLUMNS,
      rungs: finalRungs,
      deviceComments: { ...existingComments, ...inlineComments },
      updatedAt: now,
    },
    errors: [],
    warnings,
    parsedRungCount: rungs.length,
  };
}
