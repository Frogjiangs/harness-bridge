import { localizeCliText, localizeRoundNotes } from './cli-i18n.ts'
import { fullResultHintOf, NOTICE_PREFIX } from './safe-event.ts'

/** An answer as it came, with only the notes the plugin puts after it (earlier rounds, truncation) in English. */
export function englishNotes(result: string): string {
  const hint = fullResultHintOf(result)
  if (hint === undefined) return localizeRoundNotes(result)
  return `${localizeRoundNotes(result.slice(0, result.lastIndexOf(NOTICE_PREFIX)), true)}\n\n… (${localizeCliText(hint, 'en').replace(/\.$/, '')})`
}
