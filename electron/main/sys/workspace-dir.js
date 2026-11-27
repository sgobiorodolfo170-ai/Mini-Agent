// 内置公共默认目录：独立会话（非项目内会话）的兜底授权范围。
// 固定位于应用安装目录内的 workspace/，由应用自动创建；设置页不提供路径配置。
// 授权口径与项目目录一致（同一套四级权限约束 + guard 目录边界）。
const fs = require('fs')
const path = require('path')

const BUILTIN_WORKSPACE_DIR_NAME = 'workspace'

function builtinWorkspaceRoot(app) {
  // 打包后 app.getAppPath() 指向 resources/app(.asar)，安装目录取可执行文件所在目录；
  // 开发态（electron . / e2e）app.getAppPath() 即仓库根。
  if (app.isPackaged) return path.dirname(app.getPath('exe'))
  return app.getAppPath()
}

function getBuiltinWorkspaceDir() {
  const { app } = require('electron')
  const dir = path.join(builtinWorkspaceRoot(app), BUILTIN_WORKSPACE_DIR_NAME)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

module.exports = { BUILTIN_WORKSPACE_DIR_NAME, getBuiltinWorkspaceDir }
