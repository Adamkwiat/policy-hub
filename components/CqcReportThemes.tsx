'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { logAction } from '@/lib/audit'
import { THEME_AREAS, type ThemeRow } from '@/lib/cqcThemes'

const YEARS_BACK = 4 // CQC has published few full GP reports since its single assessment framework began, so go back to late 2022
const LOCATIONS_PER_STEP = 60

type Counts = { done: number; pending: number; failed: number }

const RETRY_WAITS = [5, 10, 20, 30, 60, 60, 60, 120, 120, 120, 300, 300] // seconds; about 20 minutes in all

class StoppedError extends Error {}

const wait = (seconds: number) => new Promise(resolve => setTimeout(resolve, seconds * 1000))

// One step of the update. A lost connection, a step that ran out of time or a busy AI service
// is tried again after a pause, so a long update rides out a Wi-Fi drop or a sleeping laptop.
async function step<T>(body: Record<string, unknown>, onWait: (message: string) => void, stopped: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let problem: string
    try {
      const res = await fetch('/api/cqc-reports/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (res.ok) return data as T
      // 504 = the step ran past Vercel's time limit; data.retry = a passing problem on the server
      if (res.status !== 504 && !data.retry) throw new Error(data.error ?? 'Something went wrong')
      problem = data.error ?? 'The step took too long.'
    } catch (e) {
      if (!(e instanceof TypeError)) throw e // TypeError = the request never got an answer
      problem = 'The connection was lost.'
    }
    if (attempt >= RETRY_WAITS.length) throw new Error(`${problem} Gave up after trying for about 20 minutes. Press the button again to carry on.`)
    for (let left = RETRY_WAITS[attempt]; left > 0; left--) {
      if (stopped()) throw new StoppedError('Stopped. Press the button again to carry on.')
      onWait(`${problem} Trying again in ${left}s…`)
      await wait(1)
    }
  }
}

// Keeps the screen (and so the computer) awake while an update runs. Browsers drop the lock
// when the tab is hidden, so it is asked for again whenever the tab comes back into view.
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let ended = false
    const request = async () => {
      if (ended || document.visibilityState !== 'visible') return
      try { lock = await navigator.wakeLock.request('screen') } catch { /* not allowed here; carry on without */ }
    }
    const onVisible = () => { if (document.visibilityState === 'visible') request() }
    request()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      ended = true
      document.removeEventListener('visibilitychange', onVisible)
      lock?.release().catch(() => {})
    }
  }, [active])
}

// The CQC Standards page section for inspection reports of other GP practices:
// what inspectors keep picking up on, by policy area, and (for managers) updating it from CQC.
export default function CqcReportThemes({ isManager }: { isManager: boolean }) {
  const [ready, setReady] = useState(true)
  const [themes, setThemes] = useState<ThemeRow[]>([])
  const [counts, setCounts] = useState<Counts>({ done: 0, pending: 0, failed: 0 })
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const stopRef = useRef(false)
  useWakeLock(busy)

  const run = useCallback(<T,>(body: Record<string, unknown>, label: string) =>
    step<T>(body, waiting => setProgress(`${label} ${waiting}`), () => stopRef.current), [])

  const load = useCallback(async () => {
    const { data, error: themeError } = await supabase
      .from('cqc_report_themes')
      .select('area, themes, report_count, updated_at')
    // The tables are created by supabase/010_cqc_inspection_reports.sql. Only a missing
    // table means that hasn't been run; any other error (such as being signed out) is shown.
    if (themeError) {
      const missing = themeError.code === '42P01' || /does not exist|schema cache/i.test(themeError.message)
      setReady(!missing)
      if (!missing) setError(`Could not load the inspection findings (${themeError.message}). Refresh the page, signing in again if asked.`)
      return
    }
    setReady(true)
    setThemes(((data ?? []) as ThemeRow[]).sort((a, b) => THEME_AREAS.indexOf(a.area) - THEME_AREAS.indexOf(b.area)))
    const count = async (status: string) =>
      (await supabase.from('cqc_reports').select('link_id', { count: 'exact', head: true }).eq('status', status)).count ?? 0
    const [done, pending, failed] = await Promise.all([count('done'), count('pending'), count('failed')])
    setCounts({ done, pending, failed })
  }, [])

  useEffect(() => { load() }, [load])

  function stopped() {
    if (stopRef.current) throw new StoppedError('Stopped. Press the button again to carry on.')
  }

  async function readAndSummarise() {
    let total = 0
    for (;;) {
      stopped()
      const r = await run<{ read: number; failed: number; remaining: number }>({ step: 'read' }, `Reading reports: ${total} read.`)
      total += r.read
      setProgress(`Reading reports: ${total} read, ${r.remaining} to go`)
      if (r.remaining === 0 || r.read + r.failed === 0) break
    }
    for (const [i, area] of THEME_AREAS.entries()) {
      stopped()
      setProgress(`Summarising what CQC picks up on: ${i + 1} of ${THEME_AREAS.length} areas`)
      await run({ step: 'summarise', area }, `Summarising area ${i + 1} of ${THEME_AREAS.length}.`)
    }
  }

  async function update(mode: 'full' | 'carry-on' | 'retry-failed') {
    setError('')
    setBusy(true)
    stopRef.current = false
    try {
      if (mode === 'retry-failed') {
        setProgress('Putting the reports that couldn’t be read back on the list...')
        await run({ step: 'retry' }, 'Resetting.')
      }
      if (mode === 'full') {
        const since = new Date()
        since.setFullYear(since.getFullYear() - YEARS_BACK)
        const sinceText = since.toISOString().slice(0, 10)

        setProgress('Getting the list of GP practices from CQC...')
        const ids: string[] = []
        for (let page = 1, totalPages = 1; page <= totalPages; page++) {
          stopped()
          const r = await run<{ locationIds: string[]; totalPages: number }>({ step: 'list', page }, 'Getting the list of GP practices.')
          ids.push(...r.locationIds)
          totalPages = r.totalPages
        }

        let found = 0
        let failed = 0
        let notGp = 0
        let firstError = ''
        for (let i = 0; i < ids.length; i += LOCATIONS_PER_STEP) {
          stopped()
          setProgress(`Finding recent reports: ${Math.min(i + LOCATIONS_PER_STEP, ids.length)} of ${ids.length} locations checked, ${found} reports found`
            + (notGp ? `, ${notGp} not GP practices` : '') + (failed ? `, ${failed} couldn’t be checked` : ''))
          const r = await run<{ found: number; failed?: number; notGp?: number; firstError?: string }>({ step: 'locations', locationIds: ids.slice(i, i + LOCATIONS_PER_STEP), since: sinceText }, `Finding recent reports: ${found} found.`)
          found += r.found
          failed += r.failed ?? 0
          notGp += r.notGp ?? 0
          if (!firstError && r.firstError) firstError = r.firstError
          // Stop early rather than check thousands of locations if nothing is being found
          if (i >= 1500 && found === 0) {
            throw new Error(`No reports found in the first ${i + LOCATIONS_PER_STEP} locations (${notGp} not GP practices, ${failed} couldn’t be checked${firstError ? `: ${firstError}` : ''}). The update was stopped.`)
          }
        }
      }
      await readAndSummarise()
      await logAction({ action: 'update_cqc_reports', resourceType: 'cqc_reports', resourceName: 'CQC inspection reports' })
      setProgress('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong')
      setProgress('')
    }
    setBusy(false)
    await load()
  }

  const withThemes = themes.filter(t => t.themes.length)
  const lastUpdated = themes.reduce<string | null>((latest, t) => (!latest || t.updated_at > latest ? t.updated_at : latest), null)

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4 shadow-sm space-y-3">
      <div>
        <h2 className="font-semibold text-gray-900">What CQC inspectors pick up on</h2>
        <p className="text-xs text-gray-400 mt-0.5">
          Findings from CQC’s published inspection reports of other GP practices over the last {YEARS_BACK} years, grouped by policy area. The CQC check stays strict on what’s missing or inadequate, and separately lists anything here that a policy lacks under “Picked up at other practices”. The policy chat uses them too.
        </p>
      </div>

      {!ready ? (
        <p className="text-sm text-amber-700">This needs a one-off database update (supabase/010_cqc_inspection_reports.sql) before it can be used.</p>
      ) : (
        <>
          <p className="text-xs text-gray-500">
            {counts.done} reports read
            {counts.pending ? ` · ${counts.pending} still to read` : ''}
            {counts.failed ? ` · ${counts.failed} couldn’t be read` : ''}
          </p>
          <p className="text-sm font-medium text-gray-700">
            {lastUpdated
              ? `Last updated from CQC: ${new Date(lastUpdated).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`
              : 'Not yet updated from CQC'}
          </p>

          {error && <p className="text-sm text-red-600">{error}</p>}
          {progress && <p className="text-sm text-gray-500">{progress}</p>}

          {isManager && (
            busy ? (
              <button onClick={() => { stopRef.current = true }} className="w-full bg-gray-100 text-gray-700 rounded-xl py-2.5 font-semibold text-sm">
                Stop
              </button>
            ) : (
              <div className="space-y-2">
                <button onClick={() => update('full')} className="w-full bg-purple-600 text-white rounded-xl py-2.5 font-semibold text-sm">
                  {counts.done ? 'Update from CQC' : 'Read CQC inspection reports'}
                </button>
                {counts.pending > 0 && (
                  <button onClick={() => update('carry-on')} className="w-full bg-white border border-purple-300 text-purple-700 rounded-xl py-2.5 font-semibold text-sm">
                    Carry on reading the {counts.pending} reports still to read
                  </button>
                )}
                {counts.failed > 0 && (
                  <button onClick={() => update('retry-failed')} className="w-full bg-white border border-gray-300 text-gray-700 rounded-xl py-2.5 font-semibold text-sm">
                    Try the {counts.failed} that couldn’t be read again
                  </button>
                )}
                <p className="text-[11px] text-gray-400">
                  The first update reads a couple of thousand reports and can take an hour or more. Keep this tab open and in front: it keeps the screen awake while it runs, and rides out a dropped connection for up to 20 minutes. If it does stop, press the button again to carry on.
                </p>
              </div>
            )
          )}

          {withThemes.length === 0 ? (
            <p className="text-sm text-gray-400 text-center py-2">Nothing read from CQC yet.</p>
          ) : (
            <div className="space-y-2">
              {withThemes.map(row => (
                <details key={row.area} className="border border-gray-100 rounded-lg p-2.5">
                  <summary className="text-sm font-semibold text-gray-900 cursor-pointer">
                    {row.area} <span className="text-xs font-normal text-gray-400">· {row.themes.length} themes from {row.report_count} reports</span>
                  </summary>
                  <ul className="mt-2 space-y-1.5">
                    {row.themes.map(t => (
                      <li key={t.text} className="text-sm text-gray-700">
                        <span className={`text-[11px] font-semibold mr-1 ${t.type === 'must' ? 'text-red-700' : 'text-amber-700'}`}>
                          {t.type === 'must' ? 'MUST' : 'SHOULD'}
                        </span>
                        {t.text} <span className="text-xs text-gray-400">({t.reports} practices)</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
