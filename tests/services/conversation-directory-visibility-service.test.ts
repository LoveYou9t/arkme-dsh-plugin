import { describe, expect, it, vi } from 'vitest'
import {
  ConversationDirectoryVisibilityService,
  type ConversationDirectoryBotEntryPort,
  type ConversationDirectoryChatEntryPort,
  type ConversationDirectoryVisibilityInvalidationPort,
} from '../../src/services/conversation-directory-visibility-service.js'
import type {
  ConversationListPreferencePort,
  ConversationListPreferenceRef,
  ConversationListPreferenceSnapshot,
} from '../../src/services/conversation-list-preference-service.js'

describe('ConversationDirectoryVisibilityService', () => {
  it('keeps equal raw UIDs in different owner kinds independent', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'same' }, 2, 4, 100),
      snapshot({ entityKind: 2, entityUid: 'same' }, 1, 0, 0),
    ])
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'same' }, 4, 100),
      botEntry: entry({ entityKind: 2, entityUid: 'same' }, 0, 100),
    })

    await expect(service.query(['source-ref'], ['bot-ref'])).resolves.toEqual({
      items: [
        { entryKind: 'source', entryRef: 'source-ref', hidden: true },
        { entryKind: 'bot', entryRef: 'bot-ref', hidden: false },
      ],
    })
  })

  it('uses the newest evidence shared by a Chat-backed Bot and its source row', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-backed-bot' }, 2, 4, 100),
    ])
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-backed-bot' }, 5, 101),
      botEntry: entry({ entityKind: 1, entityUid: 'chat-backed-bot' }, 4, 100),
    })

    await expect(service.query(['source-ref'], ['bot-ref'])).resolves.toEqual({
      items: [
        { entryKind: 'source', entryRef: 'source-ref', hidden: false },
        { entryKind: 'bot', entryRef: 'bot-ref', hidden: false },
      ],
    })
    expect(preference.restoreSnapshotsIfUnchanged).toHaveBeenCalledWith(
      [expect.objectContaining({ ref: { entityKind: 1, entityUid: 'chat-backed-bot' }, revision: 1 })],
      { ownerUserId: 42 },
    )
  })

  it('fails open without changing owner state when activity evidence is unavailable', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 2, 4, 100),
    ])
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 0, 0),
      botEntry: entry({ entityKind: 2, entityUid: 'unused' }, 0, 0),
    })

    await expect(service.query(['source-ref'], [])).resolves.toEqual({
      items: [{ entryKind: 'source', entryRef: 'source-ref', hidden: false }],
    })
    expect(preference.restoreSnapshotsIfUnchanged).not.toHaveBeenCalled()
  })

  it('isolates one unmappable raw row instead of failing open every valid conversation', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 2, 4, 100),
    ])
    const sourceEntry = entry({ entityKind: 1, entityUid: 'chat-1' }, 4, 100)
    const service = new ConversationDirectoryVisibilityService(
      preference,
      { chatConversationListPreferenceEntry: vi.fn(async () => sourceEntry) },
      {
        botConversationListPreferenceEntry: vi.fn(async () => {
          throw new Error('ambiguous Bot identity')
        }),
      },
      invalidationPort(),
    )

    await expect(service.query(['source-ref'], ['ambiguous-bot-ref'])).resolves.toEqual({
      items: [
        { entryKind: 'source', entryRef: 'source-ref', hidden: true },
        { entryKind: 'bot', entryRef: 'ambiguous-bot-ref', hidden: false },
      ],
    })
    expect(preference.query).toHaveBeenCalledWith(
      [{ entityKind: 1, entityUid: 'chat-1' }],
      { ownerUserId: 42 },
    )
  })

  it('propagates cancellation instead of converting an obsolete query into visible rows', async () => {
    const preference = preferencePort([])
    const aborted = new DOMException('The operation was aborted', 'AbortError')
    const service = new ConversationDirectoryVisibilityService(
      preference,
      { chatConversationListPreferenceEntry: vi.fn(async () => { throw aborted }) },
      { botConversationListPreferenceEntry: vi.fn(async () => { throw aborted }) },
      invalidationPort(),
    )

    await expect(service.query(['source-ref'], ['bot-ref'])).rejects.toBe(aborted)
    expect(preference.query).not.toHaveBeenCalled()
  })

  it('propagates an account switch instead of hiding it as one unmappable row', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 2, 4, 100),
    ])
    const switched = Object.assign(new Error('account changed'), { code: 'login-context-changed' })
    const service = new ConversationDirectoryVisibilityService(
      preference,
      { chatConversationListPreferenceEntry: vi.fn(async () => entry(
        { entityKind: 1, entityUid: 'chat-1' }, 4, 100,
      )) },
      { botConversationListPreferenceEntry: vi.fn(async () => { throw switched }) },
      invalidationPort(),
    )

    await expect(service.query(['source-ref'], ['bot-ref'])).rejects.toBe(switched)
    expect(preference.query).not.toHaveBeenCalled()
  })

  it('maps source and direct Bot mutations to separate typed owner identities', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 1, 0, 0),
      snapshot({ entityKind: 2, entityUid: 'bot-1' }, 2, 0, 100),
    ])
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 7, 101),
      botEntry: entry({ entityKind: 2, entityUid: 'bot-1' }, 0, 100),
    })

    await service.setVisibility('source', 'source-ref', true)
    await service.setVisibility('bot', 'bot-ref', false)

    expect(preference.dismiss).toHaveBeenCalledWith(
      { entityKind: 1, entityUid: 'chat-1' },
      { sequence: 7, activityAtMillis: 101 },
      { ownerUserId: 42 },
    )
    expect(preference.restore).toHaveBeenCalledWith(
      { entityKind: 2, entityUid: 'bot-1' },
      { ownerUserId: 42 },
    )
  })

  it('restores every typed identity before publishing one projection invalidation', async () => {
    const preference = preferencePort([])
    const invalidation = invalidationPort()
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 7, 101),
      botEntry: entry({ entityKind: 2, entityUid: 'bot-1' }, 0, 100),
    }, invalidation)

    await service.restoreSource(
      { sourceRef: 'source-ref' } as never,
      undefined,
      [{ entityKind: 2, entityUid: 'bot-1' }],
    )

    expect(preference.restoreMany).toHaveBeenCalledWith(
      [
        { entityKind: 2, entityUid: 'bot-1' },
        { entityKind: 1, entityUid: 'chat-1' },
      ],
      { ownerUserId: 42 },
    )
    expect(invalidation.invalidateConversationListPreferenceForCurrentSession).toHaveBeenCalledOnce()
    expect(preference.restoreMany.mock.invocationCallOrder[0])
      .toBeLessThan(invalidation.invalidateConversationListPreferenceForCurrentSession.mock.invocationCallOrder[0]!)
  })

  it('restores one opaque directory entry before publishing one projection invalidation', async () => {
    const preference = preferencePort([])
    const invalidation = invalidationPort()
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 7, 101),
      botEntry: entry({ entityKind: 2, entityUid: 'bot-1' }, 0, 100),
    }, invalidation)

    await service.setVisibility('bot', 'bot-ref', false)

    expect(preference.restore).toHaveBeenCalledWith(
      { entityKind: 2, entityUid: 'bot-1' },
      { ownerUserId: 42 },
    )
    expect(preference.restore.mock.invocationCallOrder[0])
      .toBeLessThan(invalidation.invalidateConversationListPreferenceForCurrentSession.mock.invocationCallOrder[0]!)
  })

  it('publishes one local projection invalidation after an accepted dismissal', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 2, 7, 101),
    ])
    const invalidation = invalidationPort()
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 7, 101),
      botEntry: entry({ entityKind: 2, entityUid: 'bot-1' }, 0, 100),
    }, invalidation)

    await service.setVisibility('source', 'source-ref', true)

    expect(invalidation.invalidateConversationListPreferenceForCurrentSession).toHaveBeenCalledOnce()
    expect(preference.dismiss.mock.invocationCallOrder[0])
      .toBeLessThan(invalidation.invalidateConversationListPreferenceForCurrentSession.mock.invocationCallOrder[0]!)
  })

  it('does not turn an accepted owner dismissal into a user-visible failure when invalidation fails', async () => {
    const preference = preferencePort([
      snapshot({ entityKind: 1, entityUid: 'chat-1' }, 2, 7, 101),
    ])
    const invalidation = {
      invalidateConversationListPreferenceForCurrentSession: vi.fn(async () => {
        throw new Error('local invalidation unavailable')
      }),
    }
    const service = createService(preference, {
      sourceEntry: entry({ entityKind: 1, entityUid: 'chat-1' }, 7, 101),
      botEntry: entry({ entityKind: 2, entityUid: 'bot-1' }, 0, 100),
    }, invalidation)

    await expect(service.setVisibility('source', 'source-ref', true)).resolves.toBeUndefined()
    expect(preference.dismiss).toHaveBeenCalledOnce()
  })
})

function createService(
  preference: ReturnType<typeof preferencePort>,
  values: { sourceEntry: ReturnType<typeof entry>; botEntry: ReturnType<typeof entry> },
  invalidation = invalidationPort(),
): ConversationDirectoryVisibilityService {
  const source = {
    chatConversationListPreferenceEntry: vi.fn(async () => values.sourceEntry),
  } satisfies ConversationDirectoryChatEntryPort
  const bot = {
    botConversationListPreferenceEntry: vi.fn(async () => values.botEntry),
  } satisfies ConversationDirectoryBotEntryPort
  return new ConversationDirectoryVisibilityService(preference, source, bot, invalidation)
}

function invalidationPort() {
  return {
    invalidateConversationListPreferenceForCurrentSession: vi.fn(async () => undefined),
  } satisfies ConversationDirectoryVisibilityInvalidationPort
}

function preferencePort(snapshots: ConversationListPreferenceSnapshot[]) {
  return {
    query: vi.fn(async () => ({ items: snapshots })),
    dismiss: vi.fn(async () => snapshots[0]!),
    restore: vi.fn(async () => snapshots[0]!),
    restoreMany: vi.fn(async () => snapshots),
    restoreSnapshotsIfUnchanged: vi.fn(async () => snapshots),
  } satisfies ConversationListPreferencePort
}

function entry(ref: ConversationListPreferenceRef, sequence: number, activityAtMillis: number) {
  return { ownerUserId: 42, ref, evidence: { sequence, activityAtMillis } }
}

function snapshot(
  ref: ConversationListPreferenceRef,
  visibilityState: 1 | 2,
  sequence: number,
  activityAtMillis: number,
): ConversationListPreferenceSnapshot {
  return {
    ref,
    visibilityState,
    dismissedThroughSequence: sequence,
    dismissedThroughActivityAtMillis: activityAtMillis,
    revision: 1,
    updatedAtMillis: 110,
  }
}
