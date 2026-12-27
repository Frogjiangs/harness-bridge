// H09 · current-source desktop connector surface for tools/list only; every call is refused.
import { serveMcp } from '../../../../src/mcp.ts'

await serveMcp(async () => { throw new Error('E_LINK_CLOSED') }, () => {}, true, {})
