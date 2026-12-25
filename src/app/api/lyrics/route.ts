import { NextRequest, NextResponse } from 'next/server';
import { guardAiRequest, clip } from '@/lib/ai-guard';
import {
  type SongContext,
  type LyricMode,
  type EmotionalArc,
  computeAlgorithm,
  MODE_CONFIGS,
  GENRES,
  EMOTIONAL_ARCS,
} from '@/lib/lyrics/engine';
import { buildGenerationPrompt, buildRefinementPrompt } from '@/lib/lyrics/prompts';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.AI_MODEL ?? 'claude-sonnet-4-20250514';
const MAX_TOKENS = { generate: 2048, refine: 1024 } as const;

/**
 * The browser sends the song context, never a prompt. The prompt is built here,
 * so this route can only ever write lyrics, and the token budget is fixed server-side.
 */
function readContext(raw: unknown): SongContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const mode = c.mode as LyricMode;
  const arc = c.emotionalArc as EmotionalArc;
  if (!(typeof mode === 'string' && mode in MODE_CONFIGS)) return null;
  if (!(typeof arc === 'string' && arc in EMOTIONAL_ARCS)) return null;
  if (!GENRES.some((g) => g.id === c.genre)) return null;
  const theme = clip(c.theme, 200);
  const coreMessage = clip(c.coreMessage, 400);
  if (!theme || !coreMessage) return null;
  return {
    mode,
    genre: c.genre as string,
    theme,
    coreMessage,
    targetEmotion: clip(c.targetEmotion, 120),
    emotionalArc: arc,
    audienceState: clip(c.audienceState, 200),
    desiredOutcome: clip(c.desiredOutcome, 200),
    vocalStyle: clip(c.vocalStyle, 120),
    energy: clip(c.energy, 60),
    additionalTags: [],
  };
}

export async function POST(request: NextRequest) {
  if (!ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: 'AI is not configured.' }, { status: 500 });
  }

  const guard = await guardAiRequest(request);
  if (!guard.ok) {
    return NextResponse.json(
      { error: guard.error },
      { status: guard.status, headers: guard.retryAfter ? { 'Retry-After': String(guard.retryAfter) } : undefined },
    );
  }

  const body = guard.body as Record<string, unknown>;
  const context = readContext(body?.context);
  if (!context) {
    return NextResponse.json({ error: 'Missing or invalid song details.' }, { status: 400 });
  }
  const algorithm = computeAlgorithm(context);

  let prompt: string;
  let maxTokens: number;
  if (body.kind === 'refine') {
    const lyrics = clip(body.lyrics, 6000);
    const section = clip(body.section, 40);
    const instruction = clip(body.instruction, 300);
    if (!lyrics || !section || !instruction) {
      return NextResponse.json({ error: 'Missing lyrics, section or instruction.' }, { status: 400 });
    }
    prompt = buildRefinementPrompt(lyrics, section, instruction, context, algorithm);
    maxTokens = MAX_TOKENS.refine;
  } else if (body.kind === 'generate') {
    prompt = buildGenerationPrompt(context, algorithm);
    maxTokens = MAX_TOKENS.generate;
  } else {
    return NextResponse.json({ error: 'Unknown request.' }, { status: 400 });
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    if (!response.ok) {
      console.error('Anthropic API error:', response.status);
      return NextResponse.json({ error: 'The AI service had a problem. Try again.' }, { status: 502 });
    }

    const data = await response.json();
    const text = data.content?.[0]?.text || '';
    return NextResponse.json({ lyrics: text });
  } catch (error) {
    console.error('Lyrics generation error:', error);
    return NextResponse.json({ error: 'Failed to generate lyrics' }, { status: 500 });
  }
}
