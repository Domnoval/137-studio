import { NextRequest, NextResponse } from 'next/server';
import { guardAiRequest } from '@/lib/ai-guard';

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.AI_MODEL ?? 'claude-sonnet-4-20250514';

const finite = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Only well-formed pitch readings get through; nothing free-text reaches the prompt. */
function readVocalData(raw: unknown): VocalData | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, any>;
  const range = d.frequencyRange;
  const notes = d.notesCovered;
  const ok =
    finite(d.avgFrequency, 0, 5000) &&
    finite(d.avgCentsDeviation, -1200, 1200) &&
    range && finite(range.min, 0, 5000) && finite(range.max, 0, 5000) &&
    finite(d.totalDuration, 0, 3600) &&
    finite(d.silencePercentage, 0, 100) &&
    finite(d.pitchedFrames, 0, 1e7) &&
    finite(d.totalFrames, 0, 1e7) &&
    Array.isArray(notes) && notes.length <= 96 &&
    notes.every((n: unknown) => typeof n === 'string' && /^[A-G][#b]?-?\d{0,2}$/.test(n));
  return ok ? (d as VocalData) : null;
}

interface VocalData {
  avgFrequency: number;
  avgCentsDeviation: number;
  frequencyRange: { min: number; max: number };
  totalDuration: number;
  silencePercentage: number;
  pitchedFrames: number;
  totalFrames: number;
  notesCovered: string[];
}

export async function POST(request: NextRequest) {
  if (!ANTHROPIC_API_KEY) {
    return NextResponse.json(
      { error: 'ANTHROPIC_API_KEY not configured' },
      { status: 500 },
    );
  }

  const guard = await guardAiRequest(request);
  if (!guard.ok) {
    return NextResponse.json(
      { error: guard.error },
      { status: guard.status, headers: guard.retryAfter ? { 'Retry-After': String(guard.retryAfter) } : undefined },
    );
  }
  const data = readVocalData(guard.body);
  if (!data) {
    return NextResponse.json({ error: 'Invalid performance data.' }, { status: 400 });
  }

  try {

    const prompt = `You are an expert vocal coach analyzing a singer's performance data. Be encouraging but honest. Give specific, actionable advice. Keep your response concise (under 200 words).

Performance Data:
- Average frequency: ${data.avgFrequency.toFixed(1)} Hz
- Average pitch deviation: ${data.avgCentsDeviation.toFixed(1)} cents from target
- Vocal range used: ${data.frequencyRange.min.toFixed(0)} Hz to ${data.frequencyRange.max.toFixed(0)} Hz
- Duration: ${data.totalDuration.toFixed(1)} seconds
- Silence percentage: ${data.silencePercentage.toFixed(1)}%
- Notes covered: ${data.notesCovered.join(', ')}
- Pitched frames: ${data.pitchedFrames} out of ${data.totalFrames}

Provide:
1. A brief assessment of their vocal performance (2-3 sentences)
2. Their strongest aspect
3. One specific area to improve
4. One concrete exercise they should try next

Format your response as plain text with clear sections. Be warm and motivating — this is someone practicing to get better.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 512,
        messages: [
          { role: 'user', content: prompt },
        ],
      }),
    });

    if (!response.ok) {
      console.error('Anthropic API error:', response.status);
      return NextResponse.json({ error: 'The AI service had a problem. Try again.' }, { status: 502 });
    }

    const result = await response.json();
    const analysis = result.content?.[0]?.text || '';

    return NextResponse.json({ analysis });
  } catch (error) {
    console.error('Vocal coaching error:', error);
    return NextResponse.json(
      { error: 'Failed to generate coaching feedback' },
      { status: 500 },
    );
  }
}
