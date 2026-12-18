import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const NODE_WIDTH = 228;
const NODE_HEADER_H = 34;

const NODE_CATALOG = [
  {
    type: 'trigger_message',
    category: 'trigger',
    label: 'WhatsApp Message',
    subtitle: 'Incoming 1-on-1 DM',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { matchType: 'any', keyword: '' },
  },
  {
    type: 'trigger_new_lead',
    category: 'trigger',
    label: 'New Lead',
    subtitle: 'First-time contact',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: {},
  },
  {
    type: 'trigger_manual',
    category: 'trigger',
    label: 'Manual / Test',
    subtitle: 'Run on demand',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: {},
  },
  {
    type: 'condition_if',
    category: 'logic',
    label: 'IF Condition',
    subtitle: 'Branch on text',
    outputs: [
      { id: 'true', label: 'True' },
      { id: 'false', label: 'False' },
    ],
    defaultConfig: { operator: 'contains', value: 'price' },
  },
  {
    type: 'condition_hours',
    category: 'logic',
    label: 'Business Hours',
    subtitle: 'Open vs Closed',
    outputs: [
      { id: 'open', label: 'Open' },
      { id: 'closed', label: 'Closed' },
    ],
    defaultConfig: { startHour: 9, endHour: 19 },
  },
  {
    type: 'condition_menu',
    category: 'logic',
    label: 'Menu / Poll Router',
    subtitle: 'Route 1/2/3 replies',
    outputs: [
      { id: 'opt1', label: 'Opt 1' },
      { id: 'opt2', label: 'Opt 2' },
      { id: 'opt3', label: 'Opt 3' },
      { id: 'other', label: 'Other' },
    ],
    defaultConfig: { opt1: 'Pricing', opt2: 'Book Demo', opt3: 'Support' },
  },
  {
    type: 'action_delay',
    category: 'logic',
    label: 'Wait / Delay',
    subtitle: 'Pause N seconds',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { seconds: 2 },
  },
  {
    type: 'ai_reply',
    category: 'ai',
    label: 'AI Assistant Reply',
    subtitle: 'Sets {{aiReply}}',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: {
      systemPrompt: 'You are a helpful WhatsApp sales & support assistant. Reply concisely.',
    },
  },
  {
    type: 'ai_image',
    category: 'ai',
    label: 'AI Image Gen',
    subtitle: 'Generate & send image',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { prompt: '{{message}}' },
  },
  {
    type: 'action_send_message',
    category: 'action',
    label: 'Send WhatsApp',
    subtitle: 'Reply to contact',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { text: '{{aiReply}}' },
  },
  {
    type: 'action_poll',
    category: 'action',
    label: 'Send Poll / Menu',
    subtitle: 'Interactive choices',
    outputs: [{ id: 'out', label: 'Out' }],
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
    subtitle: 'TTS audio reply',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { text: '{{aiReply}}' },
  },
  {
    type: 'action_send_media',
    category: 'action',
    label: 'Send Vault Media',
    subtitle: 'PDF, image, price list',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { mediaId: '', caption: '' },
  },
  {
    type: 'action_payment_link',
    category: 'action',
    label: 'Send UPI Payment',
    subtitle: 'UPI pay link & amount',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { amount: '499', note: 'Order Payment', upiId: '', merchantName: '' },
  },
  {
    type: 'action_tag_lead',
    category: 'action',
    label: 'Tag CRM Lead',
    subtitle: 'Set lead stage',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { stage: 'qualified' },
  },
  {
    type: 'action_http',
    category: 'action',
    label: 'HTTP Request',
    subtitle: 'Call external API',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { method: 'POST', url: '', body: '{"sender":"{{sender}}","message":"{{message}}"}' },
  },
  {
    type: 'action_sheets',
    category: 'action',
    label: 'Google Sheets Sync',
    subtitle: 'Append lead row',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { url: '', sheetTag: 'whatsapp_flow' },
  },
  {
    type: 'action_order_lookup',
    category: 'action',
    label: 'Order Lookup',
    subtitle: 'Shopify / Store status',
    outputs: [
      { id: 'found', label: 'Found' },
      { id: 'not_found', label: 'Missing' },
    ],
    defaultConfig: { url: '', orderId: '{{message}}' },
  },
  {
    type: 'action_alert',
    category: 'action',
    label: 'Admin Alert',
    subtitle: 'Notify owner',
    outputs: [{ id: 'out', label: 'Out' }],
    defaultConfig: { message: 'Lead alert from {{sender}}: {{message}}' },
  },
];

const SPEC_MAP = new Map(NODE_CATALOG.map((n) => [n.type, n]));

function createStarterWorkflow() {
  return {
    id: '',
    name: 'Smart Price & AI Router',
    enabled: false,
    nodes: [
      {
        id: 'n_trigger',
        type: 'trigger_message',
        label: 'WhatsApp Message',
        x: 60,
        y: 160,
        config: { matchType: 'any', keyword: '' },
      },
      {
        id: 'n_if',
        type: 'condition_if',
        label: 'IF "price"',
        x: 340,
        y: 160,
        config: { operator: 'contains', value: 'price' },
      },
      {
        id: 'n_tag',
        type: 'action_tag_lead',
        label: 'Tag Hot Lead',
        x: 640,
        y: 70,
        config: { stage: 'hot' },
      },
      {
        id: 'n_price_reply',
        type: 'action_send_message',
        label: 'Send Pricing',
        x: 920,
        y: 70,
        config: { text: 'Hi {{name}}! Our plans start at Rs 99/week. Reply DEMO to book a call.' },
      },
      {
        id: 'n_ai',
        type: 'ai_reply',
        label: 'AI Assistant Reply',
        x: 640,
        y: 260,
        config: { systemPrompt: 'You are a helpful WhatsApp assistant. Answer briefly and clearly.' },
      },
      {
        id: 'n_ai_send',
        type: 'action_send_message',
        label: 'Send AI Reply',
        x: 920,
        y: 260,
        config: { text: '{{aiReply}}' },
      },
    ],
    edges: [
      { id: 'e1', source: 'n_trigger', sourcePort: 'out', target: 'n_if' },
      { id: 'e2', source: 'n_if', sourcePort: 'true', target: 'n_tag' },
      { id: 'e3', source: 'n_tag', sourcePort: 'out', target: 'n_price_reply' },
      { id: 'e4', source: 'n_if', sourcePort: 'false', target: 'n_ai' },
      { id: 'e5', source: 'n_ai', sourcePort: 'out', target: 'n_ai_send' },
    ],
  };
}

function createMenuWorkflow() {
  return {
    id: '',
    name: 'Quick Menu Auto-Responder',
    enabled: true,
    nodes: [
      {
        id: 'm_trigger',
        type: 'trigger_message',
        label: 'WhatsApp Message',
        x: 60,
        y: 180,
        config: { matchType: 'any', keyword: '' },
      },
      {
        id: 'm_router',
        type: 'condition_menu',
        label: 'Menu / Poll Router',
        x: 340,
        y: 160,
        config: { opt1: 'Pricing', opt2: 'Book Demo', opt3: 'Support' },
      },
      {
        id: 'm_opt1',
        type: 'action_send_message',
        label: '1. Pricing Reply',
        x: 660,
        y: 20,
        config: { text: 'Hi {{name}}! Weekly plan is Rs 99 and Monthly is Rs 299.' },
      },
      {
        id: 'm_opt2',
        type: 'action_send_message',
        label: '2. Demo Reply',
        x: 660,
        y: 130,
        config: { text: 'Great! Share your preferred date & time for a quick demo.' },
      },
      {
        id: 'm_opt3',
        type: 'action_send_message',
        label: '3. Support Reply',
        x: 660,
        y: 240,
        config: { text: 'Our support team is reviewing your message and will reply shortly.' },
      },
      {
        id: 'm_send_menu',
        type: 'action_poll',
        label: 'Send Quick Menu',
        x: 660,
        y: 350,
        config: {
          mode: 'menu',
          question: 'Hi {{name}}! How can we help you today?',
          options: 'Pricing, Book Demo, Support',
          selectableCount: 1,
        },
      },
    ],
    edges: [
      { id: 'me1', source: 'm_trigger', sourcePort: 'out', target: 'm_router' },
      { id: 'me2', source: 'm_router', sourcePort: 'opt1', target: 'm_opt1' },
      { id: 'me3', source: 'm_router', sourcePort: 'opt2', target: 'm_opt2' },
      { id: 'me4', source: 'm_router', sourcePort: 'opt3', target: 'm_opt3' },
      { id: 'me5', source: 'm_router', sourcePort: 'other', target: 'm_send_menu' },
    ],
  };
}

function getPortPosition(node, kind, portId = 'out') {
  const spec = SPEC_MAP.get(node.type);
  const outputs = spec?.outputs || [{ id: 'out', label: 'Out' }];
  if (kind === 'in') {
    return { x: node.x, y: node.y + NODE_HEADER_H + 26 };
  }
  const idx = Math.max(0, outputs.findIndex((o) => o.id === portId));
  const spacing = 24;
  return {
    x: node.x + NODE_WIDTH,
    y: node.y + NODE_HEADER_H + 20 + idx * spacing,
  };
}

function makeBezierPath(p1, p2) {
  const dx = Math.max(60, Math.abs(p2.x - p1.x) * 0.55);
  return `M ${p1.x} ${p1.y} C ${p1.x + dx} ${p1.y}, ${p2.x - dx} ${p2.y}, ${p2.x} ${p2.y}`;
}

function summarizeNode(node) {
  const c = node.config || {};
  switch (node.type) {
    case 'trigger_message':
      return c.matchType === 'any' || !c.keyword ? 'Any DM' : `${c.matchType}: "${c.keyword}"`;
    case 'condition_if':
      return `${c.operator || 'contains'} "${c.value || ''}"`;
    case 'condition_hours':
      return `${c.startHour ?? 9}:00 - ${c.endHour ?? 19}:00`;
    case 'condition_menu':
      return `${c.opt1 || '1'} | ${c.opt2 || '2'} | ${c.opt3 || '3'}`;
    case 'action_poll':
      return `${c.mode === 'menu' ? 'Menu' : 'Poll'}: ${String(c.question || '').slice(0, 22)}`;
    case 'action_delay':
      return `Wait ${c.seconds ?? 2}s`;
    case 'action_tag_lead':
      return `Stage: ${c.stage || 'qualified'}`;
    case 'action_http':
      return c.url ? `${c.method || 'POST'} ${c.url.slice(0, 26)}` : 'Configure URL';
    case 'action_sheets':
      return `Sheet tag: ${c.sheetTag || 'whatsapp_flow'}`;
    case 'action_order_lookup':
      return `Order: ${c.orderId || '{{message}}'}`;
    case 'action_send_message':
    case 'action_tts':
      return String(c.text || '{{aiReply}}').slice(0, 32);
    case 'action_send_media':
      return c.mediaId ? `Media: ${c.mediaId}` : 'Pick vault file';
    case 'action_payment_link':
      return `UPI ₹${c.amount || '499'}`;
    case 'ai_reply':
      return String(c.systemPrompt || 'AI Assistant').slice(0, 32);
    case 'ai_image':
      return String(c.prompt || '{{message}}').slice(0, 32);
    default:
      return SPEC_MAP.get(node.type)?.subtitle || '';
  }
}

export default function WorkflowBuilder({
  tenantId,
  listWorkflows,
  saveWorkflow,
  deleteWorkflow,
  testWorkflow,
  runAction,
  busyAction,
  setFeedback,
}) {
  const [workflows, setWorkflows] = useState([]);
  const [draft, setDraft] = useState(() => createStarterWorkflow());
  const [selectedNodeId, setSelectedNodeId] = useState('n_if');
  const [pan, setPan] = useState({ x: 20, y: 20 });
  const [zoom, setZoom] = useState(1);
  const [connecting, setConnecting] = useState(null); // { source, sourcePort, x, y }
  const [testInput, setTestInput] = useState('Hi, what is the price?');
  const [traceMap, setTraceMap] = useState({});
  const [lastTrace, setLastTrace] = useState([]);
  const [presets, setPresets] = useState([]);

  useEffect(() => {
    fetch(`${import.meta.env.VITE_API_URL || ''}/api/whatsapp/workflows/presets`, {
      credentials: 'include',
      headers: tenantId ? { 'x-tenant-id': tenantId } : undefined,
    })
      .then((r) => r.json())
      .then((j) => {
        if (j?.status && Array.isArray(j.data)) setPresets(j.data);
      })
      .catch(() => {});
  }, [tenantId]);

  const canvasRef = useRef(null);
  const dragRef = useRef(null);

  const loadList = useCallback(async () => {
    try {
      const res = await listWorkflows();
      const items = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
      setWorkflows(items);
      if (items.length > 0 && !draft.id) {
        setDraft(items[0]);
        setSelectedNodeId(items[0].nodes?.[0]?.id || null);
      }
    } catch {
      // Non-fatal
    }
  }, [listWorkflows]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setTraceMap({});
    setLastTrace([]);
    loadList();
  }, [tenantId]); // eslint-disable-line react-hooks/exhaustive-deps

  const nodeMap = useMemo(
    () => new Map((draft.nodes || []).map((n) => [n.id, n])),
    [draft.nodes]
  );

  const selectedNode = selectedNodeId ? nodeMap.get(selectedNodeId) || null : null;

  const toCanvasCoords = useCallback(
    (clientX, clientY) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return { x: 100, y: 100 };
      return {
        x: Math.round((clientX - rect.left - pan.x) / zoom),
        y: Math.round((clientY - rect.top - pan.y) / zoom),
      };
    },
    [pan, zoom]
  );

  const addNode = (type, coords = null) => {
    const spec = SPEC_MAP.get(type);
    if (!spec) return;
    const id = `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const count = (draft.nodes || []).length;
    const newNode = {
      id,
      type,
      label: spec.label,
      x: coords ? coords.x : 120 + (count % 4) * 240,
      y: coords ? coords.y : 100 + Math.floor(count / 4) * 140,
      config: { ...spec.defaultConfig },
    };
    setDraft((prev) => ({ ...prev, nodes: [...(prev.nodes || []), newNode] }));
    setSelectedNodeId(id);
  };

  const updateSelectedNode = (patch) => {
    if (!selectedNodeId) return;
    setDraft((prev) => ({
      ...prev,
      nodes: (prev.nodes || []).map((n) => (n.id === selectedNodeId ? { ...n, ...patch } : n)),
    }));
  };

  const updateSelectedConfig = (key, value) => {
    if (!selectedNodeId) return;
    setDraft((prev) => ({
      ...prev,
      nodes: (prev.nodes || []).map((n) =>
        n.id === selectedNodeId ? { ...n, config: { ...(n.config || {}), [key]: value } } : n
      ),
    }));
  };

  const removeSelectedNode = () => {
    if (!selectedNodeId) return;
    setDraft((prev) => ({
      ...prev,
      nodes: (prev.nodes || []).filter((n) => n.id !== selectedNodeId),
      edges: (prev.edges || []).filter((e) => e.source !== selectedNodeId && e.target !== selectedNodeId),
    }));
    setSelectedNodeId(null);
  };

  const removeEdge = (edgeId) => {
    setDraft((prev) => ({
      ...prev,
      edges: (prev.edges || []).filter((e) => e.id !== edgeId),
    }));
  };

  const handleCanvasMouseDown = (e) => {
    if (e.target !== canvasRef.current && !e.target.dataset?.canvasBg) return;
    setConnecting(null);
    dragRef.current = {
      kind: 'pan',
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
  };

  const handleNodeMouseDown = (e, node) => {
    e.stopPropagation();
    setSelectedNodeId(node.id);
    dragRef.current = {
      kind: 'node',
      nodeId: node.id,
      startX: e.clientX,
      startY: e.clientY,
      origX: node.x,
      origY: node.y,
    };
  };

  const handleCanvasMouseMove = (e) => {
    if (connecting) {
      const pt = toCanvasCoords(e.clientX, e.clientY);
      setConnecting((prev) => (prev ? { ...prev, x: pt.x, y: pt.y } : null));
    }
    const d = dragRef.current;
    if (!d) return;
    if (d.kind === 'pan') {
      setPan({
        x: d.origX + (e.clientX - d.startX),
        y: d.origY + (e.clientY - d.startY),
      });
    } else if (d.kind === 'node') {
      const nx = Math.round(d.origX + (e.clientX - d.startX) / zoom);
      const ny = Math.round(d.origY + (e.clientY - d.startY) / zoom);
      setDraft((prev) => ({
        ...prev,
        nodes: (prev.nodes || []).map((n) => (n.id === d.nodeId ? { ...n, x: nx, y: ny } : n)),
      }));
    }
  };

  const handleCanvasMouseUp = () => {
    dragRef.current = null;
  };

  const startConnection = (e, node, portId) => {
    e.stopPropagation();
    const pos = getPortPosition(node, 'out', portId);
    setConnecting({ source: node.id, sourcePort: portId, x: pos.x, y: pos.y });
  };

  const completeConnection = (e, targetNode) => {
    e.stopPropagation();
    if (!connecting || connecting.source === targetNode.id) {
      setConnecting(null);
      return;
    }
    const exists = (draft.edges || []).some(
      (edge) =>
        edge.source === connecting.source &&
        edge.sourcePort === connecting.sourcePort &&
        edge.target === targetNode.id
    );
    if (!exists) {
      const edgeId = `e_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      setDraft((prev) => ({
        ...prev,
        edges: [
          ...(prev.edges || []),
          { id: edgeId, source: connecting.source, sourcePort: connecting.sourcePort, target: targetNode.id },
        ],
      }));
    }
    setConnecting(null);
  };

  const handleSave = () =>
    runAction('wf-save', async () => {
      const res = await saveWorkflow(draft);
      const savedWf = res?.data || res;
      if (savedWf?.id) {
        setDraft(savedWf);
        await loadList();
        setFeedback?.({ type: 'success', text: `Saved workflow "${savedWf.name}".` });
      }
    });

  const handleTestRun = () =>
    runAction('wf-test', async () => {
      const saved = await saveWorkflow(draft);
      const wf = saved?.data || (saved?.id ? saved : draft);
      if (wf?.id) setDraft(wf);
      const res = await testWorkflow(wf.id, { message: testInput, dryRun: true });
      const trace = res?.data?.trace || res?.trace || [];
      const map = {};
      for (const step of trace) {
        map[step.nodeId] = step;
      }
      setTraceMap(map);
      setLastTrace(trace);
      await loadList();
      setFeedback?.({
        type: 'success',
        text: `Test run executed ${trace.length} node${trace.length === 1 ? '' : 's'}.`,
      });
    });

  const handleDelete = () => {
    if (!draft.id) {
      setDraft(createStarterWorkflow());
      return;
    }
    runAction('wf-delete', async () => {
      await deleteWorkflow(draft.id);
      const res = await listWorkflows();
      const items = Array.isArray(res) ? res : Array.isArray(res?.data) ? res.data : [];
      setWorkflows(items);
      setDraft(items[0] || createStarterWorkflow());
      setTraceMap({});
      setLastTrace([]);
      setFeedback?.({ type: 'success', text: 'Workflow deleted.' });
    });
  };

  const groupedCatalog = useMemo(() => {
    const groups = { trigger: [], logic: [], ai: [], action: [] };
    for (const item of NODE_CATALOG) {
      groups[item.category]?.push(item);
    }
    return groups;
  }, []);

  return (
    <section className="card wf-shell">
      <div className="wf-toolbar">
        <div className="wf-toolbar-left">
          <select
            className="wf-select"
            value={draft.id || ''}
            onChange={(e) => {
              const id = e.target.value;
              const found = workflows.find((w) => w.id === id);
              if (found) {
                setDraft(found);
                setSelectedNodeId(found.nodes?.[0]?.id || null);
                setTraceMap({});
                setLastTrace([]);
              }
            }}
          >
            {!draft.id && <option value="">Unsaved Draft</option>}
            {workflows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} {w.enabled ? '(Active)' : '(Paused)'}
              </option>
            ))}
          </select>

          <input
            type="text"
            className="wf-name-input"
            value={draft.name}
            onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
            placeholder="Workflow name..."
          />

          <label className="wf-toggle">
            <input
              type="checkbox"
              checked={Boolean(draft.enabled)}
              onChange={(e) => setDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
            />
            <span>{draft.enabled ? 'Active' : 'Paused'}</span>
          </label>
        </div>

        <div className="wf-toolbar-right">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setDraft({ id: '', name: 'New Custom Flow', enabled: false, nodes: [], edges: [] });
              setSelectedNodeId(null);
              setTraceMap({});
              setLastTrace([]);
            }}
          >
            + Blank
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const starter = createStarterWorkflow();
              setDraft(starter);
              setSelectedNodeId('n_if');
              setTraceMap({});
              setLastTrace([]);
            }}
          >
            Starter Template
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const menuFlow = createMenuWorkflow();
              setDraft(menuFlow);
              setSelectedNodeId('m_send_menu');
              setTraceMap({});
              setLastTrace([]);
            }}
          >
            Menu Template
          </button>
          {presets.length > 0 && (
            <select
              aria-label="Import Flow Preset"
              value=""
              onChange={(e) => {
                const chosen = presets.find((p) => p.id === e.target.value);
                if (!chosen) return;
                setDraft({
                  id: null,
                  name: chosen.name,
                  enabled: true,
                  nodes: chosen.nodes.map((n) => ({ ...n, config: { ...(n.config || {}) } })),
                  edges: chosen.edges.map((ed) => ({ ...ed })),
                });
                setSelectedNodeId(chosen.nodes[0]?.id || null);
                setTraceMap({});
                setLastTrace([]);
                setFeedback?.({ type: 'success', text: `Loaded preset "${chosen.name}". Click Save Flow to activate.` });
              }}
              style={{ maxWidth: 190 }}
            >
              <option value="">+ Flow Presets...</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busyAction !== null}
            onClick={handleSave}
          >
            {busyAction === 'wf-save' ? 'Saving...' : 'Save Flow'}
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={busyAction !== null}
            onClick={handleDelete}
          >
            Delete
          </button>
        </div>
      </div>

      <div className="wf-testbar">
        <span className="muted">Test message:</span>
        <input
          type="text"
          value={testInput}
          onChange={(e) => setTestInput(e.target.value)}
          placeholder="Simulate incoming WhatsApp text..."
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busyAction !== null || (draft.nodes || []).length === 0}
          onClick={handleTestRun}
        >
          {busyAction === 'wf-test' ? 'Running...' : '▶ Test Run'}
        </button>
        <div className="wf-zoom-controls">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((z) => Math.max(0.5, +(z - 0.1).toFixed(1)))}>
            −
          </button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((z) => Math.min(1.5, +(z + 0.1).toFixed(1)))}>
            +
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setPan({ x: 20, y: 20 });
              setZoom(1);
            }}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="wf-workspace">
        {/* Left Node Palette */}
        <aside className="wf-palette">
          <p className="wf-panel-title">Nodes (Click or Drag)</p>
          {[
            ['trigger', 'Triggers'],
            ['logic', 'Logic'],
            ['ai', 'AI & Media'],
            ['action', 'Actions'],
          ].map(([cat, title]) => (
            <div key={cat} className="wf-palette-group">
              <span className="wf-cat-label">{title}</span>
              {groupedCatalog[cat].map((item) => (
                <button
                  key={item.type}
                  type="button"
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/wf-node', item.type)}
                  onClick={() => addNode(item.type)}
                  className={`wf-palette-item wf-cat-${item.category}`}
                >
                  <strong>{item.label}</strong>
                  <small>{item.subtitle}</small>
                </button>
              ))}
            </div>
          ))}
        </aside>

        {/* Center Interactive Canvas */}
        <div
          ref={canvasRef}
          className="wf-canvas"
          data-canvas-bg="1"
          onMouseDown={handleCanvasMouseDown}
          onMouseMove={handleCanvasMouseMove}
          onMouseUp={handleCanvasMouseUp}
          onMouseLeave={handleCanvasMouseUp}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const type = e.dataTransfer.getData('application/wf-node');
            if (type) addNode(type, toCanvasCoords(e.clientX, e.clientY));
          }}
        >
          <div
            className="wf-stage"
            data-canvas-bg="1"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
            }}
          >
            <svg className="wf-svg" width="3200" height="2000">
              {(draft.edges || []).map((edge) => {
                const src = nodeMap.get(edge.source);
                const tgt = nodeMap.get(edge.target);
                if (!src || !tgt) return null;
                const p1 = getPortPosition(src, 'out', edge.sourcePort || 'out');
                const p2 = getPortPosition(tgt, 'in');
                const d = makeBezierPath(p1, p2);
                const midX = (p1.x + p2.x) / 2;
                const midY = (p1.y + p2.y) / 2;
                const activeEdge = traceMap[src.id] && traceMap[tgt.id];
                return (
                  <g key={edge.id} className="wf-edge-group">
                    <path
                      d={d}
                      className={`wf-edge-path ${activeEdge ? 'wf-edge-active' : ''}`}
                      onClick={() => removeEdge(edge.id)}
                    />
                    <g
                      className="wf-edge-delete"
                      transform={`translate(${midX}, ${midY})`}
                      onClick={() => removeEdge(edge.id)}
                    >
                      <circle r="9" />
                      <text textAnchor="middle" dy="3.5">
                        ×
                      </text>
                    </g>
                  </g>
                );
              })}

              {connecting && nodeMap.get(connecting.source) && (
                <path
                  d={makeBezierPath(
                    getPortPosition(nodeMap.get(connecting.source), 'out', connecting.sourcePort),
                    { x: connecting.x, y: connecting.y }
                  )}
                  className="wf-edge-draft"
                />
              )}
            </svg>

            {(draft.nodes || []).map((node) => {
              const spec = SPEC_MAP.get(node.type);
              const outputs = spec?.outputs || [{ id: 'out', label: 'Out' }];
              const isTrigger = node.type.startsWith('trigger_');
              const isSelected = selectedNodeId === node.id;
              const runInfo = traceMap[node.id];

              return (
                <div
                  key={node.id}
                  className={`wf-node wf-cat-${spec?.category || 'action'} ${isSelected ? 'wf-node-selected' : ''} ${
                    runInfo ? (runInfo.status === 'error' ? 'wf-node-err' : 'wf-node-ok') : ''
                  }`}
                  style={{ left: node.x, top: node.y, width: NODE_WIDTH }}
                  onMouseDown={(e) => handleNodeMouseDown(e, node)}
                >
                  <div className="wf-node-head">
                    <span>{node.label}</span>
                    {runInfo && (
                      <span className="wf-run-pill">
                        {runInfo.status === 'error' ? 'ERR' : `${runInfo.durationMs}ms`}
                      </span>
                    )}
                  </div>

                  <div className="wf-node-body">
                    {!isTrigger && (
                      <button
                        type="button"
                        title="Connect input"
                        className={`wf-port wf-port-in ${connecting ? 'wf-port-ready' : ''}`}
                        onMouseUp={(e) => completeConnection(e, node)}
                        onClick={(e) => completeConnection(e, node)}
                      />
                    )}

                    <p className="wf-node-summary">{summarizeNode(node)}</p>

                    <div className="wf-ports-out">
                      {outputs.map((port) => (
                        <div key={port.id} className="wf-port-row">
                          {outputs.length > 1 && <span className="wf-port-label">{port.label}</span>}
                          <button
                            type="button"
                            title={`Drag/click to connect (${port.label})`}
                            className={`wf-port wf-port-out ${
                              connecting?.source === node.id && connecting?.sourcePort === port.id
                                ? 'wf-port-active'
                                : ''
                            }`}
                            onMouseDown={(e) => startConnection(e, node, port.id)}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {connecting && (
            <div className="wf-connect-hint">
              Click any target node&apos;s left input dot to connect (or click empty canvas to cancel)
            </div>
          )}
        </div>

        {/* Right Inspector */}
        <aside className="wf-inspector">
          <p className="wf-panel-title">Node Inspector</p>
          {!selectedNode ? (
            <p className="muted">Select a node on the canvas to configure its parameters, or click a node on the left to add it.</p>
          ) : (
            <div className="wf-inspector-form">
              <label>
                <span>Label</span>
                <input
                  type="text"
                  value={selectedNode.label}
                  onChange={(e) => updateSelectedNode({ label: e.target.value })}
                />
              </label>

              {selectedNode.type === 'trigger_message' && (
                <>
                  <label>
                    <span>Match Rule</span>
                    <select
                      value={selectedNode.config?.matchType || 'any'}
                      onChange={(e) => updateSelectedConfig('matchType', e.target.value)}
                    >
                      <option value="any">Any incoming DM</option>
                      <option value="contains">Contains keyword</option>
                      <option value="equals">Exact match</option>
                      <option value="startsWith">Starts with</option>
                      <option value="regex">Regex</option>
                    </select>
                  </label>
                  {selectedNode.config?.matchType !== 'any' && (
                    <label>
                      <span>Keyword</span>
                      <input
                        type="text"
                        value={selectedNode.config?.keyword || ''}
                        onChange={(e) => updateSelectedConfig('keyword', e.target.value)}
                      />
                    </label>
                  )}
                </>
              )}

              {selectedNode.type === 'condition_if' && (
                <>
                  <label>
                    <span>Operator</span>
                    <select
                      value={selectedNode.config?.operator || 'contains'}
                      onChange={(e) => updateSelectedConfig('operator', e.target.value)}
                    >
                      <option value="contains">Contains</option>
                      <option value="notContains">Does not contain</option>
                      <option value="equals">Equals</option>
                      <option value="startsWith">Starts with</option>
                      <option value="regex">Regex</option>
                    </select>
                  </label>
                  <label>
                    <span>Value</span>
                    <input
                      type="text"
                      value={selectedNode.config?.value || ''}
                      onChange={(e) => updateSelectedConfig('value', e.target.value)}
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'condition_hours' && (
                <div className="wf-two-col">
                  <label>
                    <span>Open Hour</span>
                    <input
                      type="number"
                      min="0"
                      max="23"
                      value={selectedNode.config?.startHour ?? 9}
                      onChange={(e) => updateSelectedConfig('startHour', Number(e.target.value))}
                    />
                  </label>
                  <label>
                    <span>Close Hour</span>
                    <input
                      type="number"
                      min="0"
                      max="23"
                      value={selectedNode.config?.endHour ?? 19}
                      onChange={(e) => updateSelectedConfig('endHour', Number(e.target.value))}
                    />
                  </label>
                </div>
              )}

              {selectedNode.type === 'action_delay' && (
                <label>
                  <span>Seconds (0–30)</span>
                  <input
                    type="number"
                    min="0"
                    max="30"
                    value={selectedNode.config?.seconds ?? 2}
                    onChange={(e) => updateSelectedConfig('seconds', Number(e.target.value))}
                  />
                </label>
              )}

              {selectedNode.type === 'ai_reply' && (
                <label>
                  <span>AI System Prompt</span>
                  <textarea
                    rows={4}
                    value={selectedNode.config?.systemPrompt || ''}
                    onChange={(e) => updateSelectedConfig('systemPrompt', e.target.value)}
                  />
                </label>
              )}

              {selectedNode.type === 'ai_image' && (
                <label>
                  <span>Image Prompt</span>
                  <textarea
                    rows={3}
                    value={selectedNode.config?.prompt || ''}
                    onChange={(e) => updateSelectedConfig('prompt', e.target.value)}
                  />
                </label>
              )}

              {(selectedNode.type === 'action_send_message' || selectedNode.type === 'action_tts') && (
                <label>
                  <span>Message Text</span>
                  <textarea
                    rows={4}
                    value={selectedNode.config?.text || ''}
                    onChange={(e) => updateSelectedConfig('text', e.target.value)}
                  />
                </label>
              )}

              {selectedNode.type === 'action_send_media' && (
                <>
                  <label>
                    <span>Vault Media ID or Keyword</span>
                    <input
                      type="text"
                      value={selectedNode.config?.mediaId || ''}
                      onChange={(e) => updateSelectedConfig('mediaId', e.target.value)}
                      placeholder="mv_... or brochure"
                    />
                  </label>
                  <label>
                    <span>Caption Override (optional)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.caption || ''}
                      onChange={(e) => updateSelectedConfig('caption', e.target.value)}
                      placeholder="Here is our latest brochure!"
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'action_payment_link' && (
                <>
                  <label>
                    <span>Amount (INR)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.amount || ''}
                      onChange={(e) => updateSelectedConfig('amount', e.target.value)}
                      placeholder="499"
                    />
                  </label>
                  <label>
                    <span>Payment Note</span>
                    <input
                      type="text"
                      value={selectedNode.config?.note || ''}
                      onChange={(e) => updateSelectedConfig('note', e.target.value)}
                      placeholder="Order Payment"
                    />
                  </label>
                  <label>
                    <span>UPI ID Override (optional)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.upiId || ''}
                      onChange={(e) => updateSelectedConfig('upiId', e.target.value)}
                      placeholder="merchant@upi (uses AI settings if blank)"
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'condition_menu' && (
                <>
                  <label>
                    <span>Option 1 Match (or &quot;1&quot;)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.opt1 || ''}
                      onChange={(e) => updateSelectedConfig('opt1', e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Option 2 Match (or &quot;2&quot;)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.opt2 || ''}
                      onChange={(e) => updateSelectedConfig('opt2', e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Option 3 Match (or &quot;3&quot;)</span>
                    <input
                      type="text"
                      value={selectedNode.config?.opt3 || ''}
                      onChange={(e) => updateSelectedConfig('opt3', e.target.value)}
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'action_poll' && (
                <>
                  <label>
                    <span>Format</span>
                    <select
                      value={selectedNode.config?.mode || 'poll'}
                      onChange={(e) => updateSelectedConfig('mode', e.target.value)}
                    >
                      <option value="buttons">Interactive Tap Buttons (up to 3)</option>
                      <option value="list">Interactive List Menu (up to 10)</option>
                      <option value="poll">Native WhatsApp Poll</option>
                      <option value="menu">Numbered Quick-Reply Menu</option>
                    </select>
                  </label>
                  <label>
                    <span>Question</span>
                    <input
                      type="text"
                      value={selectedNode.config?.question || ''}
                      onChange={(e) => updateSelectedConfig('question', e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Options (comma or newline separated)</span>
                    <textarea
                      rows={3}
                      value={selectedNode.config?.options || ''}
                      onChange={(e) => updateSelectedConfig('options', e.target.value)}
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'action_tag_lead' && (
                <label>
                  <span>CRM Lead Stage</span>
                  <select
                    value={selectedNode.config?.stage || 'qualified'}
                    onChange={(e) => updateSelectedConfig('stage', e.target.value)}
                  >
                    <option value="new">New</option>
                    <option value="qualified">Qualified</option>
                    <option value="hot">Hot</option>
                    <option value="won">Won</option>
                    <option value="lost">Lost</option>
                  </select>
                </label>
              )}

              {selectedNode.type === 'action_http' && (
                <>
                  <label>
                    <span>Method</span>
                    <select
                      value={selectedNode.config?.method || 'POST'}
                      onChange={(e) => updateSelectedConfig('method', e.target.value)}
                    >
                      <option value="POST">POST</option>
                      <option value="GET">GET</option>
                      <option value="PUT">PUT</option>
                    </select>
                  </label>
                  <label>
                    <span>URL (https://...)</span>
                    <input
                      type="url"
                      value={selectedNode.config?.url || ''}
                      onChange={(e) => updateSelectedConfig('url', e.target.value)}
                      placeholder="https://example.com/webhook"
                    />
                  </label>
                  {selectedNode.config?.method !== 'GET' && (
                    <label>
                      <span>JSON Body</span>
                      <textarea
                        rows={3}
                        value={selectedNode.config?.body || ''}
                        onChange={(e) => updateSelectedConfig('body', e.target.value)}
                      />
                    </label>
                  )}
                </>
              )}

              {selectedNode.type === 'action_alert' && (
                <label>
                  <span>Alert Message</span>
                  <textarea
                    rows={3}
                    value={selectedNode.config?.message || ''}
                    onChange={(e) => updateSelectedConfig('message', e.target.value)}
                  />
                </label>
              )}

              {selectedNode.type === 'action_sheets' && (
                <>
                  <label>
                    <span>Sheet Tag / Event Name</span>
                    <input
                      type="text"
                      value={selectedNode.config?.sheetTag || 'whatsapp_flow'}
                      onChange={(e) => updateSelectedConfig('sheetTag', e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Apps Script URL (blank = workspace default)</span>
                    <input
                      type="url"
                      value={selectedNode.config?.url || ''}
                      onChange={(e) => updateSelectedConfig('url', e.target.value)}
                      placeholder="https://script.google.com/macros/s/.../exec"
                    />
                  </label>
                </>
              )}

              {selectedNode.type === 'action_order_lookup' && (
                <>
                  <label>
                    <span>Order ID / Query</span>
                    <input
                      type="text"
                      value={selectedNode.config?.orderId || '{{message}}'}
                      onChange={(e) => updateSelectedConfig('orderId', e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Store Lookup URL (blank = AI Settings default)</span>
                    <input
                      type="url"
                      value={selectedNode.config?.url || ''}
                      onChange={(e) => updateSelectedConfig('url', e.target.value)}
                      placeholder="https://yourstore.com/api/orders"
                    />
                  </label>
                </>
              )}

              <div className="wf-vars">
                <span>Variables:</span>
                <code>{'{{message}}'}</code>
                <code>{'{{name}}'}</code>
                <code>{'{{sender}}'}</code>
                <code>{'{{aiReply}}'}</code>
                <code>{'{{orderStatus}}'}</code>
                <code>{'{{orderSummary}}'}</code>
                <code>{'{{httpResponse}}'}</code>
              </div>

              <button type="button" className="btn btn-danger btn-sm" onClick={removeSelectedNode}>
                Remove Node
              </button>
            </div>
          )}

          {lastTrace.length > 0 && (
            <div className="wf-trace">
              <p className="wf-panel-title">Last Test Trace</p>
              {lastTrace.map((t, i) => (
                <div key={`${t.nodeId}-${i}`} className={`wf-trace-row ${t.status === 'error' ? 'wf-trace-err' : ''}`}>
                  <strong>{t.label}</strong>
                  <span>{t.output}</span>
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
    </section>
  );
}
