/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/* Cursor IDE agent transcript parser
 *
 * Data layout:
 *   ~/.cursor/projects/<project-id>/agent-transcripts/<session-uuid>/<session-uuid>.jsonl
 *
 * Each line: { role: 'user'|'assistant', message: { content: [{ type, text?, name?, input? }] } }
 * Subagent transcripts under subagents/ are skipped (parent session is authoritative).
 */

import * as fs from 'fs';
import * as path from 'path';
import { Session, SessionRequest } from './types';
import { assertTrustedPath, readFileSafe, createRequest, createSession } from './parser-shared';

const CURSOR_HARNESS = 'Cursor';

const TIMESTAMP_RE = /<timestamp>([^<]*)<\/timestamp>/i;
const USER_QUERY_RE = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/i;

const CURSOR_WRITE_TOOLS = new Set([
  'write', 'edit', 'applypatch', 'strreplace', 'delete', 'search_replace',
]);
const CURSOR_READ_TOOLS = new Set([
  'read', 'grep', 'glob', 'semanticsearch', 'list_dir', 'list_mcp_resources',
]);

interface CursorContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface CursorLine {
  role?: string;
  type?: string;
  message?: { content?: CursorContentBlock[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseLine(raw: string): CursorLine | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (parsed.type === 'error') return null;
    const message = isRecord(parsed.message) ? parsed.message : undefined;
    const content = message && Array.isArray(message.content)
      ? message.content.filter((b): b is CursorContentBlock => isRecord(b) && typeof b.type === 'string')
      : undefined;
    return {
      role: typeof parsed.role === 'string' ? parsed.role : undefined,
      type: typeof parsed.type === 'string' ? parsed.type : undefined,
      message: content ? { content } : undefined,
    };
  } catch {
    return null;
  }
}

function parseTimestampFromText(text: string): number | null {
  const m = TIMESTAMP_RE.exec(text);
  if (!m) return null;
  const ts = Date.parse(m[1].trim());
  return Number.isFinite(ts) ? ts : null;
}

function extractUserMessage(text: string): string {
  const q = USER_QUERY_RE.exec(text);
  if (q) return q[1].trim();
  return text
    .replace(TIMESTAMP_RE, '')
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, '')
    .replace(/<git_status>[\s\S]*?<\/git_status>/gi, '')
    .replace(/<agent_transcripts>[\s\S]*?<\/agent_transcripts>/gi, '')
    .replace(/<agent_skills>[\s\S]*?<\/agent_skills>/gi, '')
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .trim();
}

function stringFromInput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function fileFromToolInput(tool: string, input: Record<string, unknown>): string | null {
  const keys = tool.toLowerCase() === 'applypatch'
    ? ['path']
    : ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename'];
  for (const key of keys) {
    const v = stringFromInput(input[key]);
    if (v) return v;
  }
  if (tool.toLowerCase() === 'applypatch') {
    const target = stringFromInput(input.target);
    const m = /\*\*\* (?:Update|Add) File: (.+)/m.exec(target);
    if (m) return m[1].trim();
  }
  return null;
}

function decodeCursorProjectId(projectId: string): string {
  if (/^\d+$/.test(projectId) || projectId.startsWith('tmp-') || projectId === 'empty-window') {
    return projectId;
  }
  if (projectId.includes('\\') || projectId.includes(':')) {
    return projectId;
  }
  const trimmed = projectId.startsWith('-') ? projectId.slice(1) : projectId;
  const parts = trimmed.split('-').filter(Boolean);
  if (parts[0] === 'home' && parts.length >= 2) {
    return '/' + parts.join('/');
  }
  return projectId;
}

function workspaceLabel(projectId: string, decodedPath: string): string {
  if (decodedPath.startsWith('/')) {
    return path.basename(decodedPath) || decodedPath;
  }
  return projectId;
}

function accumulateAssistant(
  blocks: CursorContentBlock[],
  state: {
    texts: string[];
    toolsUsed: string[];
    editedFiles: string[];
    referencedFiles: string[];
  },
): void {
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      state.texts.push(block.text);
      continue;
    }
    if (block.type !== 'tool_use' || !block.name) continue;
    const tool = block.name;
    state.toolsUsed.push(tool);
    const input = block.input ?? {};
    const file = fileFromToolInput(tool, input);
    if (!file) continue;
    const norm = tool.toLowerCase();
    if (CURSOR_WRITE_TOOLS.has(norm)) state.editedFiles.push(file);
    else if (CURSOR_READ_TOOLS.has(norm)) state.referencedFiles.push(file);
    else state.referencedFiles.push(file);
  }
}

function flushTurn(
  pendingUser: { text: string; timestamp: number | null } | null,
  assistant: {
    texts: string[];
    toolsUsed: string[];
    editedFiles: string[];
    referencedFiles: string[];
  },
  requests: SessionRequest[],
  requestIndex: number,
): number {
  if (!pendingUser) return requestIndex;
  const responseText = assistant.texts.join('\n\n').trim();
  if (!pendingUser.text.trim() && !responseText) return requestIndex;

  requests.push(createRequest({
    requestId: `cursor-${requestIndex}`,
    timestamp: pendingUser.timestamp,
    messageText: pendingUser.text,
    responseText,
    toolsUsed: [...new Set(assistant.toolsUsed)],
    editedFiles: [...new Set(assistant.editedFiles)],
    referencedFiles: [...new Set(assistant.referencedFiles)],
    agentName: 'Cursor Agent',
    agentMode: 'agent',
  }));
  return requestIndex + 1;
}

export function findCursorDirs(): string[] {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return [];
  const projectsDir = path.join(home, '.cursor', 'projects');
  return fs.existsSync(projectsDir) ? [projectsDir] : [];
}

function listMainTranscriptFiles(transcriptsDir: string): string[] {
  const files: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(transcriptsDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'subagents') continue;
    const sessionFile = path.join(transcriptsDir, entry.name, `${entry.name}.jsonl`);
    if (fs.existsSync(sessionFile)) files.push(sessionFile);
  }
  return files;
}

export function parseCursorSessionFile(
  sessionFile: string,
  workspaceId: string,
  workspaceName: string,
  rootPath: string,
): Session | null {
  assertTrustedPath(sessionFile);
  const raw = readFileSafe(sessionFile);
  if (!raw) return null;

  const sessionId = path.basename(path.dirname(sessionFile));
  const requests: SessionRequest[] = [];
  let requestIndex = 0;

  let pendingUser: { text: string; timestamp: number | null } | null = null;
  const assistant = {
    texts: [] as string[],
    toolsUsed: [] as string[],
    editedFiles: [] as string[],
    referencedFiles: [] as string[],
  };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parsed = parseLine(line);
    if (!parsed?.role || !parsed.message?.content) continue;

    if (parsed.role === 'user') {
      requestIndex = flushTurn(pendingUser, assistant, requests, requestIndex);
      assistant.texts = [];
      assistant.toolsUsed = [];
      assistant.editedFiles = [];
      assistant.referencedFiles = [];

      const chunks = parsed.message.content
        .filter(b => b.type === 'text' && b.text)
        .map(b => b.text!);
      const rawText = chunks.join('\n');
      pendingUser = {
        text: extractUserMessage(rawText),
        timestamp: parseTimestampFromText(rawText),
      };
      continue;
    }

    if (parsed.role === 'assistant') {
      accumulateAssistant(parsed.message.content, assistant);
    }
  }

  flushTurn(pendingUser, assistant, requests, requestIndex);

  if (requests.length === 0) return null;

  return createSession({
    sessionId,
    workspaceId,
    workspaceName,
    harness: CURSOR_HARNESS,
    location: 'panel',
    requests,
    rootPath,
  });
}

export function parseCursorSessions(projectsDir: string): Session[] {
  const sessions: Session[] = [];
  let projectEntries: fs.Dirent[];
  try {
    projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return sessions;
  }

  for (const projectEntry of projectEntries) {
    if (!projectEntry.isDirectory()) continue;
    const projectId = projectEntry.name;
    const transcriptsDir = path.join(projectsDir, projectId, 'agent-transcripts');
    if (!fs.existsSync(transcriptsDir)) continue;

    const decodedPath = decodeCursorProjectId(projectId);
    const workspaceId = `cursor-${projectId}`;
    const workspaceName = workspaceLabel(projectId, decodedPath);

    for (const sessionFile of listMainTranscriptFiles(transcriptsDir)) {
      const session = parseCursorSessionFile(
        sessionFile,
        workspaceId,
        workspaceName,
        decodedPath.startsWith('/') ? decodedPath : projectsDir,
      );
      if (session) sessions.push(session);
    }
  }

  return sessions;
}
