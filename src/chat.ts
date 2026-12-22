import {
  AGENT_TOOL_DECLARATIONS,
  buildChatContextSummary,
  describeToolUsage,
  executeReadTool,
  isWriteTool,
  prepareWriteToolCall,
  READ_TOOL_NAMES,
  type AgentContextSnapshot,
  type PreparedWriteAction,
} from './agentTools.js';
import { toNewYorkDateString } from './marketCalendar.js';
import type { FetchLike } from './priceSource.js';
import type { ChatAttachment, ToolCallBadge } from './types.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const MAX_TOOL_CALLS_PER_QUESTION = 20;
export const MAX_IMAGE_ATTACHMENTS = 4;
export const MAX_IMAGE_DIMENSION = 2048;

export const ALLOWED_IMAGE_MIMES = new Set<ChatAttachment['mimeType']>([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface WriteConfirmationResult {
  status: 'applied' | 'cancelled' | 'error';
  error?: string;
}

export interface RunChatTurnOptions {
  question: string;
  attachments: readonly ChatAttachment[];
  history: GeminiContent[]; // session conversation history (mutated only on completion)
  apiKey: string;
  model: string;
  systemPrompt: string;
  getContext: () => AgentContextSnapshot;
  onToolUsed: (badge: ToolCallBadge) => void;
  onRequestWriteConfirmation: (
    action: Extract<PreparedWriteAction, { ok: true }>,
  ) => Promise<WriteConfirmationResult>;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}

export interface RunChatTurnResult {
  answer: string;
  searchEntryPointHtml?: string;
  nextHistory: GeminiContent[];
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: GeminiContent;
    groundingMetadata?: {
      searchEntryPoint?: {
        renderedContent?: string;
      };
    };
  }>;
  error?: { message?: string; code?: number };
}

/**
 * Loads prompts/system-prompt.md at runtime (D11).
 */
export async function loadSystemPrompt(fetchImpl: FetchLike = fetch): Promise<string> {
  const resp = await fetchImpl('./prompts/system-prompt.md');
  if (!resp.ok) {
    throw new Error(`Failed to load system prompt (HTTP ${resp.status})`);
  }
  return resp.text();
}

/**
 * Runs one user question through Gemini generateContent, handling Google Search grounding,
 * read tools, confirmation-gated write tools, and the 20-tool-call cap (R41-R45, R50-R53, D11).
 */
export async function runChatTurn(opts: RunChatTurnOptions): Promise<RunChatTurnResult> {
  const {
    question,
    attachments,
    history,
    apiKey,
    model,
    systemPrompt,
    getContext,
    onToolUsed,
    onRequestWriteConfirmation,
    signal,
  } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;

  if (!apiKey) {
    throw new Error('Add a Google AI Studio Gemini API key in Settings to use chat.');
  }

  const initialCtx = getContext();
  const contextSummary = buildChatContextSummary(initialCtx);

  const userParts: GeminiPart[] = [
    { text: `[Portfolio context]\n${contextSummary}\n\n[User question]\n${question}` },
  ];
  for (const att of attachments.slice(0, MAX_IMAGE_ATTACHMENTS)) {
    userParts.push({
      inlineData: {
        mimeType: att.mimeType,
        data: att.dataBase64,
      },
    });
  }

  const contents: GeminiContent[] = [...history, { role: 'user', parts: userParts }];
  let totalToolCalls = 0;
  let searchEntryPointHtml: string | undefined;

  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;

  while (true) {
    if (signal?.aborted) {
      throw new DOMException('Cancelled', 'AbortError');
    }

    const canCallTools = totalToolCalls < MAX_TOOL_CALLS_PER_QUESTION;
    const tools: Array<Record<string, unknown>> = [{ google_search: {} }];
    if (canCallTools) {
      tools.push({ functionDeclarations: AGENT_TOOL_DECLARATIONS });
    }

    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      tools,
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'MEDIUM' },
      },
    };
    // D11: the API requires this flag to combine the built-in google_search tool with our
    // function declarations (otherwise HTTP 400 "Please enable
    // tool_config.include_server_side_tool_invocations…").
    if (canCallTools) {
      body.toolConfig = { includeServerSideToolInvocations: true };
    }

    const resp = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal,
    });

    let data: GeminiApiResponse;
    try {
      data = (await resp.json()) as GeminiApiResponse;
    } catch {
      if (!resp.ok) throw new Error(`Gemini request failed (HTTP ${resp.status}).`);
      throw new Error('Invalid response from Gemini.');
    }

    if (!resp.ok) {
      const msg = data.error?.message || `Gemini request failed (HTTP ${resp.status}).`;
      throw new Error(msg);
    }

    const candidate = data.candidates?.[0];
    const renderedSearch = candidate?.groundingMetadata?.searchEntryPoint?.renderedContent;
    if (renderedSearch) {
      searchEntryPointHtml = renderedSearch;
    }

    const modelContent = candidate?.content;
    if (!modelContent || !Array.isArray(modelContent.parts) || modelContent.parts.length === 0) {
      throw new Error('Gemini returned an empty response.');
    }

    // Preserve raw model content (including any thoughtSignature) for multi-turn tool continuity
    contents.push(modelContent);

    const functionCalls = modelContent.parts
      .map((p) => p.functionCall)
      .filter((fc): fc is NonNullable<GeminiPart['functionCall']> => Boolean(fc && fc.name));

    if (functionCalls.length === 0) {
      const textParts = modelContent.parts
        .filter((p) => typeof p.text === 'string' && !p.thought)
        .map((p) => p.text!);
      const answer = textParts.join('\n').trim();
      if (!answer) {
        throw new Error('Gemini returned no answer text.');
      }
      return {
        answer,
        searchEntryPointHtml,
        nextHistory: contents,
      };
    }

    // Execute function calls (up to MAX_TOOL_CALLS_PER_QUESTION = 20, R52)
    const responseParts: GeminiPart[] = [];

    for (const fc of functionCalls) {
      if (signal?.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      const args = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;

      if (totalToolCalls >= MAX_TOOL_CALLS_PER_QUESTION) {
        responseParts.push({
          functionResponse: {
            name: fc.name,
            ...(fc.id ? { id: fc.id } : {}),
            response: {
              error:
                'Tool call limit (20) reached for this question. Answer the user now with the data you already have.',
            },
          },
        });
        continue;
      }

      totalToolCalls += 1;

      if (READ_TOOL_NAMES.has(fc.name)) {
        onToolUsed({ tool: fc.name, label: describeToolUsage(fc.name, args) });
        const freshCtx = getContext();
        const result = executeReadTool(fc.name, args, freshCtx);
        responseParts.push({
          functionResponse: { name: fc.name,
            ...(fc.id ? { id: fc.id } : {}), response: result },
        });
      } else if (isWriteTool(fc.name)) {
        const freshCtx = getContext();
        const prep = prepareWriteToolCall(
          fc.name,
          args,
          freshCtx.holdings,
          toNewYorkDateString(freshCtx.now),
          freshCtx.sales,
          freshCtx.instructions,
          freshCtx.reminders,
        );
        if (!prep.ok) {
          // E9: invalid write call is rejected directly without showing a card
          responseParts.push({
            functionResponse: {
              name: fc.name,
            ...(fc.id ? { id: fc.id } : {}),
              response: { status: 'error', error: prep.error },
            },
          });
          continue;
        }

        onToolUsed({ tool: fc.name, label: describeToolUsage(fc.name, args) });
        const outcome = await onRequestWriteConfirmation(prep);
        responseParts.push({
          functionResponse: {
            name: fc.name,
            ...(fc.id ? { id: fc.id } : {}),
            response:
              outcome.status === 'error'
                ? { status: 'error', error: outcome.error ?? 'Failed to apply change.' }
                : { status: outcome.status },
          },
        });
      } else {
        responseParts.push({
          functionResponse: {
            name: fc.name,
            ...(fc.id ? { id: fc.id } : {}),
            response: { error: `Unknown tool "${fc.name}".` },
          },
        });
      }
    }

    // If we hit the cap, instruct Gemini to produce its final answer now (R52)
    if (totalToolCalls >= MAX_TOOL_CALLS_PER_QUESTION) {
      responseParts.push({
        text: 'You have reached the 20 tool-call limit for this question. Provide your final answer now using the information gathered so far.',
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }
}

/**
 * Computes scaled dimensions preserving aspect ratio so neither side exceeds maxDim (R53).
 */
export function computeScaledDimensions(
  width: number,
  height: number,
  maxDim = MAX_IMAGE_DIMENSION,
): { width: number; height: number; scaled: boolean } {
  if (width <= maxDim && height <= maxDim) {
    return { width, height, scaled: false };
  }
  const scale = maxDim / Math.max(width, height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

export const CHAT_SCROLL_BOTTOM_THRESHOLD_PX = 40;

/**
 * Computes the next scrollTop for the chat message list after a re-render (R44).
 * Scrolls to the bottom when forced (e.g. user sent a new question) or when the user
 * was already near the bottom; otherwise keeps the previous scrollTop.
 */
export function computeChatScrollTop(params: {
  prevScrollTop: number;
  prevScrollHeight: number;
  prevClientHeight: number;
  nextScrollHeight: number;
  forceBottom?: boolean;
}): number {
  const { prevScrollTop, prevScrollHeight, prevClientHeight, nextScrollHeight, forceBottom } = params;
  const distanceFromBottom = prevScrollHeight - prevClientHeight - prevScrollTop;
  if (forceBottom || distanceFromBottom <= CHAT_SCROLL_BOTTOM_THRESHOLD_PX) {
    return nextScrollHeight;
  }
  return prevScrollTop;
}

/**
 * Reads an image File/Blob in the browser, downscaling >2048px images via canvas (R53).
 */
export async function prepareImageAttachment(file: File | Blob, fallbackName = 'image'): Promise<ChatAttachment> {
  const mimeType = file.type as ChatAttachment['mimeType'];
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new Error('Only PNG, JPEG, and WebP images are supported.');
  }

  const name = 'name' in file && file.name ? file.name : fallbackName;
  const rawDataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Invalid image file.'));
    el.src = rawDataUrl;
  });

  const dims = computeScaledDimensions(img.naturalWidth, img.naturalHeight, MAX_IMAGE_DIMENSION);
  let finalDataUrl = rawDataUrl;

  if (dims.scaled) {
    const canvas = document.createElement('canvas');
    canvas.width = dims.width;
    canvas.height = dims.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(img, 0, 0, dims.width, dims.height);
      finalDataUrl = canvas.toDataURL(mimeType, mimeType === 'image/png' ? undefined : 0.9);
    }
  }

  const commaIdx = finalDataUrl.indexOf(',');
  const dataBase64 = commaIdx >= 0 ? finalDataUrl.slice(commaIdx + 1) : finalDataUrl;

  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    mimeType,
    dataBase64,
    dataUrl: finalDataUrl,
    name,
  };
}
