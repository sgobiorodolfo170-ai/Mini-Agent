import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.spec.js'],
    testTimeout: 90000,
    hookTimeout: 60000,
    fileParallelism: false,
    // 用 threads 而不是 forks：在 Windows 上 forks 的 worker 偶发
    // `ERR_IPC_CHANNEL_CLOSED`（用例全过却整份报错）。对照实验：同一批 spec
    // 连跑 3 轮，forks 崩 1 次、threads 0 次。详见 docs/待办与遗留问题.md §7。
    pool: 'threads'
  }
})
