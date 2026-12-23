import type { Express } from 'express';
import { requireTerminalSession } from './auth-guard.js';
import {
  cloudflaredHoleSpecFor,
  createMapping,
  deleteMapping,
  deviceCatalog,
  listPortMappings,
  reorderMappings,
  stopPortMappingHole,
  toggleMapping,
  updateMapping,
} from './port-mappings.js';
import { cloudflaredHoleView, downloadCloudflaredSide } from './cloudflared-holes.js';

export function registerPortMappingRoutes(app: Express): void {
  // 一次返回映射列表 + 可选设备，打开面板只请求一次
  app.get('/api/port-mappings', requireTerminalSession, (_req, res) => {
    res.json({ mappings: listPortMappings(), devices: deviceCatalog() });
  });

  app.post('/api/port-mappings/reorder', requireTerminalSession, (req, res) => {
    const order = (req.body as { order?: unknown })?.order;
    if (!Array.isArray(order) || order.some((id) => typeof id !== 'string' || !id)) {
      res.status(400).json({ error: 'order 必须是映射 id 数组' });
      return;
    }
    res.json({ mappings: reorderMappings(order as string[]) });
  });

  app.post('/api/port-mappings', requireTerminalSession, (req, res) => {
    const result = createMapping(req.body ?? {});
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ mapping: result.mapping });
  });

  app.put('/api/port-mappings/:id', requireTerminalSession, async (req, res) => {
    const result = await updateMapping(String(req.params.id), req.body ?? {});
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ mapping: result.mapping });
  });

  app.delete('/api/port-mappings/:id', requireTerminalSession, (req, res) => {
    if (!deleteMapping(String(req.params.id))) {
      res.status(404).json({ error: '映射不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/port-mappings/:id/hole', requireTerminalSession, (req, res) => {
    const spec = cloudflaredHoleSpecFor(String(req.params.id));
    if (!spec) {
      res.status(404).json({ error: '打洞映射不存在' });
      return;
    }
    res.json({ hole: cloudflaredHoleView(spec) });
  });

  app.post('/api/port-mappings/:id/hole/download/:side', requireTerminalSession, async (req, res) => {
    const spec = cloudflaredHoleSpecFor(String(req.params.id));
    const side = req.params.side === 'source' ? 'source' : req.params.side === 'target' ? 'target' : null;
    if (!spec || !side) {
      res.status(404).json({ error: '打洞映射不存在' });
      return;
    }
    try {
      const command = typeof req.body?.command === 'string' ? req.body.command : '';
      const hole = await downloadCloudflaredSide(spec, side, command);
      res.json({ hole });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : '安装失败' });
    }
  });

  app.post('/api/port-mappings/:id/hole/stop', requireTerminalSession, async (req, res) => {
    const ok = await stopPortMappingHole(String(req.params.id));
    if (!ok) {
      res.status(404).json({ error: '映射不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/port-mappings/:id/toggle', requireTerminalSession, async (req, res) => {
    const result = await toggleMapping(String(req.params.id), Boolean(req.body?.enabled));
    if (!result.ok) {
      res.status(result.error === '映射不存在' ? 404 : 400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });
}