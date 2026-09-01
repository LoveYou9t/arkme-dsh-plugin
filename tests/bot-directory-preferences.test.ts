import { describe, expect, it } from 'vitest'
import {
  botDirectoryIsPinned,
  botDirectoryPreferenceKey,
  readBotDirectoryPreferences,
  updateBotDirectoryPreferences,
  writeBotDirectoryPreferences,
} from '../src/client/bot-directory-preferences.js'

const bot = { botRef: 'temporary-bot-ref', directoryKey: 'arkme-bot-directory-v1.stable-opaque-key' }

describe('Bot directory preferences', () => {
  it('uses the stable opaque key instead of the renewable Bot reference', () => {
    expect(botDirectoryPreferenceKey(bot)).toBe('arkme-bot-directory-v1.stable-opaque-key')
  })

  it('keeps only the presentation pin in local preferences', () => {
    const pinned = updateBotDirectoryPreferences({ pinnedKeys: [] }, bot, { pinned: true })
    expect(botDirectoryIsPinned(pinned, bot)).toBe(true)
  })

  it('persists preferences separately for each signed-in account', () => {
    const values = new Map<string, string>()
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
    } as Storage
    const preferences = updateBotDirectoryPreferences({ pinnedKeys: [] }, bot, { pinned: true })

    writeBotDirectoryPreferences(10001, preferences, storage)
    expect(readBotDirectoryPreferences(10001, storage)).toEqual(preferences)
    expect(readBotDirectoryPreferences(10002, storage)).toEqual({ pinnedKeys: [] })
  })

  it('clears unanchored legacy hidden keys without migrating them to the current owner', () => {
    const values = new Map<string, string>([[
      'dsh-arkme:bot-directory:v1:user:10001',
      JSON.stringify({ pinnedKeys: ['pinned'], hiddenKeys: ['legacy-hidden'] }),
    ]])
    let writes = 0
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { writes += 1; values.set(key, value) },
    } as Storage

    expect(readBotDirectoryPreferences(10001, storage)).toEqual({ pinnedKeys: ['pinned'] })
    expect(writes).toBe(1)
    expect(JSON.parse(values.get('dsh-arkme:bot-directory:v1:user:10001') ?? '{}'))
      .toEqual({ pinnedKeys: ['pinned'] })
  })
})
