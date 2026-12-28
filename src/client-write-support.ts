/** Which clients the panel can set up by itself, and the wire types for it. Shared with the panel, so no Node imports. */
import type { McpClient } from './client-catalog.ts'

/**
 * Clients whose own user-level file the panel can preview, write and undo.
 *
 * The other 16 keep the terminal command:
 * - Not in FILE_CLIENTS (12): goose, droid, openhands, mistral-vibe, pi, letta-code,
 *   command-code, zed, cherry-studio, nanoclaw, picoclaw, generic
 * - User config managed by the client itself (1): claude-code
 * - UI-menu only / no file path in clientLocations (1): t3
 * - Project-level config only (2): trae, roo-code
 */
export const USER_WRITABLE_CLIENTS: readonly McpClient[] = [
  'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'amp', 'auggie', 'hermes',
  'oh-my-pi', 'kimi-cli', 'forgecode', 'iflow', 'copilot-cli', 'rovo-dev', 'amazon-q', 'warp',
  'junie-cli', 'mimo-code', 'grok-build', 'codewhale', 'nanocoder',
  'cursor', 'windsurf', 'kiro', 'void', 'qoder', 'codebuddy', 'cline', 'kilo-code', 'continue', 'vscode-copilot',
  'jetbrains-ai', 'augment', 'mcphub-nvim', 'antigravity', 'openclaw', 'claude-desktop',
  'nanobot', 'zeroclaw',
]

export function isUserWritableClient(client: McpClient): boolean {
  return USER_WRITABLE_CLIENTS.includes(client)
}

export type ClientConfigOp = 'preview' | 'write' | 'undo'

export type ClientConfigAction = {
  kind: 'client-config'
  op: ClientConfigOp
  client: McpClient
  profile?: string
  token?: string
}

const notices = ['windows-spaces', 'retired', 'unmaintained', 'junie-shared', 'zeroclaw-grant', 'codewhale-migration', 'location-variable',
  'void-legacy', 'augment-panel', 'copilot-shared', 'windsurf-moved', 'codebuddy-files', 'codebuddy-next'] as const
export type ClientConfigNotice = typeof notices[number]
export const CLIENT_CONFIG_NOTICES: ReadonlySet<string> = new Set(notices)

const errorCodes = [
  'missing-dir', 'moved', 'multiple-configs', 'jsonc', 'format', 'conflict', 'path', 'readonly', 'busy',
  'changed', 'stale-preview', 'undo-modified', 'undo-missing', 'stale-undo', 'codex-tools',
  'codewhale-keys', 'junie-timeout', 'disabled', 'unsupported', 'not-ready', 'io',
] as const
export type ClientConfigErrorCode = typeof errorCodes[number]
export const CLIENT_CONFIG_ERROR_CODES: ReadonlySet<string> = new Set(errorCodes)

export type ClientConfigChange = {
  previousEntry: string
  nextEntry: string
  previousNode?: string
  nextNode?: string
  previousDshHome?: string
  nextDshHome?: string
  /** The time limit that the earlier entry lacked, such as `timeout: 620000`. */
  limit?: string
  /** The other tool that wrote the entry in a shared file. This conversation does not have its access, so the entry changes hands. */
  previousProfile?: McpClient
}

/** A file written from the panel, and what it takes to undo that. */
export type ClientConfigWritten = { mode: 'add' | 'update'; path: string; backup?: string; undoToken: string }

/** `alsoWritten`: the other file of the same tool, written earlier in this conversation and not changed since. */
export type ClientConfigResult = Pick<ClientConfigAction, 'client' | 'profile'> & { alsoWritten?: readonly ClientConfigWritten[] } & (
  | {
      status: 'preview'
      mode: 'add' | 'update'
      path: string
      fileExists: boolean
      snippet: string
      token: string
      change?: ClientConfigChange
      notices?: readonly ClientConfigNotice[]
    }
  /** `by`: the entry belongs to this other tool, which reads the same file. */
  | { status: 'already-configured'; path: string; by?: McpClient; notices?: readonly ClientConfigNotice[] }
  | ClientConfigWritten & { status: 'written'; notices?: readonly ClientConfigNotice[] }
  | { status: 'undone'; mode: 'add' | 'update'; path: string; backup?: string; removedFile?: boolean }
  /**
   * `by` goes with `moved`: the variable, file or folder that decides where the client keeps its settings.
   * `path` goes with `missing-dir`: the folder that is not there.
   */
  | { status: 'refused'; op: ClientConfigOp; code: ClientConfigErrorCode; by?: string; path?: string }
)
