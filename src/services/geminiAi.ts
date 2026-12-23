import type { Tag } from '../types';

export interface AiExtractionResult {
  tags: string[];
  description: string;
}

/**
 * Sends raw audio recording (Base64) + live TagsMaster context directly to Gemini 2.0 Flash API.
 * Gemini 2.0 Flash natively transcribes the audio, extracts matching tags, and formats
 * a high-fidelity journal entry respecting user mood, tone, and complete event logging.
 */
const DEFAULT_GENERIC_PROMPT = `Transcribe the voice note and return ONLY raw JSON matching:
{
  "tags": ["tag-name"],
  "description": "Concise summary of the voice note"
}
Only pick tags from this list:
{{TAGS_CONTEXT}}`;

export const processAudioLogWithGemini = async (
  audioBase64: string,
  mimeType: string,
  availableTags: Tag[],
  _token?: string | null,
  apiKey?: string,
  customPrompt?: string,
  modelName?: string
): Promise<AiExtractionResult> => {
  if (!audioBase64 || audioBase64.trim().length === 0) {
    throw new Error('No audio recorded.');
  }

  const tagsContext = availableTags
    .map((t) => `- ${t.name}: ${t.description || 'General activity'}`)
    .join('\n');

  const template = customPrompt?.trim() ? customPrompt : DEFAULT_GENERIC_PROMPT;
  const systemInstruction = template.replace(
    '{{TAGS_CONTEXT}}',
    tagsContext || '(No custom tags available)'
  );

  const requestBody = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: systemInstruction },
          {
            inlineData: {
              mimeType: mimeType || 'audio/webm',
              data: audioBase64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
    },
  };

  const keyToUse = apiKey?.trim() || localStorage.getItem('life_logger_gemini_api_key') || '';

  if (!keyToUse) {
    throw new Error('Missing Gemini API Key. Please paste your free API Key from aistudio.google.com in the Hub & Settings tab.');
  }

  const activeModel = modelName?.trim() || 'gemini-3.5-flash-lite';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(activeModel)}:generateContent?key=${encodeURIComponent(keyToUse)}`;

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error?.message || `Gemini AI audio processing failed with status ${response.status}.`);
  }

  const data = await response.json();
  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  const cleanJson = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
  const parsed = JSON.parse(cleanJson);

  const validTagNames = availableTags.map((t) => t.name);
  const matchedTags = Array.isArray(parsed.tags)
    ? parsed.tags.filter((t: string) => validTagNames.includes(t))
    : [];

  return {
    tags: matchedTags,
    description: parsed.description || '',
  };
};
