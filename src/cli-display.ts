/** Never include raw arguments, paths or parser excerpts in diagnostics. */
import { resolveClientId } from './client-catalog.ts'
import { closestName, suggestClients } from './client-search.ts'

export function unknownClient(raw: string, en: boolean) {
  if (!raw.trim()) return en ? 'Specify a --client ID or alias.' : '请用 --client 指定客户端 ID 或别名。'
  const guess = suggestClients(raw).join(', ')
  const message = en ? 'Unknown --client ID or alias.' : '--client 指定的客户端不存在。'
  return guess ? message + (en ? ` Did you mean ${guess}?` : `你要找的是不是 ${guess}？`) : message
}

export function extraArgument(en: boolean) {
  return en ? 'Unexpected argument. Quote the entire path if it contains spaces.'
    : '多了参数。路径含空格时，请给整个路径加引号。'
}

/** `init codex` in place of `init --client codex`. */
export function strayClient(raw: string, en: boolean) {
  const word = raw.trim().toLowerCase()
  // --client says how to connect these. They only look like a typo of another tool.
  const id = ['aider', 'plandex', 'gptel', 'emacs-gptel'].find(other => other === word) ?? resolveClientId(word) ?? suggestClients(raw)[0]
  return id && (en ? `To choose a tool, write --client ${id}.` : `要选工具请写 --client ${id}。`)
}

/** Names the closest option of ours, never the text that was typed. Undefined when nothing is close. */
export function unknownOption(error: unknown, options: readonly string[], en: boolean) {
  if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return
  const typed = /'--([a-z-]+)'/i.exec((error as Error).message)?.[1]
  const near = typed && closestName(typed.toLowerCase(), options)
  return near && (en ? `Unknown option. Did you mean --${near}?` : `没有这个选项。你要找的是不是 --${near}？`)
}

export function continueYamlHint(en: boolean) {
  return en
    ? 'For Continue, give --config the absolute path to an IDE JSON file such as .continue/mcpServers/dsh-bridge.json. Run init --client continue and merge the YAML example into config.yaml manually.'
    : 'Continue 的 --config 需要 IDE 的 JSON 文件绝对路径（如 .continue/mcpServers/dsh-bridge.json）。请运行 init --client continue，按 YAML 示例手工合并到 config.yaml。'
}
