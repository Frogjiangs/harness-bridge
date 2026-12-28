/** Tasks of separately remembered tools (`--profile`) in the task list. T3's own rows say nothing of this. */
import { t, type UiLocale } from '../i18n.ts'

/** Whose task it is. `place` joins it only where the list also has work sessions. */
export function JobTool({ profile, place, locale }: { profile: string; place?: string; locale: UiLocale }) {
  const text = [t(`来自 ${profile}`, `From ${profile}`, locale), place].filter(Boolean).join(' · ')
  return <span className="hb-job-place" data-hb="job-tool"><span className="hb-job-place-name" title={text}>{text}</span></span>
}
