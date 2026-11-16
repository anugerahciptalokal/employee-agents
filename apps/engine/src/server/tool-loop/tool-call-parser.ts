/**
 * Parses text-embedded tool call blocks (JSON `<tool_call>` and DeepSeek DSML markup)
 * and detects interactive CAPTCHA / 2FA challenge prompts.
 */
export interface ParsedToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

const TOOL_CALL_REGEX = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
const DSML_CALLS_WRAPPER_REGEX =
  /<[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*calls>([\s\S]*?)<\/[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*calls>/gi;
const DSML_INVOKE_REGEX =
  /<[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*invoke\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)(?:<\/[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*invoke>|<\/tool_call>|$)/gi;
const DSML_PARAM_REGEX =
  /<[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*parameter\s+name=["']([^"']+)["'](?:\s+string=["']([^"']+)["'])?[^>]*>([\s\S]*?)(?:<\/[｜|│┃]+\s*DSML\s*[｜|│┃]+\s*parameter>|$)/gi;
const STRAY_TOOL_TAG_REGEX = /<\/?(?:[｜|│┃]+\s*DSML\s*[｜|│┃]+[^>\n]*|tool_call)>/gi;

export function detectCaptchaOr2FA(text: string): string | null {
  if (!text) return null;
  if (
    /recaptcha|hcaptcha|turnstile|i['’]m not a robot|verify you are human|are you human|captcha|security check|bukan robot/i.test(
      text
    )
  ) {
    return 'CAPTCHA / human verification detected';
  }
  if (
    /two[- ]factor|2fa|authentication code|verification code|enter the code|kode verifikasi|one[- ]time password|\botp\b/i.test(
      text
    )
  ) {
    return '2FA / OTP verification detected';
  }
  return null;
}

function parseDsmlInvokeBlocks(source: string): ParsedToolCall[] {
  const results: ParsedToolCall[] = [];
  DSML_INVOKE_REGEX.lastIndex = 0;
  let invokeMatch: RegExpExecArray | null;

  while ((invokeMatch = DSML_INVOKE_REGEX.exec(source)) !== null) {
    const toolName = invokeMatch[1].trim();
    const body = invokeMatch[2] || '';
    if (!toolName) continue;

    let args: Record<string, unknown> = {};
    DSML_PARAM_REGEX.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    let hasParamTags = false;

    while ((paramMatch = DSML_PARAM_REGEX.exec(body)) !== null) {
      hasParamTags = true;
      const paramName = paramMatch[1].trim();
      const isStringAttr = paramMatch[2]?.toLowerCase() === 'true';
      const rawVal = (paramMatch[3] || '').trim();
      if (!paramName) continue;

      let parsedVal: unknown = rawVal;
      if (!isStringAttr) {
        try {
          parsedVal = JSON.parse(rawVal);
        } catch {
          parsedVal = rawVal;
        }
      }

      if (
        paramName === 'arguments' &&
        parsedVal &&
        typeof parsedVal === 'object' &&
        !Array.isArray(parsedVal)
      ) {
        args = { ...args, ...(parsedVal as Record<string, unknown>) };
      } else {
        args[paramName] = parsedVal;
      }
    }

    // Handle hybrid DSML/JSON where body is raw JSON directly (e.g. <｜DSML｜invoke name="browser_snapshot">{}</tool_call>)
    if (!hasParamTags) {
      const strippedBody = body
        .replace(STRAY_TOOL_TAG_REGEX, '')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      if (strippedBody.startsWith('{') && strippedBody.endsWith('}')) {
        try {
          const parsedBody = JSON.parse(strippedBody);
          if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
            args = parsedBody as Record<string, unknown>;
          }
        } catch {
          // Keep empty args
        }
      }
    }

    results.push({ name: toolName, arguments: args });
  }

  return results;
}

export function parseToolCalls(text: string): {
  toolCalls: ParsedToolCall[];
  cleanText: string;
} {
  if (!text) return { toolCalls: [], cleanText: '' };
  const toolCalls: ParsedToolCall[] = [];
  let match: RegExpExecArray | null;
  TOOL_CALL_REGEX.lastIndex = 0;

  while ((match = TOOL_CALL_REGEX.exec(text)) !== null) {
    const rawJson = match[1]
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as { name?: unknown; arguments?: unknown };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        toolCalls.push({
          name: parsed.name.trim(),
          arguments:
            parsed.arguments && typeof parsed.arguments === 'object' && !Array.isArray(parsed.arguments)
              ? (parsed.arguments as Record<string, unknown>)
              : {}
        });
      }
    } catch {
      // Ignore malformed tool call JSON
    }
  }

  // Also parse DeepSeek DSML tool-call markup (e.g. <｜DSML｜calls><｜DSML｜invoke name="...">...)
  toolCalls.push(...parseDsmlInvokeBlocks(text));

  const cleanText = text
    .replace(TOOL_CALL_REGEX, '')
    .replace(DSML_CALLS_WRAPPER_REGEX, '')
    .replace(DSML_INVOKE_REGEX, '')
    .replace(STRAY_TOOL_TAG_REGEX, '')
    .trim();
  return { toolCalls, cleanText };
}
