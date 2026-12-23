import type { Express } from 'express';
import { requireTerminalSession } from './auth-guard.js';
import {
  createBeaconHole,
  deleteBeaconHole,
  downloadHoleBeacon,
  downloadHoleServer,
  getBeaconHole,
  listBeaconHoles,
  speedBeaconHole,
  startBeaconHole,
  stopBeaconHoleAsync,
  updateBeaconHole,
} from './beacon-holes.js';

export function registerBeaconHoleRoutes(app: Express): void {
  app.get('/api/beacon-holes', requireTerminalSession, (req, res) => {
    res.json({
      holes: listBeaconHoles(String(req.query.satelliteId ?? '').trim() || undefined),
    });
  });

  app.get('/api/beacon-holes/:id', requireTerminalSession, (req, res) => {
    const hole = getBeaconHole(String(req.params.id));
    if (!hole) {
      res.status(404).json({ error: '打洞记录不存在' });
      return;
    }
    res.json({ hole });
  });

  app.post('/api/beacon-holes', requireTerminalSession, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = createBeaconHole({
      satelliteId: String(body.satelliteId ?? '').trim(),
      direction: String(body.direction ?? 'local-to-beacon'),
      bindAddr: String(body.bindAddr ?? ''),
      bindPort: body.bindPort,
      targetAddr: typeof body.targetAddr === 'string' ? body.targetAddr : '127.0.0.1',
      targetPort: body.targetPort,
      name: typeof body.name === 'string' ? body.name : '',
    });
    if (!result.ok) {
      res.status(422).json({ error: result.error ?? '创建失败' });
      return;
    }
    res.json({ hole: result.hole });
  });

  app.put('/api/beacon-holes/:id', requireTerminalSession, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = updateBeaconHole(String(req.params.id), {
      direction: String(body.direction ?? 'local-to-beacon'),
      bindAddr: String(body.bindAddr ?? ''),
      bindPort: body.bindPort,
      targetAddr: typeof body.targetAddr === 'string' ? body.targetAddr : '127.0.0.1',
      targetPort: body.targetPort,
      name: typeof body.name === 'string' ? body.name : '',
    });
    if (!result.ok) {
      res.status(422).json({ error: result.error ?? '保存失败' });
      return;
    }
    res.json({ hole: result.hole });
  });

  app.delete('/api/beacon-holes/:id', requireTerminalSession, (req, res) => {
    if (!deleteBeaconHole(String(req.params.id))) {
      res.status(404).json({ error: '打洞记录不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/beacon-holes/:id/download/server', requireTerminalSession, async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const hole = await downloadHoleServer(
        String(req.params.id),
        typeof body.command === 'string' ? body.command : '',
      );
      res.json({ hole });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : '下载失败' });
    }
  });

  app.post('/api/beacon-holes/:id/download/beacon', requireTerminalSession, async (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const hole = await downloadHoleBeacon(
        String(req.params.id),
        typeof body.command === 'string' ? body.command : '',
      );
      res.json({ hole });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : '下载失败' });
    }
  });

  app.post('/api/beacon-holes/:id/start', requireTerminalSession, (req, res) => {
    const result = startBeaconHole(String(req.params.id));
    if (!result.ok) {
      res.status(409).json({ error: result.error ?? '启动失败' });
      return;
    }
    res.json({ hole: result.hole });
  });

  app.post('/api/beacon-holes/:id/stop', requireTerminalSession, async (req, res) => {
    if (!(await stopBeaconHoleAsync(String(req.params.id)))) {
      res.status(404).json({ error: '打洞记录不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/beacon-holes/:id/speed', requireTerminalSession, async (req, res) => {
    try {
      const speed = await speedBeaconHole(String(req.params.id));
      res.json({ speed });
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : '测速失败' });
    }
  });
}
