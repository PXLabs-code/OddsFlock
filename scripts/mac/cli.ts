// Local foreground operator. This command has no URLs, clock setters,
// production bindings, secret inputs or trade/price injection options.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { folder, lock } from './files'
import { requireLocal } from './metrics'
import { fresh } from './observation'
import { latest, maintain, prepare, remember, run, safeReason, space } from './runner'
import { validateTargets } from './targets'

const portable = import.meta.url.endsWith('/cli.mjs')
const help = portable ? 'README.md' : 'docs/mac-follow.md'
const commandLine = portable ? 'node scripts/mac/cli.mjs' : 'npm run mac:follow --'
const usage = `OddsFlock    Mac 本地观察    100 户 × 30 天    仅虚拟资金

${commandLine} doctor                  检查本机目录、运行时与数据库
${commandLine} prepare [wallets.json]  从公开榜单筛选或读取 10 个公址，检查活动与盘口
${commandLine} run [--minutes 15]      首次开户并前台运行，再次执行会续跑
${commandLine} status                  查看最近一次快照，不唤醒扫描
${commandLine} report                  暂停后从本地账本重新生成报告
${commandLine} archive                 暂停后封存热库记录
${commandLine} verify                  暂停后核对数据库、账本与归档
${commandLine} stop                    结束本批，保留证据，不能续跑

用 Ctrl+C 暂停。截止时间固定，暂停不会延长 30 天。详细说明见 ${help}。`

function list(path: string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      requireLocal(stat.isFile() && stat.size <= 4096, 'LIST')
      return validateTargets(JSON.parse(readFileSync(fd, 'utf8')))
    } finally {
      closeSync(fd)
    }
  } catch (e) {
    if (safeReason(e).startsWith('MAC_TARGET_')) throw e
    throw Error('MAC_LIST')
  }
}

async function main([command, ...args]: string[]) {
  process.umask(0o077)
  if (!command || command === '--help' || command === 'help') return console.log(usage)
  requireLocal(Number(process.versions.node.split('.')[0]) >= 24, 'NODE_24')
  requireLocal(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS')
  const action =
    command === 'verify' || command === 'archive' || command === 'report' || command === 'stop'
      ? command
      : null
  const minutes =
    args.length === 2 && args[0] === '--minutes' && /^[1-9]\d{0,4}$/.test(args[1])
      ? Number(args[1])
      : undefined
  requireLocal(
    (command === 'prepare' && args.length <= 1) ||
      (command === 'run' && (!args.length || (minutes && minutes <= 43200))) ||
      ((command === 'doctor' || command === 'status' || action) && !args.length),
    'ARGUMENTS',
  )

  const dir = folder(command === 'doctor' || command === 'prepare')
  if (command === 'status') {
    const data = latest(dir)
    let busy = false
    try {
      lock(dir)()
    } catch (e) {
      if (safeReason(e) !== 'MAC_LOCKED') throw e
      busy = true
    }
    return {
      ...data,
      operator: busy ? 'LOCK_HELD' : 'IDLE',
      heartbeat:
        data.state !== 'RUNNING'
          ? 'NOT_RUNNING'
          : !busy
            ? 'INTERRUPTED'
            : data.reportAgeSeconds > 120
              ? 'STALE'
              : 'RECENT',
    }
  }
  const unlock = lock(dir)
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try {
    if (command === 'doctor') {
      const db = fresh()
      try {
        const mib = space(dir)
        requireLocal(mib >= 512, 'LOW_DISK')
        return {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          freeMiB: mib,
          migrations: db.prepare('SELECT count(*) n FROM mac_migrations').get()?.n,
          local: 'OK',
          network: 'NOT_CHECKED',
          orders: 'REQUIRES_INDEPENDENT_PUBLICATION',
        }
      } finally {
        db.close()
      }
    }
    if (command !== 'verify') remember(dir, command, 'BEGIN')
    try {
      if (command === 'prepare') return await prepare(dir, args.length ? list(args[0]) : undefined)
      if (command === 'run') return await run(dir, controller.signal, minutes)
      if (action) return maintain(dir, action)
    } catch (e) {
      if (command !== 'verify') {
        try {
          remember(dir, command, safeReason(e))
        } catch {
          /* Preserve the original failure. */
        }
      }
      throw e
    }
  } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
    unlock()
  }
}

try {
  const result = await main(process.argv.slice(2))
  if (result) console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: safeReason(error), help }))
  process.exitCode = 1
}
