import { mkdir, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, resolve, sep } from 'node:path'

const JOB_URL = 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs'
const TOKEN_REF = 'PADDLEOCR_AISTUDIO_ACCESS_TOKEN'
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

function formatResult(value) {
  const images = value.imageUrls.length
  const saved = value.savedPaths.length
  const truncated = value.truncated ? '\n[markdown truncated]' : ''
  return [
    `PaddleOCR job ${value.jobId}: ${value.state}`,
    `Pages: ${value.pageCount}; images: ${images}${saved ? `; saved files: ${saved}` : ''}`,
    '',
    value.markdown + truncated,
  ].join('\n')
}

export function apply(ctx, config) {
  const maxWaitMs = positiveInteger('maxWaitMs', config.maxWaitMs, 600000)
  const maxMarkdownChars = positiveInteger('maxMarkdownChars', config.maxMarkdownChars, 100000)
  const maxImages = positiveInteger('maxImages', config.maxImages, 50)
  const workspaceFiles = ctx.get('workspaceFiles')

  return ctx.tools.register({
    name: 'paddleocr_parse',
    description: 'Parse a PDF or image into Markdown with PaddleOCR-VL through the official AIStudio API. Pass exactly one of file_url or file_path.',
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
        save_dir: {
          type: 'string',
          description: 'Optional workspace-relative directory where Markdown and images are saved.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          jobId: { type: 'string' },
          state: { type: 'string' },
          pageCount: { type: 'integer' },
          markdown: { type: 'string' },
          imageUrls: { type: 'array', items: { type: 'string' } },
          savedPaths: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
        },
        required: ['jobId', 'state', 'pageCount', 'markdown', 'imageUrls', 'savedPaths', 'truncated'],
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

      const credential = await ctx.credentials.resolve(TOKEN_REF)
      if (credential === undefined) {
        throw new Error(`paddleocr_parse needs the ${TOKEN_REF} credential`)
      }
      const token = credential.value
      const headers = { Authorization: `bearer ${token}` }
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
        throw new Error(`PaddleOCR job submission failed: HTTP ${submitted.status} ${body.slice(0, 500)}`)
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
          throw new Error(`PaddleOCR job ${jobId} failed: ${data.errorMsg ?? 'unknown error'}`)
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
      if (args.save_dir !== undefined) {
        const directory = isAbsolute(args.save_dir)
          ? resolve(args.save_dir)
          : resolve(scope.workspaceRoot, args.save_dir)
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
        pageCount: markdownParts.length,
        markdown,
        imageUrls,
        savedPaths,
        truncated,
      }
    },
  })
}
