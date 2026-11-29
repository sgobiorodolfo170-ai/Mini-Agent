// CI 诊断：require 跟踪器（通过 NODE_OPTIONS --require 注入主进程）。
// 同时写 stdout 和文件，避免 Windows GUI 子进程的 stdout 丢失。
const Module = require('module')
const fs = require('fs')
const orig = Module.prototype.require
const logFile = process.env.MINIAGENT_E2E_TRACER_LOG

function trace(line) {
  process.stdout.write(`${line}\n`)
  if (logFile) {
    try {
      fs.appendFileSync(logFile, `${line}\n`, 'utf8')
    } catch {}
  }
}

trace(`[req] TRACER_LOADED pid=${process.pid}`)
Module.prototype.require = function (id) {
  const t0 = Date.now()
  try {
    const r = orig.apply(this, arguments)
    trace(`[req] ${id} ${Date.now() - t0}ms`)
    return r
  } catch (e) {
    trace(`[req] ${id} THREW: ${String(e && e.message).slice(0, 200)}`)
    throw e
  }
}
