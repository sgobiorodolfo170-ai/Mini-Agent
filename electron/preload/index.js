const { contextBridge, ipcRenderer } = require('electron')

// IPC 入参一律脱掉响应式代理：contextBridge 无法序列化 Vue 的 Proxy。
// 用 JSON 往返而不是 structuredClone——后者拒绝 Proxy，而渲染层传进来的多半是 proxy。
// 代价是丢掉 Date/undefined，但本项目所有 IPC 入参都是 JSON 数据，这个代价可接受。
const inv = (ch, ...args) =>
  ipcRenderer.invoke(
    ch,
    ...args.map((a) => {
      if (!a || typeof a !== 'object') return a
      try {
        return JSON.parse(JSON.stringify(a))
      } catch (error) {
        // 把通道名带进错误里，否则界面上只知道"序列化失败"，不知道该查哪次调用
        throw new Error(`${ch} 入参无法序列化：${(error && error.message) || error}`)
      }
    })
  )

function on(channel, cb) {
  const listener = (_e, payload) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

function bridgeArg() {
  const a = process.argv.find((s) => s.startsWith('--bridge='))
  return a ? a.slice('--bridge='.length) : 'main'
}

function buildMain() {
  contextBridge.exposeInMainWorld('api', {
    settings: {
      get: (k) => inv('settings:get', k),
      set: (k, v) => inv('settings:set', k, v),
      all: () => inv('settings:all'),
      validateMcp: (raw) => inv('settings:validateMcp', raw)
    },
    sandbox: {
      status: () => inv('sandbox:status'),
      enable: () => inv('sandbox:enable'),
      disable: () => inv('sandbox:disable')
    },
    providers: {
      list: () => inv('providers:list'),
      save: (p) => inv('providers:save', p),
      remove: (id) => inv('providers:delete', id),
      fetchModels: (id, baseUrl) => inv('providers:fetchModels', { id, baseUrl }),
      addKey: (o) => inv('keys:add', o),
      removeKey: (id) => inv('keys:remove', id),
      revealKey: (id) => inv('keys:reveal', id),
      probeKey: (id) => inv('keys:probe', id),
      probeAll: (pid) => inv('keys:probeAll', pid),
      events: () => inv('keys:events')
    },
    conversations: {
      list: () => inv('conversations:list'),
      create: (o) => inv('conversations:create', o),
      update: (o) => inv('conversations:update', o),
      remove: (id) => inv('conversations:delete', id),
      search: (q) => inv('conversations:search', q),
      messages: (id) => inv('conversations:messages', id)
    },
    computer: {
      stop: () => inv('computer:stop')
    },
    projects: {
      list: () => inv('projects:list'),
      create: (o) => inv('projects:create', o),
      update: (o) => inv('projects:update', o),
      remove: (id) => inv('projects:delete', id),
      createIndex: (o) => inv('projects:index', o)
    },
    chat: {
      send: (o) => inv('chat:send', o),
      searchMessages: (o) => inv('chat:searchMessages', o),
      stop: (msgId) => inv('chat:stop', msgId),
      regenerate: (cid) => inv('chat:regenerate', cid),
      editResend: (o) => inv('chat:editResend', o),
      export: (o) => inv('chat:export', o),
      optimizePrompt: (o) => inv('chat:optimizePrompt', o),
      deleteMessage: (msgId) => inv('chat:messageDelete', msgId)
    },
    kb: {
      list: () => inv('kb:list'),
      create: (o) => inv('kb:create', o),
      update: (o) => inv('kb:update', o),
      remove: (id) => inv('kb:delete', id),
      docs: (kbId) => inv('kb:docs', kbId),
      removeDoc: (id) => inv('kb:removeDoc', id),
      import: (o) => inv('kb:import', o),
      rebuild: (o) => inv('kb:rebuild', o),
      search: (o) => inv('kb:search', o)
    },
    models: {
      list: () => inv('models:list'),
      download: (id) => inv('models:download', id),
      remove: (id) => inv('models:remove', id)
    },
    agent: {
      run: (o) => inv('agent:run', o),
      status: (runId) => inv('agent:status', runId),
      result: (o) => inv('agent:result', o),
      stop: (runId) => inv('agent:stop', runId),
      pause: (runId) => inv('agent:pause', runId),
      resume: (runId) => inv('agent:resume', runId),
      recovery: (runId) => inv('agent:recovery', runId),
      resumeInterrupted: (o) => inv('agent:recovery:continue', o),
      retryInterrupted: (o) => inv('agent:recovery:retry', o),
      respond: (o) => inv('agent:respond', o),
      validatePolicy: (raw) => inv('agent:policy:validate', raw),
      approvalScopes: () => inv('agent:approvals:scopes'),
      revokeApproval: (approvalId) => inv('agent:approvals:revoke', approvalId),
      acceptanceDecide: (o) => inv('agent:acceptance:decide', o),
      runs: () => inv('agent:runs'),
      todo: (conversationId) => inv('agent:todo', conversationId),
      queue: () => inv('agent:queue'),
      calls: (runId) => inv('agent:calls', runId),
      graph: (runId) => inv('agent:graph', runId),
      graphLayout: (runId) => inv('agent:graph:layout:get', runId),
      saveGraphLayout: (o) => inv('agent:graph:layout:save', o),
      mutateGraph: (o) => inv('agent:graph:mutate', o),
      plans: (runId) => inv('agent:plan:list', runId),
      plan: (planId) => inv('agent:plan:get', planId),
      confirmPlan: (o) => inv('agent:plan:confirm', o),
      rejectPlan: (o) => inv('agent:plan:reject', o)
    },
    browser: {
      state: () => inv('browser:state'),
      setEnabled: (enabled) => inv('browser:setEnabled', { enabled }),
      open: (o) => inv('browser:open', o || {}),
      navigate: (o) => inv('browser:navigate', o),
      activate: (tabId) => inv('browser:activate', { tabId }),
      close: (tabId) => inv('browser:close', { tabId }),
      command: (tabId, command) => inv('browser:command', { tabId, command }),
      toggleDevTools: (tabId) => inv('browser:toggleDevTools', { tabId }),
      selectElement: (tabId) => inv('browser:selectElement', { tabId }),
      cancelElementSelection: (tabId) => inv('browser:cancelElementSelection', { tabId }),
      inspectorState: (tabId) => inv('browser:inspectorState', { tabId }),
      updateElementStyles: (tabId, elementId, styles, resetProperties) =>
        inv('browser:updateElementStyles', { tabId, elementId, styles, resetProperties }),
      resetElementStyles: (tabId, elementId) =>
        inv('browser:resetElementStyles', { tabId, elementId }),
      setDevice: (tabId, device) => inv('browser:setDevice', { tabId, device }),
      clearDevice: (tabId) => inv('browser:clearDevice', { tabId }),
      attach: (tabId, bounds, options) => inv('browser:attach', { tabId, bounds, options }),
      detach: () => inv('browser:detach'),
      takeover: (tabId) => inv('browser:takeover', { tabId }),
      release: (tabId) => inv('browser:release', { tabId }),
      screenshot: (tabId) => inv('browser:screenshot', { tabId }),
      clearData: () => inv('browser:clearData')
    },
    artifact: {
      list: () => inv('artifact:list'),
      create: (o) => inv('artifact:create', o),
      read: (id) => inv('artifact:read', { id }),
      set: (o) => inv('artifact:set', o),
      remove: (id) => inv('artifact:remove', { id }),
      render: (id) => inv('artifact:render', { id }),
      thumbnail: (o) => inv('artifact:thumbnail', o),
      addAsset: (o) => inv('artifact:asset:add', o),
      listAssets: (id) => inv('artifact:asset:list', { id }),
      removeAsset: (o) => inv('artifact:asset:remove', o),
      exportHtml: (o) => inv('artifact:export', { format: 'html', ...o }),
      importPage: (o) => inv('artifact:import', o)
    },
    canvas: {
      snapshot: (projectId) => inv('canvas:snapshot', { projectId }),
      apply: (projectId, op) => inv('canvas:op', { projectId, op }),
      applyMany: (projectId, ops) => inv('canvas:op', { projectId, ops }),
      undo: (projectId) => inv('canvas:undo', { projectId }),
      redo: (projectId) => inv('canvas:redo', { projectId }),
      saveView: (projectId, view) => inv('canvas:view', { projectId, view }),
      syncFrames: (o) => inv('canvas:frames:sync', o),
      frameState: (projectId) => inv('canvas:frames:state', { projectId }),
      captureFrame: (o) => inv('canvas:frames:capture', o),
      wheelFrame: (o) => inv('canvas:frames:wheel', o),
      startPreview: (projectId, script) => inv('canvas:preview:start', { projectId, script }),
      stopPreview: (projectId) => inv('canvas:preview:stop', { projectId }),
      previewState: (projectId) => inv('canvas:preview:state', { projectId }),
      addImage: (o) => inv('canvas:image:add', o),
      readImage: (o) => inv('canvas:image:read', o),
      reloadFrame: (o) => inv('canvas:frame:reload', o),
      backFrame: (o) => inv('canvas:frame:back', o),
      forwardFrame: (o) => inv('canvas:frame:forward', o),
      pickInFrame: (o) => inv('canvas:frame:pick', o),
      cancelFramePick: (o) => inv('canvas:frame:pickCancel', o),
      stack: (projectId, id, position) => inv('canvas:stack', { projectId, id, position }),
      exportPage: (o) => inv('canvas:export', o),
      addArtifact: (o) => inv('canvas:addArtifact', o)
    },
    remote: {
      state: () => inv('remote:state'),
      start: (o) => inv('remote:start', o),
      stop: () => inv('remote:stop'),
      qrcode: () => inv('remote:qrcode'),
      updateDevice: (o) => inv('remote:devices:update', o),
      revokeDevice: (id) => inv('remote:devices:revoke', id),
      audit: () => inv('remote:audit:list'),
      exportCertificate: () => inv('remote:certificate:export')
    },
    sync: {
      conflicts: () => inv('sync:conflicts'),
      resolve: (o) => inv('sync:conflicts:resolve', o),
      resolveMany: (o) => inv('sync:conflicts:resolveMany', o),
      // 冲突原因的单一来源：文案与"能否采用远端"都由主进程定义，
      // 渲染层不再自己维护一份（见 electron/main/sync/conflict-reasons.js）
      reasons: require('../main/sync/conflict-reasons').REASONS
    },
    sessions: {
      status: (id) => inv('sessions:status', id),
      list: (o) => inv('sessions:list', o),
      result: (o) => inv('sessions:result', o),
      send: (o) => inv('sessions:send', o),
      wait: (o) => inv('sessions:wait', o)
    },
    events: {
      since: (o) => inv('events:since', o),
      recent: (o) => inv('events:recent', o),
      stats: () => inv('events:stats')
    },
    logs: {
      list: (o) => inv('logs:list', o),
      stats: () => inv('logs:stats'),
      clear: () => inv('logs:clear'),
      openFolder: () => inv('logs:openFolder')
    },
    hooks: {
      meta: () => inv('hooks:meta'),
      list: () => inv('hooks:list'),
      save: (list) => inv('hooks:save', list),
      dryRun: (o) => inv('hooks:dryRun', o)
    },
    sys: {
      clipboardRead: () => inv('sys:clipboardRead'),
      clipboardWrite: (t) => inv('sys:clipboardWrite', t),
      selectionCapture: () => inv('sys:selectionCapture')
    },
    dialog: { pickFiles: (o) => inv('dialog:pickFiles', o), pickDir: () => inv('dialog:pickDir') },
    data: { export: (o) => inv('data:export', o), import: () => inv('data:import') },
    app: {
      showMain: (cid) => inv('app:showMain', cid),
      toggleMain: () => inv('app:toggleMain'),
      quit: () => inv('app:quit'),
      openExternal: (url) => inv('app:openExternal', url),
      info: () => inv('app:info'),
      autostart: () => inv('autostart:get'),
      setAutostart: (v) => inv('autostart:set', v),
      hotkeys: () => inv('hotkeys:get'),
      setHotkeys: (m) => inv('hotkeys:set', m),
      captureStart: () => inv('capture:start'),
      startDrag: (filePath) => ipcRenderer.send('app:startDrag', filePath)
    },
    updater: {
      state: () => inv('updater:state'),
      check: (o) => inv('updater:check', o || {})
    },
    autoUpdate: {
      state: () => inv('auto-update:state'),
      check: (o) => inv('auto-update:check', o || {}),
      download: () => inv('auto-update:download'),
      install: () => inv('auto-update:install')
    },
    workspace: {
      roots: () => inv('workspace:roots'),
      list: (p) => inv('workspace:list', { path: p }),
      read: (p) => inv('workspace:read', { path: p }),
      write: (p, content) => inv('workspace:write', { path: p, content })
    },
    terminal: {
      run: (o) => inv('terminal:run', o || {}),
      stop: (id) => inv('terminal:stop', { id })
    },
    side: {
      send: (o) => inv('side:send', o || {}),
      stop: (id) => inv('side:stop', { id })
    },
    window: {
      minimize: () => inv('win:minimize'),
      toggleMaximize: () => inv('win:toggleMaximize'),
      isMaximized: () => inv('win:isMaximized'),
      resizeForPanel: (delta) => inv('win:resizeForPanel', delta),
      close: () => inv('win:close', 'main'),
      hide: () => inv('win:hide', 'main')
    },
    on
  })
}

function buildQuick() {
  contextBridge.exposeInMainWorld('api', {
    settings: { all: () => inv('settings:all'), set: (k, v) => inv('settings:set', k, v) },
    conversations: {
      list: () => inv('conversations:list'),
      create: (o) => inv('conversations:create', o),
      messages: (id) => inv('conversations:messages', id)
    },
    chat: { send: (o) => inv('chat:send', o), stop: (msgId) => inv('chat:stop', msgId) },
    clipboard: { write: (t) => inv('sys:clipboardWrite', t) },
    app: { hideQuick: () => inv('win:hide', 'quick'), showMain: (cid) => inv('app:showMain', cid) },
    on
  })
}

function buildBall() {
  contextBridge.exposeInMainWorld('api', {
    activate: () => inv('app:showQuickFromBall'),
    hide: () => inv('win:hide', 'ball')
  })
}

function buildCapture() {
  contextBridge.exposeInMainWorld('api', {
    finish: (rect) => inv('capture:finish', rect),
    cancel: () => inv('capture:cancel')
  })
}

const bridge = bridgeArg()
if (bridge === 'quick') buildQuick()
else if (bridge === 'ball') buildBall()
else if (bridge === 'capture') buildCapture()
else buildMain()
