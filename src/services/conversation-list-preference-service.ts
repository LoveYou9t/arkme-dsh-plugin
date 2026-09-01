import type { ArkmeSessionCredentials } from '../keychain-store.js'
import { ArkmePluginError, ServiceRuntime, objectValue, stringValue } from './service.js'

export const CHAT_SESSION_CONVERSATION_LIST_ENTITY = 1 as const
export const BOT_DIRECT_CONVERSATION_LIST_ENTITY = 2 as const
export const CONVERSATION_LIST_VISIBLE = 1 as const
export const CONVERSATION_LIST_DISMISSED = 2 as const

const UPDATED_OUTCOME = 1
const IDEMPOTENT_OUTCOME = 2
const MAX_BATCH_SIZE = 200
const MAX_QUERY_REFS = MAX_BATCH_SIZE * 5
const MAX_ENTITY_UID_BYTES = 128

export type ConversationListPreferenceEntityKind =
  | typeof CHAT_SESSION_CONVERSATION_LIST_ENTITY
  | typeof BOT_DIRECT_CONVERSATION_LIST_ENTITY

export interface ConversationListPreferenceRef {
  entityKind: ConversationListPreferenceEntityKind
  entityUid: string
}

export interface ConversationListActivityEvidence {
  sequence: number
  activityAtMillis: number
}

export interface ConversationListPreferenceEntry {
  ownerUserId: number
  ref: ConversationListPreferenceRef
  evidence: ConversationListActivityEvidence
}

export interface ConversationListPreferenceSnapshot {
  ref: ConversationListPreferenceRef
  visibilityState: typeof CONVERSATION_LIST_VISIBLE | typeof CONVERSATION_LIST_DISMISSED
  dismissedThroughSequence: number
  dismissedThroughActivityAtMillis: number
  revision: number
  updatedAtMillis: number
}

export interface ConversationListPreferenceQuery {
  items: ConversationListPreferenceSnapshot[]
}

export interface ConversationListPreferenceOperation {
  ownerUserId: number
  signal?: AbortSignal
}

/** Business-facing port for the Chat-owned conversation-list visibility fact. */
export interface ConversationListPreferencePort {
  query(
    refs: readonly ConversationListPreferenceRef[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceQuery>
  dismiss(
    ref: ConversationListPreferenceRef,
    evidence: ConversationListActivityEvidence,
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot>
  restore(
    ref: ConversationListPreferenceRef,
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot>
  restoreMany(
    refs: readonly ConversationListPreferenceRef[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot[]>
  restoreSnapshotsIfUnchanged(
    snapshots: readonly ConversationListPreferenceSnapshot[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot[]>
}

/** Stateless HTTP/CAS adapter. Server snapshots remain the only persistent owner. */
export class ConversationListPreferenceService implements ConversationListPreferencePort {
  constructor(private readonly runtime: ServiceRuntime) {}

  async query(
    refs: readonly ConversationListPreferenceRef[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceQuery> {
    if (refs.length === 0) return { items: [] }
    const session = await this.requireOwnerSession(operation.ownerUserId)
    return await this.queryWithSession(refs, session, operation.signal)
  }

  async dismiss(
    ref: ConversationListPreferenceRef,
    evidence: ConversationListActivityEvidence,
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot> {
    const normalizedRef = normalizeRef(ref)
    const normalizedEvidence = normalizeEvidence(evidence)
    if (normalizedEvidence.sequence === 0 && normalizedEvidence.activityAtMillis === 0) {
      throw new ArkmePluginError(
        'conversation-list-preference-evidence-unavailable',
        '当前会话活动信息不完整，请刷新后重试',
        true,
        409,
      )
    }
    if (normalizedRef.entityKind === BOT_DIRECT_CONVERSATION_LIST_ENTITY
      && normalizedEvidence.sequence !== 0) {
      throw new ArkmePluginError(
        'conversation-list-preference-evidence-invalid',
        'Bot 会话活动信息无效，请刷新后重试',
        false,
        400,
      )
    }
    const session = await this.requireOwnerSession(operation.ownerUserId)
    const current = await this.queryWithSession([normalizedRef], session, operation.signal)
    return await this.setOne(
      normalizedRef,
      current.items[0]!.revision,
      CONVERSATION_LIST_DISMISSED,
      normalizedEvidence,
      session,
      operation.signal,
    )
  }

  async restore(
    ref: ConversationListPreferenceRef,
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot> {
    return (await this.restoreMany([ref], operation))[0]!
  }

  async restoreMany(
    refs: readonly ConversationListPreferenceRef[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot[]> {
    const normalizedRefs = normalizeRefs(refs)
    if (normalizedRefs.length === 0) return []
    const session = await this.requireOwnerSession(operation.ownerUserId)
    const current = await this.queryWithSession(normalizedRefs, session, operation.signal)
    const restored = new Map(current.items
      .filter(snapshot => snapshot.visibilityState === CONVERSATION_LIST_VISIBLE)
      .map(snapshot => [conversationListPreferenceRefKey(snapshot.ref), snapshot]))
    const writes = current.items
      .filter(snapshot => snapshot.visibilityState === CONVERSATION_LIST_DISMISSED)
      .map(snapshot => ({
        ref: snapshot.ref,
        expectedRevision: snapshot.revision,
        targetVisibilityState: CONVERSATION_LIST_VISIBLE,
        evidence: { sequence: 0, activityAtMillis: 0 },
      } as const))
    const unresolved: ConversationListPreferenceRef[] = []
    for (let offset = 0; offset < writes.length; offset += MAX_BATCH_SIZE) {
      const results = await this.setMany(writes.slice(offset, offset + MAX_BATCH_SIZE), session, operation.signal)
      for (const result of results) {
        if ((result.outcome === UPDATED_OUTCOME || result.outcome === IDEMPOTENT_OUTCOME)
          && result.snapshot.visibilityState === CONVERSATION_LIST_VISIBLE) {
          restored.set(conversationListPreferenceRefKey(result.snapshot.ref), result.snapshot)
        } else {
          unresolved.push(result.snapshot.ref)
        }
      }
    }
    if (unresolved.length > 0) {
      const readback = await this.queryWithSession(unresolved, session, operation.signal)
      for (const snapshot of readback.items) {
        if (snapshot.visibilityState !== CONVERSATION_LIST_VISIBLE) {
          throw new ArkmePluginError(
            'conversation-list-preference-conflict',
            '会话状态已变化，已保留在列表中',
            false,
            409,
          )
        }
        restored.set(conversationListPreferenceRefKey(snapshot.ref), snapshot)
      }
    }
    return normalizedRefs.map(ref => restored.get(conversationListPreferenceRefKey(ref))!)
  }

  async restoreSnapshotsIfUnchanged(
    snapshots: readonly ConversationListPreferenceSnapshot[],
    operation: ConversationListPreferenceOperation,
  ): Promise<ConversationListPreferenceSnapshot[]> {
    const candidates = normalizeDismissedSnapshots(snapshots)
    if (candidates.length === 0) return []
    const session = await this.requireOwnerSession(operation.ownerUserId)
    const restored: ConversationListPreferenceSnapshot[] = []
    const writes = candidates.map(snapshot => ({
      ref: snapshot.ref,
      expectedRevision: snapshot.revision,
      targetVisibilityState: CONVERSATION_LIST_VISIBLE,
      evidence: { sequence: 0, activityAtMillis: 0 },
    } as const))
    for (let offset = 0; offset < writes.length; offset += MAX_BATCH_SIZE) {
      const results = await this.setMany(writes.slice(offset, offset + MAX_BATCH_SIZE), session, operation.signal)
      for (const result of results) {
        if (result.snapshot.visibilityState === CONVERSATION_LIST_VISIBLE) restored.push(result.snapshot)
      }
    }
    return restored
  }

  private async queryWithSession(
    refs: readonly ConversationListPreferenceRef[],
    session: ArkmeSessionCredentials,
    signal?: AbortSignal,
  ): Promise<ConversationListPreferenceQuery> {
    const normalized = normalizeRefs(refs)
    if (normalized.length === 0) return { items: [] }
    const items: ConversationListPreferenceSnapshot[] = []
    for (let offset = 0; offset < normalized.length; offset += MAX_BATCH_SIZE) {
      const chunk = normalized.slice(offset, offset + MAX_BATCH_SIZE)
      const data = await this.runtime.authenticatedChatPost<Record<string, unknown>>(
        '/api/v1/conversation-list/preferences/query',
        { entry_refs: chunk.map(ref => refBody(ref)) },
        session,
        signal,
      )
      const rawItems = requiredList(data.items, 'items')
      if (rawItems.length !== chunk.length) throw contractError('conversation-list-preference-query-shape-invalid')
      rawItems.forEach((raw, index) => {
        const snapshot = parseSnapshot(objectValue(raw))
        if (!sameRef(snapshot.ref, chunk[index]!)) throw contractError('conversation-list-preference-query-identity-invalid')
        items.push(snapshot)
      })
    }
    return { items }
  }

  private async requireOwnerSession(ownerUserId: number): Promise<ArkmeSessionCredentials> {
    const session = await this.runtime.requireSession()
    if (!Number.isSafeInteger(ownerUserId) || ownerUserId <= 0 || session.userId !== ownerUserId) {
      throw new ArkmePluginError('login-context-changed', '登录账号已切换，请重试当前操作', false, 409)
    }
    return session
  }

  private async setOne(
    ref: ConversationListPreferenceRef,
    expectedRevision: number,
    targetVisibilityState: typeof CONVERSATION_LIST_VISIBLE | typeof CONVERSATION_LIST_DISMISSED,
    evidence: ConversationListActivityEvidence,
    session: ArkmeSessionCredentials,
    signal?: AbortSignal,
  ): Promise<ConversationListPreferenceSnapshot> {
    const result = (await this.setMany([{
      ref,
      expectedRevision,
      targetVisibilityState,
      evidence,
    }], session, signal))[0]!
    if (result.outcome !== UPDATED_OUTCOME && result.outcome !== IDEMPOTENT_OUTCOME) {
      throw new ArkmePluginError(
        'conversation-list-preference-conflict',
        '会话状态已变化，已保留在列表中',
        false,
        409,
      )
    }
    if (result.snapshot.visibilityState !== targetVisibilityState
      || targetVisibilityState === CONVERSATION_LIST_DISMISSED
        && !snapshotCovers(result.snapshot, evidence)) {
      throw contractError('conversation-list-preference-set-result-invalid')
    }
    return result.snapshot
  }

  private async setMany(
    writes: readonly ConversationListPreferenceWrite[],
    session: ArkmeSessionCredentials,
    signal?: AbortSignal,
  ): Promise<ConversationListPreferenceSetResult[]> {
    if (writes.length === 0 || writes.length > MAX_BATCH_SIZE) {
      throw contractError('conversation-list-preference-set-batch-invalid')
    }
    const data = await this.runtime.authenticatedChatPost<Record<string, unknown>>(
      '/api/v1/conversation-list/preferences/set',
      { items: writes.map(write => ({
        ...refBody(write.ref),
        target_visibility_state: write.targetVisibilityState,
        expected_revision: write.expectedRevision,
        observed_seq: write.evidence.sequence,
        observed_activity_at: write.evidence.activityAtMillis,
      })) },
      session,
      signal,
    )
    const rawItems = requiredList(data.items, 'items')
    if (rawItems.length !== writes.length) throw contractError('conversation-list-preference-set-shape-invalid')
    return rawItems.map((value, index) => {
      const raw = objectValue(value)
      const outcome = requiredNonNegativeInteger(raw.outcome, 'outcome')
      if (outcome < UPDATED_OUTCOME || outcome > 3) {
        throw contractError('conversation-list-preference-outcome-invalid')
      }
      const result = { outcome, snapshot: parseSnapshot(raw) }
      if (!sameRef(result.snapshot.ref, writes[index]!.ref)) {
        throw contractError('conversation-list-preference-set-identity-invalid')
      }
      return result
    })
  }
}

interface ConversationListPreferenceWrite {
  ref: ConversationListPreferenceRef
  expectedRevision: number
  targetVisibilityState: typeof CONVERSATION_LIST_VISIBLE | typeof CONVERSATION_LIST_DISMISSED
  evidence: ConversationListActivityEvidence
}

interface ConversationListPreferenceSetResult {
  outcome: number
  snapshot: ConversationListPreferenceSnapshot
}

export function conversationListPreferenceIsDismissed(
  snapshot: ConversationListPreferenceSnapshot,
  evidence: ConversationListActivityEvidence,
): boolean {
  return snapshot.visibilityState === CONVERSATION_LIST_DISMISSED
    && snapshotCovers(snapshot, normalizeEvidence(evidence))
}

function snapshotCovers(
  snapshot: ConversationListPreferenceSnapshot,
  evidence: ConversationListActivityEvidence,
): boolean {
  return evidence.sequence <= snapshot.dismissedThroughSequence
    && evidence.activityAtMillis <= snapshot.dismissedThroughActivityAtMillis
}

function parseSnapshot(raw: Record<string, unknown>): ConversationListPreferenceSnapshot {
  const ref = normalizeRef({
    entityKind: requiredNonNegativeInteger(raw.entity_kind, 'entity_kind') as ConversationListPreferenceEntityKind,
    entityUid: stringValue(raw.entity_uid),
  })
  const visibilityState = requiredNonNegativeInteger(raw.visibility_state, 'visibility_state')
  const snapshot: ConversationListPreferenceSnapshot = {
    ref,
    visibilityState: visibilityState as ConversationListPreferenceSnapshot['visibilityState'],
    dismissedThroughSequence: requiredNonNegativeInteger(raw.dismissed_through_seq, 'dismissed_through_seq'),
    dismissedThroughActivityAtMillis: requiredNonNegativeInteger(raw.dismissed_through_activity_at, 'dismissed_through_activity_at'),
    revision: requiredNonNegativeInteger(raw.revision, 'revision'),
    updatedAtMillis: requiredNonNegativeInteger(raw.updated_at, 'updated_at'),
  }
  if (snapshot.visibilityState !== CONVERSATION_LIST_VISIBLE
    && snapshot.visibilityState !== CONVERSATION_LIST_DISMISSED) {
    throw contractError('conversation-list-preference-state-invalid')
  }
  if (snapshot.visibilityState === CONVERSATION_LIST_VISIBLE
    && (snapshot.dismissedThroughSequence !== 0 || snapshot.dismissedThroughActivityAtMillis !== 0)) {
    throw contractError('conversation-list-preference-anchor-invalid')
  }
  if (snapshot.visibilityState === CONVERSATION_LIST_DISMISSED
    && snapshot.dismissedThroughSequence === 0
    && snapshot.dismissedThroughActivityAtMillis === 0) {
    throw contractError('conversation-list-preference-anchor-invalid')
  }
  if ((snapshot.revision === 0 && snapshot.updatedAtMillis !== 0)
    || (snapshot.revision > 0 && snapshot.updatedAtMillis <= 0)
    || (snapshot.visibilityState === CONVERSATION_LIST_DISMISSED && snapshot.revision === 0)) {
    throw contractError('conversation-list-preference-revision-invalid')
  }
  return snapshot
}

function normalizeRefs(refs: readonly ConversationListPreferenceRef[]): ConversationListPreferenceRef[] {
  if (refs.length > MAX_QUERY_REFS) throw contractError('conversation-list-preference-query-too-large')
  const unique = new Map<string, ConversationListPreferenceRef>()
  for (const value of refs) {
    const ref = normalizeRef(value)
    const key = conversationListPreferenceRefKey(ref)
    if (!unique.has(key)) unique.set(key, ref)
  }
  return [...unique.values()]
}

function normalizeRef(ref: ConversationListPreferenceRef): ConversationListPreferenceRef {
  const entityUid = ref.entityUid.trim()
  if ((ref.entityKind !== CHAT_SESSION_CONVERSATION_LIST_ENTITY
      && ref.entityKind !== BOT_DIRECT_CONVERSATION_LIST_ENTITY)
    || entityUid === ''
    || entityUid !== ref.entityUid
    || Buffer.byteLength(entityUid, 'utf8') > MAX_ENTITY_UID_BYTES) {
    throw contractError('conversation-list-preference-identity-invalid')
  }
  return { entityKind: ref.entityKind, entityUid }
}

function normalizeEvidence(evidence: ConversationListActivityEvidence): ConversationListActivityEvidence {
  if ([evidence.sequence, evidence.activityAtMillis]
    .some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw contractError('conversation-list-preference-evidence-invalid')
  }
  return { ...evidence }
}

function normalizeDismissedSnapshots(
  snapshots: readonly ConversationListPreferenceSnapshot[],
): ConversationListPreferenceSnapshot[] {
  const unique = new Map<string, ConversationListPreferenceSnapshot>()
  for (const snapshot of snapshots) {
    const ref = normalizeRef(snapshot.ref)
    if (snapshot.visibilityState !== CONVERSATION_LIST_DISMISSED
      || !Number.isSafeInteger(snapshot.revision)
      || snapshot.revision <= 0
      || unique.has(conversationListPreferenceRefKey(ref))) {
      throw contractError('conversation-list-preference-restore-snapshot-invalid')
    }
    unique.set(conversationListPreferenceRefKey(ref), { ...snapshot, ref })
  }
  return [...unique.values()]
}

function refBody(ref: ConversationListPreferenceRef): Record<string, unknown> {
  return { entity_kind: ref.entityKind, entity_uid: ref.entityUid }
}

function sameRef(left: ConversationListPreferenceRef, right: ConversationListPreferenceRef): boolean {
  return left.entityKind === right.entityKind && left.entityUid === right.entityUid
}

export function conversationListPreferenceRefKey(ref: ConversationListPreferenceRef): string {
  return `${String(ref.entityKind)}:${String(Buffer.byteLength(ref.entityUid, 'utf8'))}:${ref.entityUid}`
}

function requiredList(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw contractError(`conversation-list-preference-${field}-invalid`)
  return value
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw contractError(`conversation-list-preference-${field}-invalid`)
  }
  return value
}

function contractError(code: string): ArkmePluginError {
  return new ArkmePluginError(code, '会话列表偏好响应不完整，请刷新后重试', true, 502)
}
