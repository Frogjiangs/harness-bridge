/**
 * 0.2.21（用户 12-16 17:41：桥接器是用来干活的）：答案里保留本机路径，否则 T3 不知道改了哪个文件。
 * 只有能派活的连接才拿得到答案，它本来就在这台电脑上。密钥、令牌照样遮。
 */
import { describe, expect, it } from 'vitest'
import { publicAnswer } from '../../../src/safe-event.ts'

describe('publicAnswer · 本机路径', () => {
  it('Windows、Git Bash、POSIX、file:// 路径原样保留', () => {
    for (const text of [
      '改了 C:\\Users\\alice\\work\\src\\routing.ts 第 12 行',
      '日志在 /c/Users/alice/AppData/Local/dsh/state.json 里',
      '/home/alice/a、~/a、file:///C:/Users/alice/a',
      '相对路径 src/c/Users/x.ts，文档 https://example.com/c/Users/guide',
    ]) expect(publicAnswer(text), text).toBe(text)
  })

  it('路径旁边的密钥照样遮', () => {
    const out = publicAnswer('C:/Users/alice/.env 里写着 API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456')
    expect(out).toContain('C:/Users/alice/.env')
    expect(out).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
  })
})
