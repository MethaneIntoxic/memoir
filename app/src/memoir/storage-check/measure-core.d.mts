export const MIB: number
export const WALL_DEFAULT_STEPS_MIB: number[]
export const WALL_HEAVY_STEP_MIB: number
export const WALL_STEPS_MIB: number[]
export function wallSteps(includeHeavy: boolean): number[]
export const notSecureLine: (what: string) => string
export function runQuickChecks(options: { nav: (Navigator | { locks?: LocksLike; storage?: unknown }) | null | undefined; secure: boolean }): Promise<{ locks: string[]; storage: string[] }>
export class MeasureStopped extends Error {}

export type IDBFactoryLike = Pick<IDBFactory, 'open' | 'deleteDatabase'>
export type DeleteOutcome = 'deleted' | 'error' | 'blocked' | 'timeout'

export function median(xs: number[]): number
export function p95(xs: number[]): number
export function roundMs(ms: number): number
export function mb(bytes: number | null | undefined): string
export function describeError(error: unknown): string
export function scratchDatabaseNames(prefix: string): string[]
export function openDatabase(indexedDB: IDBFactoryLike, name: string, upgrade: (db: IDBDatabase) => void): Promise<IDBDatabase>
export function transaction<T>(db: IDBDatabase, stores: string | string[], mode: IDBTransactionMode, work: (t: IDBTransaction) => T): Promise<T>
export function requestResult<T>(request: IDBRequest<T>): Promise<T>
export function deleteDatabase(indexedDB: IDBFactoryLike, name: string, timeoutMs?: number): Promise<DeleteOutcome>
export function deleteDatabases(indexedDB: IDBFactoryLike, names: string[]): Promise<DeleteOutcome[]>
export function makeJpegDataUrl(document: Document, seed: number, noise: number): string
export function buildMemoir(i: number, pool: string[], photos: number): { id: string; assets: Array<{ id: string; dataUrl: string }>; [key: string]: unknown }

export type MeasureEnv = {
  indexedDB: IDBFactoryLike
  document: Document
  storage: Pick<StorageManager, 'estimate'>
  performance: Pick<Performance, 'now'>
  prefix: string
  userAgent?: string
  heap?: () => number | null
  sleep?: (ms: number) => Promise<void>
  shouldStop?: () => boolean
  onProgress?: (text: string) => void
}
export type LibraryResult = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
export function measureLibrary(env: MeasureEnv, options: { n: number; photos: number; noise: number; poolSize?: number }): Promise<LibraryResult>
export function formatLibraryResult(result: LibraryResult, photos: number): string[]

export type WallStep = { mib: number; bytes: number; ok: boolean; ms: number; error?: string }
export type WallResult = { steps: WallStep[]; stopped: boolean; lastOkMib: number | null; firstFailMib: number | null; verdict: string }
export type WallProgress = { mib: number; bytes: number; phase: 'starting' | 'done'; ok?: boolean; ms?: number; error?: string }
export function runValueSizeProbe(options: {
  stepsMib?: number[]
  attempt: (bytes: number) => Promise<void>
  shouldStop?: () => boolean
  onStep?: (step: WallProgress) => void
  now?: () => number
  sleep?: () => Promise<void>
}): Promise<WallResult>
export function createValueAttempt(indexedDB: IDBFactoryLike, databaseName: string, kind?: 'string' | 'bytes'): { attempt: (bytes: number) => Promise<void>; finish: () => Promise<DeleteOutcome> }
export function formatWallResult(result: WallResult): string[]

export type LocksLike = {
  request: (...args: any[]) => Promise<any> // eslint-disable-line @typescript-eslint/no-explicit-any
  query?: () => Promise<{ held?: unknown[]; pending?: unknown[] }>
}
export type LocksResult = { present: boolean; works: boolean; checks: Array<{ name: string; ok: boolean; detail: string }>; error?: string }
export function checkLocks(nav: { locks?: LocksLike } | null | undefined, options?: { name?: string; timeoutMs?: number; settleMs?: number }): Promise<LocksResult>
export function formatLocksResult(result: LocksResult): string[]

export type StorageReport = {
  estimateAvailable: boolean
  persistedAvailable: boolean
  usage?: number | null
  quota?: number | null
  free?: number
  percentUsed?: number
  usageDetails?: unknown
  estimateError?: string
  persisted?: boolean
  persistedError?: string
}
export function readStorageReport(storage: Partial<Pick<StorageManager, 'estimate' | 'persisted'>> | null | undefined): Promise<StorageReport>
export function formatStorageReport(report: StorageReport): string[]
export function formatReport(header: string[], sections: Array<{ title: string; lines: string[] }>): string
