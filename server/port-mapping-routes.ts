import type { Express } from 'express';
import { requireTerminalSession } from './auth-guard.js';
import {
  createMapping,
  deleteMapping,
  deviceCatalog,
  listPortMappings,
  reorderMappings,
  toggleMapping,
  updateMapping,
} from './port-mappings.js';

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

  app.put('/api/port-mappings/:id', requireTerminalSession, (req, res) => {
    const result = updateMapping(String(req.params.id), req.body ?? {});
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

  app.post('/api/port-mappings/:id/toggle', requireTerminalSession, (req, res) => {
    const result = toggleMapping(String(req.params.id), Boolean(req.body?.enabled));
    if (!result.ok) {
      res.status(result.error === '映射不存在' ? 404 : 400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });
}