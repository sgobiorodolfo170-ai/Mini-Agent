// 同步冲突原因的单一来源：机器码 + 中文文案 + 处理策略。
//
// 为什么放在主进程而不是 src/common：主进程是 CJS，渲染层是 ESM，
// 一个文件同时被两边 import 会撞构建边界。这里由 preload 通过
// `window.api.sync.reasons` 交给渲染层，做到"定义一次、两处使用"。
//
// 新增原因时只改这一处：
// 1. 服务层用 `REASONS.xxx` 写入；
// 2. 界面通过 `window.api.sync.reasons` 取到文案与策略。

const REASONS = Object.freeze({
  // 两条记录都新建，且主键冲突
  row_exists: Object.freeze({ label: '两边都新建了同一条', resolvable: true }),
  // 本地已经删了这一行，远端还在改
  row_missing: Object.freeze({ label: '本地已不存在这一行', resolvable: true }),
  // 两边都改过同一条
  version_mismatch: Object.freeze({ label: '两边都改过同一条', resolvable: true }),
  // 同一会话里出现重复的消息序号
  sequence_exists: Object.freeze({ label: '同一会话里出现重复消息序号', resolvable: true }),
  // 画布：远端版本落后于本地，已被拒绝。
  // 不可"采用远端"——那等于用旧数据覆盖新数据。
  stale_revision: Object.freeze({
    label: '远端画布版本落后，已拒绝覆盖',
    resolvable: false,
    hint: '本地版本更新，只能保留本地'
  })
})

/** 未知原因的回退文案：不吞掉信息，直接把机器码给出来便于排查。 */
function describeReason(reason) {
  const entry = REASONS[reason]
  return entry ? entry.label : String(reason || '内容冲突')
}

/** 该原因能否"采用远端"覆盖本地。未知原因按可解决处理（保守地交给用户判断）。 */
function canAdoptRemote(reason) {
  const entry = REASONS[reason]
  return entry ? entry.resolvable !== false : true
}

module.exports = { REASONS, describeReason, canAdoptRemote }
