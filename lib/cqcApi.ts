// CQC's public "Syndication" API, used to read recent GP practice inspection reports.
// Needs a free subscription key from https://api-portal.service.cqc.org.uk, saved on
// Vercel as CQC_API_KEY. Server-side only.

const BASE_URL = 'https://api.service.cqc.org.uk/public/v1'
const TIMEOUT_MS = 20000

export class CqcApiError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

function apiKey() {
  const key = process.env.CQC_API_KEY
  if (!key) throw new CqcApiError('CQC_API_KEY is not set on Vercel yet. See the setup steps on this page.')
  return key
}

async function cqcFetch(path: string, accept = 'application/json') {
  const url = new URL(BASE_URL + path)
  // No partnerCode: the old API asked for one, but the new one rejects it
  const res = await fetch(url, {
    headers: { 'Ocp-Apim-Subscription-Key': apiKey(), Accept: accept },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  })
  if (res.status === 401 || res.status === 403) throw new CqcApiError('CQC rejected the API key. Check CQC_API_KEY on Vercel is the Syndication primary key.')
  if (res.status === 429) throw new CqcApiError('CQC is limiting requests. Wait a minute, then press Update again to carry on.')
  if (!res.ok) {
    // Include CQC's own explanation, which says which part of the request it didn't accept
    const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 200)
    throw new CqcApiError(`CQC returned an error (${res.status}) for ${path}${detail ? `: ${detail}` : ''}`, res.status)
  }
  return res
}

export type LocationPage = { locationIds: string[]; page: number; totalPages: number; total: number }

// Ways of asking CQC for GP practices, tried in order. Since CQC moved its API to
// api.service.cqc.org.uk not every older filter is accepted, and filter values are case
// sensitive, so a filter CQC rejects (400) or that matches nothing is skipped. The first
// one that returns locations is used for every page, so all steps page through one list.
// Anything that isn't a registered GP practice is filtered out later (isGpPractice).
const LOCATION_QUERIES: Record<string, string>[] = [
  { gacServiceTypeDescription: 'Doctors/GPs' },
  { gacServiceTypeDescription: 'Doctors/Gps' },
  { gacServiceTypeDescription: 'Doctors/gps' },
  { primaryInspectionCategoryName: 'GP Practices' },
  { inspectionDirectorate: 'Primary medical services' },
  { inspectionDirectorate: 'Primary Medical Services' },
]
const PER_PAGE = '1000'
let workingQuery: number | null = null

function describe(q: Record<string, string>) {
  return Object.entries(q).map(([k, v]) => `${k}=${v}`).join('&')
}

type LocationsBody = { locations?: { locationId?: string }[]; totalPages?: number; total?: number }

// One page of GP practice locations (plus some independent doctors, filtered out later)
export async function listPrimaryCareLocations(page: number): Promise<LocationPage> {
  const tried: string[] = []
  const candidates = workingQuery !== null ? [workingQuery] : LOCATION_QUERIES.map((_, i) => i)
  for (const i of candidates) {
    const params = new URLSearchParams({ page: String(page), perPage: PER_PAGE, ...LOCATION_QUERIES[i] })
    let body: LocationsBody
    try {
      body = await (await cqcFetch(`/locations?${params}`)).json() as LocationsBody
    } catch (e) {
      if (!(e instanceof CqcApiError) || e.status !== 400 || workingQuery !== null) throw e
      tried.push(`${describe(LOCATION_QUERIES[i])} (not accepted)`)
      continue
    }
    const total = body.total ?? 0
    if (total === 0 && workingQuery === null) {
      tried.push(`${describe(LOCATION_QUERIES[i])} (0 locations)`)
      continue
    }
    workingQuery = i
    return {
      locationIds: (body.locations ?? []).map(l => l.locationId).filter((id): id is string => !!id),
      page,
      totalPages: body.totalPages ?? 1,
      total,
    }
  }
  throw new CqcApiError(`CQC would not list GP practices with any of the filters tried: ${tried.join('; ')}`)
}

export type CqcReportRef = {
  linkId: string
  source: 'report' | 'assessment'
  text?: string // for an assessment, its text from the location's data
  locationId: string
  locationName: string
  region: string | null
  reportDate: string // YYYY-MM-DD
  rating: string | null
}

type LocationDetail = {
  locationId?: string
  name?: string
  registrationStatus?: string
  region?: string
  inspectionCategories?: { name?: string; primary?: string | boolean }[]
  gacServiceTypes?: { name?: string; description?: string }[]
  currentRatings?: { overall?: { rating?: string } }
  reports?: { linkId?: string; reportDate?: string; reportType?: string }[]
  assessment?: unknown[]
}

// Turn one single assessment framework assessment into readable text: every piece of
// text in it (overall and quality statement commentary, ratings, titles), HTML removed.
function assessmentToText(a: unknown): string {
  const lines: string[] = []
  const walk = (v: unknown, key: string) => {
    if (typeof v === 'string') {
      const text = v.replace(/<\/(p|li|h\d)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, "'")
        .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim()
      // Skip ids, codes and dates; keep names, ratings and commentary
      if (text && !/id$|uri$|url$|code$|date|time$/i.test(key)) lines.push(`${key}: ${text}`)
    } else if (Array.isArray(v)) {
      v.forEach(item => walk(item, key))
    } else if (v && typeof v === 'object') {
      for (const [k, child] of Object.entries(v)) walk(child, k)
    }
  }
  walk(a, 'assessment')
  return lines.join('\n')
}

function assessmentDate(a: unknown): string | null {
  if (!a || typeof a !== 'object') return null
  const o = a as Record<string, unknown>
  const raw = o.assessmentPlanPublishedDateTime ?? o.publishedDate ?? o.publicationDate
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : null
}

function isGpPractice(d: LocationDetail) {
  if (d.registrationStatus && !/^registered$/i.test(d.registrationStatus)) return false
  const categories = (d.inspectionCategories ?? []).map(c => c.name ?? '')
  if (categories.some(n => /gp practice/i.test(n))) return true
  // Clearly some other kind of service (independent doctor, urgent care, online provider)
  if (categories.some(n => /independent|urgent|out of hours|online|ambulance|dental/i.test(n))) return false
  return (d.gacServiceTypes ?? []).some(s => /doctors\/gps/i.test(`${s.name ?? ''} ${s.description ?? ''}`))
}

// What one location looked like, for working out why no reports were found
export type LocationCheck = { gp: boolean; reports: number; recent: number; summary: string }

// The GP practice's inspection reports published on or after `since` (YYYY-MM-DD).
// Returns [] for locations that aren't registered GP practices.
export async function gpReportsSince(locationId: string, since: string, check?: (c: LocationCheck) => void): Promise<CqcReportRef[]> {
  const res = await cqcFetch(`/locations/${encodeURIComponent(locationId)}`)
  const d = await res.json() as LocationDetail
  const gp = isGpPractice(d)
  const recent = (d.reports ?? [])
    .filter(r => r.linkId && r.reportDate && r.reportDate.slice(0, 10) >= since && (!r.reportType || /location/i.test(r.reportType)))
  check?.({
    gp,
    reports: d.reports?.length ?? 0,
    recent: recent.length,
    summary: JSON.stringify({
      id: locationId,
      status: d.registrationStatus,
      categories: d.inspectionCategories,
      gac: d.gacServiceTypes,
      reports: (d.reports ?? []).slice(0, 3),
      lastReport: (d as Record<string, unknown>).lastReport,
      lastInspection: (d as Record<string, unknown>).lastInspection,
      // New single assessment framework data, to see whether it could be used too
      assessment: (d as Record<string, unknown>).assessment,
      assessmentServiceGroup: (d as Record<string, unknown>).assessmentServiceGroup,
    }).slice(0, 800),
  })
  if (!gp) return []
  const assessments: CqcReportRef[] = (d.assessment ?? []).flatMap(a => {
    const date = assessmentDate(a)
    if (!date || date < since) return []
    const text = assessmentToText(a)
    if (text.length < 200) return []
    return [{
      linkId: `assessment-${locationId}-${date}`,
      source: 'assessment' as const,
      text,
      locationId,
      locationName: d.name ?? locationId,
      region: d.region ?? null,
      reportDate: date,
      rating: d.currentRatings?.overall?.rating ?? null,
    }]
  })
  return [...assessments, ...recent
    .map(r => ({
      linkId: r.linkId!,
      source: 'report' as const,
      locationId,
      locationName: d.name ?? locationId,
      region: d.region ?? null,
      reportDate: r.reportDate!.slice(0, 10),
      rating: d.currentRatings?.overall?.rating ?? null,
    }))]
}

// The plain text of a published report
export async function reportText(linkId: string): Promise<string> {
  const res = await cqcFetch(`/reports/${encodeURIComponent(linkId)}`, 'text/plain')
  return (await res.text()).replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
}

// The practice's public page on the CQC website
export function locationPageUrl(locationId: string) {
  return `https://www.cqc.org.uk/location/${encodeURIComponent(locationId)}`
}
