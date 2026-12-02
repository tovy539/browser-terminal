import type { Express } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { buildAnchorPackage, buildBeaconUpdatePackage } from './satellite-package.js';
import { requireTerminalSession } from './auth-guard.js';
import {
  createInvite,
  createMapping,
  deleteInvite,
  listInvites,
  measureLatency,
  speedSnapshot,
  startSpeedTest,
  stopSpeedTest,
  deleteMapping,
  listBuildTargets,
  listMappings,
  listSatellites,
  renameSatellite,
  reorderSatellites,
  resetSatelliteToken,
  satelliteToken,
  startBeaconUpdate,
  toggleMapping,
  unbindSatellite,
  updateMapping,
} from './satellite.js';

/** 依据请求头推导信标应连接的 wss 地址（兼容反向代理和子路径部署） */
function externalWsUrl(req: import('express').Request, base: string): string {
  const proto =
    String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() ||
    (req.secure ? 'https' : 'http');
  const scheme = proto === 'https' ? 'wss' : 'ws';
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost');
  let dir = base;
  if (!dir) {
    try {
      dir = new URL(String(req.headers.referer ?? '')).pathname;
    } catch {
      dir = '/';
    }
  }
  if (!dir.endsWith('/')) dir = dir.replace(/\/[^/]*$/, '/');
  return `${scheme}://${host}${dir}`;
}

export function registerSatelliteRoutes(app: Express): void {
  // 面板状态：token / 下载目标 / 卫星列表 / 映射
  app.get('/api/satellite/state', requireTerminalSession, (_req, res) => {
    res.json({
      token: satelliteToken(),
      targets: listBuildTargets(),
      satellites: listSatellites(),
      mappings: listMappings(),
      invites: listInvites(),
    });
  });

  // 测速：面板下方两个按钮（服务端→信标 / 信标→服务端）
  app.get('/api/satellite/speed', requireTerminalSession, (_req, res) => {
    res.json({ speed: speedSnapshot() });
  });

  app.post('/api/satellite/speed/start', requireTerminalSession, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = String(body.id ?? '').trim();
    const dir = body.dir === 'up' ? 'up' : 'down';
    if (!id) {
      res.status(400).json({ error: '缺少信标 id' });
      return;
    }
    const result = startSpeedTest(id, dir);
    if (!result.ok) {
      res.status(409).json({ error: result.error });
      return;
    }
    res.json({ ok: true, speed: speedSnapshot() });
  });

  app.post('/api/satellite/latency', requireTerminalSession, async (req, res) => {
    const id = String((req.body ?? {}).id ?? '');
    if (!id) {
      res.status(400).json({ error: '缺少信标 id' });
      return;
    }
    try {
      const latency = await measureLatency(id);
      res.json({ latency });
    } catch (e) {
      res.status(409).json({ error: e instanceof Error ? e.message : '测响应失败' });
    }
  });

  app.post('/api/satellite/speed/stop', requireTerminalSession, (_req, res) => {
    stopSpeedTest();
    res.json({ ok: true, speed: speedSnapshot() });
  });

  app.post('/api/satellite/token/reset', requireTerminalSession, (_req, res) => {
    res.json({ token: resetSatelliteToken() });
  });

  // 邀请码：4 位数字，默认 24 小时有效；被使用后转为该信标的绑定令牌
  app.get('/api/satellite/invites', requireTerminalSession, (_req, res) => {
    res.json({ invites: listInvites() });
  });

  app.post('/api/satellite/invites', requireTerminalSession, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = createInvite(String(body.name ?? ''), body.hours);
    if (!result.ok) {
      res.status(422).json({ error: result.error });
      return;
    }
    res.json({ invite: result.invite, invites: listInvites() });
  });

  app.delete('/api/satellite/invites/:code', requireTerminalSession, (req, res) => {
    if (!deleteInvite(String(req.params.code))) {
      res.status(404).json({ error: '邀请码不存在（可能已使用或已过期）' });
      return;
    }
    res.json({ ok: true, invites: listInvites() });
  });

  // 面板改名：只改显示名，不动 (id, token) 绑定；信标重连后仍用这个名字
  // 面板拖动排序：按列表顺序保存信标的展示位置（在线/离线混排，离线不会自动沉底）
  app.put('/api/satellite/order', requireTerminalSession, (req, res) => {
    const order = (req.body as { order?: unknown } | undefined)?.order;
    if (!Array.isArray(order) || order.some((id) => typeof id !== 'string')) {
      res.status(422).json({ error: '排序格式无效' });
      return;
    }
    res.json({ satellites: reorderSatellites(order as string[]) });
  });

  app.post('/api/satellite/satellites/:id/rename', requireTerminalSession, (req, res) => {
    const name = String((req.body as Record<string, unknown> | undefined)?.name ?? '');
    const ok = renameSatellite(String(req.params.id), name);
    if (ok === null) {
      res.status(400).json({ error: '名称不能为空（最多 64 个字符）' });
      return;
    }
    if (!ok) {
      res.status(404).json({ error: '信标不存在' });
      return;
    }
    res.json({ ok: true, name: name.trim() });
  });

  // 解除某信标的 (id, token) 绑定：断开其连接，之后该信标用原令牌连接会被拒绝并自动退出
  app.post('/api/satellite/satellites/:id/unbind', requireTerminalSession, (req, res) => {
    const ok = unbindSatellite(String(req.params.id));
    if (!ok) {
      res.status(404).json({ error: '信标不存在（可能已解除）' });
      return;
    }
    res.json({ ok: true });
  });

  // 下载信标程序（构建产物 + 预置配置打包：Windows=zip，Linux=tar.gz）
  // 有意不要求登录：用户会直接拿这个地址拷到目标设备上 wget/curl
  // 地址形如 /api/satellite/download/beacon-linux-amd64.tar.gz?url=...，
  // 文件名在路径最后一段，wget/curl 默认就会保存成 beacon-linux-amd64.tar.gz
  const sendPackage = (
    req: import('express').Request,
    res: import('express').Response,
    target: string,
    askedWs = '',
  ): void => {
    const build = listBuildTargets().find((b) => b.target === target);
    if (!build) {
      res.status(404).json({ error: `没有可用的 ${target || '该目标'} 构建产物` });
      return;
    }
    // 优先用客户端指定的完整 wss 地址（含端口）；没有再按请求头推导
    const url = /^wss?:\/\/[^\s"'<>]+$/i.test(askedWs)
      ? askedWs
      : /^wss?:\/\/[^\s"'<>]+$/i.test(String(req.query.url ?? ''))
        ? String(req.query.url)
        : externalWsUrl(req, String(req.query.base ?? ''));
    const cfg = {
      url,
      token: satelliteToken(),
      id: '',
      name: '',
      ca: '',
      insecure: true,  // 所有平台默认跳过证书校验（可用 --no-insecure 严格校验）
    };
    try {
      const pkg = buildAnchorPackage(target, fs.readFileSync(build.file), cfg);
      res.setHeader('Content-Type', pkg.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${pkg.filename}"`);
      res.setHeader('Content-Length', String(pkg.data.length));
      res.send(pkg.data);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: '打包失败' });
    }
  };

  app.get('/api/satellite/download', (req, res) => {
    sendPackage(req, res, String(req.query.target ?? ''));
  });

  // 文件名形式的下载地址：beacon-linux-amd64.tar.gz / anchor-windows-amd64.zip
  app.get('/api/satellite/download/:name', (req, res) => {
    const m = /^beacon-((?:linux|windows)-(?:amd64|arm64|armv7))\.(?:tar\.gz|zip)$/.exec(
      String(req.params.name),
    );
    sendPackage(req, res, m ? m[1] : '');
  });

  // 带 wss 地址的形式（wget 默认文件名依赖 URL 最后一段，所以查询串不能带，
  // 把 wss 地址 base64url 编码放在路径里，这样 wget/curl -O 保存出来就是干净文件名）
  app.get('/api/satellite/download/:urlb64/:name', (req, res) => {
    let ws = '';
    try {
      const raw = Buffer.from(String(req.params.urlb64), 'base64url').toString('utf8');
      if (/^wss?:\/\/[^\s"'<>]+$/i.test(raw)) ws = raw;
    } catch {
      /* ignore */
    }
    const m = /^beacon-((?:linux|windows)-(?:amd64|arm64|armv7))\.(?:tar\.gz|zip)$/.exec(
      String(req.params.name),
    );
    sendPackage(req, res, m ? m[1] : '', ws);
  });

  // 在线更新：把服务端的新信标程序推给在线信标，信标解压覆盖自身并重启
  // （不动 beacon.json，id 和绑定令牌保持不变，重启后还是同一台设备）
  app.post('/api/satellite/satellites/:id/update', requireTerminalSession, async (req, res) => {
    const id = String(req.params.id);
    const sat = listSatellites().find((s) => s.id === id);
    if (!sat) {
      res.status(404).json({ error: '信标不存在' });
      return;
    }
    if (!sat.connected) {
      res.status(409).json({ error: '信标不在线，无法更新' });
      return;
    }
    const info = sat.update;
    if (!info.needed) {
      res.status(400).json({
        error: info.reason ?? `信标已是最新版本（${sat.version}）`,
      });
      return;
    }
    const build = listBuildTargets().find((b) => b.target === info.target);
    if (!build) {
      res.status(409).json({ error: `服务端缺少 ${info.target} 的构建产物` });
      return;
    }
    let pkg: ReturnType<typeof buildBeaconUpdatePackage>;
    try {
      pkg = buildBeaconUpdatePackage(build.target, fs.readFileSync(build.file));
    } catch {
      res.status(500).json({ error: '打包失败（构建产物读不出来）' });
      return;
    }
    try {
      const result = await startBeaconUpdate(id, pkg);
      if (!result.ok) {
        res.status(500).json({ error: result.error ?? '信标更新失败' });
        return;
      }
      res.json({
        ok: true,
        from: sat.version,
        to: info.server_version,
        target: build.target,
      });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : '更新失败' });
    }
  });

  // 端口映射
  app.post('/api/satellite/mappings', requireTerminalSession, (req, res) => {
    const result = createMapping(req.body ?? {});
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ mapping: result.mapping });
  });

  app.put('/api/satellite/mappings/:id', requireTerminalSession, (req, res) => {
    const result = updateMapping(String(req.params.id), req.body ?? {});
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ mapping: result.mapping });
  });

  app.delete('/api/satellite/mappings/:id', requireTerminalSession, (req, res) => {
    if (!deleteMapping(String(req.params.id))) {
      res.status(404).json({ error: '映射不存在' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/satellite/mappings/:id/toggle', requireTerminalSession, (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    if (!toggleMapping(String(req.params.id), enabled)) {
      res.status(404).json({ error: '映射不存在' });
      return;
    }
    res.json({ ok: true });
  });

  // 供检查用（调试）
  app.get('/api/satellite/dump', requireTerminalSession, (_req, res) => {
    res.json({
      token: satelliteToken(),
      distDir: path.join(process.cwd(), 'satellite', 'dist'),
      targets: listBuildTargets(),
    });
  });
}