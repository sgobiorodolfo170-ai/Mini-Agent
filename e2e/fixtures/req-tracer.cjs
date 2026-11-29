// CI 诊断：require 跟踪器（通过 NODE_OPTIONS --require 注入主进程）。
// 打印每个 require 的模块名与耗时——最后一条之后没有下文即为卡死的模块。
const Module = require('module')
const orig = Module.prototype.require
Module.prototype.require = function (id) {
  const t0 = Date.now()
  try {
    const r = orig.apply(this, arguments)
    process.stdout.write(`[req] ${id} ${Date.now() - t0}ms\n`)
    return r
  } catch (e) {
    process.stdout.write(`[req] ${id} THREW: ${String(e && e.message).slice(0, 200)}\n`)
    throw e
  }
}
