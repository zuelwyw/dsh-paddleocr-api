import { mkdir, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, resolve, sep } from 'node:path'

const JOB_URL = 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs'
const BASE_TOKEN_REF = 'PADDLEOCR_AISTUDIO_ACCESS_TOKEN'
const MAX_DISCOVERED_ACCOUNTS = 32
const DEFAULT_MODEL = 'PaddleOCR-VL-1.8'
const OPTIONAL_PAYLOAD = {
  useDocOrientationClassify: false,
  useDocUnwarping: false,
  useChartRecognition: false,
}
const POLL_INTERVAL_MS = 5000

export const inject = ['tools', 'credentials']

function wait(ms, signal) {
  return new Promise((resolveWait, rejectWait) => {
    if (signal.aborted) {
      rejectWait(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      rejectWait(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveWait()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function positiveInteger(name, value, fallback) {
  const number = value ?? fallback
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`paddleocr-api: ${name} must be a positive integer`)
  }
  return number
}

function isQuotaFailure(status, body) {
  return status === 429 || status === 403 || /quota|limit|balance|insufficient|配额|余额|次数/i.test(body)
}

function formatAccountResult(result) {
  if (result.error) {
    return `Account: ${result.account}: FAILED — ${result.error}`
  }
  const images = result.imageUrls.length
  const saved = result.savedPaths.length
  const truncated = result.truncated ? '\n[markdown truncated]' : ''
  return [
    `Account: ${result.account}; job ${result.jobId}: ${result.state}`,
    `Pages: ${result.pageCount}; images: ${images}${saved ? `; saved files: ${saved}` : ''}`,
    '',
    result.markdown + truncated,
  ].join('\n')
}

function formatResult(value) {
  const jobs = value.jobs?.length ? value.jobs : [value]
  return jobs.map(formatAccountResult).join('\n\n---\n\n')
}

/**
 * Discover open-ended accounts from two sources:
 * 1. config.accounts: { [accountId]: credentialRef } for arbitrary custom names;
 * 2. numbered credential convention PADDLEOCR_AISTUDIO_ACCESS_TOKEN[_2.._N].
 * Only accounts whose credential is configured are returned.
 */
async function discoverAccounts(config, credentials) {
  const refs = new Map()
  for (let index = 1; index <= MAX_DISCOVERED_ACCOUNTS; index += 1) {
    const id = `account${index}`
    refs.set(id, index === 1 ? BASE_TOKEN_REF : `${BASE_TOKEN_REF}_${index}`)
  }
  const custom = config.accounts
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    for (const [id, ref] of Object.entries(custom)) {
      if (typeof id === 'string' && id.trim() && typeof ref === 'string' && ref.trim()) {
        refs.set(id.trim(), ref.trim())
      }
    }
  }

  const accounts = []
  for (const [id, ref] of refs) {
    const info = await credentials.describe(ref)
    if (info?.configured) accounts.push({ id, ref })
  }
  return accounts
}

export function apply(ctx, config) {
  const maxWaitMs = positiveInteger('maxWaitMs', config.maxWaitMs, 600000)
  const maxMarkdownChars = positiveInteger('maxMarkdownChars', config.maxMarkdownChars, 100000)
  const maxImages = positiveInteger('maxImages', config.maxImages, 50)
  const workspaceFiles = ctx.get('workspaceFiles')

  return ctx.tools.register({
    name: 'paddleocr_parse',
    description: 'Parse a PDF or image into Markdown with PaddleOCR-VL through the official AIStudio API. Pass exactly one of file_url or file_path. Each call parses ONE document (default account="auto" tries accounts in order, switching only on quota/rate-limit failures). account="all" or accounts=[...] submits the SAME document to several accounts in parallel: it costs N× quota and returns N separate results without merging or speeding up that document — do NOT use it to accelerate a single file. To speed up many files, run separate calls on DIFFERENT files concurrently, each with its own save_dir.',
    host: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_url: {
          type: 'string',
          description: 'HTTP(S) URL of the document to parse. Mutually exclusive with file_path.',
        },
        file_path: {
          type: 'string',
          description: 'Path to a file in the session workspace. Mutually exclusive with file_url.',
        },
        model: {
          type: 'string',
          description: `PaddleOCR model name. Defaults to ${DEFAULT_MODEL}.`,
        },
        account: {
          type: 'string',
          description: '"auto" (default): try configured accounts in order, switching to the next ONLY on quota/rate-limit failure (HTTP 429/403 or quota/limit/balance keywords); timeouts, HTTP 500 and 413 do NOT switch. A specific account id (e.g. "account1"): use ONLY that account, NO failover on error. "all": submit the SAME file to every account in parallel (N× quota, duplicate results, no speedup). Mutually exclusive with accounts.',
        },
        accounts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Submit the SAME document simultaneously to each listed account id. Repeats the work N times and costs N× quota; per-account failures are reported in jobs[].error instead of throwing if at least one account succeeds. Do NOT use for batch throughput or as a 429 retry. Mutually exclusive with account.',
        },
        save_dir: {
          type: 'string',
          description: 'Optional workspace-relative directory for doc_*.md and images (file_path only). Concurrent calls on different files MUST each use a distinct save_dir to avoid overwriting doc_*.md. With account="all"/accounts, each account writes into <save_dir>/<account>/.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          jobs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                account: { type: 'string' },
                jobId: { type: 'string' },
                state: { type: 'string' },
                pageCount: { type: 'integer' },
                markdown: { type: 'string' },
                imageUrls: { type: 'array', items: { type: 'string' } },
                savedPaths: { type: 'array', items: { type: 'string' } },
                truncated: { type: 'boolean' },
                error: { type: 'string' },
              },
              required: ['account'],
              additionalProperties: false,
            },
          },
          accounts: { type: 'array', items: { type: 'string' } },
          jobId: { type: 'string' },
          state: { type: 'string' },
          account: { type: 'string' },
          pageCount: { type: 'integer' },
          markdown: { type: 'string' },
          imageUrls: { type: 'array', items: { type: 'string' } },
          savedPaths: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
        },
        required: ['jobs', 'accounts'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: formatResult(value) }],
    },
    timeoutMs: maxWaitMs + 30000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const hasUrl = typeof args.file_url === 'string' && args.file_url.length > 0
      const hasPath = typeof args.file_path === 'string' && args.file_path.length > 0
      if (hasUrl === hasPath) {
        throw new Error('paddleocr_parse requires exactly one of file_url or file_path')
      }
      if (args.save_dir !== undefined && (typeof args.save_dir !== 'string' || args.save_dir.length === 0)) {
        throw new Error('paddleocr_parse save_dir must be a non-empty string')
      }
      if (args.account !== undefined && args.accounts !== undefined) {
        throw new Error('paddleocr_parse: account and accounts are mutually exclusive')
      }
      if (args.accounts !== undefined && (!Array.isArray(args.accounts) || args.accounts.length === 0
          || args.accounts.some(id => typeof id !== 'string' || id.length === 0))) {
        throw new Error('paddleocr_parse accounts must be a non-empty array of account ids')
      }

      const discovered = await discoverAccounts(config, ctx.credentials)
      const byId = new Map(discovered.map(item => [item.id, item]))
      if (discovered.length === 0) {
        throw new Error(`paddleocr_parse needs at least one configured credential: ${BASE_TOKEN_REF}[_N]`)
      }

      const requestedAccount = args.account ?? 'auto'
      let mode
      let targets
      if (args.accounts !== undefined) {
        mode = 'parallel'
        targets = [...new Set(args.accounts)]
        const unknown = targets.filter(id => !byId.has(id))
        if (unknown.length > 0) {
          throw new Error(`paddleocr_parse unknown account(s): ${unknown.join(', ')}; available: ${discovered.map(item => item.id).join(', ')}`)
        }
      } else if (requestedAccount === 'all') {
        mode = 'parallel'
        targets = discovered.map(item => item.id)
      } else if (requestedAccount === 'auto') {
        mode = 'failover'
        targets = discovered.map(item => item.id)
      } else if (byId.has(requestedAccount)) {
        mode = 'single'
        targets = [requestedAccount]
      } else {
        throw new Error(`paddleocr_parse unknown account "${requestedAccount}"; available: ${discovered.map(item => item.id).join(', ')}`)
      }

      const tokens = {}
      for (const id of targets) {
        const credential = await ctx.credentials.resolve(byId.get(id).ref)
        if (credential?.value) tokens[id] = credential.value
      }
      const usable = targets.filter(id => tokens[id])
      if (usable.length === 0) {
        throw new Error(`paddleocr_parse could not resolve token(s) for ${targets.join(', ')}`)
      }

      const model = typeof args.model === 'string' && args.model.length > 0 ? args.model : DEFAULT_MODEL
      let scope
      if (hasPath) {
        if (workspaceFiles === undefined) {
          throw new Error('paddleocr_parse needs the workspaceFiles service for file_path')
        }
        if (exec.agent === undefined) {
          throw new Error('paddleocr_parse file_path requires a calling agent')
        }
        scope = await workspaceFiles.scopeOf(exec.agent.id, exec.signal)
        if (scope === undefined) {
          throw new Error('paddleocr_parse could not resolve the session workspace')
        }
      }

      async function runAccount(account, saveDir) {
        const headers = { Authorization: `bearer ${tokens[account]}` }
        let submitOptions
        if (hasUrl) {
          submitOptions = {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileUrl: args.file_url, model, optionalPayload: OPTIONAL_PAYLOAD }),
            signal: exec.signal,
          }
        } else {
          const file = await workspaceFiles.readBytes(scope, args.file_path, {}, exec.signal)
          const form = new FormData()
          form.set('model', model)
          form.set('optionalPayload', JSON.stringify(OPTIONAL_PAYLOAD))
          form.set('file', new Blob([file.data]), basename(args.file_path))
          submitOptions = { method: 'POST', headers, body: form, signal: exec.signal }
        }

        const submitted = await fetch(JOB_URL, submitOptions)
        if (!submitted.ok) {
          const body = await submitted.text()
          const error = new Error(`PaddleOCR job submission failed: HTTP ${submitted.status} ${body.slice(0, 500)}`)
          error.quota = isQuotaFailure(submitted.status, body)
          throw error
        }
        const jobId = (await submitted.json()).data.jobId

        const deadline = Date.now() + maxWaitMs
        let state = 'pending'
        let resultUrl
        while (state === 'pending' || state === 'running') {
          if (Date.now() >= deadline) {
            throw new Error(`PaddleOCR job ${jobId} timed out after ${maxWaitMs} ms`)
          }
          await wait(POLL_INTERVAL_MS, exec.signal)
          const polled = await fetch(`${JOB_URL}/${jobId}`, { headers, signal: exec.signal })
          if (!polled.ok) {
            throw new Error(`PaddleOCR job poll failed: HTTP ${polled.status}`)
          }
          const data = (await polled.json()).data
          state = data.state
          if (state === 'done') {
            resultUrl = data.resultUrl?.jsonUrl
          } else if (state === 'failed') {
            const errorMsg = data.errorMsg ?? 'unknown error'
            const error = new Error(`PaddleOCR job ${jobId} failed: ${errorMsg}`)
            error.quota = isQuotaFailure(0, errorMsg)
            throw error
          }
        }
        if (typeof resultUrl !== 'string' || resultUrl.length === 0) {
          throw new Error(`PaddleOCR job ${jobId} returned no result URL`)
        }

        const resultResponse = await fetch(resultUrl, { signal: exec.signal })
        if (!resultResponse.ok) {
          throw new Error(`PaddleOCR result fetch failed: HTTP ${resultResponse.status}`)
        }
        const markdownParts = []
        const imageUrls = []
        for (const line of (await resultResponse.text()).split(/\r?\n/)) {
          if (line.trim().length === 0) continue
          const results = JSON.parse(line).result?.layoutParsingResults ?? []
          for (const item of results) {
            markdownParts.push(item.markdown?.text ?? '')
            for (const url of Object.values(item.markdown?.images ?? {})) {
              if (imageUrls.length < maxImages && !imageUrls.includes(url)) imageUrls.push(url)
            }
            for (const url of Object.values(item.outputImages ?? {})) {
              if (imageUrls.length < maxImages && !imageUrls.includes(url)) imageUrls.push(url)
            }
          }
        }

        let markdown = markdownParts.join('\n\n')
        const truncated = markdown.length > maxMarkdownChars
        if (truncated) markdown = markdown.slice(0, maxMarkdownChars)

        const savedPaths = []
        if (saveDir !== undefined) {
          const directory = isAbsolute(saveDir) ? resolve(saveDir) : resolve(scope.workspaceRoot, saveDir)
          if (directory !== scope.workspaceRoot && !directory.startsWith(scope.workspaceRoot + sep)) {
            throw new Error('paddleocr_parse save_dir must stay inside the session workspace')
          }
          await mkdir(directory, { recursive: true })
          for (let index = 0; index < markdownParts.length; index += 1) {
            const path = resolve(directory, `doc_${index}.md`)
            await writeFile(path, markdownParts[index], 'utf8')
            savedPaths.push(path)
          }
          for (let index = 0; index < imageUrls.length; index += 1) {
            const response = await fetch(imageUrls[index], { signal: exec.signal })
            if (!response.ok) continue
            const path = resolve(directory, `image_${index}.jpg`)
            await writeFile(path, Buffer.from(await response.arrayBuffer()))
            savedPaths.push(path)
          }
        }

        return {
          jobId,
          state,
          account,
          pageCount: markdownParts.length,
          markdown,
          imageUrls,
          savedPaths,
          truncated,
        }
      }

      const multiAccount = mode === 'parallel' && usable.length > 1
      const saveDirFor = account => args.save_dir === undefined
        ? undefined
        : (multiAccount ? resolve(args.save_dir, account) : args.save_dir)

      let jobs
      if (mode === 'parallel') {
        const settled = await Promise.all(usable.map(async account => {
          try {
            return await runAccount(account, saveDirFor(account))
          } catch (error) {
            return { account, error: String(error?.message ?? error) }
          }
        }))
        jobs = settled
      } else {
        let lastError
        for (let index = 0; index < usable.length; index += 1) {
          const account = usable[index]
          try {
            jobs = [await runAccount(account, saveDirFor(account))]
            break
          } catch (error) {
            if (mode === 'failover' && error.quota && index + 1 < usable.length) {
              lastError = `${account}: ${error.message}`
              continue
            }
            throw error
          }
        }
        if (!jobs) {
          throw new Error(`paddleocr_parse: all configured accounts failed${lastError ? ` (${lastError})` : ''}`)
        }
      }

      const primary = jobs.find(item => item.error === undefined)
      if (primary === undefined) {
        throw new Error(`paddleocr_parse: all requested accounts failed (${jobs.map(item => `${item.account}: ${item.error}`).join('; ')})`)
      }
      return {
        jobs,
        accounts: jobs.map(item => item.account),
        ...primary,
      }
    },
  })
}
