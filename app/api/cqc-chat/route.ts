import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { cqcStandardGuidanceText } from '@/lib/cqcStandards'
import { chooseThemeAreas, themesText, type ThemeRow } from '@/lib/cqcThemes'
import { gapLevel, gapStatus, gapText, STATUS_LABELS, type ReviewGap } from '@/lib/cqcReview'

export const maxDuration = 60

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })

const STANDARD_GUIDANCE = cqcStandardGuidanceText()
const MAX_TURNS = 20
const MAX_MESSAGE_LENGTH = 4000
const MAX_DOCUMENT_CHARS = 200000 // the whole policy, as in the CQC check

type ChatMessage = { role: 'user' | 'assistant'; content: string }

export async function POST(request: Request) {
  const { documentId, messages, accessToken } = await request.json()

  if (!accessToken) return Response.json({ error: 'Not authenticated' }, { status: 401 })
  if (!documentId) return Response.json({ error: 'No document' }, { status: 400 })

  // Load the document as the signed-in user, so row-level security applies and
  // the policy text comes from the database rather than from the browser
  const callerClient = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { global: { headers: { Authorization: `Bearer ${accessToken}` } } }
  )

  const { data: { user } } = await callerClient.auth.getUser()
  if (!user) return Response.json({ error: 'Not authenticated' }, { status: 401 })

  const { data: doc } = await callerClient
    .from('documents')
    .select('name, content, ai_review')
    .eq('id', documentId)
    .single()

  if (!doc?.content) return Response.json({ error: 'This document has no text to discuss' }, { status: 400 })

  const history: ChatMessage[] = Array.isArray(messages)
    ? messages
        .filter((m: ChatMessage) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
        .slice(-MAX_TURNS)
        .map((m: ChatMessage) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_LENGTH) }))
    : []

  // The conversation has to start with the user and end with a new user question
  while (history.length && history[0].role !== 'user') history.shift()
  if (!history.length || history[history.length - 1].role !== 'user') {
    return Response.json({ error: 'No question' }, { status: 400 })
  }

  // Optional suggestions saved by older checks are left out: they're no longer shown to staff
  const findings = ((doc.ai_review?.gaps ?? []) as ReviewGap[]).filter(g => gapLevel(g) !== 'suggestion')
  const review = doc.ai_review
    ? `Standard: ${doc.ai_review.standard ?? 'None'}\nAssessment: ${doc.ai_review.assessment}\nFindings:\n${findings.map(g => `- ${gapLevel(g) === 'inspection' ? '[Picked up at other practices] ' : '[Missing or inadequate] '}${gapStatus(g) !== 'open' ? `[${STATUS_LABELS[gapStatus(g)]}] ` : ''}${gapText(g)}`).join('\n') || '(none: nothing to raise)'}`
    : '(no CQC check has been run on this document yet)'

  // What inspectors have picked up on at other practices for this policy's area(s); none
  // until CQC reports have been read on the CQC Standards page (or supabase/010 is run)
  const { data: themeRows } = await callerClient.from('cqc_report_themes').select('area, themes, report_count, updated_at')
  const inspectionText = themeRows?.length
    ? themesText(await chooseThemeAreas(anthropic, themeRows as ThemeRow[], doc.name, doc.content))
    : ''

  const system = `You are helping a GP practice manager in England with questions about a policy document and whether it meets the CQC (Care Quality Commission) fundamental standards.

The five standards are:
${STANDARD_GUIDANCE}

The policy is called "${doc.name}". An earlier automated CQC check gave this result:
${review}

${inspectionText ? `What CQC inspectors have picked up on at other GP practices in this area, from their published inspection reports over the last four years ("MUST" items were breaches of regulations, "SHOULD" items were improvements CQC asked for). Use it to explain what inspectors look for. A "SHOULD" item this policy doesn't cover can be an optional good-practice suggestion; a "MUST" item it doesn't cover is worth pointing out. Only mention ones that are relevant to the question.
${inspectionText}

` : ''}Answer the manager's questions about this policy and that check: explain what a finding means, why CQC inspectors would look for it, and what the policy could say to address it. When suggesting wording, keep it practical and specific to a GP surgery. Base your answers on the policy text below; if the policy doesn't say something, say so rather than assuming.

If the policy is fine as it is for what the manager asked, say so plainly (e.g. "This section is fine as it is."). You do not have to suggest anything, and "nothing needs changing" is a good answer. Only offer good-practice suggestions when they are obvious and would genuinely help, not for wording, style or minor points. Keep them to one or two, and label them clearly as optional good practice, not CQC requirements.

Be concise. This is assistive guidance for a human to review, not a formal compliance determination.

Policy text:
${doc.content.slice(0, MAX_DOCUMENT_CHARS)}${doc.content.length > MAX_DOCUMENT_CHARS ? '\n\n[The document continues beyond this point but was too long to include in full.]' : ''}`

  try {
    const message = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      system,
      messages: history,
    })
    const reply = message.content.map(block => (block.type === 'text' ? block.text : '')).join('').trim()
    return Response.json({ reply })
  } catch (e) {
    console.error('CQC chat API error:', e)
    return Response.json({ error: e instanceof Error ? e.message : 'Anthropic API call failed' }, { status: 502 })
  }
}
