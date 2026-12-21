export interface BrowserContractPromptParams {
  prompt: string;
  bars?: 2 | 4 | 8 | 16;
  sceneId?: string;
  barsAuthority?: 'prompt' | 'caller';
  meterAuthority?: 'prompt' | 'caller';
  timeSignature?: string;
}

export type GatewayJsonCaller = (
  path: string,
  body?: Record<string, unknown>,
  method?: 'GET' | 'POST',
) => Promise<{
  success: boolean;
  data?: unknown;
  error?: string;
  status?: number;
  errorCategory?: string;
}>;

export async function generateContractPromptViaGateway(
  params: BrowserContractPromptParams,
  callGatewayJson: GatewayJsonCaller,
) {
  const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : '';
  if (!prompt) {
    return { success: false, error: 'Prompt is required' };
  }
  const effectiveBars: 2 | 4 | 8 | 16 =
    params.bars === 2 || params.bars === 4 || params.bars === 8 || params.bars === 16 ? params.bars : 4;
  const effectiveTimeSignature =
    typeof params.timeSignature === 'string' && /^\d+\/\d+$/.test(params.timeSignature)
      ? params.timeSignature
      : '4/4';

  const res = await callGatewayJson(
    '/v1/gemini/chat/completions',
    {
      model: 'gemini-2.5-flash',
      temperature: 0.3,
      messages: [
        {
          role: 'system',
          content:
            'Extract musical contract JSON with keys: bpm (integer 40-240), key ({tonic, mode}), style (string), genre (string|null), chords (string[] of length bars). Respond with JSON only.',
        },
        {
          role: 'user',
          content: `${prompt} (bars=${effectiveBars}, meter=${effectiveTimeSignature})`,
        },
      ],
    },
    'POST',
  );
  if (!res.success) {
    return { success: false, error: res.error ?? 'Gateway request failed' };
  }

  const rawData = res.data as {
    choices?: Array<{ message?: { content?: string } }>;
    text?: string;
  } | null;
  const rawText = rawData?.choices?.[0]?.message?.content ?? rawData?.text ?? '';
  let parsed: Record<string, unknown> = {};
  if (typeof rawText === 'string' && rawText.trim()) {
    const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
    try {
      parsed = JSON.parse(cleaned) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }

  const rawBpm = typeof parsed.bpm === 'number' && Number.isFinite(parsed.bpm) ? Math.round(parsed.bpm) : 120;
  const bpm = Math.min(240, Math.max(40, rawBpm));
  const rawKey = (parsed.key && typeof parsed.key === 'object' ? parsed.key : {}) as {
    tonic?: unknown;
    mode?: unknown;
  };
  const key = {
    tonic: typeof rawKey.tonic === 'string' && rawKey.tonic.trim() ? rawKey.tonic.trim() : 'C',
    mode: typeof rawKey.mode === 'string' && rawKey.mode.trim() ? rawKey.mode.trim() : 'minor',
  };
  const style = typeof parsed.style === 'string' && parsed.style.trim() ? parsed.style.trim() : prompt;
  const genre = typeof parsed.genre === 'string' && parsed.genre.trim() ? parsed.genre.trim() : null;
  const chords = Array.isArray(parsed.chords)
    ? parsed.chords.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
    : [];
  const usedDefaults = chords.length === 0;
  const progression = usedDefaults
    ? Array.from({ length: effectiveBars }, () => `${key.tonic}${key.mode === 'minor' ? 'm' : ''}`)
    : chords;

  return {
    success: true,
    usedDefaults,
    parameters: { bpm, key, style, genre, progression },
    chords: progression,
    genre,
    effectiveBars,
    effectiveTimeSignature,
  };
}
