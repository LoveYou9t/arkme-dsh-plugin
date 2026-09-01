import type { ArkmeConversationDirectoryVisibility, ArkmeSourceItem } from '../types.js'
import {
  CONVERSATION_LIST_DISMISSED,
  conversationListPreferenceRefKey,
  conversationListPreferenceIsDismissed,
  type ConversationListPreferenceEntry,
  type ConversationListPreferencePort,
  type ConversationListPreferenceRef,
  type ConversationListPreferenceSnapshot,
} from './conversation-list-preference-service.js'
import { ArkmePluginError } from './service.js'

const MAX_DIRECTORY_VISIBILITY_REFS = 1_000

export interface ConversationDirectoryChatEntryPort {
  chatConversationListPreferenceEntry(
    sourceRef: string,
    signal?: AbortSignal,
  ): Promise<ConversationListPreferenceEntry>
}

export interface ConversationDirectoryBotEntryPort {
  botConversationListPreferenceEntry(botRef: string): Promise<ConversationListPreferenceEntry>
}

export interface ConversationDirectoryVisibilityInvalidationPort {
  invalidateConversationListPreferenceForCurrentSession(): Promise<void>
}

/** Sidebar application service; raw source and Bot APIs remain unfiltered owner projections. */
export class ConversationDirectoryVisibilityService {
  constructor(
    private readonly preference: ConversationListPreferencePort,
    private readonly source: ConversationDirectoryChatEntryPort,
    private readonly bot: ConversationDirectoryBotEntryPort,
    private readonly invalidation: ConversationDirectoryVisibilityInvalidationPort,
  ) {}

  async query(
    sourceRefs: readonly string[],
    botRefs: readonly string[],
    signal?: AbortSignal,
  ): Promise<ArkmeConversationDirectoryVisibility> {
    if (sourceRefs.length + botRefs.length > MAX_DIRECTORY_VISIBILITY_REFS) {
      throw new ArkmePluginError('conversation-directory-visibility-too-large', '会话列表状态查询数量过多', false, 400)
    }
    const handles = [
      ...sourceRefs.map(entryRef => ({ entryKind: 'source' as const, entryRef })),
      ...botRefs.map(entryRef => ({ entryKind: 'bot' as const, entryRef })),
    ]
    const resolved = await Promise.allSettled(handles.map(async handle => ({
      ...handle,
      ...(handle.entryKind === 'source'
        ? await this.source.chatConversationListPreferenceEntry(handle.entryRef, signal)
        : await this.bot.botConversationListPreferenceEntry(handle.entryRef)),
    })))
    const fatal = resolved.find(result => result.status === 'rejected' && isFatalResolutionError(result.reason))
    if (fatal?.status === 'rejected') throw fatal.reason
    const entries = resolved.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    if (entries.length === 0) {
      return { items: handles.map(handle => ({ ...handle, hidden: false })) }
    }
    const ownerUserId = entries[0]!.ownerUserId
    if (entries.some(entry => entry.ownerUserId !== ownerUserId)) {
      throw new ArkmePluginError('login-context-changed', '登录账号已切换，请重试当前操作', false, 409)
    }
    const owner = await this.preference.query(
      entries.map(entry => entry.ref),
      { ownerUserId, ...(signal === undefined ? {} : { signal }) },
    )
    const snapshots = new Map(owner.items.map(item => [conversationListPreferenceRefKey(item.ref), item]))
    const evidenceByOwnerRef = new Map<string, { sequence: number; activityAtMillis: number }>()
    for (const entry of entries) {
      const key = conversationListPreferenceRefKey(entry.ref)
      const current = evidenceByOwnerRef.get(key)
      evidenceByOwnerRef.set(key, {
        sequence: Math.max(current?.sequence ?? 0, entry.evidence.sequence),
        activityAtMillis: Math.max(current?.activityAtMillis ?? 0, entry.evidence.activityAtMillis),
      })
    }
    const staleSnapshots = new Map<string, ConversationListPreferenceSnapshot>()
    const items = resolved.map((result, index) => {
      if (result.status === 'rejected') return { ...handles[index]!, hidden: false }
      const entry = result.value
      const key = conversationListPreferenceRefKey(entry.ref)
      const snapshot = snapshots.get(key)
      const evidence = evidenceByOwnerRef.get(key) ?? entry.evidence
      const evidenceAvailable = evidence.sequence > 0 || evidence.activityAtMillis > 0
      const hidden = evidenceAvailable && snapshot !== undefined
        && conversationListPreferenceIsDismissed(snapshot, evidence)
      if (snapshot?.visibilityState === CONVERSATION_LIST_DISMISSED
        && evidenceAvailable && !hidden) {
        staleSnapshots.set(key, snapshot)
      }
      return { entryKind: entry.entryKind, entryRef: entry.entryRef, hidden }
    })
    if (staleSnapshots.size > 0) {
      void this.preference.restoreSnapshotsIfUnchanged(
        [...staleSnapshots.values()],
        { ownerUserId },
      ).catch(() => undefined)
    }
    return { items }
  }

  async setVisibility(
    entryKind: 'source' | 'bot',
    entryRef: string,
    hidden: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const entry = await this.resolveEntry(entryKind, entryRef, signal)
    const operation = { ownerUserId: entry.ownerUserId, ...(signal === undefined ? {} : { signal }) }
    if (hidden) await this.preference.dismiss(entry.ref, entry.evidence, operation)
    else await this.preference.restore(entry.ref, operation)
    await this.invalidateBestEffort()
  }

  async restoreSource(
    source: ArkmeSourceItem,
    signal?: AbortSignal,
    additionalRefs: readonly ConversationListPreferenceRef[] = [],
  ): Promise<void> {
    const entry = await this.source.chatConversationListPreferenceEntry(source.sourceRef, signal)
    await this.preference.restoreMany(
      [...additionalRefs, entry.ref],
      { ownerUserId: entry.ownerUserId, ...(signal === undefined ? {} : { signal }) },
    )
    await this.invalidateBestEffort()
  }

  private async resolveEntry(
    entryKind: 'source' | 'bot',
    entryRef: string,
    signal?: AbortSignal,
  ): Promise<ConversationListPreferenceEntry> {
    return entryKind === 'source'
      ? await this.source.chatConversationListPreferenceEntry(entryRef, signal)
      : await this.bot.botConversationListPreferenceEntry(entryRef)
  }

  private async invalidateBestEffort(): Promise<void> {
    try { await this.invalidation.invalidateConversationListPreferenceForCurrentSession() }
    catch { /* Owner acceptance is authoritative; realtime/query recovery remains available. */ }
  }
}

function isFatalResolutionError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true
  return error !== null && typeof error === 'object'
    && 'code' in error && error.code === 'login-context-changed'
}
