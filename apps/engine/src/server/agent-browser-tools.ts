/**
 * Backward-compatibility facade for legacy imports of `./agent-browser-tools`.
 * The universal agent tool loop now lives in `./agent-tool-loop` backed by
 * modular domain executors under `./tool-loop/`.
 */
export {
  BROWSER_OPENAI_TOOLS,
  MEMORY_OPENAI_TOOLS,
  buildBrowserToolsSystemPrompt,
  detectCaptchaOr2FA,
  executeMemoryToolCall,
  formatToolStepLabel,
  parseToolCalls,
  pruneStaleBrowserContext,
  resolveBrowserAttachmentDir,
  runAgentToolLoop,
  shouldAutoOpenBrowserForRequest,
  shouldIncludeBrowserTools,
  type AgentToolLoopParams,
  type AgentToolLoopResult,
  type BrowserSyncEvent,
  type ParsedToolCall,
  type RunCompletionFn,
  type SavedMediaAttachment
} from './agent-tool-loop';
