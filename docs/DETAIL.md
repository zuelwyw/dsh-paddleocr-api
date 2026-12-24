# PaddleOCR API

Registers the `paddleocr_parse` tool. It submits a file URL or a workspace file to the PaddleOCR AIStudio job API, polls until the job finishes, and returns the parsed Markdown plus result image URLs.

The API token is read from the DSH credential `PADDLEOCR_AISTUDIO_ACCESS_TOKEN` at each call. It is never written into the plugin configuration or the conversation.

No local OCR runtime, Python package, or MCP server is used: the tool makes HTTPS requests with the Host runtime and saves optional results through the session workspace.

Pass exactly one of `file_url` (HTTP(S) URL) or `file_path` (path in the session workspace). `save_dir`, when given, writes `doc_0.md` and downloaded images under that directory in the workspace.
