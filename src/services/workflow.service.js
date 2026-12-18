import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSessionsRoot, sanitizeTenantId, ValidationError } from './whatsapp.helpers.js';

const MAX_NODES_PER_WORKFLOW = 40;
const MAX_EXECUTION_STEPS = 25;

export const WORKFLOW_NODE_CATALOG = Object.freeze([
  {
    type: 'trigger_message',
    category: 'trigger',
    label: 'WhatsApp Message',
    description: 'Triggers on incoming 1-on-1 WhatsApp messages.',
    outputs: ['out'],
    defaultConfig: { matchType: 'any', keyword: '' },
  },
  {
    type: 'trigger_new_lead',
    category: 'trigger',
    label: 'New Lead',
    description: 'Triggers when a contact messages for the first time.',
    outputs: ['out'],
    defaultConfig: {},
  },
  {
    type: 'trigger_manual',
    category: 'trigger',
    label: 'Manual / Test',
    description: 'Run manually from the Flow Builder.',
    outputs: ['out'],
    defaultConfig: {},
  },
  {
    type: 'condition_if',
    category: 'logic',
    label: 'IF Condition',
    description: 'Branch flow based on message text.',
    outputs: ['true', 'false'],
    defaultConfig: { operator: 'contains', value: 'price' },
  },
  {
    type: 'condition_hours',
    category: 'logic',
    label: 'Business Hours',
    description: 'Branch based on open vs closed hours.',
    outputs: ['open', 'closed'],
    defaultConfig: { startHour: 9, endHour: 19 },
  },
  {
    type: 'condition_menu',
    category: 'logic',
    label: 'Menu / Poll Router',
    description: 'Route 1/2/3 or option replies to branches.',
    outputs: ['opt1', 'opt2', 'opt3', 'other'],
    defaultConfig: { opt1: 'Pricing', opt2: 'Book Demo', opt3: 'Support' },
  },
  {
    type: 'action_delay',
    category: 'logic',
    label: 'Wait / Delay',
    description: 'Pause execution for N seconds (max 30s).',
    outputs: ['out'],
    defaultConfig: { seconds: 2 },
  },
  {
    type: 'ai_reply',
    category: 'ai',
    label: 'Nemotron AI Reply',
    description: 'Generate an AI response and save to {{aiReply}}.',
    outputs: ['out'],
    defaultConfig: {
      systemPrompt: 'You are a helpful WhatsApp sales & support assistant. Reply concisely.',
    },
  },
  {
    type: 'ai_image',
    category: 'ai',
    label: 'AI Image Gen',
    description: 'Generate & send an AI image from prompt.',
    outputs: ['out'],
    defaultConfig: { prompt: '{{message}}' },
  },
  {
    type: 'action_send_message',
    category: 'action',
    label: 'Send WhatsApp',
    description: 'Send a WhatsApp text message to the contact.',
    outputs: ['out'],
    defaultConfig: { text: '{{aiReply}}' },
  },
  {
    type: 'action_poll',
    category: 'action',
    label: 'Send Poll / Menu',
    description: 'Send a WhatsApp Poll or numbered quick-reply menu.',
    outputs: ['out'],
    defaultConfig: {
      mode: 'poll',
      question: 'How can we help you today?',
      options: 'Pricing, Book Demo, Support',
      selectableCount: 1,
    },
  },
  {
    type: 'action_tts',
    category: 'action',
    label: 'Send Voice Note',
    description: 'Convert text / {{aiReply}} to a voice note.',
    outputs: ['out'],
    defaultConfig: { text: '{{aiReply}}' },
  },
  {
    type: 'action_send_media',
    category: 'action',
    label: 'Send Vault Media',
    description: 'Send a PDF brochure, price list, or image from Media Vault.',
    outputs: ['out'],
    defaultConfig: { mediaId: '', caption: '' },
  },
  {
    type: 'action_payment_link',
    category: 'action',
    label: 'Send UPI Payment',
    description: 'Generate and send a UPI payment link & amount.',
    outputs: ['out'],
    defaultConfig: { amount: '499', note: 'Order Payment', upiId: '', merchantName: '' },
  },
  {
    type: 'action_tag_lead',
    category: 'action',
    label: 'Tag CRM Lead',
    description: 'Update the contact lead stage in CRM.',
    outputs: ['out'],
    defaultConfig: { stage: 'qualified' },
  },
  {
    type: 'action_http',
    category: 'action',
    label: 'HTTP Request',
    description: 'Call an external webhook/API (saves {{httpResponse}}).',
    outputs: ['out'],
    defaultConfig: { method: 'POST', url: '', body: '{"sender":"{{sender}}","message":"{{message}}"}' },
  },
  {
    type: 'action_sheets',
    category: 'action',
    label: 'Google Sheets Sync',
    description: 'Append lead/message row to Google Sheets.',
    outputs: ['out'],
    defaultConfig: { url: '', sheetTag: 'whatsapp_flow' },
  },
  {
    type: 'action_order_lookup',
    category: 'action',
    label: 'Order Lookup',
    description: 'Fetch Shopify/Store order status ({{orderStatus}}).',
    outputs: ['found', 'not_found'],
    defaultConfig: { url: '', orderId: '{{message}}' },
  },
  {
    type: 'action_alert',
    category: 'action',
    label: 'Admin Alert',
    description: 'Create an urgent alert in the Admin Console.',
    outputs: ['out'],
    defaultConfig: { message: 'Lead alert from {{sender}}: {{message}}' },
  },
]);

const NODE_TYPE_SET = new Set(WORKFLOW_NODE_CATALOG.map((n) => n.type));

function interpolateTemplate(template, ctx) {
  return String(template ?? '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
    const val = ctx[key];
    return val === undefined || val === null ? '' : String(val);
  });
}

export const WORKFLOW_PRESETS = Object.freeze([
  {
    id: 'preset_ecommerce',
    name: 'E-Commerce Order & Payment Bot',
    description: 'Greets shoppers, looks up live orders from Google Sheets, and sends a UPI payment link.',
    nodes: [
      { id: 't1', type: 'trigger_message', position: { x: 40, y: 120 }, config: { matchType: 'any', keyword: '' } },
      { id: 'c1', type: 'condition_if', position: { x: 280, y: 120 }, config: { operator: 'contains', value: 'order' } },
      { id: 'o1', type: 'action_order_lookup', position: { x: 540, y: 40 }, config: { orderId: '{{message}}', url: '' } },
      { id: 'm1', type: 'action_send_message', position: { x: 800, y: 40 }, config: { text: '📦 {{orderSummary}}' } },
      { id: 'a1', type: 'ai_reply', position: { x: 540, y: 210 }, config: { systemPrompt: 'Help the shopper pick a product and offer payment.' } },
      { id: 'm2', type: 'action_send_message', position: { x: 800, y: 210 }, config: { text: '{{aiReply}}' } },
    ],
    edges: [
      { id: 'e1', source: 't1', sourceHandle: 'out', target: 'c1' },
      { id: 'e2', source: 'c1', sourceHandle: 'true', target: 'o1' },
      { id: 'e3', source: 'o1', sourceHandle: 'found', target: 'm1' },
      { id: 'e4', source: 'c1', sourceHandle: 'false', target: 'a1' },
      { id: 'e5', source: 'a1', sourceHandle: 'out', target: 'm2' },
    ],
  },
  {
    id: 'preset_clinic',
    name: 'Clinic & Salon Booking Bot',
    description: 'Sends a Quick Menu for appointments, pricing, or support and tags qualified leads.',
    nodes: [
      { id: 't1', type: 'trigger_new_lead', position: { x: 40, y: 120 }, config: {} },
      { id: 'p1', type: 'action_poll', position: { x: 300, y: 120 }, config: { mode: 'menu', question: 'Welcome! How can we help?', options: 'Book Appointment, View Prices, Talk to Staff', selectableCount: 1 } },
      { id: 'tag1', type: 'action_tag_lead', position: { x: 560, y: 120 }, config: { stage: 'interested' } },
    ],
    edges: [
      { id: 'e1', source: 't1', sourceHandle: 'out', target: 'p1' },
      { id: 'e2', source: 'p1', sourceHandle: 'out', target: 'tag1' },
    ],
  },
  {
    id: 'preset_realestate',
    name: 'Real Estate Lead Qualifier',
    description: 'Qualifies buyer budget & location via AI, tags hot leads, and syncs to Google Sheets.',
    nodes: [
      { id: 't1', type: 'trigger_message', position: { x: 40, y: 120 }, config: { matchType: 'any', keyword: '' } },
      { id: 'a1', type: 'ai_reply', position: { x: 290, y: 120 }, config: { systemPrompt: 'Qualify buyer budget, preferred locality, and timeline concisely.' } },
      { id: 'm1', type: 'action_send_message', position: { x: 540, y: 120 }, config: { text: '{{aiReply}}' } },
      { id: 's1', type: 'action_sheets', position: { x: 790, y: 120 }, config: { url: '', sheetTag: 'real_estate_lead' } },
    ],
    edges: [
      { id: 'e1', source: 't1', sourceHandle: 'out', target: 'a1' },
      { id: 'e2', source: 'a1', sourceHandle: 'out', target: 'm1' },
      { id: 'e3', source: 'm1', sourceHandle: 'out', target: 's1' },
    ],
  },
  {
    id: 'preset_coaching',
    name: 'Coaching / Course Inquiry Bot',
    description: 'Answers course questions, sends a brochure from Media Vault, and collects UPI fees.',
    nodes: [
      { id: 't1', type: 'trigger_message', position: { x: 40, y: 120 }, config: { matchType: 'contains', keyword: 'course' } },
      { id: 'a1', type: 'ai_reply', position: { x: 290, y: 120 }, config: { systemPrompt: 'Explain our course curriculum and batch timings warmly.' } },
      { id: 'm1', type: 'action_send_message', position: { x: 540, y: 120 }, config: { text: '{{aiReply}}' } },
      { id: 'pay1', type: 'action_payment_link', position: { x: 790, y: 120 }, config: { amount: '999', note: 'Course Seat Booking', upiId: '', merchantName: '' } },
    ],
    edges: [
      { id: 'e1', source: 't1', sourceHandle: 'out', target: 'a1' },
      { id: 'e2', source: 'a1', sourceHandle: 'out', target: 'm1' },
      { id: 'e3', source: 'm1', sourceHandle: 'out', target: 'pay1' },
    ],
  },
]);

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function matchCondition(text, operator, value) {
  const hay = String(text ?? '');
  const needle = String(value ?? '');
  const hayLower = hay.toLowerCase();
  const needleLower = needle.toLowerCase();
  switch (operator) {
    case 'equals':
      return hayLower.trim() === needleLower.trim();
    case 'startsWith':
      return hayLower.trim().startsWith(needleLower.trim());
    case 'notContains':
      return !hayLower.includes(needleLower);
    case 'regex':
      try {
        return new RegExp(needle, 'i').test(hay);
      } catch {
        return false;
      }
    case 'contains':
    default:
      return needleLower ? hayLower.includes(needleLower) : true;
  }
}

export class WorkflowService {
  constructor(options = {}) {
    this.sessionsBaseDir = options.sessionsBaseDir ? path.resolve(options.sessionsBaseDir) : null;
    this.onStateMutated = options.onStateMutated ?? null;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  getFilePath(tenantId) {
    const clean = sanitizeTenantId(tenantId);
    const root = this.sessionsBaseDir || getSessionsRoot();
    fs.mkdirSync(root, { recursive: true });
    return path.join(root, `workflows_${clean}.json`);
  }

  readAll(tenantId) {
    const filePath = this.getFilePath(tenantId);
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  writeAll(tenantId, workflows) {
    const filePath = this.getFilePath(tenantId);
    fs.writeFileSync(filePath, JSON.stringify(workflows, null, 2), 'utf8');
    this.onStateMutated?.();
  }

  listPresets() {
    return WORKFLOW_PRESETS;
  }

  listWorkflows(tenantId) {
    return this.readAll(tenantId);
  }

  getWorkflow(tenantId, workflowId) {
    const list = this.readAll(tenantId);
    return list.find((w) => w.id === workflowId) || null;
  }

  normalizeGraph(payload = {}) {
    const rawNodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    if (rawNodes.length > MAX_NODES_PER_WORKFLOW) {
      throw new ValidationError(`Workflow cannot exceed ${MAX_NODES_PER_WORKFLOW} nodes.`);
    }

    const nodeIds = new Set();
    const nodes = rawNodes.map((n, idx) => {
      const id = String(n?.id || `node_${idx + 1}`).trim();
      const type = String(n?.type || '').trim();
      if (!NODE_TYPE_SET.has(type)) {
        throw new ValidationError(`Unsupported workflow node type: ${type || 'empty'}`);
      }
      if (nodeIds.has(id)) {
        throw new ValidationError(`Duplicate node id: ${id}`);
      }
      nodeIds.add(id);
      const spec = WORKFLOW_NODE_CATALOG.find((c) => c.type === type);
      return {
        id,
        type,
        label: String(n?.label || spec?.label || type).trim().slice(0, 60),
        x: Number.isFinite(Number(n?.x)) ? Math.round(Number(n.x)) : 80 + idx * 240,
        y: Number.isFinite(Number(n?.y)) ? Math.round(Number(n.y)) : 120,
        config: n?.config && typeof n.config === 'object' ? { ...(spec?.defaultConfig || {}), ...n.config } : { ...(spec?.defaultConfig || {}) },
      };
    });

    const rawEdges = Array.isArray(payload.edges) ? payload.edges : [];
    const edges = rawEdges
      .filter((e) => e && nodeIds.has(String(e.source)) && nodeIds.has(String(e.target)) && e.source !== e.target)
      .map((e, idx) => ({
        id: String(e.id || `edge_${idx + 1}`),
        source: String(e.source),
        sourcePort: String(e.sourcePort || 'out'),
        target: String(e.target),
      }));

    return { nodes, edges };
  }

  saveWorkflow(tenantId, payload = {}) {
    const list = this.readAll(tenantId);
    const now = new Date().toISOString();
    const id = payload.id ? String(payload.id).trim() : `wf_${crypto.randomBytes(5).toString('hex')}`;
    const name = String(payload.name || 'Untitled Flow').trim().slice(0, 80) || 'Untitled Flow';
    const enabled = Boolean(payload.enabled);
    const { nodes, edges } = this.normalizeGraph(payload);

    const existingIdx = list.findIndex((w) => w.id === id);
    const record = {
      id,
      name,
      enabled,
      nodes,
      edges,
      createdAt: existingIdx >= 0 ? list[existingIdx].createdAt : now,
      updatedAt: now,
      lastRunAt: existingIdx >= 0 ? list[existingIdx].lastRunAt || null : null,
      runCount: existingIdx >= 0 ? list[existingIdx].runCount || 0 : 0,
    };

    if (existingIdx >= 0) {
      list[existingIdx] = record;
    } else {
      list.unshift(record);
    }
    this.writeAll(tenantId, list);
    return record;
  }

  deleteWorkflow(tenantId, workflowId) {
    const list = this.readAll(tenantId);
    const next = list.filter((w) => w.id !== workflowId);
    this.writeAll(tenantId, next);
    return { deleted: next.length !== list.length, id: workflowId };
  }

  matchesTrigger(triggerNode, event = {}) {
    if (!triggerNode) return false;
    if (triggerNode.type === 'trigger_manual') {
      return Boolean(event.manual);
    }
    if (triggerNode.type === 'trigger_new_lead') {
      return Boolean(event.isNewLead);
    }
    if (triggerNode.type === 'trigger_message') {
      if (event.manual) return true;
      const matchType = triggerNode.config?.matchType || 'any';
      const keyword = triggerNode.config?.keyword || '';
      if (matchType === 'any') return true;
      return matchCondition(event.message || '', matchType, keyword);
    }
    return false;
  }

  async executeWorkflow(tenantId, workflow, event = {}, handlers = {}) {
    const nodeMap = new Map((workflow.nodes || []).map((n) => [n.id, n]));
    const triggerNodes = (workflow.nodes || []).filter(
      (n) => n.type.startsWith('trigger_') && this.matchesTrigger(n, event)
    );
    if (triggerNodes.length === 0) {
      return { executed: false, reason: 'No matching trigger', trace: [] };
    }

    const ctx = {
      tenantId,
      sender: event.sender || event.phone || '0000000000',
      name: event.name || 'Customer',
      message: event.message || '',
      aiReply: '',
      httpResponse: '',
      httpStatus: '',
      orderStatus: '',
      orderTracking: '',
      orderSummary: '',
      isNewLead: Boolean(event.isNewLead),
      dryRun: Boolean(event.dryRun),
    };

    const queue = [triggerNodes[0].id];
    const visitedCount = new Map();
    const trace = [];
    let handledReply = false;

    while (queue.length > 0 && trace.length < MAX_EXECUTION_STEPS) {
      const nodeId = queue.shift();
      const seen = (visitedCount.get(nodeId) || 0) + 1;
      if (seen > 3) continue; // Loop guard
      visitedCount.set(nodeId, seen);

      const node = nodeMap.get(nodeId);
      if (!node) continue;

      const t0 = Date.now();
      let outputPort = 'out';
      let status = 'ok';
      let outputSummary = '';

      try {
        switch (node.type) {
          case 'trigger_message':
          case 'trigger_new_lead':
          case 'trigger_manual': {
            outputSummary = `Triggered (${ctx.message ? ctx.message.slice(0, 60) : 'manual'})`;
            break;
          }
          case 'condition_if': {
            const passed = matchCondition(ctx.message, node.config?.operator, node.config?.value);
            outputPort = passed ? 'true' : 'false';
            outputSummary = `Branch -> ${outputPort}`;
            break;
          }
          case 'condition_hours': {
            const hour = Number.isFinite(Number(event.hour)) ? Number(event.hour) : new Date().getHours();
            const start = Number(node.config?.startHour ?? 9);
            const end = Number(node.config?.endHour ?? 19);
            const open = start <= end ? hour >= start && hour < end : hour >= start || hour < end;
            outputPort = open ? 'open' : 'closed';
            outputSummary = `Hour ${hour}:00 -> ${outputPort}`;
            break;
          }
          case 'condition_menu': {
            const msgRaw = String(ctx.message || '').trim().toLowerCase();
            const o1 = String(node.config?.opt1 || '').trim().toLowerCase();
            const o2 = String(node.config?.opt2 || '').trim().toLowerCase();
            const o3 = String(node.config?.opt3 || '').trim().toLowerCase();
            if (msgRaw === '1' || (o1 && msgRaw.includes(o1))) {
              outputPort = 'opt1';
            } else if (msgRaw === '2' || (o2 && msgRaw.includes(o2))) {
              outputPort = 'opt2';
            } else if (msgRaw === '3' || (o3 && msgRaw.includes(o3))) {
              outputPort = 'opt3';
            } else {
              outputPort = 'other';
            }
            outputSummary = `Menu match -> ${outputPort}`;
            break;
          }
          case 'action_delay': {
            const sec = Math.max(0, Math.min(30, Number(node.config?.seconds ?? 1)));
            if (!ctx.dryRun && sec > 0) {
              await new Promise((r) => setTimeout(r, sec * 1000));
            }
            outputSummary = ctx.dryRun ? `Simulated ${sec}s delay` : `Waited ${sec}s`;
            break;
          }
          case 'ai_reply': {
            const prompt = interpolateTemplate(node.config?.systemPrompt || '', ctx);
            if (typeof handlers.generateAiReply === 'function') {
              ctx.aiReply = await handlers.generateAiReply(ctx, { ...node.config, systemPrompt: prompt });
            } else {
              ctx.aiReply = `[AI Reply] Received: "${ctx.message}"`;
            }
            outputSummary = ctx.aiReply.slice(0, 120);
            break;
          }
          case 'ai_image': {
            const prompt = interpolateTemplate(node.config?.prompt || '{{message}}', ctx);
            if (!ctx.dryRun && typeof handlers.generateAiImage === 'function') {
              await handlers.generateAiImage(ctx, prompt);
            }
            handledReply = true;
            outputSummary = `${ctx.dryRun ? '[Dry Run] ' : ''}Image prompt: ${prompt.slice(0, 80)}`;
            break;
          }
          case 'action_send_message': {
            const text = interpolateTemplate(node.config?.text || '{{aiReply}}', ctx).trim();
            if (text && !ctx.dryRun && typeof handlers.sendMessage === 'function') {
              await handlers.sendMessage(ctx, text);
            }
            if (text) handledReply = true;
            outputSummary = text ? `${ctx.dryRun ? '[Dry Run] ' : ''}Sent: ${text.slice(0, 100)}` : 'Skipped empty text';
            break;
          }
          case 'action_poll': {
            const question = interpolateTemplate(node.config?.question || 'Choose an option:', ctx).trim();
            const rawOpts = interpolateTemplate(node.config?.options || '', ctx);
            const options = rawOpts
              .split(/[\n,]+/)
              .map((s) => s.trim())
              .filter(Boolean)
              .slice(0, 12);
            const mode = ['menu', 'buttons', 'list', 'poll'].includes(node.config?.mode)
              ? node.config.mode
              : 'poll';
            const selectableCount = Math.max(1, Number(node.config?.selectableCount || 1));
            if (question && options.length >= 2 && !ctx.dryRun && typeof handlers.sendPoll === 'function') {
              await handlers.sendPoll(ctx, { question, options, mode, selectableCount });
            }
            if (question && options.length >= 2) handledReply = true;
            outputSummary =
              question && options.length >= 2
                ? `${ctx.dryRun ? '[Dry Run] ' : ''}${mode === 'menu' ? 'Menu' : 'Poll'}: ${question.slice(0, 50)} (${options.length} opts)`
                : 'Skipped invalid poll';
            break;
          }
          case 'action_tts': {
            const text = interpolateTemplate(node.config?.text || '{{aiReply}}', ctx).trim();
            if (text && !ctx.dryRun && typeof handlers.sendVoiceNote === 'function') {
              await handlers.sendVoiceNote(ctx, text);
            }
            if (text) handledReply = true;
            outputSummary = text ? `${ctx.dryRun ? '[Dry Run] ' : ''}Voice: ${text.slice(0, 90)}` : 'Skipped empty text';
            break;
          }
          case 'action_send_media': {
            const mediaId = interpolateTemplate(node.config?.mediaId || '', ctx).trim();
            const caption = interpolateTemplate(node.config?.caption || '', ctx).trim();
            if (mediaId && !ctx.dryRun && typeof handlers.sendMedia === 'function') {
              await handlers.sendMedia(ctx, { mediaId, caption });
            }
            if (mediaId) handledReply = true;
            outputSummary = mediaId
              ? `${ctx.dryRun ? '[Dry Run] ' : ''}Vault Media: ${mediaId}`
              : 'Skipped empty mediaId';
            break;
          }
          case 'action_payment_link': {
            const amount = interpolateTemplate(node.config?.amount || '499', ctx).trim();
            const note = interpolateTemplate(node.config?.note || 'Payment', ctx).trim();
            const upiId = interpolateTemplate(node.config?.upiId || '', ctx).trim();
            const merchantName = interpolateTemplate(node.config?.merchantName || '', ctx).trim();
            if (!ctx.dryRun && typeof handlers.sendPaymentLink === 'function') {
              await handlers.sendPaymentLink(ctx, { amount, note, upiId, merchantName });
            }
            handledReply = true;
            outputSummary = `${ctx.dryRun ? '[Dry Run] ' : ''}UPI ₹${amount} (${note})`;
            break;
          }
          case 'action_tag_lead': {
            const stage = String(node.config?.stage || 'qualified').trim();
            if (!ctx.dryRun && typeof handlers.tagLead === 'function') {
              await handlers.tagLead(ctx, stage);
            }
            outputSummary = `${ctx.dryRun ? '[Dry Run] ' : ''}Stage -> ${stage}`;
            break;
          }
          case 'action_http': {
            const url = interpolateTemplate(node.config?.url || '', ctx).trim();
            const method = String(node.config?.method || 'POST').toUpperCase();
            if (!isSafeExternalUrl(url)) {
              throw new Error('Blocked or invalid HTTP URL (must be public http/https).');
            }
            if (ctx.dryRun) {
              ctx.httpStatus = '200';
              ctx.httpResponse = '{"ok":true,"dryRun":true}';
              outputSummary = `[Dry Run] ${method} ${url}`;
            } else if (typeof this.fetchImpl === 'function') {
              const bodyStr = method === 'GET' || method === 'HEAD' ? undefined : interpolateTemplate(node.config?.body || '', ctx);
              const resp = await this.fetchImpl(url, {
                method,
                headers: bodyStr ? { 'Content-Type': 'application/json' } : undefined,
                body: bodyStr,
              });
              ctx.httpStatus = String(resp.status);
              ctx.httpResponse = (await resp.text()).slice(0, 1000);
              outputSummary = `HTTP ${resp.status}`;
            }
            break;
          }
          case 'action_alert': {
            const msg = interpolateTemplate(node.config?.message || '', ctx);
            if (!ctx.dryRun && typeof handlers.recordAlert === 'function') {
              await handlers.recordAlert(ctx, msg);
            }
            outputSummary = `${ctx.dryRun ? '[Dry Run] ' : ''}Alert: ${msg.slice(0, 90)}`;
            break;
          }
          case 'action_sheets': {
            const customUrl = interpolateTemplate(node.config?.url || '', ctx).trim();
            const sheetTag = interpolateTemplate(node.config?.sheetTag || 'whatsapp_flow', ctx).trim();
            if (customUrl && !isSafeExternalUrl(customUrl)) {
              throw new Error('Blocked or invalid Google Sheets URL (must be public http/https).');
            }
            if (!ctx.dryRun && typeof handlers.syncSheets === 'function') {
              await handlers.syncSheets(ctx, { url: customUrl, sheetTag });
            }
            outputSummary = `${ctx.dryRun ? '[Dry Run] ' : ''}Synced row (${sheetTag})`;
            break;
          }
          case 'action_order_lookup': {
            const customUrl = interpolateTemplate(node.config?.url || '', ctx).trim();
            const orderQuery = interpolateTemplate(node.config?.orderId || '{{message}}', ctx).trim();
            if (customUrl && !isSafeExternalUrl(customUrl)) {
              throw new Error('Blocked or invalid Order API URL (must be public http/https).');
            }
            if (ctx.dryRun) {
              ctx.orderStatus = 'Shipped';
              ctx.orderTracking = 'TRK-DEMO-101';
              ctx.orderSummary = 'Order #1042 is Shipped (Tracking: TRK-DEMO-101)';
              outputPort = 'found';
              outputSummary = `[Dry Run] ${ctx.orderSummary}`;
            } else if (typeof handlers.lookupOrder === 'function') {
              const found = await handlers.lookupOrder(ctx, { url: customUrl, orderId: orderQuery });
              if (found && found.found) {
                ctx.orderStatus = found.status || 'Confirmed';
                ctx.orderTracking = found.tracking || '';
                ctx.orderSummary = found.summary || `Order ${ctx.orderStatus}`;
                outputPort = 'found';
                outputSummary = ctx.orderSummary.slice(0, 100);
              } else {
                outputPort = 'not_found';
                outputSummary = 'Order not found';
              }
            } else {
              outputPort = 'not_found';
              outputSummary = 'Order lookup handler unavailable';
            }
            break;
          }
          default:
            outputSummary = 'No-op';
        }
      } catch (err) {
        status = 'error';
        outputSummary = err?.message || 'Node execution failed';
      }

      trace.push({
        nodeId: node.id,
        type: node.type,
        label: node.label,
        status,
        branch: outputPort,
        output: outputSummary,
        durationMs: Date.now() - t0,
      });

      if (status === 'error') continue;

      const nextEdges = (workflow.edges || []).filter(
        (e) => e.source === node.id && (e.sourcePort === outputPort || (!e.sourcePort && outputPort === 'out'))
      );
      for (const edge of nextEdges) {
        queue.push(edge.target);
      }
    }

    if (!ctx.dryRun) {
      const list = this.readAll(tenantId);
      const idx = list.findIndex((w) => w.id === workflow.id);
      if (idx >= 0) {
        list[idx].lastRunAt = new Date().toISOString();
        list[idx].runCount = (list[idx].runCount || 0) + 1;
        this.writeAll(tenantId, list);
      }
    }

    return { executed: true, handledReply, context: ctx, trace };
  }

  async runMatchingWorkflows(tenantId, event = {}, handlers = {}) {
    const workflows = this.readAll(tenantId).filter((w) => w.enabled);
    const results = [];
    let handledReply = false;
    for (const wf of workflows) {
      const res = await this.executeWorkflow(tenantId, wf, event, handlers);
      if (res.executed) {
        results.push({ workflowId: wf.id, name: wf.name, ...res });
        if (res.handledReply) handledReply = true;
      }
    }
    return { handledReply, runs: results };
  }
}

export const workflowService = new WorkflowService();
