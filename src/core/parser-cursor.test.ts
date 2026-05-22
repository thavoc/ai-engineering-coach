/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect } from 'vitest';
import { parseCursorSessionFile, parseCursorSessions } from './parser-cursor';

function decodeCursorProjectId(projectId: string): string {
  if (/^\d+$/.test(projectId) || projectId.startsWith('tmp-') || projectId === 'empty-window') {
    return projectId;
  }
  if (projectId.includes('\\') || projectId.includes(':')) return projectId;
  const trimmed = projectId.startsWith('-') ? projectId.slice(1) : projectId;
  const parts = trimmed.split('-').filter(Boolean);
  if (parts[0] === 'home' && parts.length >= 2) return '/' + parts.join('/');
  return projectId;
}

function withTranscript(
  projectId: string,
  sessionId: string,
  lines: string[],
  run: (projectsDir: string) => void,
): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-parser-test-'));
  const sessionDir = path.join(root, projectId, 'agent-transcripts', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, `${sessionId}.jsonl`), lines.join('\n'), 'utf-8');
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('parseCursorSessionFile', () => {
  it('parses user/assistant turns with tool_use and timestamps', () => {
    withTranscript('home-user-demo', 'sess-1', [
      JSON.stringify({
        role: 'user',
        message: {
          content: [{
            type: 'text',
            text: '<timestamp>Sunday, May 3, 2026, 7:35 PM (UTC+2)</timestamp>\n<user_query>\nFix the bug\n</user_query>',
          }],
        },
      }),
      JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Reading the file.' },
            { type: 'tool_use', name: 'Read', input: { path: '/home/user/demo/app.ts' } },
          ],
        },
      }),
      JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Applied the fix.' },
            { type: 'tool_use', name: 'ApplyPatch', input: { path: '/home/user/demo/app.ts' } },
          ],
        },
      }),
    ], (projectsDir) => {
      const file = path.join(projectsDir, 'home-user-demo', 'agent-transcripts', 'sess-1', 'sess-1.jsonl');
      const session = parseCursorSessionFile(file, 'cursor-home-user-demo', 'demo', '/home/user/demo');
      expect(session).not.toBeNull();
      expect(session!.harness).toBe('Cursor');
      expect(session!.requests).toHaveLength(1);
      expect(session!.requests[0].messageText).toBe('Fix the bug');
      expect(session!.requests[0].timestamp).not.toBeNull();
      expect(session!.requests[0].toolsUsed).toEqual(expect.arrayContaining(['Read', 'ApplyPatch']));
      expect(session!.requests[0].referencedFiles).toContain('/home/user/demo/app.ts');
      expect(session!.requests[0].editedFiles).toContain('/home/user/demo/app.ts');
      expect(session!.requests[0].responseText).toContain('Applied the fix');
    });
  });

  it('skips subagent transcript directories in project scan', () => {
    withTranscript('home-user-demo', 'parent-1', [
      JSON.stringify({
        role: 'user',
        message: { content: [{ type: 'text', text: '<user_query>\nhi\n</user_query>' }] },
      }),
      JSON.stringify({
        role: 'assistant',
        message: { content: [{ type: 'text', text: 'hello' }] },
      }),
    ], (projectsDir) => {
      const subDir = path.join(projectsDir, 'home-user-demo', 'agent-transcripts', 'parent-1', 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(
        path.join(subDir, 'sub-1.jsonl'),
        JSON.stringify({
          role: 'user',
          message: { content: [{ type: 'text', text: '<user_query>\nignore me\n</user_query>' }] },
        }),
        'utf-8',
      );

      const sessions = parseCursorSessions(projectsDir);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe('parent-1');
      expect(sessions[0].requests[0].messageText).toBe('hi');
    });
  });
});

describe('decodeCursorProjectId', () => {
  it('maps home-tom-projects-rocenter to filesystem path', () => {
    expect(decodeCursorProjectId('home-tom-projects-rocenter')).toBe('/home/tom/projects/rocenter');
  });

  it('leaves tmp workspace ids unchanged', () => {
    expect(decodeCursorProjectId('tmp-abc123')).toBe('tmp-abc123');
  });
});
