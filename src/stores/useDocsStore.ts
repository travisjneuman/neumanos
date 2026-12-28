import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware';
import { nanoid } from 'nanoid';
import type {
  Doc,
  DocFolder,
  PlatformDocMeta,
  ProfessionalDoc,
  SpreadsheetDoc,
  PresentationDoc,
  SpreadsheetSheet,
  Slide,
  SlideTheme,
  DocType,
} from '../types';
import { indexedDBService } from '../services/indexedDB';
import { logger } from '../services/logger';
import { saveStatusActions, useSaveStatus } from './useSaveStatus';
import { useProjectContextStore, matchesProjectFilter } from './useProjectContextStore';
import { toast } from './useToastStore';
import { useActivityStore } from './useActivityStore';

const log = logger.module('DocsStore');

const DOCS_STORAGE_KEY = 'docs-store';
const DOCS_STORAGE_VERSION = 1;

export type DocsHydrationStatus = 'hydrating' | 'hydrated' | 'error';

export interface DocsHydrationState {
  status: DocsHydrationStatus;
  error: string | null;
}

type PersistedDocsState = Partial<
  Pick<DocsStoreState, 'docs' | 'folders' | 'viewMode' | 'sidebarExpanded'>
>;

let allowPersistence = false;
let lastHydrationErrorMessage: string | null = null;
let activeRehydrationPromise: Promise<void> | null = null;
let hydrationSnapshot: DocsHydrationState = Object.freeze({
  status: 'hydrating',
  error: null,
});

const hydrationListeners = new Set<() => void>();

function emitHydrationChange(): void {
  hydrationListeners.forEach((listener) => listener());
}

function setHydrationState(status: DocsHydrationStatus, error: string | null): void {
  if (hydrationSnapshot.status === status && hydrationSnapshot.error === error) {
    return;
  }
  hydrationSnapshot = Object.freeze({ status, error });
  emitHydrationChange();
}

function formatHydrationError(error: unknown): string {
  if (error instanceof SyntaxError) {
    return 'Stored documents data is not valid JSON.';
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error;
  }
  return 'Unable to read saved documents from local storage.';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPersistedDoc(value: unknown): value is Doc {
  if (!isPlainObject(value)) {
    return false;
  }

  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.title !== 'string' ||
    (value.type !== 'doc' && value.type !== 'sheet' && value.type !== 'slides')
  ) {
    return false;
  }

  if (
    value.source !== undefined &&
    value.source !== 'user' &&
    value.source !== 'platform'
  ) {
    return false;
  }

  if (
    value.folderId !== undefined &&
    value.folderId !== null &&
    typeof value.folderId !== 'string'
  ) {
    return false;
  }

  if (value.type === 'doc' && value.content !== undefined && typeof value.content !== 'string') {
    return false;
  }

  if (value.type === 'sheet' && value.sheets !== undefined && !Array.isArray(value.sheets)) {
    return false;
  }

  if (value.type === 'slides' && value.slides !== undefined && !Array.isArray(value.slides)) {
    return false;
  }

  return true;
}

function isValidPersistedFolder(value: unknown): value is DocFolder {
  if (!isPlainObject(value)) {
    return false;
  }

  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    (value.parentId === undefined || value.parentId === null || typeof value.parentId === 'string')
  );
}

function validatePersistedVersion(version: unknown): void {
  if (version === undefined) {
    return;
  }

  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) {
    throw new Error('Stored documents version is invalid.');
  }

  if (version > DOCS_STORAGE_VERSION) {
    throw new Error('Stored documents use a newer unsupported format.');
  }
}

function validatePersistedState(state: unknown): PersistedDocsState {
  if (!isPlainObject(state)) {
    throw new Error('Stored documents state is invalid.');
  }

  if (
    state.docs !== undefined &&
    (!Array.isArray(state.docs) || !state.docs.every(isValidPersistedDoc))
  ) {
    throw new Error('Stored documents list is invalid.');
  }

  if (
    state.folders !== undefined &&
    (!Array.isArray(state.folders) || !state.folders.every(isValidPersistedFolder))
  ) {
    throw new Error('Stored document folders list is invalid.');
  }

  return state as PersistedDocsState;
}

function validatePersistedEnvelope(raw: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Stored documents data is not valid JSON.');
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.state)) {
    throw new Error('Stored documents data is malformed.');
  }

  validatePersistedVersion(parsed.version);
  validatePersistedState(parsed.state);
}

export function getDocsHydrationState(): DocsHydrationState {
  return hydrationSnapshot;
}

export function isDocsStoreHydrated(): boolean {
  return hydrationSnapshot.status === 'hydrated' && allowPersistence;
}

export function subscribeDocsHydration(listener: () => void): () => void {
  hydrationListeners.add(listener);
  return () => {
    hydrationListeners.delete(listener);
  };
}

export function useDocsHydration(): DocsHydrationState {
  return useSyncExternalStore(
    subscribeDocsHydration,
    getDocsHydrationState,
    getDocsHydrationState
  );
}

function ensureDocsHydratedForWrite(actionName: string): boolean {
  if (isDocsStoreHydrated()) {
    return true;
  }

  log.warn(`Blocked ${actionName} before docs store finished hydrating`, {
    status: hydrationSnapshot.status,
  });
  return false;
}

function assertDocsHydratedForWrite(actionName: string): void {
  if (ensureDocsHydratedForWrite(actionName)) {
    return;
  }

  const message =
    hydrationSnapshot.status === 'error'
      ? 'Documents could not be loaded from storage. Retry loading before making changes.'
      : 'Documents are still loading from storage. Please try again in a moment.';
  toast.error(message);
  throw new Error(message);
}

function createDocsStorage(): StateStorage {
  return {
    getItem: async (name: string): Promise<string | null> => {
      if (indexedDBService.isSupported()) {
        let stored: string | null;
        try {
          stored = await indexedDBService.getItem(name);
        } catch (error) {
          log.error(`Failed to read ${name} from IndexedDB`, { error });
          throw error;
        }

        if (stored !== null && stored !== undefined) {
          if (typeof stored !== 'string') {
            throw new Error('Stored documents data is not a valid string.');
          }
          validatePersistedEnvelope(stored);
          return stored;
        }
      }

      let localStored: string | null;
      try {
        localStored = localStorage.getItem(name);
      } catch (error) {
        log.error(`Failed to read ${name} from localStorage`, { error });
        throw error;
      }

      if (localStored !== null) {
        validatePersistedEnvelope(localStored);
        if (indexedDBService.isSupported()) {
          try {
            await indexedDBService.setItem(name, localStored);
          } catch (migrationError) {
            log.warn(`Failed to migrate ${name} from localStorage to IndexedDB`, {
              error: migrationError,
            });
          }
        }
        return localStored;
      }

      return null;
    },

    setItem: async (name: string, value: string): Promise<void> => {
      if (!allowPersistence) {
        log.warn(`Blocked write to ${name} before successful hydration`, {
          status: hydrationSnapshot.status,
        });
        return;
      }

      try {
        saveStatusActions.setSaving();

        if (indexedDBService.isSupported()) {
          await indexedDBService.setItem(name, value);
        } else {
          localStorage.setItem(name, value);
        }

        saveStatusActions.setSaved();
      } catch (error) {
        log.error(`Failed to save ${name}`, { error });
        saveStatusActions.setError(`Failed to save ${name}`);
      }
    },

    removeItem: async (name: string): Promise<void> => {
      try {
        if (indexedDBService.isSupported()) {
          await indexedDBService.removeItem(name);
        }
        localStorage.removeItem(name);
      } catch (error) {
        log.error(`Failed to remove ${name}`, { error });
      }
    },
  };
}

// Default slide theme
const DEFAULT_THEME: SlideTheme = {
  id: 'default',
  name: 'Default',
  colors: {
    primary: '#6366F1',
    secondary: '#8B5CF6',
    accent: '#06B6D4',
    background: '#FFFFFF',
    text: '#1F2937',
  },
  fonts: {
    heading: 'Inter',
    body: 'Inter',
  },
};

// Create empty sheet
function createEmptySheet(name: string = 'Sheet 1'): SpreadsheetSheet {
  // Create 100 rows x 26 columns of empty cells
  const data: string[][] = Array.from({ length: 100 }, () =>
    Array.from({ length: 26 }, () => '')
  );

  return {
    id: nanoid(),
    name,
    data,
    columnWidths: Array(26).fill(100),
    rowHeights: Array(100).fill(24),
    cellStyles: {},
    mergedCells: [],
  };
}

// Create empty slide
function createEmptySlide(order: number): Slide {
  return {
    id: nanoid(),
    order,
    background: { type: 'color', color: '#FFFFFF' },
    elements: [],
    speakerNotes: '',
    layout: 'blank',
  };
}

interface DocsStoreState {
  // User documents (persisted)
  docs: Doc[];
  folders: DocFolder[];

  // Platform docs metadata (loaded from build output)
  platformDocs: PlatformDocMeta[];

  // UI state
  activeFolderId: string | null;
  activeDocId: string | null;
  viewMode: 'list' | 'grid';
  sidebarExpanded: boolean;

  // Document CRUD
  createDoc: (type: DocType, title?: string, folderId?: string) => string;
  updateDoc: (id: string, updates: Partial<Doc>) => void;
  deleteDoc: (id: string) => void;
  duplicateDoc: (id: string) => string | null;

  // Folder CRUD
  createFolder: (name: string, parentId?: string | null) => string;
  updateFolder: (id: string, updates: Partial<DocFolder>) => void;
  deleteFolder: (id: string) => void;

  // Navigation
  setActiveDoc: (id: string | null) => void;
  setActiveFolder: (id: string | null) => void;
  setViewMode: (mode: 'list' | 'grid') => void;
  toggleSidebar: () => void;

  // Platform docs
  setPlatformDocs: (docs: PlatformDocMeta[]) => void;

  // Project context filtering
  getFilteredDocs: () => Doc[];

  // Recent docs
  trackDocAccess: (id: string) => void;
  getRecentDocs: (limit?: number) => Doc[];

  // Getters
  getDocById: (id: string) => Doc | undefined;
  getFolderById: (id: string) => DocFolder | undefined;
  getDocsInFolder: (folderId: string | null) => Doc[];
  getSubfolders: (parentId: string | null) => DocFolder[];
}

export const useDocsStore = create<DocsStoreState>()(
  persist(
    (set, get) => ({
      // Initial state
      docs: [],
      folders: [],
      platformDocs: [],
      activeFolderId: null,
      activeDocId: null,
      viewMode: 'list',
      sidebarExpanded: true,

      // Create a new document
      createDoc: (type, title, folderId) => {
        assertDocsHydratedForWrite('createDoc');
        const id = nanoid();
        const now = new Date().toISOString();
        const activeProjects = useProjectContextStore.getState().activeProjectIds;

        let newDoc: Doc;

        switch (type) {
          case 'doc':
            newDoc = {
              id,
              title: title || 'Untitled Document',
              source: 'user',
              type: 'doc',
              folderId: folderId || undefined,
              createdAt: now,
              updatedAt: now,
              order: get().docs.length,
              version: 1,
              projectIds: activeProjects,
              content: JSON.stringify({
                type: 'doc',
                content: [{ type: 'paragraph' }],
              }),
            } as ProfessionalDoc;
            break;

          case 'sheet':
            newDoc = {
              id,
              title: title || 'Untitled Spreadsheet',
              source: 'user',
              type: 'sheet',
              folderId: folderId || undefined,
              createdAt: now,
              updatedAt: now,
              order: get().docs.length,
              version: 1,
              projectIds: activeProjects,
              sheets: [createEmptySheet()],
              activeSheetIndex: 0,
            } as SpreadsheetDoc;
            break;

          case 'slides':
            newDoc = {
              id,
              title: title || 'Untitled Presentation',
              source: 'user',
              type: 'slides',
              folderId: folderId || undefined,
              createdAt: now,
              updatedAt: now,
              order: get().docs.length,
              version: 1,
              projectIds: activeProjects,
              slides: [createEmptySlide(0)],
              theme: DEFAULT_THEME,
            } as PresentationDoc;
            break;
        }

        set((state) => ({
          docs: [...state.docs, newDoc],
          activeDocId: id,
        }));

        toast.success(
          `Created ${type === 'doc' ? 'document' : type === 'sheet' ? 'spreadsheet' : 'presentation'}`
        );
        useActivityStore.getState().logActivity({
          type: 'created',
          module: 'docs',
          entityId: id,
          entityTitle: newDoc.title,
        });

        return id;
      },

      // Update a document
      updateDoc: (id, updates) => {
        if (!ensureDocsHydratedForWrite('updateDoc')) return;
        const doc = get().docs.find((d) => d.id === id);
        if (!doc) return;
        set((state) => ({
          docs: state.docs.map((d) => {
            if (d.id !== id) return d;
            // Preserve the discriminated union type by casting
            const updatedDoc = {
              ...d,
              ...updates,
              updatedAt: new Date().toISOString(),
              version: d.version + 1,
            } as Doc;
            return updatedDoc;
          }),
        }));
        useActivityStore.getState().logActivity({
          type: 'updated',
          module: 'docs',
          entityId: id,
          entityTitle: doc.title,
        });
      },

      // Delete a document
      deleteDoc: (id) => {
        if (!ensureDocsHydratedForWrite('deleteDoc')) return;
        const doc = get().docs.find((d) => d.id === id);
        if (!doc) return;

        set((state) => ({
          docs: state.docs.filter((d) => d.id !== id),
          activeDocId: state.activeDocId === id ? null : state.activeDocId,
        }));

        toast.success(`Deleted "${doc.title}"`);
      },

      // Duplicate a document
      duplicateDoc: (id) => {
        if (!ensureDocsHydratedForWrite('duplicateDoc')) return null;
        const doc = get().docs.find((d) => d.id === id);
        if (!doc || doc.source === 'platform') return null;

        const newId = nanoid();
        const now = new Date().toISOString();

        const newDoc: Doc = {
          ...doc,
          id: newId,
          title: `${doc.title} (Copy)`,
          createdAt: now,
          updatedAt: now,
          version: 1,
          order: get().docs.length,
        };

        set((state) => ({
          docs: [...state.docs, newDoc],
        }));

        toast.success(`Duplicated "${doc.title}"`);
        return newId;
      },

      // Create a folder
      createFolder: (name, parentId = null) => {
        assertDocsHydratedForWrite('createFolder');
        const id = nanoid();
        const now = new Date().toISOString();

        const newFolder: DocFolder = {
          id,
          name,
          parentId,
          createdAt: now,
          order: get().folders.length,
        };

        set((state) => ({
          folders: [...state.folders, newFolder],
        }));

        toast.success(`Created folder "${name}"`);
        return id;
      },

      // Update a folder
      updateFolder: (id, updates) => {
        if (!ensureDocsHydratedForWrite('updateFolder')) return;
        if (!get().folders.some((folder) => folder.id === id)) return;
        set((state) => ({
          folders: state.folders.map((folder) =>
            folder.id === id ? { ...folder, ...updates } : folder
          ),
        }));
      },

      // Delete a folder (moves contents to parent/root)
      deleteFolder: (id) => {
        if (!ensureDocsHydratedForWrite('deleteFolder')) return;
        const folder = get().folders.find((f) => f.id === id);
        if (!folder) return;

        set((state) => ({
          // Move all docs in this folder to parent or root
          docs: state.docs.map((doc) =>
            doc.folderId === id
              ? { ...doc, folderId: folder.parentId || undefined }
              : doc
          ),
          // Move all subfolders to parent or root
          folders: state.folders
            .filter((f) => f.id !== id)
            .map((f) =>
              f.parentId === id ? { ...f, parentId: folder.parentId } : f
            ),
          activeFolderId:
            state.activeFolderId === id ? folder.parentId : state.activeFolderId,
        }));

        toast.success(`Deleted folder "${folder.name}"`);
      },

      // Navigation
      setActiveDoc: (id) => {
        if (!ensureDocsHydratedForWrite('setActiveDoc')) return;

        const currentState = get();
        if (id === null) {
          if (currentState.activeDocId === null) {
            return;
          }
          set({ activeDocId: null });
          return;
        }

        const targetDoc = currentState.docs.find((doc) => doc.id === id);
        if (currentState.activeDocId === id && (!targetDoc || targetDoc.lastAccessedAt)) {
          return;
        }

        if (targetDoc) {
          const accessedAt = new Date().toISOString();
          set((state) => ({
            activeDocId: id,
            docs: state.docs.map((doc) =>
              doc.id === id ? ({ ...doc, lastAccessedAt: accessedAt } as Doc) : doc
            ),
          }));
        } else {
          set({ activeDocId: id });
        }
      },

      setActiveFolder: (id) => {
        if (!ensureDocsHydratedForWrite('setActiveFolder')) return;
        if (get().activeFolderId === id) return;
        set({ activeFolderId: id });
      },

      setViewMode: (mode) => {
        if (!ensureDocsHydratedForWrite('setViewMode')) return;
        if (get().viewMode === mode) return;
        set({ viewMode: mode });
      },

      toggleSidebar: () => {
        if (!ensureDocsHydratedForWrite('toggleSidebar')) return;
        set((state) => ({ sidebarExpanded: !state.sidebarExpanded }));
      },

      // Platform docs
      setPlatformDocs: (docs) => {
        if (!ensureDocsHydratedForWrite('setPlatformDocs')) return;
        set({ platformDocs: docs });
      },

      // Project context filtering
      getFilteredDocs: () => {
        const { docs } = get();
        const { activeProjectIds } = useProjectContextStore.getState();

        // Filter user docs using centralized project filter utility
        return docs.filter(
          (d) =>
            d.source === 'user' &&
            matchesProjectFilter(d.projectIds, activeProjectIds)
        );
      },

      // Recent docs
      trackDocAccess: (id) => {
        if (!ensureDocsHydratedForWrite('trackDocAccess')) return;
        if (!get().docs.some((doc) => doc.id === id)) return;
        const accessedAt = new Date().toISOString();
        set((state) => ({
          docs: state.docs.map((doc) =>
            doc.id === id
              ? ({ ...doc, lastAccessedAt: accessedAt } as Doc)
              : doc
          ),
        }));
      },

      getRecentDocs: (limit = 10) => {
        const { docs } = get();
        const { activeProjectIds } = useProjectContextStore.getState();

        return docs
          .filter(
            (d) =>
              d.source === 'user' &&
              d.lastAccessedAt &&
              matchesProjectFilter(d.projectIds, activeProjectIds)
          )
          .sort((a, b) => {
            const aTime = a.lastAccessedAt || a.updatedAt;
            const bTime = b.lastAccessedAt || b.updatedAt;
            return bTime.localeCompare(aTime);
          })
          .slice(0, limit);
      },

      // Getters
      getDocById: (id) => {
        return get().docs.find((d) => d.id === id);
      },

      getFolderById: (id) => {
        return get().folders.find((f) => f.id === id);
      },

      getDocsInFolder: (folderId) => {
        return get()
          .docs.filter((d) => {
            if (folderId === null) {
              return !d.folderId;
            }
            return d.folderId === folderId;
          })
          .sort((a, b) => a.order - b.order);
      },

      getSubfolders: (parentId) => {
        return get()
          .folders.filter((f) => f.parentId === parentId)
          .sort((a, b) => a.order - b.order);
      },
    }),
    {
      name: DOCS_STORAGE_KEY,
      storage: createJSONStorage(() => createDocsStorage()),
      partialize: (state) => ({
        docs: state.docs,
        folders: state.folders,
        viewMode: state.viewMode,
        sidebarExpanded: state.sidebarExpanded,
      }),
      version: DOCS_STORAGE_VERSION,
      migrate: (persisted, version) => {
        validatePersistedVersion(version);
        validatePersistedState(persisted);
        return persisted;
      },
      merge: (persistedState, currentState) => {
        if (persistedState === undefined) {
          allowPersistence = true;
          return currentState;
        }

        const persisted = validatePersistedState(persistedState);

        const nextViewMode =
          persisted.viewMode === 'list' || persisted.viewMode === 'grid'
            ? persisted.viewMode
            : currentState.viewMode;

        const nextSidebarExpanded =
          typeof persisted.sidebarExpanded === 'boolean'
            ? persisted.sidebarExpanded
            : currentState.sidebarExpanded;

        allowPersistence = true;

        return {
          ...currentState,
          docs: persisted.docs ?? currentState.docs,
          folders: persisted.folders ?? currentState.folders,
          viewMode: nextViewMode,
          sidebarExpanded: nextSidebarExpanded,
        };
      },
      onRehydrateStorage: () => {
        allowPersistence = false;
        setHydrationState('hydrating', null);

        return (_state, error) => {
          if (error) {
            allowPersistence = false;
            const message = formatHydrationError(error);
            const saveStatusError = `Failed to load ${DOCS_STORAGE_KEY}: ${message}`;
            lastHydrationErrorMessage = saveStatusError;
            log.error(
              'Docs store hydration failed',
              error instanceof SyntaxError ? { errorName: error.name } : { error }
            );
            setHydrationState('error', message);
            saveStatusActions.setError(saveStatusError);
          }
        };
      },
    }
  )
);

function markDocsHydrated(): void {
  const previousErrorMessage = lastHydrationErrorMessage;
  lastHydrationErrorMessage = null;
  allowPersistence = true;
  setHydrationState('hydrated', null);

  if (
    previousErrorMessage !== null &&
    useSaveStatus.getState().errorMessage === previousErrorMessage
  ) {
    saveStatusActions.setIdle();
  }
}

useDocsStore.persist.onFinishHydration(() => {
  markDocsHydrated();
});

if (useDocsStore.persist.hasHydrated() && hydrationSnapshot.status === 'hydrating') {
  markDocsHydrated();
}

export function retryDocsHydration(): Promise<void> {
  if (activeRehydrationPromise) {
    return activeRehydrationPromise;
  }

  if (hydrationSnapshot.status !== 'error') {
    return Promise.resolve();
  }

  let resolveRetry!: () => void;
  let rejectRetry!: (error: unknown) => void;
  const retryPromise = new Promise<void>((resolve, reject) => {
    resolveRetry = resolve;
    rejectRetry = reject;
  });
  activeRehydrationPromise = retryPromise;

  const cleanup = () => {
    if (activeRehydrationPromise === retryPromise) {
      activeRehydrationPromise = null;
    }
  };

  try {
    Promise.resolve(useDocsStore.persist.rehydrate()).then(
      () => {
        cleanup();
        resolveRetry();
      },
      (error) => {
        cleanup();
        rejectRetry(error);
      }
    );
  } catch (error) {
    cleanup();
    rejectRetry(error);
  }

  return retryPromise;
}

export default useDocsStore;
