// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Wayward as an MCP server (PLAN §4): gives Minnow, Claude Code and other MCP
 * clients desktop control. External callers go through the same classifier
 * and floor as voice tasks. Confirmations use MCP elicitation when the client
 * supports it; otherwise anything that needs confirmation is declined.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { ConfirmRequest, CoreEvent, StepReport } from '@wayward/protocol';
import { compactObservation } from './observe/observe.ts';
import { Wayward } from './wayward.ts';

export async function runMcpServer(opts: { dataDir: string; bridgePath: string | null; resourcesDir: string | null }): Promise<void> {
  let steps: StepReport[] = [];
  let server!: McpServer;
  const wayward = new Wayward({
    dataDir: opts.dataDir,
    resourcesDir: opts.resourcesDir,
    bridgePath: opts.bridgePath,
    appVersion: 'mcp',
    voice: false,
    hotkeys: false,
    emit: (event: CoreEvent) => {
      if (event.type === 'task.step') steps.push(event.step);
      if (event.type === 'confirm.request') void confirmViaElicitation(event.confirm);
    },
  });

  async function confirmViaElicitation(req: ConfirmRequest): Promise<void> {
    const lines = [req.title, ...req.facts.map((f) => `${f.label}: ${f.value}`)].join('\n');
    try {
      const result = await server.server.elicitInput({
        message: `Wayward wants to: ${lines}\n\nApprove?`,
        requestedSchema: { type: 'object', properties: { approve: { type: 'boolean', title: `Approve "${req.verb}"` } }, required: ['approve'] },
      });
      wayward.replyConfirm(req.confirmId, result.action === 'accept' && result.content?.approve === true);
    } catch {
      wayward.replyConfirm(req.confirmId, false);
    }
  }

  await wayward.init();
  server = new McpServer({ name: 'wayward', version: '0.1.0' });

  server.registerTool(
    'wayward_do',
    {
      title: 'Do a task on this Mac',
      description: 'Ask Wayward to carry out a task on the computer (open apps, fill forms, click, type, move between apps). Sends, deletes and purchases need the user\'s approval. Returns a summary and the actions taken.',
      inputSchema: { task: z.string().min(2).describe('The task in plain words, as the user would say it') },
    },
    async ({ task }) => {
      steps = [];
      try {
        const outcome = await wayward.runTask(task, 'mcp');
        const log = steps.map((s) => `${s.outcome === 'ok' ? '✓' : '✕'} ${s.action}${s.detail ? ` (${s.detail.split('\n')[0]})` : ''}`).join('\n');
        return { content: [{ type: 'text', text: `${outcome.ok ? 'Done' : 'Not done'}: ${outcome.summary}\n\n${log}` }], isError: !outcome.ok };
      } catch (error) {
        return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
      }
    },
  );

  server.registerTool(
    'wayward_observe',
    {
      title: 'Describe the front window',
      description: "Return the front window's accessibility tree as Wayward's compact text observation.",
      inputSchema: {},
    },
    async () => {
      if (!wayward.driver) return { content: [{ type: 'text', text: 'WaywardDriver is not connected' }], isError: true };
      const snap = await wayward.driver.call('ax.snapshot', { scope: 'window', maxNodes: 500 });
      return { content: [{ type: 'text', text: compactObservation(snap, { maxTokens: 3000 }).text }] };
    },
  );

  server.registerTool(
    'wayward_stop',
    { title: 'Stop the current task', description: 'Stop whatever Wayward is doing.', inputSchema: {} },
    async () => {
      wayward.stopTask();
      return { content: [{ type: 'text', text: 'Stopped.' }] };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  const close = async () => {
    await wayward.shutdown();
    process.exit(0);
  };
  process.stdin.on('end', close);
  process.on('SIGTERM', close);
}
