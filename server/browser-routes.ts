import type { Express } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireTerminalSession } from './auth-guard.js';
import { exportSessionCookies } from './headless-browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.join(__dirname, '../dist/client');

/** 无头浏览器配套：cookie 导出页面 + 导出接口 */
export function registerBrowserRoutes(app: Express): void {
  app.get('/cookie-export', requireTerminalSession, (_req, res) => {
    res.sendFile(path.join(clientDir, 'cookie-export.html'));
  });

  app.get('/api/browser/cookies', requireTerminalSession, async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!id) {
      res.status(400).json({ detail: '缺少浏览器会话 id' });
      return;
    }
    try {
      const cookies = await exportSessionCookies(id);
      if (cookies === null) {
        res.status(404).json({ detail: '浏览器会话不存在或已关闭' });
        return;
      }
      res.json({ session_id: id, cookies });
    } catch (e) {
      res.status(500).json({
        detail: `读取 cookie 失败：${e instanceof Error ? e.message : e}`,
      });
    }
  });
}
