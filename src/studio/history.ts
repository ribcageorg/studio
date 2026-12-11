import type { RigSpec } from '../spec/types';
import type { FloorItem, StudioSelection } from './state';

export interface StudioHistorySnapshot {
  spec: RigSpec | null;
  selection: StudioSelection | null;
  floorItems?: FloorItem[];
}

export function cloneStudioSelection(selection: StudioSelection | null): StudioSelection | null {
  if (!selection) return null;
  if (selection.kind === 'floor') {
    return {
      kind: 'floor',
      id: selection.id,
      name: selection.name,
      ...(selection.frameName ? { frameName: selection.frameName } : {}),
      ...(selection.rigPath ? { rigPath: [...selection.rigPath] } : {}),
    };
  }
  if (selection.kind === 'mount') {
    return {
      kind: 'mount',
      name: selection.name,
      ...(selection.mountPath ? { mountPath: [...selection.mountPath] } : {}),
    };
  }
  return {
    kind: selection.kind,
    name: selection.name,
    ...(selection.rigPath ? { rigPath: [...selection.rigPath] } : {}),
  };
}

export function cloneHistorySnapshot(snapshot: StudioHistorySnapshot): StudioHistorySnapshot {
  return {
    spec: snapshot.spec ? structuredClone(snapshot.spec) : null,
    selection: cloneStudioSelection(snapshot.selection),
    floorItems: snapshot.floorItems ? structuredClone(snapshot.floorItems) : [],
  };
}

/**
 * Pure, immutable Undo/Redo history stack for Ribcage Studio scene mutations.
 * Each pushed checkpoint captures `{ spec, selection }` prior to a mutation and clears
 * any forward redo entries.
 */
export class StudioHistory {
  private readonly undoStack: StudioHistorySnapshot[] = [];
  private readonly redoStack: StudioHistorySnapshot[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public get undoCount(): number {
    return this.undoStack.length;
  }

  public get redoCount(): number {
    return this.redoStack.length;
  }

  /**
   * Records a pre-mutation checkpoint on the undo stack and clears the redo stack.
   */
  public push(snapshot: StudioHistorySnapshot): void {
    this.undoStack.push(cloneHistorySnapshot(snapshot));
    if (this.undoStack.length > this.maxEntries) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  /**
   * Pops the most recent undo checkpoint, saves `current` onto the redo stack,
   * and returns the restored snapshot (or `null` when nothing can be undone).
   */
  public undo(current: StudioHistorySnapshot): StudioHistorySnapshot | null {
    const prev = this.undoStack.pop();
    if (!prev) return null;
    this.redoStack.push(cloneHistorySnapshot(current));
    return cloneHistorySnapshot(prev);
  }

  /**
   * Pops the most recent redo checkpoint, saves `current` onto the undo stack,
   * and returns the restored snapshot (or `null` when nothing can be redone).
   */
  public redo(current: StudioHistorySnapshot): StudioHistorySnapshot | null {
    const next = this.redoStack.pop();
    if (!next) return null;
    this.undoStack.push(cloneHistorySnapshot(current));
    return cloneHistorySnapshot(next);
  }

  /**
   * Clears both undo and redo stacks (e.g. on initial baseline bootstrap).
   */
  public clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}
