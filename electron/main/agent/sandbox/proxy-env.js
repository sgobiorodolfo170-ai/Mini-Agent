// 联网沙箱子进程的代理环境（run_command 与沙箱 MCP 共用，避免两处漂移）。
// 只给联网账号用：离线账号不应拿到任何可用出口。
function proxyEnv(proxyUrl) {
  const value = String(proxyUrl || '')
  if (!value) return {}
  return {
    HTTP_PROXY: value,
    HTTPS_PROXY: value,
    ALL_PROXY: value,
    http_proxy: value,
    https_proxy: value,
    all_proxy: value,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    npm_config_proxy: value,
    npm_config_https_proxy: value
  }
}

module.exports = { proxyEnv }
