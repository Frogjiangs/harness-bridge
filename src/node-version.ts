export function checkNodeVersion(version = process.versions.node, platform: string = process.platform) {
  const major = Number.parseInt(String(version).split('.')[0], 10)
  if (Number.isFinite(major) && major >= 24) return null
  const nodePath = platform === 'win32'
    ? '<DSH 安装目录>\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'
    : '<DSH 安装目录>/resources/runtime/primary-runtime/dependencies/node/bin/node'
  return `当前 Node 版本为 v${version}，本脚本需要 Node 24 及以上版本。请改用 DSH 自带的 Node 24 运行（路径：${nodePath}）。`
}
