import type { NextFunction, Request, Response } from 'express';
import { isAuthRequired, verifyToken } from './auth.js';
import { resolveAuthToken } from './cookies.js';

/** 终端相关接口的统一登录校验 */
export function requireTerminalSession(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthRequired()) {
    next();
    return;
  }
  const token = resolveAuthToken(req.headers.cookie, req.headers.authorization);
  if (verifyToken(token)) {
    next();
    return;
  }
  res.status(401).json({ detail: '请先登录浏览器终端' });
}
