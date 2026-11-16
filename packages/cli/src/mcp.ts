/**
 * MCP server (stdio) so AI assistants and coding agents can read results and, if allowed,
 * act. Run: `switchman mcp` (read-only) or `switchman mcp --allow-act`.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Config } from '@switchman/core';
import { client, type Client } from './client.ts';
import { brief } from './brief.ts';
import type { VariantContent } from './content.ts';

const text = (x: unknown) => ({ content: [{ type: 'text' as const, text: typeof x === 'string' ? x : JSON.stringify(x, null, 2) }] });

export function createMcpServer(o: { api: Client; config: () => Config; content: () => VariantContent[]; allowAct: boolean }) {
  const server = new McpServer({ name: 'switchman', version: '0.2.0' });
  const ro = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('switchman_status', {
    title: 'Status', annotations: ro,
    description: 'Compact status: measured gain vs control per page, each slot\'s variants with label/share/P(best)/signal, drift, tracking gaps, and the next recommended steps. Start here.',
  }, async () => text(await o.api.show()));

  server.registerTool('switchman_results', {
    title: 'Full results', annotations: ro,
    description: 'Full report: per-variant rates with 95% ranges, measured comparisons on randomised traffic, secondary outcomes, guardrails, segment allocations, daily gain series, scorecards.',
  }, async () => text(await o.api.report()));

  server.registerTool('switchman_doctor', {
    title: 'Health check', annotations: ro,
    description: 'Is everything installed and recording? Checks traffic, slots, objective events, tracking gaps, sample-ratio mismatch, training freshness. Each finding has a fix.',
  }, async () => text(await o.api.doctor()));

  server.registerTool('switchman_plan', {
    title: 'Autopilot plan', annotations: ro,
    description: 'Concrete next steps with evidence: promote / retire / write challengers / personalise / codify drift / fix tracking.',
  }, async () => text(await o.api.plan()));

  server.registerTool('switchman_learnings', {
    title: 'Learnings', annotations: ro,
    description: 'What earlier rounds taught: variants that won or lost, with hypotheses, tags and evidence. Read before proposing new variants.',
  }, async () => text(await o.api.learnings()));

  server.registerTool('switchman_brief', {
    title: 'Variant brief', annotations: ro,
    description: 'A context pack for writing new variants for one slot: current copy, performance, learnings, rules.',
    inputSchema: { page: z.string(), slot: z.string() },
  }, async ({ page, slot }) => {
    const [report, learnings, p] = await Promise.all([o.api.report(), o.api.learnings(), o.api.plan()]);
    return text(brief({ config: o.config(), page, slot, report, learnings, content: o.content(), recommendations: p.recommendations }));
  });

  server.registerTool('switchman_history', {
    title: 'History', annotations: ro,
    description: 'Published changes (config pushes, live acts, autopilot), newest first, with versions usable for revert.',
  }, async () => text(await o.api.history()));

  if (o.allowAct) {
    server.registerTool('switchman_act', {
      title: 'Change live routing', annotations: { destructiveHint: true, openWorldHint: false },
      description: 'Change what is live without a deploy (takes ~1-2 min): pause/resume a variant, promote a variant to default, retire a loser, reset a slot to code, or revert to an earlier version.',
      inputSchema: {
        action: z.enum(['pause', 'resume', 'promote', 'retire', 'reset', 'revert']),
        page: z.string().optional(), slot: z.string().optional(), variant: z.string().optional(),
        version: z.number().int().optional(), note: z.string().optional(),
      },
    }, async (a) => text(await o.api.act(a)));
  }
  return server;
}

export async function runMcp(o: { collector: string; adminKey: string; site: string; config: () => Config; content: () => VariantContent[]; allowAct: boolean }) {
  const api = client({ collector: o.collector, adminKey: o.adminKey, site: o.site, actor: 'mcp' });
  const server = createMcpServer({ api, config: o.config, content: o.content, allowAct: o.allowAct });
  await server.connect(new StdioServerTransport());
}
