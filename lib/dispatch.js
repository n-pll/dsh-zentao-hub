/**
 * Dispatch pipeline: prepare a git branch (optionally in its own worktree),
 * create a DSH session bound to that checkout, then send the task prompt.
 *
 * `git` and the host services are injected so the pipeline is unit-testable
 * without a real repository or harness runtime.
 */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { buildTaskPrompt, refreshTaskPrompt, sessionTitleFor } from './prompt.js'
import { rollbackBranch, switchBranch } from './checkout.js'
import { saveDraftAssets } from './drafts.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 120_000
const MAX_BUFFER = 4 * 1024 * 1024

const MAX_ATTACHMENT_COUNT = 20
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_ATTACHMENT_TOTAL = 60 * 1024 * 1024

export class DispatchError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'DispatchError'
    this.code = code
    this.details = details
  }
}

/**
 * Directory where a workspace's new sessions start. DSH 0.4 moved the
 * directory from `Workspace.path` to the workspace's default environment;
 * read it through the registry contract and keep the legacy field for older
 * hosts.
 */
export function workspaceDirectory(registry, workspace) {
  if (!workspace) return ''
  const environments = registry?.environments
  if (workspace.defaultEnvironmentId && environments && typeof environments.mainDirectory === 'function') {
    return environments.mainDirectory(workspace.defaultEnvironmentId)
  }
  return typeof workspace.path === 'string' ? workspace.path : ''
}

/** Run git; never throws for a non-zero exit, returns `{ok, stdout, stderr, code}`. */
export async function git(args, cwd, options = {}) {
  // `-z` output is NUL-separated and its first record starts with a status
  // column that may be a space: trimming it silently corrupts that path.
  const raw = options?.raw === true
  const shape = (value) => (raw ? String(value ?? '') : String(value ?? '').trim())
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
    })
    return { ok: true, stdout: shape(stdout), stderr: stderr.trim(), code: 0 }
  } catch (error) {
    const stderr = String(error?.stderr ?? error?.message ?? '').trim()
    const code = typeof error?.code === 'number' ? error.code : null
    if (error?.killed || error?.signal) {
      return { ok: false, stdout: shape(error?.stdout), stderr: stderr || 'git 命令超时', code: 124 }
    }
    return { ok: false, stdout: shape(error?.stdout), stderr: stderr || 'git 命令失败', code }
  }
}

/**
 * New worktrees live in DSH's native pool (`<repo>/.agents/worktrees/<branch>`)
 * so the branch directory stays inside the workspace the session belongs to.
 * Legacy checkouts under `<repo parent>/.dsh-worktrees` are still found and
 * reused through `git worktree list`.
 */
export function worktreePathFor(repoRoot, branch) {
  return path.join(repoRoot, '.agents', 'worktrees', String(branch))
}

/** Create the worktree pool and a self-ignoring `.gitignore` like DSH does. */
async function ensureWorktreePool(repoRoot) {
  const parent = path.join(repoRoot, '.agents')
  const pool = path.join(parent, 'worktrees')
  try {
    await fs.mkdir(parent, { recursive: true })
    try {
      await fs.mkdir(pool)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    const info = await fs.lstat(pool)
    if (!info.isDirectory()) throw new Error(`${pool} 不是目录`)
    await fs.writeFile(path.join(pool, '.gitignore'), '*\n', { flag: 'wx' }).catch((error) => {
      if (error?.code !== 'EEXIST') throw error
    })
  } catch (error) {
    throw new DispatchError('dispatch/worktree-failed', `创建 worktree 目录失败：${error?.message ?? error}`)
  }
  return pool
}

async function branchExists(repoRoot, branch, exec) {
  const result = await exec(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot)
  return result.ok
}

/** The worktree path currently holding `branch`, or '' when none does. */
async function worktreeUsingBranch(repoRoot, branch, exec) {
  const listed = await exec(['worktree', 'list', '--porcelain'], repoRoot)
  if (!listed.ok) return ''
  let current = ''
  for (const line of listed.stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim()
    else if (line.trim() === `branch refs/heads/${branch}`) return current
  }
  return ''
}

/** Pick a base branch: origin/HEAD, then the current branch, then common names. */
export async function detectBaseBranch(repoRoot, exec = git) {
  const symbolic = await exec(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], repoRoot)
  if (symbolic.ok && symbolic.stdout) {
    const name = symbolic.stdout.replace(/^origin\//, '')
    return { startPoint: symbolic.stdout, label: name }
  }
  const current = await exec(['branch', '--show-current'], repoRoot)
  if (current.ok && current.stdout) {
    return { startPoint: current.stdout, label: current.stdout }
  }
  for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
    const remote = candidate.startsWith('origin/')
    const ref = remote ? `refs/remotes/${candidate}` : `refs/heads/${candidate}`
    const result = await exec(['show-ref', '--verify', '--quiet', ref], repoRoot)
    if (result.ok) return { startPoint: candidate, label: candidate.replace(/^origin\//, '') }
  }
  return null
}


/**
 * Resolve `{cwd, worktreePath, branch, baseBranch}` for the dispatch.
 * `resolvedBase.startPoint` is what git checks out from.
 */
export async function prepareCheckout(options, exec = git) {
  const repoPath = String(options.repoPath ?? '').trim()
  if (!repoPath) throw new DispatchError('dispatch/missing-repo', '没有可用的工作区目录')
  const branch = String(options.branchName ?? '').trim()
  if (!branch) {
    throw new DispatchError('dispatch/missing-branch', '请填写完整的分支名称')
  }
  if (!/^[A-Za-z0-9._\/-]+$/.test(branch) || branch.includes('..') || branch.includes('@{') || branch.includes('//') || branch.startsWith('/') || branch.endsWith('/') || branch.endsWith('.') || branch.endsWith('.lock')) {
    throw new DispatchError('dispatch/bad-branch', `分支名不合法：${branch}`)
  }

  const top = await exec(['rev-parse', '--show-toplevel'], repoPath)
  if (!top.ok || !top.stdout) {
    throw new DispatchError('dispatch/not-a-repo', `${repoPath} 不是 git 仓库`)
  }
  const repoRoot = top.stdout
  const refCheck = await exec(['check-ref-format', '--branch', branch], repoRoot)
  if (!refCheck.ok) {
    throw new DispatchError('dispatch/bad-branch', `git 不接受这个分支名：${branch}`)
  }

  const resolvedBase = options.baseBranch
    ? { startPoint: options.baseBranch, label: options.baseBranch }
    : await detectBaseBranch(repoRoot, exec)

  const exists = await branchExists(repoRoot, branch, exec)
  if (!exists && resolvedBase?.startPoint) {
    const base = await exec(['rev-parse', '--verify', '--end-of-options', `${resolvedBase.startPoint}^{commit}`], repoRoot)
    if (!base.ok) throw new DispatchError('dispatch/bad-base', `找不到基础分支或提交：${resolvedBase.label}`)
  }

  if (options.useWorktree) {
    // git refuses a second checkout of one branch, so reuse the existing one
    // (the user's own checkout or a legacy `.dsh-worktrees` checkout included).
    if (exists) {
      const inUse = await worktreeUsingBranch(repoRoot, branch, exec)
      if (inUse) {
        return {
          cwd: inUse,
          worktreePath: path.resolve(inUse) === path.resolve(repoRoot) ? '' : inUse,
          repoRoot,
          branch,
          baseBranch: resolvedBase?.label ?? '',
          snapshot: { switched: false, originalBranch: '', backupDir: '' },
        }
      }
    }

    const worktreePath = worktreePathFor(repoRoot, branch)
    const probe = await exec(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)
    if (probe.ok) {
      if (probe.stdout === branch) {
        return {
          cwd: worktreePath,
          worktreePath,
          repoRoot,
          branch,
          baseBranch: resolvedBase?.label ?? '',
          snapshot: { switched: false, originalBranch: '', backupDir: '' },
        }
      }
      throw new DispatchError(
        'dispatch/worktree-conflict',
        `目录 ${worktreePath} 已存在且停在分支 ${probe.stdout}，请先清理或换一个分支名。`,
      )
    }

    await ensureWorktreePool(repoRoot)
    await fs.mkdir(path.dirname(worktreePath), { recursive: true }).catch((error) => {
      throw new DispatchError('dispatch/worktree-failed', `创建 worktree 目录失败：${error?.message ?? error}`)
    })
    const args = ['worktree', 'add']
    if (!exists) args.push('-b', branch)
    args.push(worktreePath)
    args.push(exists ? branch : resolvedBase?.startPoint ?? 'HEAD')
    const added = await exec(args, repoRoot)
    if (!added.ok) {
      const detail = added.stderr.split('\n').find((line) => line.trim()) ?? added.stderr
      throw new DispatchError('dispatch/worktree-failed', `创建 worktree 失败：${detail}`)
    }
    return {
      cwd: worktreePath,
      worktreePath,
      repoRoot,
      branch,
      baseBranch: resolvedBase?.label ?? '',
      snapshot: { switched: false, originalBranch: '', backupDir: '' },
    }
  }

  // In-place dispatch: Smart Checkout keeps the user's local (including
  // untracked and ignored) files across the branch switch. The workspace never
  // changes directories here, which is what the worktree checkbox opts out of.
  // A branch can only be checked out once: report the other worktree instead of
  // failing halfway through the restore flow.
  if (exists) {
    const inUse = await worktreeUsingBranch(repoRoot, branch, exec)
    if (inUse && path.resolve(inUse) !== path.resolve(repoRoot)) {
      throw new DispatchError(
        'dispatch/branch-in-use',
        `分支 ${branch} 已在另一个 worktree 中检出：${inUse}。请勾选「使用独立 worktree」继续，或先删除那个 worktree。`,
        { branch, path: inUse },
      )
    }
  }
  const snapshot = await switchBranch({
    repoRoot,
    branch,
    create: !exists,
    startPoint: resolvedBase?.startPoint ?? '',
    exec,
    backupRoot: options.backupRoot,
    smart: options.smartCheckout !== false,
  })
  return {
    cwd: repoRoot,
    worktreePath: '',
    repoRoot,
    branch,
    baseBranch: resolvedBase?.label ?? '',
    snapshot,
  }
}

function repoPathFor(registry, options, settings) {
  if (options.workspacePath) return String(options.workspacePath)
  if (options.workspaceId) {
    const workspace = registry.get(options.workspaceId)
    if (!workspace) throw new DispatchError('dispatch/workspace-not-found', '目标工作区不存在')
    return workspaceDirectory(registry, workspace)
  }
  if (settings?.defaultWorkspacePath) return String(settings.defaultWorkspacePath)
  throw new DispatchError('dispatch/missing-repo', '还没有选择目标工作区')
}

/**
 * Pick the workspace the new session joins. A worktree checkout no longer gets
 * a workspace of its own: the session joins the workspace selected for this
 * dispatch (or the repository's own workspace), then its working directory is
 * moved into the checkout after creation.
 */
async function resolveSessionWorkspace(registry, options, settings, checkout) {
  if (options.workspaceId) {
    const selected = registry.get(options.workspaceId)
    if (!selected) throw new DispatchError('dispatch/workspace-not-found', '目标工作区不存在')
    return selected
  }
  const requested = String(options.workspacePath ?? settings?.defaultWorkspacePath ?? '').trim()
  if (requested) {
    const existing = await registry.resolveByPath(requested)
    if (existing) return existing
  }
  const repoWorkspace = await registry.resolveByPath(checkout.repoRoot)
  if (repoWorkspace) return repoWorkspace
  const seed = requested || checkout.repoRoot
  return registry.create(checkout.repoRoot, path.basename(seed) || path.basename(checkout.repoRoot) || 'workspace')
}

/**
 * Workspace a re-dispatched session belongs to. Legacy worktree records stored
 * the worktree checkout itself as their workspace; new sessions join the
 * repository's own workspace instead.
 */
async function parentWorkspaceForRecord(registry, record, repoRoot) {
  const registered = record.workspaceId ? registry.get(record.workspaceId) : null
  const registeredDirectory = registered ? workspaceDirectory(registry, registered) : ''
  const legacyWorktreeWorkspace = Boolean(
    registeredDirectory && record.worktreePath && path.resolve(registeredDirectory) === path.resolve(record.worktreePath),
  )
  if (registered && !legacyWorktreeWorkspace) return registered
  const existing = await registry.resolveByPath(repoRoot)
  if (existing) return existing
  return registry.create(repoRoot, path.basename(repoRoot) || 'workspace')
}

/** Find the existing branch without switching a user's current checkout. */
async function existingCheckout(registry, record, exec) {
  const { branch } = record
  const registered = record.workspaceId ? registry.get(record.workspaceId) : null
  const registeredDirectory = registered ? workspaceDirectory(registry, registered) : ''
  const recordedRepo = String(record.repoPath ?? '').trim()
  const legacyWorktreeWorkspace = Boolean(
    registeredDirectory && record.worktreePath && path.resolve(registeredDirectory) === path.resolve(record.worktreePath),
  )
  const repo = recordedRepo || (registered && !legacyWorktreeWorkspace ? registeredDirectory : '') ||
    record.worktreePath || registeredDirectory || ''
  if (!repo) {
    throw new DispatchError('dispatch/workspace-not-found', '找不到需求的原工作区。请恢复工作区后重试。')
  }
  const baseBranch = record.baseBranch ?? ''
  const top = await exec(['rev-parse', '--show-toplevel'], repo)
  if (!top.ok || !top.stdout) {
    throw new DispatchError('dispatch/checkout-unavailable', '原 Git 仓库不可用。请恢复仓库后重试。')
  }
  const repoRoot = top.stdout
  const workspace = await parentWorkspaceForRecord(registry, record, repoRoot)
  if (!await branchExists(repoRoot, branch, exec)) {
    throw new DispatchError('dispatch/branch-not-found', `找不到本地需求分支「${branch}」。请恢复该分支后重试。`)
  }
  let cwd = await worktreeUsingBranch(repoRoot, branch, exec)
  if (!cwd) {
    const target = worktreePathFor(repoRoot, branch)
    await ensureWorktreePool(repoRoot)
    await fs.mkdir(path.dirname(target), { recursive: true }).catch((error) => {
      throw new DispatchError('dispatch/worktree-failed', `创建 worktree 目录失败：${error?.message ?? error}`)
    })
    const added = await exec(['worktree', 'add', '--no-guess-remote', '--', target, branch], repoRoot)
    // Another request may have checked out this branch in the meantime.
    cwd = added.ok ? target : await worktreeUsingBranch(repoRoot, branch, exec)
    if (!cwd) {
      throw new DispatchError('dispatch/worktree-failed', `无法为「${branch}」准备独立工作区。`, {
        gitError: added.stderr,
      })
    }
  }
  const selected = await exec(['branch', '--show-current'], cwd)
  if (!selected.ok || selected.stdout !== branch) {
    throw new DispatchError('dispatch/checkout-unavailable', `需求分支「${branch}」的工作区不可用。请检查对应的 worktree。`)
  }
  return {
    workspace,
    cwd,
    repoRoot,
    worktreePath: path.resolve(cwd) === path.resolve(repoRoot) ? '' : cwd,
    branch,
    baseBranch,
  }
}

/** Move a freshly created session from its workspace directory into the checkout. */
async function moveSessionWorkingDirectory(services, registry, sessionId, workspace, cwd) {
  const agents = services?.agents
  const workingDirectory = services?.workingDirectory
  let failure = ''
  let agent
  if (!agents || !workingDirectory) {
    failure = '宿主缺少 agents 或 workingDirectory 服务，无法切换会话工作目录。'
  } else {
    try {
      agent = agents.get?.(sessionId)
    } catch (error) {
      failure = `读取会话 Agent 失败：${error?.message ?? error}`
    }
    if (!failure && !agent) failure = '找不到刚创建的会话 Agent，无法切换工作目录。'
    if (!failure) {
      try {
        await workingDirectory.set(agent, cwd, AbortSignal.timeout(30_000))
      } catch (error) {
        failure = `切换工作目录到 ${cwd} 失败：${error?.message ?? error}`
      }
    }
  }
  if (!failure) return
  // The session was just created for this dispatch and never received a
  // message; hide it so a failed relocation leaves no blank conversation.
  try {
    await registry.archiveSession?.(sessionId, { stopActivity: true })
  } catch {
    // Best-effort cleanup; the dispatch failure below carries the session id.
  }
  throw new DispatchError('dispatch/workdir-failed', `会话已创建，但${failure}`, {
    sessionId,
    workspaceId: workspace.id,
    cwd,
  })
}

async function attachSession(workspace, sessionId) {
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) return
  try {
    await workspace.attachSession(sessionId)
  } catch (error) {
    if (error?.code !== 'session/already-exists') throw error
  }
}

/**
 * Full dispatch. `services` is `{workspaceRegistry, sessionController}`; they
 * are read from the plugin context by the caller.
 */
function sanitizeAttachmentName(name) {
  const raw = String(name ?? '').trim() || 'attachment'
  return raw.replace(/[\\/]/g, '_').slice(0, 180)
}

function assertAttachmentBudget(files, label = '附件') {
  if (files.length > MAX_ATTACHMENT_COUNT) {
    throw new DispatchError(
      'dispatch/attachment-too-many',
      `需求有 ${files.length} 个${label}，超过单次派发上限 ${MAX_ATTACHMENT_COUNT} 个；请先精简。`,
      { files: files.map((file) => file.name) },
    )
  }
  let total = 0
  for (const file of files) {
    const bytes = file?.data?.byteLength ?? 0
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw new DispatchError(
        'dispatch/attachment-too-large',
        `${label}「${file.name}」超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB，无法随首条消息发送。`,
        { attachment: file.name, bytes },
      )
    }
    total += bytes
  }
  if (total > MAX_ATTACHMENT_TOTAL) {
    throw new DispatchError(
      'dispatch/attachment-too-large',
      `${label}合计 ${Math.round(total / 1024 / 1024)}MB，超过单次派发上限 ${Math.round(MAX_ATTACHMENT_TOTAL / 1024 / 1024)}MB。`,
      { total },
    )
  }
}

/**
 * Send requirement files/images into a session that already exists. This is
 * the backfill path: a task dispatched before the host carried assets would
 * otherwise stay text-only forever because re-dispatching returns the old
 * session. Returns the stored record fragments.
 */
export async function deliverAssets(input) {
  const { sessionId, files = [], images = [], text = '', services } = input ?? {}
  const sessions = services?.sessionController
  const uploads = services?.fileUploads
  if (!sessionId) throw new DispatchError('dispatch/missing-session', '缺少会话 ID')
  if (!sessions) throw new DispatchError('dispatch/missing-service', '宿主缺少 sessionController 服务')

  const pendingFiles = []
  for (const file of files) {
    if (!file?.data?.byteLength) continue
    pendingFiles.push({ name: sanitizeAttachmentName(file.name), data: file.data })
  }
  const pendingImages = []
  for (const image of images) {
    if (!image?.data?.byteLength || !image?.mediaType) continue
    pendingImages.push({
      name: sanitizeAttachmentName(image.name),
      mediaType: image.mediaType,
      data: image.data,
      bytes: image.data.byteLength,
    })
  }
  assertAttachmentBudget(pendingFiles)
  if (pendingFiles.length > 0 && !uploads?.uploadStream) {
    throw new DispatchError('dispatch/missing-service', '宿主缺少 fileUploads 服务，无法传递需求附件')
  }

  const receipts = []
  for (const file of pendingFiles) {
    try {
      const value = await uploads.uploadStream({
        sessionId,
        name: file.name,
        data: (async function* stream() {
          yield file.data
        })(),
      })
      if (!value?.receiptId) throw new Error('没有返回 receiptId')
      receipts.push({
        name: file.name,
        receiptId: value.receiptId,
        bytes: value.file?.bytes ?? file.data.byteLength,
      })
    } catch (error) {
      throw new DispatchError(
        'dispatch/attachment-failed',
        `附件「${file.name}」补充失败：${error?.message ?? error}`,
        { sessionId, attachment: file.name },
      )
    }
  }

  const content = [{ type: 'text', text: String(text ?? '').trim() || '补充需求附件，请结合它们继续。' }]
  for (const receipt of receipts) content.push({ type: 'file', receiptId: receipt.receiptId })
  for (const image of pendingImages) {
    content.push({
      type: 'image',
      mediaType: image.mediaType,
      name: image.name,
      data: Buffer.from(image.data).toString('base64'),
    })
  }
  try {
    await sessions.prompt(
      { requestId: randomUUID(), sessionId, mode: 'queue', content },
      AbortSignal.timeout(120_000),
    )
  } catch (error) {
    throw new DispatchError(
      'dispatch/prompt-failed',
      `附件已上传，但发送到会话失败：${error?.message ?? error}`,
      { sessionId },
    )
  }
  return {
    attachments: receipts.map((receipt) => ({ name: receipt.name, bytes: receipt.bytes })),
    images: pendingImages.map((image) => ({ name: image.name, bytes: image.bytes })),
  }
}

async function finishDraft(record, workspace, files, images, root) {
  try {
    await attachSession(workspace, record.sessionId)
    const assets = await saveDraftAssets({ sessionId: record.sessionId, files, images, root })
    return {
      ...record,
      draftPending: false,
      images: images.map((image) => ({ name: image.name, bytes: image.data.byteLength })),
      draft: {
        ...record.draft,
        assets,
        files: files.map((file) => file.name),
        images: images.map((image) => image.name),
      },
    }
  } catch (error) {
    throw new DispatchError(
      'dispatch/draft-incomplete',
      `会话已创建，但草稿未准备好：${error?.message ?? error}。请在禅道面板里重试草稿。`,
      { sessionId: record.sessionId },
    )
  }
}

/**
 * Full dispatch. `services` is `{workspaceRegistry, sessionController, fileUploads,
 * agents, workingDirectory}` and `input.loadAttachments` returns
 * `[{name, data: Uint8Array}]` fetched from ZenTao, so no attachment is
 * named-but-missing.
 */
export async function dispatchStory(input, exec = git) {
  const { story, settings, services, resumeDraft, reuseCheckout, saveDraftCheckpoint, options = {} } = input ?? {}
  if (!story?.id) throw new DispatchError('dispatch/missing-story', '缺少需求信息')
  const registry = services?.workspaceRegistry
  const sessions = services?.sessionController
  const uploads = services?.fileUploads
  if (!registry) throw new DispatchError('dispatch/missing-service', '宿主缺少 workspaceRegistry 服务')
  if (!sessions) throw new DispatchError('dispatch/missing-service', '宿主缺少 sessionController 服务')

  const branchName = String(options.branchName ?? '').trim()
  if (!branchName && !resumeDraft && !reuseCheckout) throw new DispatchError('dispatch/missing-branch', '请填写完整的分支名称')
  const useWorktree = options.useWorktree ?? settings?.useWorktree ?? true
  const repoPath = resumeDraft || reuseCheckout ? '' : repoPathFor(registry, options, settings)
  const deliver = options.deliver === 'draft' || resumeDraft ? 'draft' : 'send'

  // A worktree session is created in its workspace first and then moved into
  // the checkout, so both host services are required before touching git.
  if (!resumeDraft && (useWorktree || reuseCheckout) && (!services?.agents || !services?.workingDirectory)) {
    throw new DispatchError(
      'dispatch/missing-service',
      '宿主缺少 agents 或 workingDirectory 服务，无法把会话工作目录切到独立 worktree。',
    )
  }

  // Download the story's attachments before touching git or creating a
  // session: a broken attachment must fail loudly, not after a half dispatch.
  const pendingFiles = []
  const pendingImages = []
  let assetsNote = ''
  if (typeof input.loadAttachments === 'function') {
    const loaded = await input.loadAttachments()
    if (loaded && !Array.isArray(loaded) && loaded.unavailable) assetsNote = loaded.unavailable
    const files = Array.isArray(loaded) ? loaded : loaded?.files ?? []
    const images = Array.isArray(loaded) ? [] : loaded?.images ?? []
    for (const file of files) {
      if (!file?.data?.byteLength) continue
      pendingFiles.push({ name: sanitizeAttachmentName(file.name), data: file.data })
    }
    for (const image of images) {
      if (!image?.data?.byteLength || !image?.mediaType) continue
      pendingImages.push({
        name: sanitizeAttachmentName(image.name),
        mediaType: image.mediaType,
        data: image.data,
        bytes: image.data.byteLength,
      })
    }
    assertAttachmentBudget([...pendingFiles, ...pendingImages], '附件与图片')
    if (deliver === 'send' && pendingFiles.length > 0 && !uploads?.uploadStream) {
      throw new DispatchError('dispatch/missing-service', '宿主缺少 fileUploads 服务，无法传递需求附件')
    }
  }

  if (resumeDraft) {
    const workspace = registry.get(resumeDraft.workspaceId)
    if (!workspace) throw new DispatchError('dispatch/workspace-not-found', '原会话的工作区不存在')
    const text = refreshTaskPrompt(resumeDraft.draft.text, story, { attachments: pendingFiles, images: pendingImages })
    return finishDraft({ ...resumeDraft, draft: { ...resumeDraft.draft, text } }, workspace, pendingFiles, pendingImages, options.draftRoot)
  }

  // Never switch a branch out from under an agent that is still running in
  // this workspace; the worktree path is isolated and skips this guard.
  if (!reuseCheckout && !useWorktree && typeof input.assertIdle === 'function') {
    await input.assertIdle(repoPath)
  }

  // The full branch name is typed by the user; nothing is derived from the
  // requirement number. A child story can still share its parent's branch
  // because the name is explicit.
  const displayId = String(story.shortId || story.id)
  const checkout = reuseCheckout
    ? await existingCheckout(registry, reuseCheckout, exec)
    : await prepareCheckout(
        {
          repoPath,
          branchName,
          baseBranch: options.baseBranch ?? settings?.baseBranch ?? '',
          useWorktree,
          backupRoot: options.backupRoot,
          smartCheckout: options.smartCheckout,
        },
        exec,
      )

  // A worktree can be shared by a parent and a child story on one branch; two
  // agents in one directory would edit the same files, so check it there too.
  if (!reuseCheckout && useWorktree && typeof input.assertIdle === 'function') {
    await input.assertIdle(checkout.cwd)
  }

  const workspace = checkout.workspace ?? await resolveSessionWorkspace(registry, options, settings, checkout)
  let created
  try {
    created = await sessions.create({
      workspaceId: workspace.id,
      agentPreset: settings?.agentPreset || undefined,
    })
  } catch (error) {
    const rollback = checkout.snapshot?.switched
      ? await rollbackBranch({ repoRoot: checkout.repoRoot, snapshot: checkout.snapshot, exec })
      : { ok: true, error: '' }
    throw new DispatchError('dispatch/no-session', `会话创建失败：${error?.message ?? error}`, {
      rollback,
      backupDir: checkout.snapshot?.backupDir ?? '',
    })
  }
  const sessionId = created?.sessionId
  if (!sessionId) {
    const rollback = checkout.snapshot?.switched
      ? await rollbackBranch({ repoRoot: checkout.repoRoot, snapshot: checkout.snapshot, exec })
      : { ok: true, error: '' }
    throw new DispatchError('dispatch/no-session', '会话创建失败', { rollback })
  }
  if (path.resolve(checkout.cwd) !== path.resolve(workspaceDirectory(registry, workspace))) {
    try {
      await moveSessionWorkingDirectory(services, registry, sessionId, workspace, checkout.cwd)
    } catch (error) {
      const rollback = checkout.snapshot?.switched
        ? await rollbackBranch({ repoRoot: checkout.repoRoot, snapshot: checkout.snapshot, exec })
        : { ok: true, error: '' }
      if (error instanceof DispatchError) {
        error.details = { ...(error.details ?? {}), rollback, backupDir: checkout.snapshot?.backupDir ?? '' }
      }
      throw error
    }
  }
  const record = {
    storyId: String(story.id),
    shortId: displayId,
    projectId: String(story.projectId ?? ''),
    sessionId,
    workspaceId: workspace.id,
    branch: checkout.branch,
    baseBranch: checkout.baseBranch,
    worktreePath: checkout.worktreePath,
    repoPath: checkout.repoRoot,
    originalBranch: checkout.snapshot?.originalBranch ?? '',
    backupDir: checkout.snapshot?.backupDir ?? '',
    attachments: [],
    images: [],
    createdAt: new Date().toISOString(),
    status: deliver === 'draft' ? 'draft' : 'dispatching',
  }
  const promptText = (attachments) => {
    const brief = buildTaskPrompt(story, { ...checkout, attachments, images: pendingImages, note: assetsNote })
    const extra = String(options.extraInstructions ?? '').trim()
    return String(options.prompt ?? '').trim() || (extra ? `${brief}\n\n## 补充要求\n\n${extra}` : brief)
  }
  const renameSession = async () => {
    try {
      await sessions.rename({ sessionId, title: sessionTitleFor(story, { branch: checkout.branch }) })
    } catch {
      // A title is cosmetic.
    }
  }

  if (deliver === 'draft') {
    const pending = { ...record, draftPending: true, draft: { text: promptText(pendingFiles) } }
    if (saveDraftCheckpoint) await saveDraftCheckpoint(pending)
    const finished = await finishDraft(pending, workspace, pendingFiles, pendingImages, options.draftRoot)
    await renameSession()
    return finished
  }

  // Persist the session before anything can fail: a retry without a record
  // would create a second session for the same task.
  if (saveDraftCheckpoint) await saveDraftCheckpoint({ ...record, status: 'dispatching' })
  try {
    await attachSession(workspace, sessionId)
    const receipts = []
    for (const file of pendingFiles) {
      try {
        const value = await uploads.uploadStream({
          sessionId,
          name: file.name,
          data: (async function* stream() {
            yield file.data
          })(),
        })
        if (!value?.receiptId) throw new Error('没有返回 receiptId')
        receipts.push({ name: file.name, receiptId: value.receiptId, bytes: value.file?.bytes ?? file.data.byteLength })
      } catch (error) {
        throw new DispatchError(
          'dispatch/attachment-failed',
          `会话已创建，但附件「${file.name}」传递失败：${error?.message ?? error}。` +
            '可以打开该会话手动补发附件，或稍后重试派发。',
          { sessionId, attachment: file.name },
        )
      }
    }
    const content = [{ type: 'text', text: promptText(receipts) }]
    for (const receipt of receipts) content.push({ type: 'file', receiptId: receipt.receiptId })
    // Inline screenshots from the description are sent as real image parts, the
    // same shape the composer uploads, so the agent can see them.
    for (const image of pendingImages) {
      content.push({
        type: 'image',
        mediaType: image.mediaType,
        name: image.name,
        data: Buffer.from(image.data).toString('base64'),
      })
    }
    const prompt = {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content,
    }
    try {
      await sessions.prompt(prompt, AbortSignal.timeout(120_000))
    } catch (error) {
      throw new DispatchError(
        'dispatch/prompt-failed',
        `会话已创建，但发送任务描述失败：${error?.message ?? error}`,
        {
          sessionId,
          attachments: receipts.map((receipt) => receipt.name),
          images: pendingImages.map((image) => image.name),
        },
      )
    }

    await renameSession()
    return {
      ...record,
      attachments: receipts.map((receipt) => ({ name: receipt.name, bytes: receipt.bytes })),
      images: pendingImages.map((image) => ({ name: image.name, bytes: image.bytes })),
    }
  } catch (error) {
    if (saveDraftCheckpoint) {
      await saveDraftCheckpoint({
        ...record,
        status: 'failed',
        error: String(error?.message ?? error),
        draft: { text: promptText(pendingFiles) },
      }).catch(() => {})
    }
    throw error
  }
}
