import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"

export type MemoryJsonValue =
  | null
  | boolean
  | number
  | string
  | MemoryJsonValue[]
  | { [key: string]: MemoryJsonValue }

export type MemoryStorageScanResult = {
  entries: ReadonlyArray<{ key: string; value: unknown }>
  next?: string
}

export interface MemoryStoragePort {
  get(key: string): Promise<unknown>
  set(key: string, value: MemoryJsonValue): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<MemoryStorageScanResult>
}

export const MEMORY_KINDS = [
  "finding",
  "reference",
  "architecture",
  "root_cause",
  "decision",
  "rejected_approach",
  "verification",
  "open_question",
  "report",
] as const
export const MemoryKindSchema = z.enum(MEMORY_KINDS)
export type MemoryKind = z.infer<typeof MemoryKindSchema>

export const MemoryReferenceKindSchema = z.enum(["file", "symbol", "command", "url", "note"])
export type MemoryReferenceKind = z.infer<typeof MemoryReferenceKindSchema>

export const MemoryReferenceSchema = z
  .object({
    kind: MemoryReferenceKindSchema,
    value: z.string().min(1).refine((value) => utf8Bytes(value) <= 1_024, "reference value exceeds 1024 bytes"),
  })
  .strict()
export type MemoryReference = z.infer<typeof MemoryReferenceSchema>

export const MEMORY_LIMITS = {
  maxWorkspaceBytes: 8_192,
  maxContextBytes: 512,
  maxIDChars: 64,
  maxTitleChars: 200,
  maxBodyBytes: 4_096,
  maxReferences: 20,
  maxQueryChars: 256,
  maxListLimit: 100,
  defaultListLimit: 20,
  maxSearchLimit: 50,
  defaultSearchLimit: 10,
  maxAuthorChars: 128,
  maxProvenanceRefChars: 128,
  maxRevisionChars: 256,
  defaultMaxEntriesPerContext: 200,
  defaultMaxEntryAgeMs: 7 * 24 * 60 * 60 * 1_000,
  defaultMaxContextAgeMs: 30 * 24 * 60 * 60 * 1_000,
  defaultMaxContexts: 100,
} as const

export type MemoryScope = {
  workspace: string
  context: string
}

export type MemoryProvenanceInput = {
  author: string
  runID?: string
  stepID?: string
  nodeID?: string
  observedRevision?: string
  observedAt?: number
}

export type MemoryProvenance = MemoryProvenanceInput & {
  observedAt: number
  author: string
}

export type MemoryEntryInput = {
  kind: MemoryKind
  title: string
  body: string
  references?: MemoryReference[]
}

export type MemoryEntryPatch = {
  kind?: MemoryKind
  title?: string
  body?: string
  references?: MemoryReference[]
}

export type MemoryEntry = {
  id: string
  kind: MemoryKind
  title: string
  body: string
  references: MemoryReference[]
  provenance: MemoryProvenance
  revision: number
  createdAt: number
  updatedAt: number
}

export type MemoryFreshness = "fresh" | "stale" | "unknown"
export type MemoryEntryView = MemoryEntry & { freshness: MemoryFreshness }

export type MemorySaveOptions = { id?: string }
export type MemoryReadOptions = { currentRevision?: string }
export type MemoryListOptions = MemoryReadOptions & { kind?: MemoryKind; limit?: number }
export type MemorySearchOptions = MemoryReadOptions & { kind?: MemoryKind; limit?: number }
export type MemoryUpdateOptions = { expectedRevision?: number }

export type MemoryPruneOptions = {
  workspace?: string
  now?: number
  maxAgeMs?: number
  maxContexts?: number
  maxContextAgeMs?: number
}

export type MemoryPruneResult = {
  entriesRemoved: number
  contextsRemoved: number
}

export type CreateMemoryStoreOptions = {
  storage: MemoryStoragePort
  now?: () => number
  idFactory?: () => string
  prefix?: string
  maxEntriesPerContext?: number
  maxEntryAgeMs?: number
  maxContextAgeMs?: number
  maxContexts?: number
}

export interface MemoryStore {
  save(
    scope: MemoryScope,
    input: MemoryEntryInput,
    provenance: MemoryProvenanceInput,
    options?: MemorySaveOptions,
  ): Promise<MemoryEntry>
  update(
    scope: MemoryScope,
    id: string,
    patch: MemoryEntryPatch,
    provenance: MemoryProvenanceInput,
    options?: MemoryUpdateOptions,
  ): Promise<MemoryEntry>
  get(scope: MemoryScope, id: string, options?: MemoryReadOptions): Promise<MemoryEntryView | undefined>
  list(scope: MemoryScope, options?: MemoryListOptions): Promise<MemoryEntryView[]>
  search(scope: MemoryScope, query: string, options?: MemorySearchOptions): Promise<MemoryEntryView[]>
  deactivate(scope: MemoryScope): Promise<void>
  dispose(scope: MemoryScope): Promise<void>
  prune(options?: MemoryPruneOptions): Promise<MemoryPruneResult>
}

export class MemoryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MemoryError"
  }
}

export class MemoryValidationError extends MemoryError {
  constructor(message: string) {
    super(message)
    this.name = "MemoryValidationError"
  }
}

export class MemoryNotFoundError extends MemoryError {
  constructor(readonly id: string) {
    super(`memory entry not found: ${id}`)
    this.name = "MemoryNotFoundError"
  }
}

export class MemoryConflictError extends MemoryError {
  constructor(
    readonly id: string,
    readonly currentRevision: number,
    message = `stale memory revision; current revision is ${currentRevision}`,
  ) {
    super(message)
    this.name = "MemoryConflictError"
  }
}

export class MemoryDeactivatedError extends MemoryError {
  constructor(message = "memory context is deactivated and rejects writes") {
    super(message)
    this.name = "MemoryDeactivatedError"
  }
}

export class MemoryCorruptionError extends MemoryError {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(message)
    this.name = "MemoryCorruptionError"
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8")
}

function noNul(value: string): boolean {
  return !value.includes("\u0000")
}

function noControl(value: string): boolean {
  return !/[\u0000-\u001f\u007f]/u.test(value)
}

function cleanString(value: string, label: string, maxBytes: number): string {
  if (!noNul(value)) throw new MemoryValidationError(`${label} cannot contain NUL`)
  if (utf8Bytes(value) > maxBytes) throw new MemoryValidationError(`${label} exceeds ${maxBytes} bytes`)
  return value
}

const ScopeSchema = z
  .object({
    workspace: z.string().min(1).refine(noNul, "workspace cannot contain NUL"),
    context: z.string().min(1).refine(noNul, "context cannot contain NUL"),
  })
  .strict()

const ContentSchema = z
  .object({
    kind: MemoryKindSchema,
    title: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxTitleChars)
      .refine((value) => value.trim().length > 0, "title cannot be blank")
      .refine(noControl, "title cannot contain control characters"),
    body: z
      .string()
      .min(1)
      .refine(noNul, "body cannot contain NUL")
      .refine((value) => utf8Bytes(value) <= MEMORY_LIMITS.maxBodyBytes, `body exceeds ${MEMORY_LIMITS.maxBodyBytes} bytes`),
    references: z.array(MemoryReferenceSchema).max(MEMORY_LIMITS.maxReferences).optional(),
  })
  .strict()

const PatchSchema = z
  .object({
    kind: MemoryKindSchema.optional(),
    title: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxTitleChars)
      .refine((value) => value.trim().length > 0, "title cannot be blank")
      .refine(noControl, "title cannot contain control characters")
      .optional(),
    body: z
      .string()
      .min(1)
      .refine(noNul, "body cannot contain NUL")
      .refine((value) => utf8Bytes(value) <= MEMORY_LIMITS.maxBodyBytes, `body exceeds ${MEMORY_LIMITS.maxBodyBytes} bytes`)
      .optional(),
    references: z.array(MemoryReferenceSchema).max(MEMORY_LIMITS.maxReferences).optional(),
  })
  .strict()

const ID_CHARS = /^[A-Za-z0-9._:-]{1,64}$/u
const IDSchema = z.string().min(1).max(MEMORY_LIMITS.maxIDChars).regex(ID_CHARS, "invalid memory entry id")

const ProvenanceInputSchema = z
  .object({
    author: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxAuthorChars)
      .refine(noControl, "author cannot contain control characters"),
    runID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "runID cannot contain control characters").optional(),
    stepID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "stepID cannot contain control characters").optional(),
    nodeID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "nodeID cannot contain control characters").optional(),
    observedRevision: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxRevisionChars)
      .refine(noControl, "observedRevision cannot contain control characters")
      .optional(),
    observedAt: z.number().int().nonnegative().optional(),
  })
  .strict()

const StoredProvenanceSchema = z
  .object({
    author: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxAuthorChars)
      .refine(noControl, "author cannot contain control characters"),
    runID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "runID cannot contain control characters").optional(),
    stepID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "stepID cannot contain control characters").optional(),
    nodeID: z.string().min(1).max(MEMORY_LIMITS.maxProvenanceRefChars).refine(noControl, "nodeID cannot contain control characters").optional(),
    observedRevision: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxRevisionChars)
      .refine(noControl, "observedRevision cannot contain control characters")
      .optional(),
    observedAt: z.number().int().nonnegative(),
  })
  .strict()

const StoredEntrySchema = z
  .object({
    id: IDSchema,
    kind: MemoryKindSchema,
    title: z
      .string()
      .min(1)
      .max(MEMORY_LIMITS.maxTitleChars)
      .refine((value) => value.trim().length > 0, "title cannot be blank")
      .refine(noControl, "title cannot contain control characters"),
    body: z
      .string()
      .min(1)
      .refine(noNul, "body cannot contain NUL")
      .refine((value) => utf8Bytes(value) <= MEMORY_LIMITS.maxBodyBytes, `body exceeds ${MEMORY_LIMITS.maxBodyBytes} bytes`),
    references: z.array(MemoryReferenceSchema).max(MEMORY_LIMITS.maxReferences),
    provenance: StoredProvenanceSchema,
    revision: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()

const DocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    workspaceDigest: z.string().length(64),
    contextDigest: z.string().length(64),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    deactivatedAt: z.number().int().nonnegative().optional(),
    entries: z.array(StoredEntrySchema).max(10_000),
  })
  .strict()

type MemoryDocument = z.infer<typeof DocumentSchema>
type StoredEntry = z.infer<typeof StoredEntrySchema>

const PREFIX_SCHEMA = z
  .string()
  .min(1)
  .refine(noNul, "prefix cannot contain NUL")
  .refine((value) => utf8Bytes(value) <= 512, "prefix exceeds 512 bytes")

function parseStrict<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new MemoryValidationError(`${label}: ${issue?.message ?? "invalid value"}`)
  }
  return parsed.data
}

function digestsFor(scope: MemoryScope): { workspaceDigest: string; contextDigest: string } {
  return {
    workspaceDigest: sha256(scope.workspace),
    contextDigest: sha256(`${scope.workspace}\u0000${scope.context}`),
  }
}

function validateScope(scope: unknown): MemoryScope {
  const parsed = parseStrict(ScopeSchema, scope, "scope")
  cleanString(parsed.workspace, "workspace", MEMORY_LIMITS.maxWorkspaceBytes)
  cleanString(parsed.context, "context", MEMORY_LIMITS.maxContextBytes)
  return parsed
}

function validateId(id: unknown): string {
  return parseStrict(IDSchema, id, "id")
}

function validateCurrentRevision(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.length === 0 || value.length > MEMORY_LIMITS.maxRevisionChars || !noControl(value)) {
    throw new MemoryValidationError("currentRevision is invalid")
  }
  return value
}

function parseLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new MemoryValidationError(`limit must be an integer between 1 and ${max}`)
  }
  return value
}

function parsePositiveOption(value: unknown, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (typeof resolved !== "number" || !Number.isFinite(resolved) || resolved <= 0) {
    throw new MemoryValidationError(`${label} must be a positive number`)
  }
  return resolved
}

function parsePositiveIntegerOption(value: unknown, fallback: number, label: string): number {
  const resolved = value ?? fallback
  if (typeof resolved !== "number" || !Number.isInteger(resolved) || resolved < 1) {
    throw new MemoryValidationError(`${label} must be a positive integer`)
  }
  return resolved
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function freshnessOf(entry: Pick<MemoryEntry, "provenance">, currentRevision: string | undefined): MemoryFreshness {
  if (entry.provenance.observedRevision === undefined || currentRevision === undefined) return "unknown"
  return entry.provenance.observedRevision === currentRevision ? "fresh" : "stale"
}

function viewOf(entry: MemoryEntry, currentRevision: string | undefined): MemoryEntryView {
  return { ...entry, freshness: freshnessOf(entry, currentRevision) }
}

function sameLogicalContent(
  existing: MemoryEntry,
  input: { kind: MemoryKind; title: string; body: string; references: MemoryReference[] },
  provenance: MemoryProvenance,
): boolean {
  const left = existing.provenance
  return existing.kind === input.kind &&
    existing.title === input.title &&
    existing.body === input.body &&
    JSON.stringify(existing.references) === JSON.stringify(input.references) &&
    left.author === provenance.author &&
    left.runID === provenance.runID &&
    left.stepID === provenance.stepID &&
    left.nodeID === provenance.nodeID &&
    left.observedRevision === provenance.observedRevision
}

function boundEntries(entries: StoredEntry[], max: number, keepID?: string): StoredEntry[] {
  if (entries.length <= max) return entries
  const ordered = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      a.entry.updatedAt - b.entry.updatedAt ||
      a.entry.createdAt - b.entry.createdAt ||
      (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0) ||
      a.index - b.index)
  const remove = new Set<string>()
  for (const item of ordered) {
    if (entries.length - remove.size <= max) break
    if (item.entry.id === keepID) continue
    remove.add(item.entry.id)
  }
  for (const item of ordered) {
    if (entries.length - remove.size <= max) break
    remove.add(item.entry.id)
  }
  return entries.filter((entry) => !remove.has(entry.id))
}

const lockTables = new WeakMap<object, Map<string, Promise<void>>>()

async function withLock<T>(storage: object, key: string, fn: () => Promise<T>): Promise<T> {
  let table = lockTables.get(storage)
  if (!table) {
    table = new Map<string, Promise<void>>()
    lockTables.set(storage, table)
  }
  const previous = table.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  table.set(key, current)
  await previous.catch(() => undefined)
  try {
    return await fn()
  } finally {
    release()
    if (table.get(key) === current) table.delete(key)
  }
}

function tokenizeQuery(query: string): string[] {
  const terms = query.toLowerCase().split(/\s+/u).filter(Boolean)
  return Array.from(new Set(terms)).slice(0, 8)
}

export function createMemoryStore(options: CreateMemoryStoreOptions): MemoryStore {
  const storage = options.storage
  const clock = options.now ?? Date.now
  const idFactory = options.idFactory ?? (() => randomUUID())
  const prefix = parseStrict(PREFIX_SCHEMA, options.prefix ?? "memory/v1", "prefix")
  const maxEntriesPerContext = parsePositiveIntegerOption(
    options.maxEntriesPerContext,
    MEMORY_LIMITS.defaultMaxEntriesPerContext,
    "maxEntriesPerContext",
  )
  const maxEntryAgeMs = parsePositiveOption(options.maxEntryAgeMs, MEMORY_LIMITS.defaultMaxEntryAgeMs, "maxEntryAgeMs")
  const maxContextAgeMs = parsePositiveOption(options.maxContextAgeMs, MEMORY_LIMITS.defaultMaxContextAgeMs, "maxContextAgeMs")
  const maxContexts = parsePositiveIntegerOption(options.maxContexts, MEMORY_LIMITS.defaultMaxContexts, "maxContexts")

  const keyFor = (digests: { workspaceDigest: string; contextDigest: string }) =>
    `${prefix}/${digests.workspaceDigest}/${digests.contextDigest}`

  async function readDocument(
    key: string,
    expected: { workspaceDigest: string; contextDigest: string },
  ): Promise<MemoryDocument | undefined> {
    const value = await storage.get(key)
    if (value === undefined) return undefined
    return parseDocument(key, value, expected)
  }

  function parseDocument(
    key: string,
    value: unknown,
    expected?: { workspaceDigest: string; contextDigest: string },
  ): MemoryDocument {
    const parsed = DocumentSchema.safeParse(value)
    if (!parsed.success) throw new MemoryCorruptionError(key, `stored memory context at ${key} is invalid`)
    const document = parsed.data
    if (expected !== undefined &&
        (document.workspaceDigest !== expected.workspaceDigest || document.contextDigest !== expected.contextDigest)) {
      throw new MemoryCorruptionError(key, `stored memory context at ${key} does not match its scope`)
    }
    if (key !== `${prefix}/${document.workspaceDigest}/${document.contextDigest}`) {
      throw new MemoryCorruptionError(key, `stored memory context at ${key} does not match its key`)
    }
    return document
  }

  async function writeDocument(key: string, document: MemoryDocument): Promise<void> {
    const parsed = DocumentSchema.parse(document)
    await storage.set(key, cloneJson(parsed) as MemoryJsonValue)
  }

  function provenanceOf(input: MemoryProvenanceInput): MemoryProvenance {
    const parsed = parseStrict(ProvenanceInputSchema, input, "provenance")
    return { ...parsed, observedAt: parsed.observedAt ?? clock() }
  }

  function contentOf(input: MemoryEntryInput) {
    const parsed = parseStrict(ContentSchema, input, "entry")
    return {
      kind: parsed.kind,
      title: parsed.title,
      body: parsed.body,
      references: parsed.references ?? [],
    }
  }

  function patchOf(patch: MemoryEntryPatch) {
    return parseStrict(PatchSchema, patch, "patch")
  }

  function deactivated(document: MemoryDocument | undefined): boolean {
    return document?.deactivatedAt !== undefined
  }

  async function generateId(key: string, entries: MemoryEntry[]): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = validateId(idFactory())
      if (!entries.some((entry) => entry.id === candidate)) return candidate
    }
    throw new MemoryConflictError("generated-id", 1, "memory id factory produced a colliding id")
  }

  return {
    async save(scope, input, provenance, saveOptions = {}) {
      const validScope = validateScope(scope)
      const content = contentOf(input)
      const provenanceValue = provenanceOf(provenance)
      const requestedID = saveOptions.id === undefined ? undefined : validateId(saveOptions.id)
      const digests = digestsFor(validScope)
      const key = keyFor(digests)
      return withLock(storage, key, async () => {
        const document = await readDocument(key, digests)
        if (deactivated(document)) throw new MemoryDeactivatedError()
        const entries = document ? [...document.entries] : []
        if (requestedID !== undefined) {
          const existing = entries.find((entry) => entry.id === requestedID)
          if (existing) {
            if (sameLogicalContent(existing, content, provenanceValue)) return existing
            throw new MemoryConflictError(requestedID, existing.revision, `memory entry ${requestedID} already exists with different content`)
          }
        }
        const id = requestedID ?? await generateId(key, entries)
        const now = clock()
        const entry: StoredEntry = {
          id,
          ...content,
          provenance: provenanceValue,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        }
        entries.push(entry)
        const next: MemoryDocument = {
          schemaVersion: 1,
          ...digests,
          createdAt: document?.createdAt ?? now,
          updatedAt: now,
          entries: boundEntries(entries, maxEntriesPerContext, id),
        }
        await writeDocument(key, next)
        return cloneJson(entry)
      })
    },

    async update(scope, id, patch, provenance, updateOptions = {}) {
      const validScope = validateScope(scope)
      const entryID = validateId(id)
      const changes = patchOf(patch)
      const provenanceValue = provenanceOf(provenance)
      if (updateOptions.expectedRevision !== undefined &&
          (typeof updateOptions.expectedRevision !== "number" ||
            !Number.isInteger(updateOptions.expectedRevision) ||
            updateOptions.expectedRevision < 1)) {
        throw new MemoryValidationError("expectedRevision must be a positive integer")
      }
      const digests = digestsFor(validScope)
      const key = keyFor(digests)
      return withLock(storage, key, async () => {
        const document = await readDocument(key, digests)
        if (!document) throw new MemoryNotFoundError(entryID)
        if (deactivated(document)) throw new MemoryDeactivatedError()
        const index = document.entries.findIndex((entry) => entry.id === entryID)
        if (index < 0) throw new MemoryNotFoundError(entryID)
        const existing = document.entries[index]!
        if (updateOptions.expectedRevision !== undefined && existing.revision !== updateOptions.expectedRevision) {
          throw new MemoryConflictError(entryID, existing.revision)
        }
        const merged = parseStrict(ContentSchema, {
          kind: changes.kind ?? existing.kind,
          title: changes.title ?? existing.title,
          body: changes.body ?? existing.body,
          references: changes.references ?? existing.references,
        }, "entry")
        const now = clock()
        const updated: StoredEntry = {
          ...existing,
          kind: merged.kind,
          title: merged.title,
          body: merged.body,
          references: merged.references ?? [],
          provenance: provenanceValue,
          revision: existing.revision + 1,
          updatedAt: now,
        }
        const entries = [...document.entries]
        entries[index] = updated
        const next: MemoryDocument = {
          ...document,
          updatedAt: now,
          entries: boundEntries(entries, maxEntriesPerContext, entryID),
        }
        await writeDocument(key, next)
        return cloneJson(updated)
      })
    },

    async get(scope, id, readOptions = {}) {
      const validScope = validateScope(scope)
      const entryID = validateId(id)
      const currentRevision = validateCurrentRevision(readOptions.currentRevision)
      const digests = digestsFor(validScope)
      const key = keyFor(digests)
      const document = await readDocument(key, digests)
      const entry = document?.entries.find((item) => item.id === entryID)
      return entry === undefined ? undefined : viewOf(entry, currentRevision)
    },

    async list(scope, listOptions = {}) {
      const validScope = validateScope(scope)
      const kind = listOptions.kind === undefined ? undefined : parseStrict(MemoryKindSchema, listOptions.kind, "kind")
      const limit = parseLimit(listOptions.limit, MEMORY_LIMITS.defaultListLimit, MEMORY_LIMITS.maxListLimit)
      const currentRevision = validateCurrentRevision(listOptions.currentRevision)
      const digests = digestsFor(validScope)
      const document = await readDocument(keyFor(digests), digests)
      if (!document) return []
      return document.entries
        .filter((entry) => kind === undefined || entry.kind === kind)
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((entry) => viewOf(entry, currentRevision))
    },

    async search(scope, query, searchOptions = {}) {
      const validScope = validateScope(scope)
      if (typeof query !== "string" || query.length === 0 || query.length > MEMORY_LIMITS.maxQueryChars || query.includes("\u0000")) {
        throw new MemoryValidationError(`query must be between 1 and ${MEMORY_LIMITS.maxQueryChars} characters`)
      }
      const kind = searchOptions.kind === undefined ? undefined : parseStrict(MemoryKindSchema, searchOptions.kind, "kind")
      const limit = parseLimit(searchOptions.limit, MEMORY_LIMITS.defaultSearchLimit, MEMORY_LIMITS.maxSearchLimit)
      const currentRevision = validateCurrentRevision(searchOptions.currentRevision)
      const terms = tokenizeQuery(query)
      if (terms.length === 0) return []
      const digests = digestsFor(validScope)
      const document = await readDocument(keyFor(digests), digests)
      if (!document) return []
      const scored = document.entries
        .filter((entry) => kind === undefined || entry.kind === kind)
        .map((entry) => {
          const title = entry.title.toLowerCase()
          const body = entry.body.toLowerCase()
          const references = entry.references.map((reference) => reference.value.toLowerCase()).join("\n")
          let score = 0
          for (const term of terms) {
            if (title.includes(term)) score += 3
            if (body.includes(term)) score += 1
            if (references.includes(term)) score += 1
          }
          return { entry, score }
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt || a.entry.id.localeCompare(b.entry.id))
        .slice(0, limit)
      return scored.map((item) => viewOf(item.entry, currentRevision))
    },

    async deactivate(scope) {
      const validScope = validateScope(scope)
      const digests = digestsFor(validScope)
      const key = keyFor(digests)
      await withLock(storage, key, async () => {
        const document = await readDocument(key, digests)
        if (document?.deactivatedAt !== undefined) return
        const now = clock()
        const next: MemoryDocument = document
          ? { ...document, deactivatedAt: now, updatedAt: now }
          : {
              schemaVersion: 1,
              ...digests,
              createdAt: now,
              updatedAt: now,
              deactivatedAt: now,
              entries: [],
            }
        await writeDocument(key, next)
      })
    },

    async dispose(scope) {
      const validScope = validateScope(scope)
      const key = keyFor(digestsFor(validScope))
      await withLock(storage, key, async () => {
        await storage.remove(key)
      })
    },

    async prune(pruneOptions = {}) {
      const now = pruneOptions.now ?? clock()
      if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
        throw new MemoryValidationError("now must be a nonnegative number")
      }
      const ageLimit = parsePositiveOption(pruneOptions.maxAgeMs, maxEntryAgeMs, "maxAgeMs")
      const contextAgeLimit = parsePositiveOption(pruneOptions.maxContextAgeMs, maxContextAgeMs, "maxContextAgeMs")
      const contextLimit = parsePositiveIntegerOption(pruneOptions.maxContexts, maxContexts, "maxContexts")
      const workspace = pruneOptions.workspace === undefined ? undefined : cleanString(pruneOptions.workspace, "workspace", MEMORY_LIMITS.maxWorkspaceBytes)
      const workspaceDigest = workspace === undefined ? undefined : sha256(workspace)

      const keys: string[] = []
      let after: string | undefined
      for (;;) {
        const page = await storage.scan({
          prefix: `${prefix}/`,
          ...(after === undefined ? {} : { after }),
          limit: 500,
        })
        for (const entry of page.entries) keys.push(entry.key)
        if (page.next === undefined || page.entries.length === 0) break
        after = page.next
      }

      let entriesRemoved = 0
      let contextsRemoved = 0
      const remaining: Array<{ key: string; workspaceDigest: string; updatedAt: number }> = []
      const removedKeys = new Set<string>()

      for (const key of keys) {
        await withLock(storage, key, async () => {
          const value = await storage.get(key)
          if (value === undefined) return
          const document = parseDocument(key, value)
          if (workspaceDigest !== undefined && document.workspaceDigest !== workspaceDigest) return
          if (document.updatedAt < now - contextAgeLimit) {
            entriesRemoved += document.entries.length
            contextsRemoved += 1
            removedKeys.add(key)
            await storage.remove(key)
            return
          }
          const kept = document.entries.filter((entry) => entry.updatedAt >= now - ageLimit)
          if (kept.length !== document.entries.length) {
            entriesRemoved += document.entries.length - kept.length
            await writeDocument(key, { ...document, entries: kept })
          }
          remaining.push({ key, workspaceDigest: document.workspaceDigest, updatedAt: document.updatedAt })
        })
      }

      if (remaining.length > contextLimit) {
        const ordered = [...remaining].sort((a, b) => a.updatedAt - b.updatedAt || a.key.localeCompare(b.key))
        const excess = remaining.length - contextLimit
        for (const item of ordered.slice(0, excess)) {
          await withLock(storage, item.key, async () => {
            if (removedKeys.has(item.key)) return
            const value = await storage.get(item.key)
            if (value === undefined) return
            const document = parseDocument(item.key, value)
            entriesRemoved += document.entries.length
            contextsRemoved += 1
            removedKeys.add(item.key)
            await storage.remove(item.key)
          })
        }
      }

      return { entriesRemoved, contextsRemoved }
    },
  }
}
