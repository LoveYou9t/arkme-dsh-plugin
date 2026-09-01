import type {
  ArkmeBotSummary,
  ArkmeConversationDirectoryVisibility,
  ArkmeSourceItem,
} from '../types.js'

export interface ConversationVisibilityOverlay {
  sourceKeys: ReadonlySet<string>
  botKeys: ReadonlySet<string>
}

export interface ConversationVisibilityActivityEvidence {
  sequence: number
  activityAtMillis: number
}

export interface ConversationVisibilityScope {
  sourceRefs: string[]
  botRefs: string[]
  sourceKeyByRef: ReadonlyMap<string, string>
  botKeyByRef: ReadonlyMap<string, string>
  sourceKeys: ReadonlySet<string>
  botKeys: ReadonlySet<string>
}

export function conversationSourceVisibilityKey(
  source: Pick<ArkmeSourceItem, 'sourceRef' | 'sourceKey'>,
): string {
  return source.sourceKey?.trim() || source.sourceRef
}

export function conversationBotVisibilityKey(
  bot: Pick<ArkmeBotSummary, 'botRef' | 'directoryKey'>,
): string {
  return bot.directoryKey?.trim() || bot.botRef
}

export function conversationSourceActivityEvidence(
  source: Pick<ArkmeSourceItem, 'activeAtMillis' | 'latestSequence'>,
): ConversationVisibilityActivityEvidence {
  return {
    sequence: source.latestSequence ?? 0,
    activityAtMillis: source.activeAtMillis,
  }
}

export function conversationBotActivityEvidence(
  bot: Pick<ArkmeBotSummary, 'createdAtMillis' | 'latestMessageAtMillis' | 'conversationListActivityAtMillis'>,
): ConversationVisibilityActivityEvidence {
  return {
    sequence: 0,
    activityAtMillis: Math.max(
      bot.createdAtMillis ?? 0,
      bot.latestMessageAtMillis ?? 0,
      bot.conversationListActivityAtMillis ?? 0,
    ),
  }
}

export function conversationVisibilityActivityAdvanced(
  before: ConversationVisibilityActivityEvidence,
  current: ConversationVisibilityActivityEvidence,
): boolean {
  return current.sequence > before.sequence || current.activityAtMillis > before.activityAtMillis
}

export function emptyConversationVisibilityOverlay(): ConversationVisibilityOverlay {
  return { sourceKeys: new Set(), botKeys: new Set() }
}

export function conversationVisibilityScope(
  sources: readonly ArkmeSourceItem[],
  bots: readonly ArkmeBotSummary[],
): ConversationVisibilityScope {
  const sourceKeyByRef = new Map(sources.map(source => [source.sourceRef, conversationSourceVisibilityKey(source)]))
  const botKeyByRef = new Map(bots.map(bot => [bot.botRef, conversationBotVisibilityKey(bot)]))
  return {
    sourceRefs: [...sourceKeyByRef.keys()],
    botRefs: [...botKeyByRef.keys()],
    sourceKeyByRef,
    botKeyByRef,
    sourceKeys: new Set(sourceKeyByRef.values()),
    botKeys: new Set(botKeyByRef.values()),
  }
}

export function applyConversationVisibilityQuerySuccess(
  current: ConversationVisibilityOverlay,
  scope: ConversationVisibilityScope,
  result: ArkmeConversationDirectoryVisibility,
  protectedKeys: ConversationVisibilityOverlay = emptyConversationVisibilityOverlay(),
): ConversationVisibilityOverlay {
  const sourceKeys = withoutKeys(current.sourceKeys, scope.sourceKeys)
  const botKeys = withoutKeys(current.botKeys, scope.botKeys)
  for (const item of result.items) {
    if (!item.hidden) continue
    const key = item.entryKind === 'source'
      ? scope.sourceKeyByRef.get(item.entryRef)
      : scope.botKeyByRef.get(item.entryRef)
    if (key === undefined) continue
    if (item.entryKind === 'source' && !protectedKeys.sourceKeys.has(key)) sourceKeys.add(key)
    if (item.entryKind === 'bot' && !protectedKeys.botKeys.has(key)) botKeys.add(key)
  }
  return { sourceKeys, botKeys }
}

export function applyConversationVisibilityQueryFailure(
  current: ConversationVisibilityOverlay,
  scope: ConversationVisibilityScope,
): ConversationVisibilityOverlay {
  return {
    sourceKeys: withoutKeys(current.sourceKeys, scope.sourceKeys),
    botKeys: withoutKeys(current.botKeys, scope.botKeys),
  }
}

export function dismissConversationVisibilityEntry(
  current: ConversationVisibilityOverlay,
  entryKind: 'source' | 'bot',
  stableKey: string,
): ConversationVisibilityOverlay {
  if (entryKind === 'source') {
    const sourceKeys = new Set(current.sourceKeys)
    sourceKeys.add(stableKey)
    return { ...current, sourceKeys }
  }
  const botKeys = new Set(current.botKeys)
  botKeys.add(stableKey)
  return { ...current, botKeys }
}

function withoutKeys(current: ReadonlySet<string>, removed: ReadonlySet<string>): Set<string> {
  return new Set([...current].filter(key => !removed.has(key)))
}
